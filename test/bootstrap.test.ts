import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { PROJECT_ROOT } from '../src/paths.js';

test('sufficient Linux tools skip every installer and retain the existing Node executable', { skip: process.platform !== 'linux' }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bootstrap-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const trace = path.join(root, 'unexpected-install');
  for (const name of ['apt-get', 'sudo', 'curl', 'wget']) fs.writeFileSync(path.join(root, name), `#!/bin/sh\nprintf invoked >> '${trace}'\nexit 99\n`, { mode: 0o700 });
  const result = spawnSync('bash', ['-c', 'source "$1"; original=$(command -v node); ai_bot_bootstrap_system; test "$original" = "$(command -v node)"', 'bootstrap', path.join(PROJECT_ROOT, 'scripts/bootstrap-system.sh')], {
    env: { ...process.env, PATH: root + path.delimiter + process.env.PATH }, encoding: 'utf8', timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr); assert.equal(fs.existsSync(trace), false);
});
test('project dependency checks do not call npm when the lockfile is already satisfied', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dependency-check-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'npm'), '#!/bin/sh\nexit 99\n', { mode: 0o700 });
  const result = spawnSync('bash', [path.join(PROJECT_ROOT, 'scripts/ensure-dependencies.sh'), '--check'], {
    env: { ...process.env, PATH: root + path.delimiter + process.env.PATH }, encoding: 'utf8', timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr); assert.match(result.stdout, /复用现有安装/);
});

test('missing npm is installed independently while an existing Node is reused', { skip: process.platform !== 'linux' }, () => {
  const result = spawnSync('bash', ['-c', 'source "$1"; ready=false; ai_bot_node_ok() { return 0; }; ai_bot_npm_ok() { "$ready"; }; ai_bot_install_node() { exit 99; }; ai_bot_install_npm() { ready=true; echo NPM_INSTALLED; }; ai_bot_bootstrap_system; ai_bot_bootstrap_system', 'bootstrap', path.join(PROJECT_ROOT, 'scripts/bootstrap-system.sh')], { encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr); assert.equal(result.stdout.match(/NPM_INSTALLED/g).length, 1);
});

function cliBootstrapFixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-cli-bootstrap-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const bin = path.join(home, 'bin'), localBin = path.join(home, '.local', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  // Hide host installations until the fixture installs working CLIs in ~/.local/bin.
  for (const name of ['lark-cli', 'bytedcli']) {
    fs.writeFileSync(path.join(bin, name), '#!/bin/sh\nexit 127\n', { mode: 0o700 });
  }
  const trace = path.join(home, 'npm-trace');
  fs.writeFileSync(path.join(bin, 'npm'), `#!/bin/sh
printf '%s\\n' "$*" >> "$TRACE"
case "$*" in
  *'@larksuite/cli@'*) name=lark-cli ;;
  *'@bytedance-dev/bytedcli@'*)
    [ "\${FAIL_BYTEDCLI:-0}" = 1 ] && exit 96
    name=bytedcli
    ;;
  *) exit 97 ;;
esac
mkdir -p "$HOME/.local/bin"
printf '#!/bin/sh\\necho test-version\\n' > "$HOME/.local/bin/$name"
chmod +x "$HOME/.local/bin/$name"
`, { mode: 0o700 });
  const run = (extraEnv = {}) => spawnSync('bash', [path.join(PROJECT_ROOT, 'scripts/ensure-agent-clis.sh')], {
    env: { HOME: home, PATH: bin + path.delimiter + process.env.PATH, TRACE: trace, ...extraEnv }, encoding: 'utf8', timeout: 10000,
  });
  return { home, bin, localBin, trace, run };
}

test('startup installs both agent CLIs into the user prefix with explicit registries', t => {
  const f = cliBootstrapFixture(t);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  const calls = fs.readFileSync(f.trace, 'utf8');
  assert.match(calls, /--registry=https:\/\/registry\.npmjs\.org\/ @larksuite\/cli@1\.0\.101/);
  assert.match(calls, /--registry=https:\/\/bnpm\.byted\.org @bytedance-dev\/bytedcli@0\.220\.0/);
  assert.equal(fs.existsSync(path.join(f.localBin, 'lark-cli')), true);
  assert.equal(fs.existsSync(path.join(f.localBin, 'bytedcli')), true);
});

test('startup reuses working agent CLIs without invoking npm', t => {
  const f = cliBootstrapFixture(t);
  fs.mkdirSync(f.localBin, { recursive: true });
  for (const name of ['lark-cli', 'bytedcli']) fs.writeFileSync(path.join(f.localBin, name), '#!/bin/sh\necho existing\n', { mode: 0o700 });
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(f.trace), false);
  assert.match(result.stdout, /复用本机 Lark CLI/);
  assert.match(result.stdout, /复用本机 bytedcli/);
});

test('bytedcli download can only be skipped explicitly', t => {
  const f = cliBootstrapFixture(t);
  const result = f.run({ FEISHU_AI_BOT_SKIP_BYTEDCLI: '1' });
  assert.equal(result.status, 0, result.stderr);
  const calls = fs.readFileSync(f.trace, 'utf8');
  assert.match(calls, /@larksuite\/cli@1\.0\.101/);
  assert.doesNotMatch(calls, /bytedcli/);
  assert.match(result.stdout, /FEISHU_AI_BOT_SKIP_BYTEDCLI=1/);
});

test('a required bytedcli download failure stops startup instead of hiding the missing capability', t => {
  const f = cliBootstrapFixture(t);
  const result = f.run({ FAIL_BYTEDCLI: '1' });
  assert.equal(result.status, 96);
  assert.equal(fs.existsSync(path.join(f.localBin, 'lark-cli')), true);
  assert.equal(fs.existsSync(path.join(f.localBin, 'bytedcli')), false);
});
