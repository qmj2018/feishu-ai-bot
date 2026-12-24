import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { Bridge } from '../src/bridge.js';
import { developmentTarget } from '../src/dev-worktree.js';

function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

function fixture(t, chatType: 'p2p' | 'group' = 'p2p') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-trees-'));
  const project = path.join(dir, 'project');
  fs.mkdirSync(project);
  const create = (name: string) => {
    const cwd = path.join(project, name);
    fs.mkdirSync(cwd);
    git(cwd, 'init', '-b', 'develop');
    git(cwd, 'commit', '--allow-empty', '-m', 'base');
    return cwd;
  };
  const repo = create('sample-fe');
  const calls = [], replies = [], cards = [];
  let i = 0;
  const opts = {
    root: path.join(dir, 'runtime'), botId: 'bot',
    config: { project: { path: project, workspaceMode: 'project-directory' as const },
      agents: { codexMode: 'agent' as const }, feishu: { allowedUsers: ['owner', 'other'] } },
    send: async (_, text) => replies.push(text),
    sendCard: async (_, card) => { cards.push(card); return 'card'; },
    agentFactory: async options => {
      const sessionId = options.sessionId || 'mock' + calls.length;
      let done;
      return { sessionId, close() { done?.(); }, async cancel() { done?.(); }, async setModel() {},
        async prompt(text) {
          await new Promise<void>(resolve => { done = resolve; calls.push({ ...options, sessionId, text, done }); });
          return { stopReason: 'end_turn' };
        } };
    },
  };
  let bridge = new Bridge(opts);
  t.after(async () => {
    bridge.close();
    await Promise.allSettled([...bridge.queues.values()].map(v => v.chain));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  function send(text, owner = 'owner') {
    bridge.handle({ sender: { sender_type: 'user', sender_id: { open_id: owner } }, message: {
      chat_id: 'chat', chat_type: chatType, message_id: 'msg' + ++i, message_type: 'text',
      ...(chatType === 'group' ? { mentions: [{ key: '@bot', id: { open_id: 'bot' } }] } : {}),
      content: JSON.stringify({ text: chatType === 'group' ? '@bot ' + text : text }) } });
  }
  async function until(predicate) {
    for (let i = 0; i < 500; i++) { if (predicate()) return; await sleep(10); }
    assert.fail('Timeout. Replies: ' + replies.join(', '));
  }
  return { dir, project, repo, calls, replies, cards, create, send, until, get bridge() { return bridge; },
    restart() { bridge.close(); bridge = new Bridge(opts); } };
}

test('development matching excludes ambiguous, read-only, operational and linked projects', t => {
  const f = fixture(t);
  f.create('sample-api');
  fs.symlinkSync(f.repo, path.join(f.project, 'linked'));
  const match = text => developmentTarget(f.project, text)?.repos[0];
  for (const request of ['修改 sample-fe 首页', 'sample-fe开发登录模块', '优化前端加载速度']) assert.equal(match(request), 'sample-fe');
  for (const request of ['sample-fe-other 修改', '修改 linked', 'review sample-fe', '怎么修改 sample-fe？', '继续修改 sample-fe', '重启 sample-fe', '不要修改 sample-fe', '在已有分支修改 sample-fe', '开发前端和后端', '/readonly 修改 sample-fe']) assert.equal(match(request), undefined, request);
  assert.deepEqual(developmentTarget(f.project, '修改 sample-fe 和 sample-api')?.repos.sort(), ['sample-api', 'sample-fe']);
  f.create('other-fe');
  assert.equal(match('修改前端'), undefined);
  for (const name of ['../escape', 'linked', 'missing']) assert.throws(() => match('/dev ' + name + ' 开发'));
});

test('private development keeps the selected directory and engine session across repositories and restarts', async t => {
  const f = fixture(t);
  const backend = f.create('sample-backend');
  const requests = ['修改 sample-fe 首页', '/write 开发后端接口', '开发前后端登录功能'];
  for (const [index, text] of requests.entries()) {
    f.send(text);
    await f.until(() => f.calls.length === index + 1);
    const call = f.calls[index];
    assert.equal(call.cwd, f.project);
    assert.equal(call.sessionId, f.calls[0].sessionId);
    assert.equal(call.codexMode, 'agent');
    assert.match(call.text, /私聊任务默认沿用当前工作目录和会话/);
    assert.ok(call.text.endsWith(text.replace('/write ', '')));
    call.done();
    await f.until(() => !f.bridge.queues.size);
    if (index === 0) f.restart();
  }
  assert.equal(Object.keys(f.bridge.state.sessions).length, 1);
  assert.deepEqual(f.bridge.state.routes || {}, {});
  assert.equal(fs.existsSync(path.join(f.dir, 'runtime', 'worktrees')), false);
  for (const repo of [f.repo, backend]) assert.equal(git(repo, 'branch', '--list'), '* develop');
});

test('private parallel choice opens a session only and does not allocate a worktree', async t => {
  const f = fixture(t);
  f.send('/readonly 看看系统架构');
  await f.until(() => f.calls.length === 1);
  f.send('修改 sample-fe 首页');
  await f.until(() => f.cards.length === 1 || f.calls.length > 1);
  assert.equal(f.calls.length, 1);
  assert.equal(Object.keys(f.bridge.state.sessions).length, 1);
  const [token] = f.bridge.busyTasks.entries.keys();
  f.send('/task ' + token + ' parallel');
  await f.until(() => f.calls.length === 2);
  assert.notEqual(f.calls[1].sessionId, f.calls[0].sessionId);
  assert.equal(f.calls[1].cwd, f.project);
  assert.equal(fs.existsSync(path.join(f.dir, 'runtime', 'worktrees')), false);
});

test('private /dev opts into a new session and tree without implicitly adding the next repo', async t => {
  const f = fixture(t);
  const backend = f.create('sample-backend');
  f.send('/dev sample-fe 修改首页');
  await f.until(() => f.calls.length === 1);
  const [first] = f.calls;
  assert.notEqual(first.cwd, f.project);
  assert.ok(fs.existsSync(path.join(first.cwd, '.git')));
  first.done();
  await f.until(() => !f.bridge.queues.size);
  f.send('开发后端接口');
  await f.until(() => f.calls.length === 2);
  assert.equal(f.calls[1].sessionId, first.sessionId);
  assert.equal(f.calls[1].cwd, first.cwd);
  assert.equal(git(backend, 'branch', '--list'), '* develop');
});

test('two users develop the same repo concurrently from fresh origin HEAD, leaving local changes and branch untouched', async t => {
  const f = fixture(t, 'group');
  const remote = path.join(f.dir, 'remote');
  git(f.dir, 'clone', f.repo, remote);
  git(remote, 'commit', '--allow-empty', '-m', 'remote commit');
  git(f.repo, 'remote', 'add', 'origin', remote);
  fs.writeFileSync(path.join(f.repo, 'dirty'), 'mine');
  f.send('修改 sample-fe 搜索框');
  f.send('修改 sample-fe 登录页', 'other');
  await f.until(() => f.calls.length === 2);
  const a = f.calls.find(call => call.text.endsWith('搜索框'));
  const b = f.calls.find(call => call.text.endsWith('登录页'));
  assert.ok(a && b);
  assert.notEqual(a.sessionId, b.sessionId);
  assert.notEqual(a.cwd, b.cwd);
  assert.notEqual(git(path.join(a.cwd, 'sample-fe'), 'branch', '--show-current'), git(path.join(b.cwd, 'sample-fe'), 'branch', '--show-current'));
  for (const call of f.calls) {
    assert.equal(git(path.join(call.cwd, 'sample-fe'), 'rev-parse', 'HEAD'), git(remote, 'rev-parse', 'HEAD'));
    assert.equal(fs.existsSync(path.join(call.cwd, 'sample-fe', 'dirty')), false);
    assert.equal(call.codexMode, 'agent');
  }
  assert.equal(git(f.repo, 'branch', '--show-current'), 'develop');
  assert.equal(git(f.repo, 'status', '--porcelain'), '?? dirty');
  a.done(); b.done();
  await f.until(() => !f.bridge.queues.size);
  f.restart();
  f.send('继续搜索框');
  f.send('继续登录页', 'other');
  await f.until(() => f.calls.length === 4);
  for (const [label, original] of [['搜索框', a], ['登录页', b]]) {
    const resumed = f.calls.slice(2).find(call => call.text.endsWith(label));
    assert.equal(resumed.sessionId, original.sessionId);
    assert.equal(resumed.cwd, original.cwd);
  }
});

test('front and back end turns queue on one conversation and restore both trees after restart', async t => {
  const f = fixture(t, 'group');
  f.create('sample-backend');
  f.send('开发前端登录页');
  f.send('开发后端接口');
  await f.until(() => f.calls.length === 1);
  assert.equal(f.cards.length, 0);
  assert.equal(Object.keys(f.bridge.state.sessions).length, 1);
  const [first] = f.calls;
  assert.match(first.text, /开发前端登录页$/);
  assert.doesNotMatch(first.text, /私聊任务/);
  const front = path.join(first.cwd, 'sample-fe');
  const back = path.join(first.cwd, 'sample-backend');
  fs.writeFileSync(path.join(front, 'dirty'), 'keep');
  first.done();
  await f.until(() => f.calls.length === 2);
  const second = f.calls[1];
  assert.equal(first.sessionId, second.sessionId);
  assert.equal(second.cwd, first.cwd);
  assert.ok(second.text.includes(front) && second.text.includes(back));
  assert.equal(git(front, 'branch', '--show-current'), git(back, 'branch', '--show-current'));
  assert.match(second.text, /开发后端接口$/);
  second.done();
  await f.until(() => !f.bridge.queues.size);
  f.restart();
  f.send('继续');
  await f.until(() => f.calls.length === 3);
  assert.equal(f.calls[2].sessionId, first.sessionId);
  assert.ok(f.calls[2].text.includes(front) && f.calls[2].text.includes(back));
  assert.equal(fs.readFileSync(path.join(front, 'dirty'), 'utf8'), 'keep');
  assert.equal(Object.keys(f.bridge.state.sessions).length, 1);
  assert.deepEqual(f.bridge.state.routes || {}, {});
});

test('a combined request preserves an existing discussion including provider binding', async t => {
  const f = fixture(t, 'group');
  f.create('sample-backend');
  f.send('设计登录方案');
  await f.until(() => f.calls.length === 1);
  const [first] = f.calls;
  first.done();
  await f.until(() => !f.bridge.queues.size);
  f.send('开发前后端登录功能');
  await f.until(() => f.calls.length === 2);
  const second = f.calls[1];
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(second.cwd, first.cwd);
  assert.match(second.text, /sample-fe = .*sample-fe/);
  assert.match(second.text, /sample-backend = .*sample-backend/);
  assert.equal(Object.keys(f.bridge.state.sessions).length, 1);
});

test('extend the already selected legacy dev worktree without changing routes or provider context', async t => {
  const f = fixture(t, 'group');
  f.create('sample-backend');
  f.send('/dev sample-fe 修改首页');
  await f.until(() => f.calls.length === 1);
  const [first] = f.calls;
  const routes = structuredClone(f.bridge.state.routes);
  first.done();
  await f.until(() => !f.bridge.queues.size);
  f.restart();
  f.send('开发后端登录接口');
  await f.until(() => f.calls.length === 2);
  assert.equal(f.calls[1].sessionId, first.sessionId);
  assert.equal(f.calls[1].cwd, first.cwd);
  assert.ok(f.calls[1].text.includes(first.cwd));
  assert.match(f.calls[1].text, /sample-backend = .*sample-backend/);
  assert.deepEqual(f.bridge.state.routes, routes);
  assert.equal(Object.keys(f.bridge.state.sessions).length, 1);
});

test('read-only and manual projects do not create branches, explicit /dev forks an independent session', async t => {
  const f = fixture(t);
  f.send('/readonly 修改 sample-fe');
  await f.until(() => f.calls.length === 1);
  assert.equal(f.calls[0].cwd, f.project);
  assert.equal(f.calls[0].codexMode, 'read-only');
  f.send('/project sample-fe 修改首页');
  await f.until(() => f.calls.length === 2);
  assert.equal(f.calls[1].cwd, f.repo);
  assert.equal(git(f.repo, 'branch', '--list').split('\n').length, 1);
  f.send('/dev sample-fe 修改首页');
  await f.until(() => f.calls.length === 3);
  assert.notEqual(f.calls[2].cwd, f.repo);
});

test('missing remote HEAD never falls back to a dirty or stale checkout', async t => {
  const f = fixture(t, 'group');
  git(f.repo, 'remote', 'add', 'origin', path.join(f.dir, 'missing'));
  f.send('修改 sample-fe');
  await f.until(() => !f.bridge.queues.size);
  assert.equal(f.calls.length, 0);
  assert.match(f.replies.join(' '), /准备失败/);
  assert.doesNotMatch(f.replies.join(' '), /missing/);
});

test('failed preparation restores the selected project and cannot run nested commands', async t => {
  const f = fixture(t);
  f.create('second');
  f.send('/project second');
  const previous = structuredClone(f.bridge.state.routes);
  f.send('/dev sample-fe /permissions full-access');
  assert.deepEqual(f.bridge.state.routes, previous);
  git(f.repo, 'remote', 'add', 'origin', path.join(f.dir, 'missing'));
  f.send('/dev sample-fe 修复样式');
  await f.until(() => !f.bridge.queues.size);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.bridge.state.routes, previous);
  assert.equal(Object.keys(f.bridge.state.sessions).length, 1);
});

test('read-only sessions and guests cannot trigger git setup', async t => {
  const f = fixture(t);
  f.send('/permissions read-only');
  await f.until(() => !f.bridge.queues.size);
  f.send('/dev sample-fe 修改按钮');
  f.send('/dev sample-fe 修复加载', 'guest');
  f.send('开发前端登录');
  await f.until(() => f.calls.length === 1);
  assert.equal(f.calls[0].cwd, f.project);
  assert.equal(f.calls[0].codexMode, 'read-only');
  assert.equal(git(f.repo, 'branch', '--list').split('\n').length, 1);
});

test('an existing root writer does not block isolated development or release a competing root writer', async t => {
  const f = fixture(t);
  f.send('更新公共配置');
  await f.until(() => f.calls.length === 1);
  f.send('更新公共配置', 'other');
  await f.until(() => f.replies.some(text => text.includes('工作目录重叠')));
  f.send('/dev sample-fe 修改按钮');
  await f.until(() => f.calls.length === 2);
  assert.notEqual(f.calls[1].cwd, f.project);
  assert.equal(git(f.calls[1].cwd, 'rev-parse', '--show-toplevel'), f.calls[1].cwd);
  assert.match(f.calls[1].text, /修改按钮$/);
  f.calls[0].done();
  await f.until(() => f.calls.length === 3);
  assert.equal(f.calls[2].cwd, f.project);
});

test('a restored worktree cannot be replaced by a symlink to another checkout', async t => {
  const f = fixture(t);
  f.send('/dev sample-fe 修复按钮');
  await f.until(() => f.calls.length === 1);
  const [first] = f.calls;
  first.done();
  await f.until(() => !f.bridge.queues.size);
  fs.renameSync(first.cwd, first.cwd + '-moved');
  fs.symlinkSync(f.repo, first.cwd);
  f.restart();
  f.send('继续');
  await f.until(() => !f.bridge.queues.size);
  assert.equal(f.calls.length, 1);
});

test('a partial checkout is reused on retry without new sessions or loss of local changes', async t => {
  const f = fixture(t, 'group');
  const backend = f.create('sample-backend');
  git(backend, 'remote', 'add', 'origin', path.join(f.dir, 'missing'));
  f.send('开发前后端登录功能');
  await f.until(() => !f.bridge.queues.size);
  assert.equal(f.calls.length, 0);
  const [selected] = Object.keys(f.bridge.state.sessions);
  const session = f.bridge.state.sessions[selected];
  assert.deepEqual(session.devWorkspace.repos, ['sample-fe']);
  const front = path.join(session.cwd, 'sample-fe');
  fs.writeFileSync(path.join(front, 'keep'), 'mine');
  git(backend, 'remote', 'remove', 'origin');
  f.restart();
  f.send('开发前后端登录功能');
  await f.until(() => f.calls.length === 1);
  assert.deepEqual(Object.keys(f.bridge.state.sessions), [selected]);
  assert.equal(f.calls[0].cwd, session.cwd);
  assert.equal(fs.readFileSync(path.join(front, 'keep'), 'utf8'), 'mine');
  assert.deepEqual(f.bridge.state.sessions[selected].devWorkspace.repos, ['sample-fe', 'sample-backend']);
});

test('explicit root switch leaves the original multi-repository conversation selectable', async t => {
  const f = fixture(t, 'group');
  f.create('sample-backend');
  f.send('开发前后端登录功能');
  await f.until(() => f.calls.length === 1);
  const [first] = f.calls;
  const [key] = Object.keys(f.bridge.state.sessions);
  first.done();
  await f.until(() => !f.bridge.queues.size);
  f.send('/project .');
  assert.equal(f.bridge.state.sessions[f.bridge.state.routes[key]].cwd, f.project);
  f.send('/session ' + key.slice(0, 8));
  f.send('继续');
  await f.until(() => f.calls.length === 2);
  assert.equal(f.calls[1].cwd, first.cwd);
  assert.equal(f.calls[1].sessionId, first.sessionId);
  assert.match(f.calls[1].text, /sample-backend = .*sample-backend/);
});
