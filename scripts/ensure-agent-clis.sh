#!/usr/bin/env bash
set -euo pipefail

LARK_CLI_VERSION="${LARK_CLI_VERSION:-1.0.101}"
BYTEDCLI_VERSION="${BYTEDCLI_VERSION:-0.220.0}"
PUBLIC_NPM_REGISTRY="${PUBLIC_NPM_REGISTRY:-https://registry.npmjs.org/}"
BYTEDCLI_NPM_REGISTRY="${BYTEDCLI_NPM_REGISTRY:-https://bnpm.byted.org}"

agent_cli_available() {
  command -v "$1" >/dev/null 2>&1 && "$1" --version >/dev/null 2>&1
}

install_agent_cli() {
  local command_name="$1" package_name="$2" version="$3" registry="$4" display_name="$5"
  if agent_cli_available "$command_name"; then
    echo "OK  复用本机 ${display_name}: $(command -v "$command_name")"
    return
  fi

  echo "安装缺失的 ${display_name} ${version}。"
  npm install --global --prefix "$HOME/.local" --no-audit --no-fund \
    "--registry=${registry}" "${package_name}@${version}"
  hash -r
  agent_cli_available "$command_name" || {
    echo "${display_name} 安装校验失败：未找到可执行命令 ${command_name}。" >&2
    return 1
  }
  echo "OK  ${display_name} 已安装: $(command -v "$command_name")"
}

mkdir -p "$HOME/.local/bin"
export PATH="$HOME/.local/bin:$PATH"
export NPM_CONFIG_PREFIX="${NPM_CONFIG_PREFIX:-$HOME/.local}"

install_agent_cli lark-cli @larksuite/cli "$LARK_CLI_VERSION" "$PUBLIC_NPM_REGISTRY" 'Lark CLI'

if [[ "${FEISHU_AI_BOT_SKIP_BYTEDCLI:-0}" == 1 ]]; then
  echo 'SKIP  已通过 FEISHU_AI_BOT_SKIP_BYTEDCLI=1 跳过 bytedcli 安装。'
else
  install_agent_cli bytedcli @bytedance-dev/bytedcli "$BYTEDCLI_VERSION" "$BYTEDCLI_NPM_REGISTRY" 'bytedcli'
fi
