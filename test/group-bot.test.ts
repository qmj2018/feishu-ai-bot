import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Bridge } from '../src/bridge.js';

const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'group-bot-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = { feishu: { appId: 'cli_self', allowedUsers: ['ou_owner'] }, group: { guestRepos: [root] } };
  const sent: [string, string][] = [], questions: string[] = [];
  let ownerAgents = 0, id = 0;
  const make = (extra = {}) => new Bridge({ root, config, botId: 'ou_self', loadConfig: () => config,
    isInternalGroup: async () => true, send: async (message, text) => { sent.push([message, text]); },
    guestAnswer: async question => { questions.push(question); return '只读结果'; },
    agentFactory: async () => { ownerAgents++; throw new Error('owner agent must not run'); }, ...extra });
  const owner = (command: string, peers: { id: string; name: string }[] = []) => ({
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
    message: { message_id: 'owner-' + ++id, chat_id: 'oc_group', chat_type: 'group', message_type: 'text',
      content: JSON.stringify({ text: ['@self', command, ...peers.map((_, index) => '@peer' + index)].join(' ') }),
      mentions: [{ key: '@self', name: '当前机器人', id: { open_id: 'ou_self' } },
        ...peers.map((peer, index) => ({ key: '@peer' + index, name: peer.name, id: { open_id: peer.id } }))] },
  });
  const bot = (text = '检查当前状态', sender: { open_id?: string; app_id?: string } = { open_id: 'ou_peer' }, extra = {}) => ({
    sender: { sender_type: 'bot', sender_id: sender },
    message: { message_id: 'bot-' + ++id, chat_id: 'oc_group', chat_type: 'group', message_type: 'text',
      content: JSON.stringify({ text: '@self ' + text }),
      mentions: [{ key: '@self', name: '当前机器人', id: { open_id: 'ou_self' } }], ...extra },
  });
  return { root, config, sent, questions, make, owner, bot, ownerAgents: () => ownerAgents };
}

test('only explicitly authorized bots can start isolated read-only questions', async t => {
  const f = fixture(t), bridge = f.make();
  const beforeAuthorization = f.bot();
  bridge.handle(beforeAuthorization); await tick();
  assert.deepEqual(f.questions, []);
  bridge.handle(f.owner('/bot-access on', [{ id: 'ou_peer', name: 'Qi 小蹬' }])); await tick();
  assert.deepEqual(bridge.botPeers.peers('oc_group'), [{ id: 'ou_peer', name: 'Qi 小蹬' }]);
  f.sent.length = 0;
  bridge.handle(beforeAuthorization);
  bridge.handle(f.bot());
  bridge.handle(f.bot('不应执行', { open_id: 'ou_other' }));
  bridge.handle(f.bot('不应执行', { open_id: 'ou_self' }));
  bridge.handle(f.bot('不应执行', { app_id: 'cli_self' }));
  bridge.handle(f.bot('不应执行', { open_id: 'ou_peer' }, { mentions: [] }));
  await tick();
  assert.deepEqual(f.questions, ['检查当前状态']);
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0][1], '只读结果');
  assert.equal(f.ownerAgents(), 0);
  assert.deepEqual(bridge.state.sessions, {});
});

test('bot access requires a real mention, an internal group, and persists until revoked', async t => {
  const f = fixture(t), bridge = f.make();
  bridge.handle(f.owner('/bot-access on')); await tick();
  assert.match(f.sent.at(-1)![1], /真实 @/);
  const external = f.make({ isInternalGroup: async () => false });
  external.handle(f.owner('/bot-access on', [{ id: 'ou_peer', name: 'Qi 小蹬' }])); await tick();
  assert.match(f.sent.at(-1)![1], /内部群/);
  bridge.handle(f.owner('/bot-access on', [{ id: 'ou_peer', name: 'Qi 小蹬' }])); await tick();
  const restored = f.make();
  restored.handle(f.bot('恢复后问题')); await tick();
  assert.ok(f.questions.includes('恢复后问题'));
  restored.handle(f.owner('/bot-access off', [{ id: 'ou_peer', name: 'Qi 小蹬' }])); await tick();
  assert.deepEqual(restored.botPeers.peers('oc_group'), []);
  restored.handle(f.bot('撤销后问题')); await tick();
  assert.ok(!f.questions.includes('撤销后问题'));
});

test('bot collaboration rejects commands and rate limits each peer', async t => {
  const f = fixture(t), bridge = f.make();
  bridge.handle(f.owner('/bot-access on', [{ id: 'ou_peer', name: 'Qi 小蹬' }])); await tick();
  f.sent.length = 0;
  bridge.handle(f.bot('/permissions full-access')); await tick();
  assert.match(f.sent.at(-1)![1], /不执行命令/);
  for (let index = 0; index < 4; index++) { bridge.handle(f.bot('问题 ' + index)); await tick(); }
  assert.deepEqual(f.questions, ['问题 0', '问题 1', '问题 2']);
  assert.match(f.sent.at(-1)![1], /一分钟后/);
  assert.equal(f.ownerAgents(), 0);
});

test('revoking bot access aborts an in-flight answer and suppresses late delivery', async t => {
  const f = fixture(t);
  let finish: (value: string) => void = () => {}, signal: AbortSignal | undefined;
  const bridge = f.make({ guestAnswer: (_question, _repos, currentSignal) => {
    signal = currentSignal; return new Promise<string>(resolve => { finish = resolve; });
  } });
  bridge.handle(f.owner('/bot-access on', [{ id: 'ou_peer', name: 'Qi 小蹬' }])); await tick();
  f.sent.length = 0;
  bridge.handle(f.bot()); await tick();
  bridge.handle(f.owner('/bot-access off')); await tick();
  assert.equal(signal?.aborted, true);
  finish('迟到结果'); await tick();
  assert.ok(!f.sent.some(([, text]) => text === '迟到结果'));
});

test('peer bots require an explicit source and do not send answers after a document changes', async t => {
  const f = fixture(t);
  f.config.group.guestRepos = [];
  const docs = [{ name: 'guide.txt', text: '公开资料' }];
  let finish;
  const bridge = f.make({ guestAnswer: async (_question, repos, _signal, _agents, _history, documents) => {
    assert.deepEqual(repos, []);
    assert.deepEqual(documents, docs);
    return new Promise(resolve => { finish = resolve; });
  } });
  const enable = () => bridge.handle(f.owner('/bot-access on', [{ id: 'ou_peer', name: 'Peer' }]));
  enable(); await tick();
  assert.deepEqual(bridge.botPeers.peers('oc_group'), []);
  assert.match(f.sent.at(-1)[1], /尚未配置公开资料/);
  Object.assign(f.config.group, { guestDocs: docs });
  enable(); await tick();
  f.sent.length = 0;
  bridge.handle(f.bot()); await tick();
  docs[0].text = '更新资料';
  finish('old'); await tick();
  assert.deepEqual(f.sent, []);
});
