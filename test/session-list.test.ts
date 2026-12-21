import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Bridge } from '../src/bridge.js';
import { saveJson } from '../src/storage.js';
import { PROJECT_ROOT } from '../src/paths.js';

function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-sessions-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
const scope = 'a'.repeat(64), other = 'b'.repeat(64), parallel = 'c'.repeat(64);
const state = {
  sessions: {
    [scope]: { cwd: '/private-dir', name: 'private-name', sessionId: 'private-old' },
    [other]: { cwd: '/private-dir', provider: 'claude', engineSessions: { claude: 'private-id' } },
    [parallel]: { cwd: '/private-dir', scopeKey: scope },
  },
  routes: { [scope]: parallel }, seen: { 'private-message': 2 },
};
function fixture(t) {
  const root = temporary(t);
  saveJson(path.join(root, 'sessions.json'), state);
  const replies: string[] = [];
  const config = { feishu: { allowedUsers: ['ou_owner', 'ou_other'] }, agents: { escalationUserId: 'ou_owner' } };
  const bridge = new Bridge({ root, config, loadConfig: () => config, botId: 'bot',
    send: async (_, text) => replies.push(text) });
  let counter = 0;
  const ask = (text, owner = 'ou_owner', group = false) => {
    const n = replies.length;
    bridge.handle({ sender: { sender_type: 'user', sender_id: { open_id: owner } },
      message: { chat_id: 'oc_test', message_id: 'm' + ++counter, chat_type: group ? 'group' : 'p2p',
        message_type: 'text', content: JSON.stringify({ text }), mentions: group ? [{ key: '@bot', id: { open_id: 'bot' } }] : [] } });
    return replies[n];
  };
  return { bridge, ask, config };
}

test('owner can inspect all work sessions without prompting, routing or crossing scopes', t => {
  const { bridge, ask } = fixture(t);
  bridge.queues.set(other, { chain: Promise.resolve(), size: 1 });
  bridge.queues.set('d'.repeat(64), { chain: Promise.resolve(), size: 1 });
  const reply = ask('/sessions all');
  assert.match(reply, /共 4 个会话.*排队中 2 个/);
  assert.match(reply, /bbbbbbbb.*claude.*执行中/);
  assert.match(reply, /cccccccc.*aaaaaaaa.*已选中.*空闲/);
  assert.doesNotMatch(reply, /private|ou_owner|oc_test|aaaaaaaaaa/);
  assert.match(ask('/sessions'), /尚未建立/);
  assert.match(ask('/session bbbbbbbb'), /找不到/);
  assert.deepEqual(bridge.state.sessions, state.sessions);
  assert.deepEqual(bridge.state.routes, state.routes);
  assert.equal(bridge.queues.size, 2);
});
test('global list is private, owner-only and revoked with live config', t => {
  const { ask, config } = fixture(t);
  for (const text of [ask('/sessions all', 'ou_other'), ask('/sessions all', 'ou_owner', true)]) {
    assert.match(text, /仅限/);
    assert.doesNotMatch(text, /aaaaaaaa|共 3/);
  }
  assert.equal(ask('/sessions all', 'ou_stranger'), undefined);
  delete config.agents.escalationUserId;
  assert.match(ask('/sessions all'), /仅限/);
  config.agents.escalationUserId = 'ou_owner';
  config.feishu.allowedUsers = ['ou_other'];
  assert.equal(ask('/sessions all'), undefined);
});
test('global list handles empty, invalid and multi-page requests', t => {
  const { bridge, ask } = fixture(t);
  bridge.state.sessions = {};
  assert.match(ask('/sessions all'), /尚无会话/);
  for (let i = 0; i < 21; i++) bridge.state.sessions[i.toString(16).padStart(8, '0')] = { cwd: '/tmp' };
  const first = ask('/sessions all');
  assert.match(first, /下一页 \/sessions all 2/);
  assert.doesNotMatch(first, /00000014/);
  assert.match(ask('/sessions all 2'), /00000014/);
  assert.match(ask('/sessions all 3'), /共 2 页/);
  for (const arg of ['0', '-1', 'a', '1 2', '9999999999999999999999']) assert.match(ask('/sessions all ' + arg), /用法/);
});
test('CLI reads only the selected bot snapshot and omits credentials, identifiers and live status', t => {
  const home = temporary(t), runtimeId = '123e4567-e89b-42d3-a456-426614174000';
  const root = path.join(home, '.feishu-runtime/bots', runtimeId);
  saveJson(path.join(root, 'runtime.json'), { slug: 'test', runtimeId });
  saveJson(path.join(root, 'feishu-runtime.json'), { feishu: { appId: 'cli_test', appSecret: 'private-secret', allowedUsers: ['ou_owner'] } });
  const file = path.join(root, 'sessions.json');
  const cli = (...args) => spawnSync(process.execPath, [path.join(PROJECT_ROOT, 'dist/bin/feishu-ai-bot.js'),
    'sessions', 'list', '--slug', 'test', ...args], { encoding: 'utf8', env: { ...process.env, HOME: home }, timeout: 10000 });
  assert.match(cli().stdout, /尚无会话/);
  saveJson(file, state);
  const result = cli('--json');
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /private|busy|ou_owner|aaaaaaaaaa/);
  const snapshot = JSON.parse(result.stdout);
  assert.equal(snapshot.total, 3);
  assert.deepEqual(snapshot.sessions.map(s => s.selected), [false, true, true]);
  assert.match(cli().stdout, /本地快照/);
  assert.equal(cli('--invalid').status, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), state);
  fs.writeFileSync(file, 'private-broken');
  const bad = cli();
  assert.equal(bad.status, 1);
  assert.doesNotMatch(bad.stderr, /private-broken/);
});
