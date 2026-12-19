import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Bridge } from '../src/bridge.js';
import { CHAT_HELP, CHAT_HELP_DETAILS } from '../src/chat-help.js';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-help-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const replies = [];
  const bridge = new Bridge({ root, config: { feishu: { allowedUsers: ['owner'] } }, botId: 'bot',
    send: async (id, text) => { replies.push({ id, text }); },
    agentFactory: async () => { throw new Error('Help must not open an agent'); },
  });
  const event = (id, text, owner = 'owner', extra = {}) => ({ sender: { sender_type: 'user', sender_id: { open_id: owner } },
    message: { message_id: id, chat_id: 'chat', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text }), ...extra } });
  return { bridge, replies, event, root };
}

test('help responds immediately even when all task queues are occupied, without creating sessions or busy choices', async t => {
  const { bridge, replies, event } = fixture(t);
  for (let i = 0; i < 10; i++) bridge.queues.set(String(i), { chain: new Promise(() => {}), size: 3 });
  bridge.handle(event('first', '/help'));
  bridge.handle(event('alias', 'help'));
  await Promise.resolve();
  assert.deepEqual(replies.map(r => r.text), [CHAT_HELP, CHAT_HELP]);
  assert.equal(bridge.queues.size, 10);
  assert.equal(bridge.busyTasks.entries.size, 0);
  assert.deepEqual(bridge.state.sessions, {});
  assert.ok(CHAT_HELP.length < 3000);
});

async function cardFixture(t) {
  const f = fixture(t), cards = [];
  f.bridge.config.project = { path: f.root, workspaceMode: 'project-directory' };
  f.bridge.sendCard = async (id, card) => {
    const messageId = `card-${cards.length}`;
    cards.push({ id, card, messageId }); return messageId;
  };
  f.bridge.handle(f.event('help', '/help'));
  await Promise.resolve();
  const actions = item => item.card.elements.flatMap(e => e.actions || []);
  const callback = (item, choice, option?) => ({ operator: { open_id: 'owner' },
    context: { open_chat_id: 'chat', open_message_id: item.messageId },
    action: { value: actions(item).find(a => a.value.choice === choice || (option && a.options))?.value, ...(option ? { option } : {}) },
  });
  return { ...f, cards, actions, callback, key: [...f.bridge.helpCards.entries.values()][0].key };
}
async function drain(bridge) { await Promise.all([...bridge.queues.values()].map(q => q.chain)); }

test('help uses a compact clickable card and opens full help only on request', async t => {
  const f = await cardFixture(t);
  assert.deepEqual(f.actions(f.cards[0]).map(a => a.text.content), ['查看用量', '切换模型', '切换会话', '权限设置', '新建会话', '停止任务', '更多用法']);
  assert.ok(f.cards[0].card.elements.filter(e => e.text).map(e => e.text.content).join('').length < 250);
  for (let i = 0; i < 4; i++) f.bridge.queues.set(String(i), { chain: new Promise(() => {}), size: 3 });
  assert.equal(f.bridge.handleCard(f.callback(f.cards[0], 'details')).toast.type, 'info');
  await Promise.resolve();
  assert.equal(f.cards[1].card.elements[0].text.content, CHAT_HELP_DETAILS);
  f.bridge.handleCard(f.callback(f.cards[1], 'back'));
  await Promise.resolve();
  assert.equal(f.cards[2].card.header.title.content, '帮助与操作');
  assert.deepEqual(f.bridge.state.sessions, {});
});

test('help callbacks reject forged, copied, unauthorized, expired and replayed operations', async t => {
  const f = await cardFixture(t), valid = f.callback(f.cards[0], 'cancel');
  let cancelled = 0;
  f.bridge.active.set(f.key, { cancel: async () => { cancelled++; } } as any);
  for (const invalid of [
    { ...valid, operator: { open_id: 'intruder' } },
    { ...valid, context: { ...valid.context, open_chat_id: 'other' } },
    { ...valid, context: { ...valid.context, open_message_id: 'copied' } },
    { ...valid, action: { value: { ...valid.action.value, choice: '/permissions full-access' } } },
  ]) assert.equal(f.bridge.handleCard(invalid).toast.type, 'error');
  f.bridge.config.feishu.allowedUsers = [];
  assert.equal(f.bridge.handleCard(valid).toast.type, 'error');
  f.bridge.config.feishu.allowedUsers = ['owner'];
  const entry = [...f.bridge.helpCards.entries.values()][0], expiry = entry.expires;
  entry.expires = 0;
  assert.equal(f.bridge.handleCard(valid).toast.type, 'error');
  entry.expires = expiry;
  assert.equal(f.bridge.handleCard(valid).toast.type, 'info');
  assert.equal(f.bridge.handleCard(valid).toast.type, 'error');
  assert.equal(cancelled, 1);
  f.bridge.helpCards.entries.clear();
  assert.equal(f.bridge.handleCard(valid).toast.type, 'error');
});

test('permission dropdown queues its selection and full queues allow retry without consuming it', async t => {
  const f = await cardFixture(t);
  f.bridge.handleCard(f.callback(f.cards[0], 'permissions'));
  await Promise.resolve();
  const choice = f.callback(f.cards[1], undefined, 'full-access');
  let release;
  f.bridge.queues.set(f.key, { chain: new Promise<void>(resolve => { release = resolve; }), size: 3 });
  assert.equal(f.bridge.handleCard(choice).toast.type, 'error');
  f.bridge.queues.get(f.key).size = 1;
  assert.equal(f.bridge.handleCard(choice).toast.type, 'info');
  assert.equal(f.bridge.state.sessions[f.key], undefined);
  release(); await drain(f.bridge);
  assert.equal(f.bridge.state.sessions[f.key].codexMode, 'agent-full-access');
  assert.match(f.replies.at(-1).text, /Full Access/);
  assert.equal(f.bridge.handleCard(choice).toast.type, 'error');
});

test('session dropdown stays within the requester scope and stale help cannot cancel the new session', async t => {
  const f = await cardFixture(t), parallel = '12345678abcdef';
  f.bridge.state.sessions[f.key] = { cwd: f.root };
  f.bridge.state.sessions[parallel] = { cwd: f.root, scopeKey: f.key };
  f.bridge.state.sessions['deadbeef-other-owner-thread'] = { cwd: f.root, scopeKey: 'another-scope' };
  f.bridge.handleCard(f.callback(f.cards[0], 'sessions'));
  await Promise.resolve();
  const select = f.actions(f.cards[1]).find(a => a.options);
  assert.deepEqual(select.options.map(o => o.value), [f.key, parallel]);
  assert.equal(f.bridge.handleCard(f.callback(f.cards[1], undefined, parallel)).toast.type, 'info');
  assert.equal(f.bridge.state.routes[f.key], parallel);
  let cancelled = false;
  f.bridge.active.set(parallel, { cancel: async () => { cancelled = true; } } as any);
  assert.equal(f.bridge.handleCard(f.callback(f.cards[0], 'cancel')).toast.type, 'error');
  assert.equal(cancelled, false);
});

test('usage bypasses busy queues; models and new buttons reuse command execution', async t => {
  const f = await cardFixture(t);
  let reads = 0;
  f.bridge.usageReader = async () => { reads++; throw new Error('offline'); };
  f.bridge.queues.set(f.key, { chain: new Promise(() => {}), size: 3 });
  f.bridge.handleCard(f.callback(f.cards[0], 'usage'));
  await Promise.resolve();
  assert.equal(reads, 1);
  assert.equal(f.bridge.busyTasks.entries.size, 0);
  f.bridge.queues.clear();
  f.bridge.modelDiscovery = async provider => [{ id: `${provider}-one`, name: `${provider} One` }];
  f.bridge.handleCard(f.callback(f.cards[0], 'models'));
  await drain(f.bridge);
  assert.equal(f.cards.length, 3);
  assert.equal(f.actions(f.cards[1])[0].value.action, 'model.select');
  f.bridge.state.sessions[f.key] = { cwd: f.root, codexMode: 'agent-full-access' };
  let release;
  f.bridge.queues.set(f.key, { chain: new Promise<void>(resolve => { release = resolve; }), size: 1 });
  f.bridge.handleCard(f.callback(f.cards[0], 'new'));
  assert.ok(f.bridge.state.sessions[f.key]);
  release(); await drain(f.bridge);
  assert.equal(f.bridge.state.sessions[f.key], undefined);
  assert.match(f.replies.at(-1).text, /新会话已建立/);
});

test('failed card delivery falls back to text and removes unusable callbacks', async t => {
  const f = fixture(t);
  f.bridge.sendCard = async () => { throw new Error('no cards'); };
  f.bridge.handle(f.event('short', '/help'));
  await new Promise(resolve => setImmediate(resolve));
  f.bridge.handle(f.event('long', '/help all'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.replies.map(r => r.text), [CHAT_HELP, CHAT_HELP_DETAILS]);
  assert.equal(f.bridge.helpCards.entries.size, 0);
});

test('help respects whitelist, group mentions and message deduplication', async t => {
  const { bridge, replies, event } = fixture(t);
  bridge.handle(event('unauthorized', '/help', 'intruder'));
  bridge.handle(event('unmentioned', '/help', 'owner', { chat_type: 'group' }));
  const mentioned = event('mentioned', '@bot /help', 'owner', { chat_type: 'group', mentions: [{ key: '@bot', id: { open_id: 'bot' } }] });
  bridge.handle(mentioned); bridge.handle(mentioned);
  await Promise.resolve();
  assert.deepEqual(replies, [{ id: 'mentioned', text: CHAT_HELP }]);
});

test('scenario help renders on cards, in plain text and after card delivery failure', async t => {
  const { bridge, event, replies } = fixture(t);
  const help = { title: '会议助手', intro: '发来会议记录。', details: '可以提取待办。' };
  bridge.config.help = help;
  bridge.handle(event('text', '/help'));
  assert.ok(replies[0].text.startsWith(help.title + '\n' + help.intro));
  assert.match(replies[0].text, /\/permissions/);
  const cards = [];
  bridge.sendCard = async (_id, card) => { cards.push(card); return 'card'; };
  bridge.handle(event('main', '/help'));
  bridge.handle(event('details', '/help all'));
  assert.equal(cards[0].header.title.content, help.title);
  assert.ok(cards[0].elements[0].text.content.includes(help.intro));
  assert.ok(cards[1].elements[0].text.content.startsWith(help.details));
  bridge.sendCard = async () => { throw Error('offline'); };
  bridge.handle(event('fallback', '/help all')); await Promise.resolve();
  assert.equal(replies.at(-1).text, cards[1].elements[0].text.content);
  assert.doesNotMatch(CHAT_HELP_DETAILS, /海报|小说/);
});
