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

function fixture(t) {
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
      chat_id: 'chat', chat_type: 'p2p', message_id: 'msg' + ++i, message_type: 'text', content: JSON.stringify({ text }) } });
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
  const match = text => developmentTarget(f.project, text)?.repo;
  for (const request of ['修改 sample-fe 首页', 'sample-fe开发登录模块', '优化前端加载速度']) assert.equal(match(request), 'sample-fe');
  for (const request of ['sample-fe-other 修改', '修改 sample-fe 和 sample-api', '修改 linked', 'review sample-fe', '怎么修改 sample-fe？', '继续修改 sample-fe', '重启 sample-fe', '不要修改 sample-fe', '在已有分支修改 sample-fe', '开发前端和后端', '/readonly 修改 sample-fe']) assert.equal(match(request), undefined, request);
  f.create('other-fe');
  assert.equal(match('修改前端'), undefined);
  for (const name of ['../escape', 'linked', 'missing']) assert.throws(() => match('/dev ' + name + ' 开发'));
});

test('two users develop the same repo concurrently from fresh origin HEAD, leaving local changes and branch untouched', async t => {
  const f = fixture(t);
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
  assert.notEqual(git(a.cwd, 'branch', '--show-current'), git(b.cwd, 'branch', '--show-current'));
  for (const call of f.calls) {
    assert.equal(git(call.cwd, 'rev-parse', 'HEAD'), git(remote, 'rev-parse', 'HEAD'));
    assert.equal(fs.existsSync(path.join(call.cwd, 'dirty')), false);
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

test('switch repo immediately, fork busy work on request, resume by short ID', async t => {
  const f = fixture(t);
  f.create('sample-backend');
  f.send('开发前端登录页');
  f.send('开发后端接口');
  await f.until(() => f.calls.length === 2);
  assert.equal(f.cards.length, 0);
  const [key] = Object.values(f.bridge.state.routes);
  const original = f.bridge.state.sessions[key].cwd;
  f.send('修改 sample-backend 权限');
  await f.until(() => f.cards.length === 1);
  const token = f.cards[0].elements[1].actions[0].value.token;
  f.send('/task ' + token + ' parallel');
  await f.until(() => f.calls.length === 3);
  assert.equal(new Set(f.calls.map(c => c.cwd)).size, 3);
  f.calls.forEach(c => c.done());
  await f.until(() => !f.bridge.queues.size);
  f.send('/session ' + key.slice(0,8));
  f.send('继续');
  await f.until(() => f.calls.length === 4);
  assert.equal(f.calls[3].cwd, original);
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
  const f = fixture(t);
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
  f.send('/write 修改 sample-fe 按钮');
  await f.until(() => f.calls.length === 2);
  assert.notEqual(f.calls[1].cwd, f.project);
  assert.equal(git(f.calls[1].cwd, 'rev-parse', '--show-toplevel'), f.calls[1].cwd);
  assert.match(f.calls[1].text, /修改 sample-fe 按钮$/);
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
