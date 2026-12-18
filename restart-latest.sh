#!/usr/bin/env bash
set -euo pipefail
umask 077

if [[ -z "${FEISHU_AI_BOT_RESTART_SOURCE_ROOT:-}" ]]; then
  restart_source_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
  restart_runner_copy="$(mktemp "${TMPDIR:-/tmp}/feishu-ai-bot-restart.XXXXXXXX")"
  cp -- "${BASH_SOURCE[0]}" "$restart_runner_copy"
  chmod 700 "$restart_runner_copy"
  exec env FEISHU_AI_BOT_RESTART_SOURCE_ROOT="$restart_source_root" \
    FEISHU_AI_BOT_RESTART_RUNNER_COPY="$restart_runner_copy" bash "$restart_runner_copy" "$@"
fi

restart_script_dir="$FEISHU_AI_BOT_RESTART_SOURCE_ROOT"
restart_runner_copy="${FEISHU_AI_BOT_RESTART_RUNNER_COPY:-}"
cleanup_runner() { [[ -z "$restart_runner_copy" ]] || rm -f -- "$restart_runner_copy"; }
trap cleanup_runner EXIT
slug="${FEISHU_AI_BOT_SLUG:-codex-devbox}"
release_root="${FEISHU_AI_BOT_RELEASE_ROOT:-${HOME:?HOME is required}/.local/share/feishu-ai-bot}"
timeout_seconds=60
prepare_only=false
local_head=false

usage() {
  cat <<'EOF'
Rebase, verify, and restart feishu-ai-bot from the current local branch.

Usage: ./restart-latest.sh [options]

Options:
  --slug <name>          Runtime slug (default: codex-devbox)
  --release-root <path>  Parent directory for immutable cutover releases
  --timeout <seconds>    Ready-check timeout, 1-600 (default: 60)
  --prepare-only         Build and verify the release without touching systemd
  --local-head           Deploy the clean current HEAD without fetch or rebase
  -h, --help             Show this help

The current branch must be clean. After fetch, it is rebased onto origin/HEAD;
conflicts abort the rebase and leave the running service untouched. A clean
rebase is deployed directly from the resulting local HEAD without requiring a push.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --slug) [[ $# -ge 2 ]] || { echo '--slug requires a value' >&2; exit 2; }; slug="$2"; shift 2 ;;
    --release-root) [[ $# -ge 2 ]] || { echo '--release-root requires a value' >&2; exit 2; }; release_root="$2"; shift 2 ;;
    --timeout) [[ $# -ge 2 ]] || { echo '--timeout requires a value' >&2; exit 2; }; timeout_seconds="$2"; shift 2 ;;
    --prepare-only) prepare_only=true; shift ;;
    --local-head) local_head=true; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

[[ "$slug" =~ ^[a-z0-9][a-z0-9-]{1,62}$ ]] || { echo 'Invalid runtime slug.' >&2; exit 2; }
[[ "$timeout_seconds" =~ ^[0-9]+$ ]] && (( timeout_seconds >= 1 && timeout_seconds <= 600 )) \
  || { echo 'Timeout must be between 1 and 600 seconds.' >&2; exit 2; }
[[ "$release_root" == /* ]] || { echo '--release-root must be an absolute path.' >&2; exit 2; }
for value in "$restart_script_dir" "$release_root"; do
  [[ "$value" != *$'\n'* && "$value" != *$'\r'* ]] || { echo 'Paths must not contain newlines.' >&2; exit 2; }
done

source "$restart_script_dir/scripts/bootstrap-system.sh"
ai_bot_bootstrap_system

git -C "$restart_script_dir" rev-parse --is-inside-work-tree >/dev/null
[[ -z "$(git -C "$restart_script_dir" status --porcelain --untracked-files=normal)" ]] \
  || { echo 'The current working tree is not clean; refusing to rebase or restart.' >&2; exit 1; }
branch="$(git -C "$restart_script_dir" symbolic-ref --quiet --short HEAD)" \
  || { echo 'Detached HEAD cannot be rebased safely.' >&2; exit 1; }
head_before="$(git -C "$restart_script_dir" rev-parse --verify HEAD)"
if [[ "$local_head" == true ]]; then
  echo "Using clean local branch $branch at $head_before without fetch or rebase."
else
  remote_url="$(git -C "$restart_script_dir" remote get-url origin)"
  [[ -n "$remote_url" ]] || { echo 'The origin remote is missing.' >&2; exit 1; }
  echo 'Fetching the latest origin default branch.'
  git -C "$restart_script_dir" fetch --prune origin
  remote_ref="$(git -C "$restart_script_dir" symbolic-ref --quiet refs/remotes/origin/HEAD)" \
    || { echo 'origin/HEAD is not configured; refusing to guess a deployment branch.' >&2; exit 1; }
  [[ "$remote_ref" == refs/remotes/origin/* && "$remote_ref" != refs/remotes/origin/HEAD ]] \
    || { echo 'origin/HEAD does not resolve to a safe remote-tracking branch.' >&2; exit 1; }
  committer_name="$(git -C "$restart_script_dir" log -1 --format=%an HEAD)"
  committer_email="$(git -C "$restart_script_dir" log -1 --format=%ae HEAD)"
  if ! git -C "$restart_script_dir" -c user.name="$committer_name" -c user.email="$committer_email" rebase "$remote_ref"; then
    git -C "$restart_script_dir" rebase --abort >/dev/null 2>&1 || true
    restored="$(git -C "$restart_script_dir" rev-parse --verify HEAD 2>/dev/null || true)"
    [[ "$restored" == "$head_before" ]] \
      || echo "Rebase abort did not restore $branch to its original commit; inspect the worktree before retrying." >&2
    echo "Rebase onto $remote_ref failed or conflicted; the service was not restarted." >&2
    exit 1
  fi
fi
[[ -z "$(git -C "$restart_script_dir" status --porcelain --untracked-files=normal)" ]] \
  || { echo 'The rebased working tree is not clean; refusing to restart.' >&2; exit 1; }
if [[ "$local_head" != true ]]; then
  git -C "$restart_script_dir" merge-base --is-ancestor "$remote_ref" HEAD \
    || { echo "The rebased branch does not contain $remote_ref; refusing to restart." >&2; exit 1; }
fi
commit="$(git -C "$restart_script_dir" rev-parse --verify HEAD)"
[[ "$commit" =~ ^[a-f0-9]{40,64}$ ]] || { echo 'Unable to resolve a deployment commit.' >&2; exit 1; }
short_commit="${commit:0:7}"

mkdir -p -- "$release_root"
cutover="$(mktemp -d "$release_root/cutover-$short_commit-XXXXXXXX")"
release="$cutover/release"
mkdir -p -- "$release"
cleanup_failed_release=true
rollback_needed=false
cleanup() {
  local status=$?
  if [[ "$rollback_needed" == true ]]; then rollback; fi
  if [[ "$cleanup_failed_release" == true ]]; then rm -rf -- "$cutover"; fi
  cleanup_runner
  trap - EXIT
  exit "$status"
}
trap cleanup EXIT

echo "Preparing immutable release $short_commit from rebased branch $branch."
git -C "$restart_script_dir" archive --format=tar "$commit" | tar -xf - -C "$release"
printf '%s\n' "$commit" > "$release/SOURCE_COMMIT"
env -u FEISHU_AI_BOT_RESTART_SOURCE_ROOT -u FEISHU_AI_BOT_RESTART_RUNNER_COPY \
  npm --prefix "$release" ci --include=dev --registry=https://registry.npmjs.org/
env -u FEISHU_AI_BOT_RESTART_SOURCE_ROOT -u FEISHU_AI_BOT_RESTART_RUNNER_COPY \
  npm --prefix "$release" run verify

cleanup_failed_release=false
if [[ "$prepare_only" == true ]]; then
  printf 'Prepared release: %s\nCommit: %s\nNo service changes were made.\n' "$release" "$commit"
  exit 0
fi

command -v systemctl >/dev/null 2>&1 || { echo 'systemctl is required for an atomic restart.' >&2; exit 1; }
unit="feishu-ai-bot-$slug.service"
systemctl --user show "$unit" --property=LoadState --value 2>/dev/null | grep -qx loaded \
  || { echo "User service is not loaded: $unit" >&2; exit 1; }

node_path="$(readlink -f -- "$(command -v node)")"
[[ "$node_path" == /* && -x "$node_path" ]] || { echo 'Unable to resolve the Node.js executable.' >&2; exit 1; }
runtime="$release/dist/bin/feishu-runtime.js"
cli="$release/dist/bin/feishu-ai-bot.js"
[[ -f "$runtime" && -f "$cli" ]] || { echo 'Verified release is missing compiled runtime files.' >&2; exit 1; }

dropin_dir="$HOME/.config/systemd/user/$unit.d"
dropin="$dropin_dir/90-latest-release.conf"
mkdir -p -- "$dropin_dir"
previous="$cutover/previous.conf"
previous_existed=false
if [[ -f "$dropin" ]]; then
  cp -- "$dropin" "$previous"
  previous_existed=true
fi

systemd_quote() {
  local value="$1"
  value="${value//\\/\\\\}"
  value="${value//\"/\\\"}"
  value="${value//%/%%}"
  printf '"%s"' "$value"
}

rollback() {
  echo "New release $short_commit did not become ready; restoring the previous service definition." >&2
  if [[ "$previous_existed" == true ]]; then
    rollback_file="$(mktemp "$dropin_dir/.90-latest-release.rollback.XXXXXXXX")"
    cp -- "$previous" "$rollback_file"
    chmod 600 "$rollback_file"
    mv -f -- "$rollback_file" "$dropin"
  else
    rm -f -- "$dropin"
  fi
  if systemctl --user daemon-reload \
    && systemctl --user restart "$unit" \
    && systemctl --user is-active --quiet "$unit"; then
    echo 'Previous service definition restored and restarted.' >&2
  else
    echo "Rollback restart failed; inspect: systemctl --user status $unit" >&2
  fi
}

candidate="$(mktemp "$dropin_dir/.90-latest-release.XXXXXXXX")"
{
  printf '[Service]\nExecStart=\nExecStart=%s %s bots start %s --foreground\n' \
    "$(systemd_quote "$node_path")" "$(systemd_quote "$runtime")" "$slug"
  printf 'ExecStop=\nExecStop=%s %s bots stop %s\n' \
    "$(systemd_quote "$node_path")" "$(systemd_quote "$runtime")" "$slug"
} > "$candidate"
chmod 600 "$candidate"
rollback_needed=true
mv -f -- "$candidate" "$dropin"

ready=false
if systemctl --user daemon-reload && systemctl --user restart "$unit"; then
  for (( attempt=1; attempt<=timeout_seconds; attempt++ )); do
    if systemctl --user is-active --quiet "$unit" \
      && "$node_path" "$cli" verify --slug "$slug" --json >/dev/null 2>&1; then
      ready=true
      break
    fi
    (( attempt == timeout_seconds )) || sleep 1
  done
fi

if [[ "$ready" != true ]]; then
  exit 1
fi

rollback_needed=false
"$node_path" -e 'process.stdout.write(JSON.stringify({ commit: process.argv[1], release: process.argv[2], unit: process.argv[3], status: "running" }) + "\n")' \
  "$commit" "$release" "$unit" > "$cutover/status.json"
printf 'Restarted %s with commit %s.\nRelease: %s\n' "$unit" "$commit" "$release"
