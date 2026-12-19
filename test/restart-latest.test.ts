import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function command(command: string, args: string[], cwd: string, env = process.env) {
  const result = spawnSync(command, args, { cwd, env, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  return result;
}

function fixture(t: TestContext, { conflict = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-latest-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const checkout = path.join(root, 'checkout');
  const origin = path.join(root, 'origin.git');
  const fakeBin = path.join(root, 'bin');
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(checkout, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(checkout, 'dist/bin'), { recursive: true });
  fs.mkdirSync(fakeBin, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.copyFileSync(path.join(projectRoot, 'restart-latest.sh'), path.join(checkout, 'restart-latest.sh'));
  const bootstrap = path.join(checkout, 'scripts/bootstrap-system.sh');
  // Run the same release, rebase and rollback assertions on macOS without invoking the Linux installer.
  if (process.platform === 'linux') fs.copyFileSync(path.join(projectRoot, 'scripts/bootstrap-system.sh'), bootstrap);
  else fs.writeFileSync(bootstrap, 'ai_bot_bootstrap_system() { command -v node && command -v git && command -v npm; }\n');
  fs.chmodSync(path.join(checkout, 'restart-latest.sh'), 0o755);
  fs.writeFileSync(path.join(checkout, 'package.json'), '{"name":"restart-fixture","version":"1.0.0"}\n');
  fs.writeFileSync(path.join(checkout, 'package-lock.json'), '{"name":"restart-fixture","version":"1.0.0","lockfileVersion":3,"packages":{"":{"name":"restart-fixture","version":"1.0.0"}}}\n');
  fs.writeFileSync(path.join(checkout, 'conflict.txt'), 'base\n');
  fs.writeFileSync(path.join(checkout, 'dist/bin/feishu-runtime.js'), '#!/usr/bin/env node\n');
  fs.writeFileSync(path.join(checkout, 'dist/bin/feishu-ai-bot.js'), `#!/usr/bin/env node
if (process.argv[2] === 'verify' && process.env.FAIL_VERIFY === '1') process.exit(1);
process.stdout.write('{"ok":true,"status":"running"}\\n');
`);
  fs.writeFileSync(path.join(fakeBin, 'npm'), `#!/usr/bin/env bash
if [[ "\${1:-}" != --version ]] &&
   [[ -n "\${FEISHU_AI_BOT_RESTART_SOURCE_ROOT:-}" || -n "\${FEISHU_AI_BOT_RESTART_RUNNER_COPY:-}" ]]; then
  echo 'restart runner environment leaked into npm' >&2
  exit 97
fi
if [[ "\${1:-}" == --version ]]; then echo 10.9.4; fi
exit 0
`, { mode: 0o755 });
  fs.writeFileSync(path.join(fakeBin, 'systemctl'), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$SYSTEMCTL_LOG"
if [[ " $* " == *' show '* ]]; then echo loaded; fi
exit 0
`, { mode: 0o755 });
  command('git', ['init', '--bare', '--initial-branch=main', origin], root);
  command('git', ['init', '--initial-branch=main'], checkout);
  command('git', ['add', '-f', '.'], checkout);
  command('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'fixture'], checkout);
  command('git', ['remote', 'add', 'origin', origin], checkout);
  command('git', ['push', '-u', 'origin', 'main'], checkout);
  command('git', ['remote', 'set-head', 'origin', '-a'], checkout);
  const upstream = path.join(root, 'upstream');
  command('git', ['clone', origin, upstream], root);
  if (conflict) fs.writeFileSync(path.join(checkout, 'conflict.txt'), 'local\n');
  else fs.writeFileSync(path.join(checkout, 'local-change.txt'), 'local branch content\n');
  command('git', ['add', '.'], checkout);
  command('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'local change'], checkout);
  if (conflict) fs.writeFileSync(path.join(upstream, 'conflict.txt'), 'remote\n');
  else fs.writeFileSync(path.join(upstream, 'remote-change.txt'), 'remote main content\n');
  command('git', ['add', '.'], upstream);
  command('git', ['-c', 'user.name=Remote', '-c', 'user.email=remote@example.com', 'commit', '-m', 'remote change'], upstream);
  command('git', ['push', 'origin', 'main'], upstream);
  const env = { ...process.env, HOME: home, SYSTEMCTL_LOG: path.join(root, 'systemctl.log'),
    PATH: [fakeBin, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter) };
  return { root, checkout, home, env, releaseRoot: path.join(root, 'releases') };
}

test('prepare-only rebases the clean local branch and builds its resulting HEAD without touching systemd', t => {
  const f = fixture(t);
  const result = command('bash', ['./restart-latest.sh', '--prepare-only', '--release-root', f.releaseRoot], f.checkout, f.env);
  assert.match(result.stdout, /No service changes were made/);
  assert.equal(fs.existsSync(f.env.SYSTEMCTL_LOG), false);
  const cutovers = fs.readdirSync(f.releaseRoot);
  assert.equal(cutovers.length, 1);
  const commit = command('git', ['rev-parse', 'HEAD'], f.checkout).stdout.trim();
  assert.notEqual(commit, command('git', ['rev-parse', 'origin/main'], f.checkout).stdout.trim());
  command('git', ['merge-base', '--is-ancestor', 'origin/main', 'HEAD'], f.checkout);
  assert.equal(fs.readFileSync(path.join(f.releaseRoot, cutovers[0], 'release/SOURCE_COMMIT'), 'utf8').trim(), commit);
  assert.equal(fs.readFileSync(path.join(f.releaseRoot, cutovers[0], 'release/local-change.txt'), 'utf8'), 'local branch content\n');
});

test('local-head mode builds the clean current commit without accessing origin', t => {
  const f = fixture(t);
  command('git', ['remote', 'remove', 'origin'], f.checkout);
  const commit = command('git', ['rev-parse', 'HEAD'], f.checkout).stdout.trim();
  const result = command('bash', ['./restart-latest.sh', '--local-head', '--prepare-only', '--release-root', f.releaseRoot], f.checkout, f.env);
  assert.match(result.stdout, /without fetch or rebase/);
  const cutover = fs.readdirSync(f.releaseRoot)[0];
  assert.equal(fs.readFileSync(path.join(f.releaseRoot, cutover, 'release/SOURCE_COMMIT'), 'utf8').trim(), commit);
  assert.equal(fs.existsSync(f.env.SYSTEMCTL_LOG), false);
});

test('rebase conflicts abort cleanly and never touch systemd', t => {
  const f = fixture(t, { conflict: true });
  const original = command('git', ['rev-parse', 'HEAD'], f.checkout).stdout.trim();
  const result = spawnSync('bash', ['./restart-latest.sh', '--prepare-only', '--release-root', f.releaseRoot], {
    cwd: f.checkout, env: f.env, encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Rebase onto .* failed or conflicted; the service was not restarted/);
  assert.equal(command('git', ['rev-parse', 'HEAD'], f.checkout).stdout.trim(), original);
  assert.equal(command('git', ['status', '--porcelain'], f.checkout).stdout, '');
  assert.equal(fs.existsSync(f.env.SYSTEMCTL_LOG), false);
  assert.equal(fs.existsSync(f.releaseRoot), false);
});

test('successful restart installs a high-priority immutable release drop-in', t => {
  const f = fixture(t);
  const result = command('bash', ['./restart-latest.sh', '--release-root', f.releaseRoot, '--timeout', '1'], f.checkout, f.env);
  assert.match(result.stdout, /Restarted feishu-ai-bot-codex-devbox\.service/);
  const dropin = path.join(f.home, '.config/systemd/user/feishu-ai-bot-codex-devbox.service.d/90-latest-release.conf');
  const content = fs.readFileSync(dropin, 'utf8');
  assert.match(content, /ExecStart=.*\/release\/dist\/bin\/feishu-runtime\.js/);
  assert.match(content, /ExecStop=.*\/release\/dist\/bin\/feishu-runtime\.js/);
  assert.match(fs.readFileSync(f.env.SYSTEMCTL_LOG, 'utf8'), /daemon-reload[\s\S]*restart feishu-ai-bot-codex-devbox\.service/);
  const cutover = fs.readdirSync(f.releaseRoot)[0];
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.releaseRoot, cutover, 'status.json'), 'utf8')).status, 'running');
});

test('failed ready check restores and restarts the previous service definition', t => {
  const f = fixture(t);
  const dropin = path.join(f.home, '.config/systemd/user/feishu-ai-bot-codex-devbox.service.d/90-latest-release.conf');
  fs.mkdirSync(path.dirname(dropin), { recursive: true });
  const previous = '[Service]\nExecStart=\nExecStart="/old/node" "/old/runtime.js" bots start codex-devbox --foreground\n';
  fs.writeFileSync(dropin, previous);
  const result = spawnSync('bash', ['./restart-latest.sh', '--release-root', f.releaseRoot, '--timeout', '1'], {
    cwd: f.checkout, env: { ...f.env, FAIL_VERIFY: '1' }, encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /restoring the previous service definition/);
  assert.equal(fs.readFileSync(dropin, 'utf8'), previous);
  const calls = fs.readFileSync(f.env.SYSTEMCTL_LOG, 'utf8').match(/restart feishu-ai-bot-codex-devbox\.service/g) || [];
  assert.equal(calls.length, 2);
});
