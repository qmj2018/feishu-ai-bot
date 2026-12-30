import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { BusyTasks } from '../src/busy-tasks.js';
import { TaskScheduler, MAX_CONCURRENT_TASKS } from "../src/task-scheduler.js";
import { Bridge, ApprovalBroker } from '../src/bridge.js';

const flush = () => new Promise<void>(resolve => setImmediate(resolve));
function deferred() { let resolve; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve: () => resolve() }; }
const message = { owner: 'owner', chat: 'chat', thread: '', id: 'm2', text: 'new task' };
function callback(token, choice = 'parallel', id = 'card1', extra = {}) {
  return { operator: { open_id: 'owner' }, context: { open_chat_id: 'chat', open_message_id: id },
    action: { value: { action: 'task.choose', token }, option: choice }, ...extra };
}
test('busy choices bind the owner, chat, card, expiry, and original thread for text fallback', () => {
  const choices = new BusyTasks();
  const { token, entry } = choices.create(message, 'session', 'scope', true);
  entry.messageId = 'card1';
  assert.equal(choices.fromCard(callback(token), []), null);
  assert.equal(choices.fromCard(callback(token, 'parallel', 'card1', { operator: { open_id: 'other' } }), ['owner', 'other']), null);
  assert.equal(choices.fromCard(callback(token, 'parallel', 'copied'), ['owner']), null);
  assert.equal(choices.fromCard(callback(token, 'invalid'), ['owner']), null);
  assert.equal(choices.fromCard(callback(token), ['owner']).entry.message.text, 'new task');
  assert.equal(choices.fromText({ ...message, text: `/task ${token} queue` }, 'different-thread'), null);
  assert.equal(choices.fromText({ ...message, owner: 'other', text: `/task ${token} queue` }, 'scope'), null);
  assert.equal(choices.fromText({ ...message, text: `/task ${token} queue` }, 'scope').choice, 'queue');
  entry.expires = Date.now() - 1;
  assert.equal(choices.fromCard(callback(token), ['owner']), null);
  assert.equal(choices.fromText({ ...message, text: `/task ${token} queue` }, 'scope'), null);
});

function fixture(t, directory = true, cardFailure = false, group = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-busy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project'); fs.mkdirSync(project);
  if (!directory) for (const args of [['init', '-q', project], ['-C', project, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'init']]) assert.equal(spawnSync('git', args).status, 0);
  const calls = [], cards = [], replies = [], gates = new Map();
  let session = 0, messageId = 0;
  const options = { botId: 'bot', root: path.join(root, 'runtime'), config: { feishu: { allowedUsers: ['owner', 'other'] },
    project: { path: project, workspaceMode: directory ? 'project-directory' as const : 'per-session-worktree' as const } },
    send: async (id, text) => { replies.push({ id, text }); },
    sendCard: async (id, card) => { if (cardFailure) throw new Error('card unavailable'); cards.push({ id, card }); return `card${cards.length}`; },
    agentFactory: async options => {
      const sessionId = options.sessionId || `session-${++session}`;
      let gate;
      calls.push({ ...options, assignedId: sessionId });
      return { sessionId, close() { gate?.resolve(); }, async cancel() { gate?.resolve(); }, async setModel() {},
        async prompt(prompt) {
          // Task gates are keyed by the original message, independently of agent instructions.
          const text = prompt.split('\n\n本轮用户请求：\n').at(-1);
          gate = deferred(); gates.set(text, gate); await gate.promise;
          options.onText(`done ${text}`); return { stopReason: 'end_turn' };
        } };
    },
  };
  let bridge = new Bridge(options);
  t.after(async () => { bridge.close(); await flush(); });
  const send = async (text, owner = 'owner', thread = '') => {
    bridge.handle({ sender: { sender_type: 'user', sender_id: { open_id: owner } },
      message: { message_id: `m${++messageId}`, chat_id: 'chat', chat_type: group ? 'group' : 'p2p', thread_id: thread,
        mentions: group ? [{ key: '@bot', id: { open_id: 'bot' } }] : [], message_type: 'text', content: JSON.stringify({ text }) } });
    await flush();
  };
  const selection = () => { const index = cards.length; return { token: cards.at(-1).card.elements[1].actions[0].value.token, id: `card${index}` }; };
  const choose = async choice => { const { token, id } = selection(); const result = bridge.handleCard(callback(token, choice, id)); await flush(); return result; };
  const finish = async text => { gates.get(text)?.resolve(); await flush(); };
  return { get bridge() { return bridge; }, send, choose, selection, finish, calls, cards, replies, options,
    restart() { bridge = new Bridge(options); return bridge; } };
}

test('a busy message waits for a choice; queue runs only after the original task and repeated clicks cannot replay it', async t => {
  const f = fixture(t);
  await f.send('original');
  await f.send('new task');
  assert.equal(f.calls.length, 1);
  assert.equal(f.cards.length, 1);
  assert.match(f.cards[0].card.header.title.content, /正在执行/);
  assert.equal(f.bridge.queues.values().next().value.size, 1);
  const { token, id } = f.selection();
  assert.equal((await f.choose('queue')).toast.type, 'info');
  assert.equal(f.calls.length, 1);
  assert.equal(f.bridge.handleCard(callback(token, 'parallel', id)).toast.type, 'error');
  await f.finish('original');
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].sessionId, f.calls[0].assignedId);
  await f.finish('new task');
  assert.equal(f.bridge.queues.size, 0);
});

for (const directory of [true, false]) test(`parallel choice creates independent context, retains the original and restores the selected ${directory ? 'directory' : 'worktree'} session`, async t => {
  const f = fixture(t, directory);
  await f.send('original');
  const originalKey = Object.keys(f.bridge.state.sessions)[0];
  f.bridge.state.sessions[originalKey].codexMode = 'agent-full-access';
  f.bridge.state.sessions[originalKey].models = { codex: 'chosen-model' };
  await f.send('parallel');
  assert.equal((await f.choose('parallel')).toast.type, 'info');
  assert.equal(f.bridge.active.size, 2);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].sessionId, undefined);
  assert.notEqual(f.calls[1].assignedId, f.calls[0].assignedId);
  assert.equal(f.calls[1].codexMode, 'agent-full-access');
  assert.equal(f.calls[1].model, 'chosen-model');
  assert.equal(f.calls[1].cwd === f.calls[0].cwd, directory);
  const newKey = Object.values(f.bridge.state.routes)[0];
  assert.notEqual(newKey, originalKey);
  await f.send('/sessions');
  assert.match(f.replies.at(-1).text, new RegExp(originalKey.slice(0, 8)));
  assert.match(f.replies.at(-1).text, new RegExp(newKey.slice(0, 8)));
  await f.finish('original'); await f.finish('parallel');
  f.restart();
  await f.send('continue new');
  assert.equal(f.calls.at(-1).sessionId, f.calls[1].assignedId);
  await f.finish('continue new');
  await f.send(`/session ${originalKey.slice(0, 8)}`, 'other');
  assert.match(f.replies.at(-1).text, /找不到/);
  await f.send(`/session ${originalKey.slice(0, 8)}`);
  await f.send('continue original');
  assert.equal(f.calls.at(-1).sessionId, f.calls[0].assignedId);
  await f.finish('continue original');
});

test('discard, foreign callbacks, and expired choices cannot execute a held task', async t => {
  const f = fixture(t);
  await f.send('original'); await f.send('discard me');
  const { token, id } = f.selection();
  assert.equal(f.bridge.handleCard(callback(token, 'parallel', id, { operator: { open_id: 'other' } })).toast.type, 'error');
  assert.equal((await f.choose('discard')).toast.type, 'info');
  assert.equal(f.calls.length, 1);
  await f.send('expire me');
  f.bridge.busyTasks.entries.get(f.selection().token).expires = Date.now() - 1;
  assert.equal((await f.choose('parallel')).toast.type, 'error');
  assert.equal(f.calls.length, 1);
  await f.finish('original');
});

test('card failure offers text choices, only the original owner and group thread can select', async t => {
  const f = fixture(t, true, true, true);
  await f.send('original'); await f.send('parallel');
  assert.match(f.replies.at(-1).text, /当前会话有任务正在执行/);
  const token = [...f.bridge.busyTasks.entries.keys()][0];
  await f.send(`/task ${token} parallel`, 'other');
  await f.send(`/task ${token} parallel`, 'owner', 'other-thread');
  assert.equal(f.calls.length, 1);
  await f.send(`/task ${token} parallel`);
  assert.equal(f.calls.length, 2);
  await f.finish('original'); await f.finish('parallel');
});

test('parallel capacity is checked before consuming a choice, and cancel affects only the selected session', async t => {
  const f = fixture(t);
  await f.send('original');
  for (let i = 1; i <= 9; i++) { await f.send(`parallel ${i}`); await f.choose('parallel'); }
  assert.equal(f.bridge.active.size, 10);
  await f.send('eleventh');
  const pending = f.selection();
  assert.equal((await f.choose('parallel')).toast.type, 'error');
  assert.ok(f.bridge.busyTasks.entries.has(pending.token));
  await f.send('/cancel');
  assert.equal(f.bridge.active.size, 9);
  assert.ok(f.bridge.queues.has(Object.keys(f.bridge.state.sessions)[0]));
  assert.equal((await f.choose('parallel')).toast.type, 'info');
  assert.equal(f.bridge.active.size, 10);
  await f.finish('original');
  for (let i = 1; i <= 8; i++) await f.finish(`parallel ${i}`);
  await f.finish('eleventh');
  assert.equal(f.bridge.queues.size, 0);
});

test('approval cancellation is scoped to one parallel session', async () => {
  const broker = new ApprovalBroker();
  const options = [{ kind: 'allow_once', optionId: 'allow' }];
  const first = broker.request({ owner: 'owner', chat: 'chat', sessionKey: 'first', options, send: async () => {} });
  const second = broker.request({ owner: 'owner', chat: 'chat', sessionKey: 'second', options, send: async () => {} });
  broker.cancel('owner', 'chat', 'first');
  assert.equal((await first).outcome.outcome, 'cancelled');
  assert.equal(broker.pending.size, 1);
  const token = [...broker.pending.keys()][0];
  broker.answer(`/approve ${token}`, 'owner', 'chat');
  assert.equal((await second).outcome.outcome, 'selected');
});

test('directory writers serialize, can cancel before start and recheck access at admission', async t => {
  const f = fixture(t);
  Object.assign(f.options.config, { agents: { codexMode: 'agent-full-access' } });
  f.restart();
  await f.send('writer');
  await f.send('second', 'other');
  assert.equal(f.calls.length, 1);
  assert.match(f.replies.at(-1).text, /自动排队/);
  await f.send('/cancel', 'other');
  await f.send('retry', 'other');
  assert.equal(f.calls.length, 1);
  await f.finish('writer');
  assert.equal(f.calls.length, 2);
  assert.ok(f.calls[1].cwd === f.calls[0].cwd);
  await f.send('denied');
  f.options.config.feishu.allowedUsers = ['other'];
  await f.finish('retry');
  assert.equal(f.calls.length, 2);
  assert.equal(f.bridge.queues.size, 0);
});

test('named projects use independent routes and serialize overlapping root writes', async t => {
  const f = fixture(t);
  Object.assign(f.options.config, { agents: { codexMode: 'agent-full-access' } });
  f.restart();
  const root = fs.realpathSync(f.options.config.project.path);
  await f.send('/project ../outside');
  assert.match(f.replies.at(-1).text, /用法/);
  fs.symlinkSync(f.options.root, path.join(root, 'link'));
  await f.send('/project link');
  assert.match(f.replies.at(-1).text, /切换失败/);
  await f.send('/project 小说');
  await f.send('chapter');
  await f.send('/project Poster');
  await f.send('poster');
  assert.deepEqual(f.calls.map(c => c.cwd), [path.join(root, '小说'), path.join(root, 'Poster')]);
  await f.send('/project .');
  await f.send('root');
  await f.finish('chapter');
  assert.equal(f.calls.length, 2);
  await f.finish('poster');
  assert.equal(f.calls[2].cwd, root);
  await f.finish('root');
  f.restart();
  await f.send('/project 小说');
  await f.send('continue');
  assert.equal(f.calls[3].sessionId, f.calls[0].assignedId);
  await f.finish('continue');
  await f.send('/new');
  await f.send('reset');
  assert.equal(f.calls[4].cwd, f.calls[0].cwd);
  assert.equal(f.calls[4].sessionId, undefined);
  await f.finish('reset');
});

test('a waiting root writer takes priority and cancelling it releases independent child writers immediately', async t => {
  const f = fixture(t);
  Object.assign(f.options.config, { agents: { codexMode: 'agent-full-access' } });
  f.restart();
  await f.send('/project First');
  await f.send('chapter');
  await f.send('root', 'other');
  await f.send('/project Second');
  await f.send('poster');
  assert.equal(f.calls.length, 1);
  await f.send('/cancel', 'other');
  assert.equal(f.calls.length, 2);
  assert.equal(path.basename(f.calls[1].cwd), 'Second');
  await f.finish('chapter');
  await f.finish('poster');
  assert.equal(f.bridge.queues.size, 0);
});

test('Codex read turns overlap a writer, cannot escalate and leave normal write permissions intact', async t => {
  const f = fixture(t);
  Object.assign(f.options.config, { agents: { codexMode: 'agent-full-access' } });
  f.restart();
  await f.send('修改代码');
  for (const task of ['帮我 review maas-fe 的 MR', '调研接口现状', '设计系统架构', '这是为什么？']) {
    await f.send(task, 'other');
    const call = f.calls.at(-1);
    assert.equal(call.codexMode, 'read-only', task);
    assert.deepEqual(await call.requestPermission({ options: [{ kind: 'allow_once', optionId: 'go' }] }),
      { outcome: { outcome: 'cancelled' } });
    await f.finish(task);
  }
  await f.send('审查并修复问题', 'other');
  assert.equal(f.calls.length, 5);
  assert.match(f.replies.at(-1).text, /工作目录重叠.*会话 [a-f0-9]{8}.*第 1 位/);
  assert.doesNotMatch(f.replies.at(-1).text, /修改代码|project|runtime/);
  await f.finish('修改代码');
  assert.equal(f.calls[5].codexMode, 'agent-full-access');
  assert.equal(f.calls[5].sessionId, f.calls[1].assignedId);
  await f.finish('审查并修复问题');
});

test('one-turn overrides never raise session permissions', async t => {
  const f = fixture(t);
  await f.send('/permissions read-only');
  await f.send('/write 修改代码');
  assert.equal(f.calls[0].codexMode, 'read-only');
  await f.finish('修改代码');
  await f.send('/permissions full-access');
  await f.send('/readonly 继续');
  assert.equal(f.calls[1].codexMode, 'read-only');
  await f.finish('继续');
  await f.send('/write 设计系统架构');
  assert.equal(f.calls[2].codexMode, 'agent-full-access');
  await f.finish('设计系统架构');
});

test('project plus task uses the selected real directory, blocks conflicts and rejects invalid paths', async t => {
  const f = fixture(t);
  Object.assign(f.options.config, { agents: { codexMode: 'agent-full-access' } });
  f.restart();
  const root = fs.realpathSync(f.options.config.project.path);
  for (const name of ['maas-fe', 'arkbff']) fs.mkdirSync(path.join(root, name));
  fs.symlinkSync(f.options.root, path.join(root, 'link'));
  for (const name of ['link', 'missing', '../escape']) await f.send('/project ' + name + ' 修改代码');
  assert.equal(f.calls.length, 0);
  assert.ok(!fs.existsSync(path.join(root, 'missing')));
  await f.send('/project maas-fe 修改前端');
  await f.send('/project arkbff 修改后端');
  assert.deepEqual(f.calls.map(c => c.cwd), [path.join(root, 'maas-fe'), path.join(root, 'arkbff')]);
  await f.send('/project arkbff 更新接口', 'other');
  assert.equal(f.calls.length, 2);
  await f.finish('修改后端');
  assert.equal(f.calls[2].cwd, path.join(root, 'arkbff'));
  await f.finish('更新接口');
  await f.finish('修改前端');
});

test('slot exhaustion reports queue positions without a directory blocker', async () => {
  const pool = new TaskScheduler();
  const gate = deferred();
  const waits: unknown[] = [];
  const slots = Array.from({ length: MAX_CONCURRENT_TASKS }, () => pool.run({}, () => gate.promise));
  const queue = [1, 2].map(() => pool.run({ onWait: w => waits.push([w.position, w.blocker]) }, async () => {}));
  assert.deepEqual(waits, [[1, undefined], [2, undefined]]);
  gate.resolve();
  await Promise.all([...slots, ...queue]);
});

test('session names survive restarts and renames while busy, and reset on /new', async t => {
  const f = fixture(t);
  await f.send('帮我分析接口性能');
  await f.send('/sessions');
  assert.match(f.replies.at(-1).text, /当前 [a-f0-9]{8}.*分析接口性能/);
  await f.send('/rename 首页性能');
  await f.finish('帮我分析接口性能');
  f.restart();
  await f.send('/rename ' + '长'.repeat(33));
  assert.match(f.replies.at(-1).text, /用法/);
  await f.send('继续');
  await f.finish('继续');
  await f.send('/sessions');
  assert.match(f.replies.at(-1).text, /首页性能/);
  await f.send('/new');
  await f.send('查看 API key 配置');
  await f.send('/sessions');
  assert.match(f.replies.at(-1).text, /未命名/);
  await f.finish('查看 API key 配置');
});
