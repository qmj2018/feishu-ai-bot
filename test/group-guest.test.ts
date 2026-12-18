import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Bridge } from '../src/bridge.js';
import { guestSnippets } from '../src/group-guest.js';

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
test('removing the inviter, clearing repos or switching to an external group fails closed', async t => {
  const f=fixture(t),b=f.make();b.guests.membership(invite,true);
  f.config.feishu.allowedUsers=['ou_other']; b.handle(f.event());await tick();
  f.config.feishu.allowedUsers=['ou_owner']; f.make({isInternalGroup:async()=>false}).handle(f.event());await tick();
  f.config.group.guestRepos=[];b.handle(f.event());await tick();assert.equal(f.questions.length,0);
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
  const snippets = await guestSnippets('MyWidget --all $(pwd)',[root],new AbortController().signal);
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
