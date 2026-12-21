import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Bridge } from '../src/bridge.js';
import { loadBotProfile } from '../src/bot-profile.js';
import { answerGuest, guestSnippets } from '../src/group-guest.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
const invite = { chat_id: 'oc_a', operator_id: { open_id: 'ou_owner' }, create_time: '100', external: false };
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guest-test-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const config = { feishu: { allowedUsers: ['ou_owner'] }, group: { guestRepos: [root] },
    agents: { codexMode: 'agent-full-access' as const, persona: undefined as string | undefined,
      systemPrompt: undefined as string | undefined } };
  const sent = [], questions = [];
  let calls = 0;
  const make = (extra = {}) => new Bridge({ config, root, botId: 'ou_bot', loadConfig: () => config,
    isInternalGroup: async () => true, send: async (id, text) => { sent.push([id, text]); },
    agentFactory: async () => { calls++; throw Error('owner agent'); },
    guestAnswer: async (text, repos) => { questions.push([text, repos]); return 'answer'; }, ...extra });
  let id = 0;
  const event = (text = 'question', extra = {}, user = 'ou_guest') => ({ sender: {sender_type:'user',sender_id:{open_id:user}},
    message: { message_id: 'm' + ++id, message_type: 'text', chat_id: 'oc_a', chat_type: 'group',
      content: JSON.stringify({text:'@bot ' + text}), mentions: [{key:'@bot',id:{open_id:'ou_bot'}}], ...extra } });
  return { root, config, sent, questions, make, event, calls: () => calls };
}
test('only a trusted invitation grants group mentions, with no private, cross-group or session access', async t => {
  const f = fixture(t), b = f.make();
  b.guests.membership({...invite,operator_id:{open_id:'ou_guest'},create_time:'10'}, true);
  b.handle(f.event());
  b.guests.membership({...invite, external:true,create_time:'20'}, true);
  b.handle(f.event());
  b.guests.membership(invite, true);
  for (const extra of [{mentions:[]},{chat_type:'p2p'},{chat_id:'oc_b'},{mentions:[{key:'@bot',id:{open_id:'ou_other'}}]}]) b.handle(f.event('ignored', extra));
  const m = f.event();
  b.handle(m); b.handle(m); await tick();
  assert.deepEqual(f.questions, [['question',[f.root]]]); assert.equal(f.sent.length,1);
  assert.equal(f.calls(),0); assert.deepEqual(b.state.sessions,{}); assert.deepEqual(f.config.feishu.allowedUsers,['ou_owner']);
  const restored = f.make();
  restored.handle(f.event('new member',{},'ou_new'));await tick();
  assert.equal(f.questions.length,2);
  restored.guests.membership({...invite,create_time:'200'},false);
  restored.guests.membership(invite,true);
  f.make().handle(f.event());await tick();assert.equal(f.questions.length,2);
});
test('guests cannot approve, switch models, change permissions, invoke browser or manage grants', async t => {
  const f=fixture(t), b=f.make(); b.guests.membership(invite,true);
  for(const cmd of ['/permissions full-access','/approve fake','/models','/group-access off','/new','/help','/browser']) b.handle(f.event(cmd));
  await tick();assert.equal(f.sent.length,7);assert.equal(f.questions.length,0);assert.equal(f.calls(),0);
  assert.ok(b.guests.allowed('oc_a'));assert.deepEqual(b.state.sessions,{});
});
test('owner may enable an existing group, disable immediately, and cannot enable external groups', async t => {
  const f=fixture(t), b=f.make();
  b.handle(f.event('/group-access on',{},'ou_owner'));await tick();
  assert.ok(b.guests.allowed('oc_a'));
  b.handle(f.event('/group-access off',{},'ou_owner'));await tick();
  assert.ok(!b.guests.allowed('oc_a'));
  const external=f.make({isInternalGroup:async()=>false});
  external.handle(f.event('/group-access on',{},'ou_owner'));await tick();
  assert.ok(!external.guests.allowed('oc_a'));
});
test('text-only guests default on in verified internal groups; explicit off persists until on', async t => {
  const f = fixture(t);
  delete f.config.group.guestRepos;
  const b = f.make();
  b.handle(f.event('design'));
  b.handle(f.event('private', { chat_type: 'p2p' }));
  b.handle(f.event('ignored', { mentions: [] }));
  b.handle(f.event('/permissions full-access'));
  await tick();
  assert.deepEqual(f.questions, [['design', []]]);
  assert.equal(f.calls(), 0);
  const external = f.make({ isInternalGroup: async () => false });
  external.handle(f.event('external'));
  external.handle(f.event('/group-access', {}, 'ou_owner')); await tick();
  assert.match(f.sent.at(-1)[1], /未开启/);
  b.handle(f.event('/group-access off', {create_time: '200'}, 'ou_owner')); await tick();
  const restored = f.make();
  restored.guests.membership({...invite, create_time: '201'}, false);
  restored.guests.membership({...invite, create_time: '202'}, true);
  restored.handle(f.event('blocked'));
  restored.handle(f.event('other', {chat_id:'oc_b'})); await tick();
  assert.deepEqual(f.questions, [['design', []], ['other', []]]);
  restored.handle(f.event('/group-access on', {create_time:'203'}, 'ou_owner')); await tick();
  assert.match(f.sent.at(-1)[1], /已开启/);
  f.make().handle(f.event('again')); await tick();
  assert.deepEqual(f.questions.at(-1), ['again', []]);
});

test('document-only knowledge supports follow-ups and discards stale history and pending answers', async t => {
  const f = fixture(t);
  delete f.config.group.guestRepos;
  const docs = [{ name: 'guide.md', text: '一楼' }];
  Object.assign(f.config.group, { guestDocs: docs });
  const calls = [];
  let finish, signal;
  const b = f.make({ guestAnswer: async (question, repos, abort, _agents, history, documents) => {
    calls.push([repos, history.length, documents[0]?.text]);
    if (question === 'pending') { signal = abort; return new Promise(resolve => { finish = resolve; }); }
    return 'answer';
  } });
  b.guests.membership(invite, true);
  b.handle(f.event('位置')); await tick();
  b.handle(f.event('pending')); await tick();
  docs[0].text = '二楼';
  b.refreshAccess();
  assert.ok(signal.aborted);
  finish('过期结果'); await tick();
  b.handle(f.event('新地址')); await tick();
  assert.deepEqual(calls, [[[], 0, '一楼'], [[], 1, '一楼'], [[], 0, '二楼']]);
  assert.deepEqual(f.sent.map(item => item[1]), ['answer', 'answer']);
  docs.length = 0;
  b.handle(f.event('通用问题')); await tick();
  assert.deepEqual(calls.at(-1), [[], 0, undefined]);
  assert.equal(calls.length, 4);
});
test('removal aborts a running answer and prevents late delivery, even if re-invited', async t => {
  const f=fixture(t);let finish, signal;
  const b=f.make({guestAnswer:(_q,_r,s)=>{signal=s;return new Promise(resolve=>{finish=resolve;});}});
  b.guests.membership(invite,true);b.handle(f.event());await tick();
  b.guests.membership({...invite,create_time:'110'},false);
  b.guests.membership({...invite,create_time:'120'},true);
  assert.equal(signal.aborted,true);finish('late');await tick();assert.equal(f.sent.length,0);
});
test('guest questions inherit public persona and reply only once after completion', async t => {
  const f=fixture(t);let finish, received;
  f.config.agents.persona = 'Qimengjun assistant'; f.config.agents.systemPrompt = 'Think carefully';
  const b=f.make({guestAnswer:(_q,_r,_s,agents)=>{received=agents;return new Promise(resolve=>{finish=resolve;});}});
  b.guests.membership(invite,true);b.handle(f.event());await tick();
  assert.equal(f.sent.length,0);
  assert.equal(received.persona,f.config.agents.persona);assert.equal(received.systemPrompt,f.config.agents.systemPrompt);
  finish('final answer');await tick();
  assert.deepEqual(f.sent,[['m1','final answer']]);
});
test('removing the inviter, invalid repos or switching to an external group fails closed', async t => {
  const f=fixture(t),b=f.make();b.guests.membership(invite,true);
  f.config.feishu.allowedUsers=['ou_other']; b.handle(f.event());await tick();
  f.config.feishu.allowedUsers=['ou_owner']; f.make({isInternalGroup:async()=>false}).handle(f.event());await tick();
  f.config.group.guestRepos=["relative"];b.handle(f.event());await tick();assert.equal(f.questions.length,0);
});
test('source lookup reads the origin default commit only, ignores local files, secrets, hidden paths and options', async t => {
  const {root}=fixture(t);
  const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8'});
  git('init','-q','-b','main');
  fs.writeFileSync(path.join(root,'a.ts'),'export const MyWidget = 42;\nconst api_key = "REDACT";');
  fs.writeFileSync(path.join(root,'.hidden.ts'),'MyWidget private');
  fs.writeFileSync(path.join(root,'notes.txt'),'MyWidget private');
  git('add','.');git('-c','user.name=Test','-c','user.email=test@example.com','commit','-qm','fixture');
  git('update-ref','refs/remotes/origin/main','HEAD');git('symbolic-ref','refs/remotes/origin/HEAD','refs/remotes/origin/main');
  fs.writeFileSync(path.join(root,'a.ts'),'MyWidget dirty');
  git('add','.');git('-c','user.name=Test','-c','user.email=test@example.com','commit','-qm','local');
  fs.writeFileSync(path.join(root,'a.ts'),'MyWidget uncommitted');
  const file = path.join(root, 'bot.json');
  fs.writeFileSync(file, JSON.stringify({ guestRepos: ['.'] }));
  const { guestRepos } = loadBotProfile(file);
  assert.deepEqual(guestRepos, [fs.realpathSync(root)]);
  const snippets = await guestSnippets('MyWidget --all $(pwd)', guestRepos, new AbortController().signal);
  assert.match(snippets,/MyWidget = 42/);assert.doesNotMatch(snippets,/dirty|private|REDACT|uncommitted/);
});
test('changing repositories during the final group check suppresses results from the old scope', async t => {
  const f = fixture(t);
  let checks = 0;
  const b = f.make({ isInternalGroup: async () => {
    if (++checks === 2) f.config.group.guestRepos = ['/different'];
    return true;
  } });
  b.guests.membership(invite, true);
  b.handle(f.event());
  await tick();
  assert.equal(f.questions.length, 1);
  assert.equal(f.sent.length, 0);
});

test('guest typing starts before inference and lasts through delivery, only for accepted questions', async t => {
  const f = fixture(t), log = [];
  let finishAnswer, finishSending;
  const b = f.make({
    workingReaction: {
      async add(id) { log.push(['add', id]); return 'own-reaction'; },
      async remove(id, reaction) { log.push(['remove', id, reaction]); },
    },
    guestAnswer: async () => { log.push(['start']); return new Promise(resolve => { finishAnswer = resolve; }); },
    send: async (id, text) => {
      if (text === 'answer') {
        log.push(['send', id]);
        await new Promise(resolve => { finishSending = resolve; });
      }
    },
  });
  b.handle(f.event('not granted'));
  b.guests.membership(invite, true);
  b.handle(f.event('ordinary', { mentions: [] }));
  b.handle(f.event('/help'));
  b.handle(f.event('x'.repeat(2001)));
  const question = f.event();
  b.handle(question); b.handle(question);
  await tick();
  b.handle(f.event('busy')); await tick();
  const id = question.message.message_id;
  assert.deepEqual(log, [['add', id], ['start']]);
  finishAnswer('answer'); await tick();
  assert.deepEqual(log.at(-1), ['send', id]);
  finishSending(); await tick();
  assert.deepEqual(log, [['add', id], ['start'], ['send', id], ['remove', id, 'own-reaction'], ['add', 'm6'], ['start']]);
  finishAnswer('next answer'); await tick();
  assert.deepEqual(log.at(-1), ['remove', 'm6', 'own-reaction']);
  b.close();
});

test('revoking guest access cleans up a late reaction without waiting for inference', async t => {
  const f = fixture(t), removed = [];
  let finishAdd, finishAnswer;
  const b = f.make({
    workingReaction: {
      add: () => new Promise(resolve => { finishAdd = resolve; }),
      async remove(id, reaction) { removed.push([id, reaction]); },
    },
    guestAnswer: () => new Promise(resolve => { finishAnswer = resolve; }),
  });
  b.guests.membership(invite, true);
  b.handle(f.event()); await tick();
  assert.equal(typeof finishAnswer, 'function');
  b.guests.membership({ ...invite, create_time: '200' }, false);
  finishAdd('late'); await tick();
  assert.deepEqual(removed, [['m1', 'late']]);
  finishAnswer('do not send'); await tick();
  assert.deepEqual(removed, [['m1', 'late']]);
  assert.deepEqual(f.sent, []);
});

test('guest typing is removed on answer failure and reaction errors do not block later answers', async t => {
  const f = fixture(t), removed = [];
  let attempts = 0;
  const b = f.make({
    workingReaction: {
      async add(id) { if (id === 'm2') throw Error('not available'); return 'own'; },
      async remove(id) { removed.push(id); if (id === 'm1') throw Error('not available'); },
    },
    guestAnswer: async () => { if (!attempts++) throw Error('answer failed'); return 'answer'; },
  });
  b.guests.membership(invite, true);
  for (let i = 0; i < 3; i++) { b.handle(f.event()); await tick(); }
  assert.match(f.sent[0][1], /暂时不可用/);
  assert.deepEqual(f.sent.slice(1), [['m2', 'answer'], ['m3', 'answer']]);
  assert.deepEqual(removed, ['m1', 'm3']);
});

test('guest follow-ups wait in order, preserve delivered context, and do not block other members', async t => {
  const f = fixture(t), started = [], reactions = [];
  let finish;
  const b = f.make({
    workingReaction: { async add(id) { reactions.push(id); return id; }, async remove() {} },
    guestAnswer: async (text, _repos, _signal, _agents, history) => {
      started.push([text, history]);
      if (text === 'first') await new Promise<void>(resolve => { finish = resolve; });
      return 'reply ' + text;
    },
  });
  t.after(() => b.close());
  b.guests.membership(invite, true);
  b.handle(f.event('first'));
  b.handle(f.event('next'));
  b.handle(f.event('third'));
  b.handle(f.event('overflow'));
  b.handle(f.event('another', {}, 'ou_second'));
  b.handle(f.event('topic', { thread_id: 'topic' }));
  await tick();
  assert.deepEqual(started, [['first', []], ['another', []], ['topic', []]]);
  assert.deepEqual(reactions, ['m1', 'm5', 'm6']);
  assert.ok(f.sent.some(([id, text]) => id === 'm4' && text.includes('排队')));
  finish(); await tick();
  const first = { question: 'first', answer: 'reply first' };
  assert.deepEqual(started.slice(3), [['next', [first]], ['third', [first, { question: 'next', answer: 'reply next' }]]]);
  assert.deepEqual(reactions.slice(3), ['m2', 'm3']);
  assert.deepEqual(b.state.sessions, {});
  assert.doesNotMatch(fs.readFileSync(b.stateFile, 'utf8'), /first|reply/);
});

test('guest turns expire after two idle hours, are limited to ten and do not cross chats, grants, repos or restarts', async t => {
  const f = fixture(t), histories = [];
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const options = { guestAnswer: async (_q, _r, _s, _a, history) => { histories.push(history); return 'ok'; } };
  const b = f.make(options);
  t.after(() => b.close());
  b.guests.membership(invite, true);
  b.guests.membership({ ...invite, chat_id: 'oc_b' }, true);
  const send = async (text, chat = 'oc_a') => { b.handle(f.event(text, { chat_id: chat })); await tick(); };
  for (let i = 0; i < 12; i++) await send(String(i));
  assert.deepEqual(histories.at(-1).map(t => t.question), ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10']);
  await send('other', 'oc_b'); assert.deepEqual(histories.at(-1), []);
  now += 2 * 60 * 60_000 - 1;
  await send('still active');
  assert.equal(histories.at(-1).length, 10);
  assert.equal(histories.at(-1).at(-1).question, '11');
  now += 60 * 60_000;
  await send('refreshed');
  assert.equal(histories.at(-1).at(-1).question, 'still active');
  now += 2 * 60 * 60_000;
  await send('expired'); assert.deepEqual(histories.at(-1), []);
  b.guests.membership({ ...invite, create_time: '101' }, false);
  b.guests.membership({ ...invite, create_time: '102' }, true);
  await send('new grant'); assert.deepEqual(histories.at(-1), []);
  f.config.group.guestRepos = ['/next'];
  await send('new repo'); assert.deepEqual(histories.at(-1), []);
  const restored = f.make(options);
  restored.handle(f.event('restart')); await tick();
  assert.deepEqual(histories.at(-1), []);
  restored.close();
});

test('revocation cancels all guest sessions and prevents queued questions from restarting', async t => {
  const f = fixture(t), calls = [], signals = [];
  const b = f.make({ guestAnswer: async (text, _r, signal) => {
    calls.push(text); signals.push(signal);
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })); return 'late';
  } });
  b.guests.membership(invite, true);
  for (const id of ['a', 'b', 'c', 'd', 'e', 'f']) b.handle(f.event(id, {}, 'ou_' + id));
  b.handle(f.event('queued', {}, 'ou_a'));
  await tick();
  assert.deepEqual(calls, ['a', 'b', 'c', 'd', 'e']);
  b.guests.membership({ ...invite, create_time: '111' }, false);
  b.guests.membership({ ...invite, create_time: '112' }, true);
  await tick();
  assert.equal(signals.filter(s => s.aborted).length, 5);
  assert.deepEqual(calls, ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(f.sent, []);
  b.close();
});

test('guest, peer and owner tasks share ten slots, with five guest slots per group', async t => {
  const f = fixture(t), running = new Set(), gates = new Map();
  const work = async text => {
    running.add(text);
    await new Promise<void>(resolve => gates.set(text, resolve));
    running.delete(text);
    return 'done';
  };
  const b = f.make({ config: { ...f.config, project: { path: f.root, workspaceMode: 'project-directory' } },
    guestAnswer: work, agentFactory: async () => ({ sessionId: 'session', close() {}, async cancel() {},
      async prompt(text) { await work(text); return { stopReason: 'end_turn' }; } }) });
  t.after(() => b.close());
  b.guests.membership(invite, true);
  b.guests.membership({ ...invite, chat_id: 'oc_b' }, true);
  b.botPeers.update('oc_a', 'ou_owner', [{ id: 'ou_peer', name: 'peer' }], true);
  for (const id of ['a', 'b', 'c', 'd', 'e', 'f']) b.handle(f.event(id, {}, 'ou_' + id));
  for (const id of ['other', 'g', 'h', 'i']) b.handle(f.event(id, { chat_id: 'oc_b' }, 'ou_' + id));
  b.handle(f.event('owner', {}, 'ou_owner'));
  await tick();
  const peer = f.event('peer', {}, 'ou_peer'); peer.sender.sender_type = 'bot';
  b.handle(peer); await tick();
  assert.deepEqual(running, new Set(['a', 'b', 'c', 'd', 'e', 'other', 'g', 'h', 'i', 'owner']));
  gates.get('other')(); await tick();
  assert.deepEqual(running, new Set(['a', 'b', 'c', 'd', 'e', 'peer', 'g', 'h', 'i', 'owner']));
  gates.get('b')(); await tick();
  assert.deepEqual(running, new Set(['a', 'c', 'd', 'e', 'f', 'peer', 'g', 'h', 'i', 'owner']));
  for (const done of gates.values()) done();
  await tick(); assert.equal(running.size, 0);
});

test('the isolated guest process receives the approved text snapshot without private workspace instructions', async t => {
  const { root } = fixture(t);
  const stub = path.join(root, 'codex');
  const previous = process.env.CODEX_PATH;
  t.after(() => { if (previous === undefined) delete process.env.CODEX_PATH; else process.env.CODEX_PATH = previous; });
  fs.writeFileSync(stub, `#!${process.execPath}
const fs = require('node:fs');
const input = fs.readFileSync(0, 'utf8');
fs.writeFileSync(${JSON.stringify(path.join(root, 'request.json'))}, JSON.stringify({input, args: process.argv, cwd: process.cwd()}));
console.log('访客回答');
`, { mode: 0o700 });
  process.env.CODEX_PATH = stub;
  fs.writeFileSync(path.join(root, 'AGENTS.md'), '内部指令');
  fs.writeFileSync(path.join(root, 'guide.md'), '工作时间为上午九点至下午六点');
  const file = path.join(root, 'profile.json');
  fs.writeFileSync(file, JSON.stringify({ persona: '团队向导', agentsFile: 'AGENTS.md', guestFiles: ['guide.md'] }));
  const profile = loadBotProfile(file);
  fs.writeFileSync(path.join(root, 'guide.md'), '未发布的改动');
  const result = await answerGuest('工作时间？', profile.guestRepos, new AbortController().signal, profile, [], profile.guestDocs);
  assert.equal(result, '访客回答');
  const { input, args, cwd } = JSON.parse(fs.readFileSync(path.join(root, 'request.json'), 'utf8'));
  assert.ok(args.includes('--ephemeral') && args.includes('read-only'));
  assert.notEqual(cwd, root);
  assert.match(input, /团队向导/);
  assert.match(input, /工作时间为上午九点至下午六点/);
  assert.doesNotMatch(input, /内部指令|未发布的改动|AGENTS.md/);
  assert.ok(!input.includes(root));
  await answerGuest('审查代码', [], new AbortController().signal, profile);
  const general = JSON.parse(fs.readFileSync(path.join(root, 'request.json'), 'utf8'));
  assert.match(general.input, /使用通用知识/);
  assert.doesNotMatch(general.input, /内部指令|工作时间|未发布的改动/);
  assert.ok(general.args.includes('read-only') && general.args.includes('shell_tool'));
});
