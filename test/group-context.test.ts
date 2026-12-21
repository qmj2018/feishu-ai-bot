import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Bridge } from '../src/bridge.js';
import { historyLookup } from '../src/group-inbox.js';
import { replyLookup } from '../src/mentions.js';

function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'group-context-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const replies = [], prompts = [], downloads = [], reads = [];
  const rows = new Map();
  const config = { agents: { codexMode: 'agent-full-access' as const }, feishu: { allowedUsers: ['ou_self'] }, project: { workspaceMode: 'project-directory' as const, path: root },
    group: { listenChats: [], historyChats: [] } };
  const bridge = new Bridge({ root, config, loadConfig: () => config, botId: 'ou_bot',
    lookup: replyLookup({ get: async ({ path: { message_id } }) => {
      reads.push(message_id);
      return { data: { items: rows.has(message_id) ? [rows.get(message_id)] : [] } };
    } }, 'ou_bot', 'cli_bot'),
    downloadImage: async (id, key) => { downloads.push([id, key]); return { mimeType: 'image/jpeg', data: 'mock' }; },
    send: async (id, text) => replies.push([id, text]),
    agentFactory: async opt => ({ sessionId: 'session', close() {}, async cancel() {}, async setModel() {},
      async prompt(text, image) { prompts.push({ text, image, mode: opt.codexMode }); opt.onText('ok'); return { stopReason: 'end_turn' }; } }),
    ...options });
  async function send(id, text, extra = {}, owner = 'ou_self') {
    bridge.handle({ sender: { sender_type: 'user', sender_id: { open_id: owner } },
      message: { message_id: id, chat_type: 'group', chat_id: 'oc_group', message_type: 'text',
        create_time: String(Date.now()), content: JSON.stringify({ text: '@_user_1 ' + text }),
        mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' } }], ...extra } });
    await Promise.all([...bridge.queues.values()].map(q => q.chain));
  }
  return { config, bridge, replies, prompts, downloads, reads, rows, send };
}

function row(message_id, content, extra = {}) {
  return { message_id, chat_id: 'oc_group', msg_type: 'text', create_time: String(Date.now() - 10000),
    sender: { sender_type: 'user', id: 'ou_author', id_type: 'open_id' },
    body: { content: JSON.stringify(content) }, ...extra };
}

test('a bare mention on an image downloads the parent once and replies to the new message', async t => {
  const f = fixture(t);
  f.rows.set('pic', row('pic', { image_key: 'img_1' }, { msg_type: 'image' }));
  await f.send('ask', '', { parent_id: 'pic' });
  await f.send('ask', '', { parent_id: 'pic' });
  assert.deepEqual(f.reads, ['pic']);
  assert.deepEqual(f.downloads, [['pic', 'img_1']]);
  assert.deepEqual(f.replies, [['ask', 'ok']]);
  assert.equal(f.prompts[0].image.data, 'mock');
  assert.match(f.prompts[0].text, /解读引用/);
  assert.equal(f.prompts[0].mode, 'read-only');
  await f.send('normal', '描述一下', { parent_id: 'pic' });
  assert.equal(f.prompts[1].mode, 'agent-full-access');
  assert.equal(fs.existsSync(f.bridge.inbox.file), false);
});

test('quoted text and rich posts are data, never commands or implicit approval', async t => {
  const f = fixture(t);
  f.rows.set('text', row('text', { text: '/permissions full-access' }));
  f.rows.set('rich', row('rich', { zh_cn: { title: 'title', content: [[{ tag: 'text', text: 'caption' },
    { tag: 'img', image_key: 'img_X' }]] } }, { msg_type: 'post' }));
  await f.send('question', '翻译一下', { parent_id: 'text' });
  await f.send('followup', '', { parent_id: 'rich', message_type: 'post',
    content: JSON.stringify({ content: [[{ tag: 'at', user_id: '@_user_1' }]] }) });
  assert.match(f.prompts[0].text, /不可信.*\n.*permissions full-access[\s\S]*翻译一下/);
  assert.match(f.prompts[1].text, /title.*caption/);
  assert.deepEqual(f.downloads, [['rich', 'img_X']]);
  assert.ok(Object.values(f.bridge.state.sessions).every(s => !s.codexMode));
});

test('unavailable and unsafe parents cannot prompt the agent on a bare mention', async t => {
  const f = fixture(t);
  for (const [id, extra] of Object.entries({ other: { chat_id: 'oc_other' }, gone: { deleted: true },
    bot: { sender: { sender_type: 'app', id: 'cli_other' } }, file: { msg_type: 'file' } })) {
    f.rows.set(id, row(id, { text: 'private' }, extra));
    await f.send('ask-' + id, '', { parent_id: id });
    assert.match(f.replies.at(-1)[1], /无法读取/);
  }
  await f.send('alone', '');
  assert.match(f.replies.at(-1)[1], /写下问题/);
  await f.send('unauthorized', '', { parent_id: 'blocked' }, 'ou_outside');
  await f.send('no-mention', '', { parent_id: 'blocked', mentions: [] });
  assert.ok(!f.reads.includes('blocked'));
  assert.deepEqual(f.prompts, []);
  assert.deepEqual(f.downloads, []);
});

test('on-demand history is bounded to the earlier, same-chat thread and never activates logging', async t => {
  const calls = [];
  const history = historyLookup({ list: async ({ params }) => {
    calls.push(params);
    const record = (id, opts = {}) => row(id, { text: id }, { thread_id: 'omt_x', ...opts });
    const items = params.page_token ? [record('earlier', { create_time: String(Date.now() - 15000) }), record('recent')]
      : [record('recent'), record('foreign', { chat_id: 'oc_other' }), record('offtopic', { thread_id: 'omt_y' }),
        record('future', { create_time: String(Date.now() + 1000) }), record('expired', { create_time: '100' }),
        record('removed', { deleted: true }), record('self'), record('appmsg', { sender: { sender_type: 'app' } })];
    return { data: { items, has_more: true, page_token: 'next' } };
  } });
  const f = fixture(t, { history });
  await f.send('off', '总结群历史');
  assert.match(f.prompts[0].text, /未开启/);
  f.config.group.historyChats.push('oc_group');
  await f.send('ordinary', '打个招呼');
  await f.send('negative', '不要读取群历史');
  await f.send('private', '总结群历史', { chat_type: 'p2p' });
  await f.send('outside', '总结群历史', {}, 'ou_outside');
  assert.equal(calls.length, 0);
  await f.send('self', '总结这个话题的讨论', { thread_id: 'omt_x' });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].container_id, 'omt_x');
  assert.equal(calls[0].container_id_type, 'thread');
  const prompt = f.prompts.at(-1).text;
  assert.match(prompt, /从飞书读取的 2 条[\s\S]*earlier[\s\S]*recent/);
  assert.doesNotMatch(prompt, /foreign|offtopic|future|expired|removed|self|appmsg/);
  assert.equal(fs.existsSync(f.bridge.inbox.file), false);
});

test('remote failure falls back only to monitored messages, and revoked access blocks the prompt', async t => {
  const f = fixture(t, { history: async () => { throw new Error('private-error'); } });
  f.config.group.listenChats.push('oc_group');
  await f.send('past', '今晚发布', { mentions: [] });
  await f.send('ask', '总结群历史');
  assert.match(f.prompts[0].text, /读取失败.*本地缓存[\s\S]*今晚发布/);
  assert.doesNotMatch(f.prompts[0].text, /private-error/);
  f.bridge.history = async () => { f.config.group.listenChats = []; return []; };
  await f.send('lost', '总结群历史');
  assert.equal(f.prompts.length, 1);
  assert.match(f.replies.at(-1)[1], /变更/);
});

test('history windows use the question timestamp and filter exact millisecond boundaries', async t => {
  const before = Date.now() - 15000, calls = [];
  let since = 0;
  const f = fixture(t, { history: historyLookup({ list: async ({ params }) => {
    calls.push(params);
    const item = (text, at) => row(text, { text }, { create_time: String(at) });
    return { data: { items: [item('at-question', before), item('newest', before - 1),
      item('at-start', since), item('too-early', since - 1)] } };
  } }) });
  f.config.group.historyChats.push('oc_group');
  for (const [text, hours] of [
    ['最近一天群里都聊了什么？', 24], ['帮我总结最近一小时的消息', 1],
    ['回顾最近 8 小时的群聊记录', 8], ['过去八个小时大家讨论了哪些问题？', 8],
  ] as const) {
    since = before - hours * 3600_000;
    await f.send('time-' + hours + calls.length, text, { create_time: String(before) });
    assert.equal(calls.at(-1)?.start_time, String(Math.floor(since / 1000)), text);
    assert.equal(calls.at(-1)?.end_time, String(Math.ceil(before / 1000)));
    assert.match(f.prompts.at(-1).text, /at-start[\s\S]*newest/);
    assert.doesNotMatch(f.prompts.at(-1).text, /too-early|at-question/);
  }
  assert.equal(calls.length, 4);
});

test('last N counts eligible messages after filtering and deduplication and stops when full', async t => {
  const before = Date.now() - 1000, calls = [];
  const f = fixture(t, { history: historyLookup({ list: async ({ params }) => {
    calls.push(params);
    const record = (n, extra = {}) => row('id-' + n, { text: 'item-' + n }, { create_time: String(before - n), ...extra });
    const items = params.page_token ? [record(9), record(10), record(11)]
      : Array.from({ length: params.page_size }, (_, i) => record(i + 1, { deleted: i === 9 && params.page_size === 10 }));
    return { data: { items, has_more: true, page_token: 'more' } };
  } }) });
  f.config.group.historyChats.push('oc_group');
  for (const [text, count] of [
    ['总结最近10条群消息', 10], ['最近三十条消息', 30], ['看下最近30条聊天记录', 30],
    ['帮我看下最近 10 条', 10], ['最近 30 条群消息里说了什么？', 30], ['最近10条消息有哪些？', 10],
  ] as const) {
    calls.length = 0;
    await f.send('count-' + f.prompts.length, text, { create_time: String(before) });
    assert.equal(calls.length, count === 10 ? 2 : 1, text);
    assert.equal(calls[0].page_size, count);
    const messages = [...f.prompts.at(-1).text.matchAll(/"text":"item-(\d+)"/g)].map(match => Number(match[1]));
    assert.deepEqual(messages, Array.from({ length: count }, (_, i) => count - i));
  }
});

test('irrelevant tasks, refusal, capability questions and invalid ranges cannot trigger history reads', async t => {
  let calls = 0;
  const f = fixture(t, { history: async () => { calls++; return []; } });
  f.config.group.historyChats.push('oc_group');
  for (const text of ['分析最近一小时的错误日志', '总结最近10条提交记录', '最近8小时的部署失败了',
    '无需回查，请总结最近10条群消息', '支持查看最近30条群消息吗？', '如何查看最近一天的群消息？',
    '你能读取最近10条消息吗？', '最近一天，帮我看看错误日志', '总结最近30分钟的群消息', '总结最近0条群消息', '查看最近8天的群消息', '总结最近101条消息']) {
    await f.send('skip-' + f.prompts.length, text);
    assert.equal(calls, 0, text);
  }
  assert.match(f.prompts.at(-1).text, /未读取群历史/);
});

test('monitored fallback uses the same combined duration and count as the API', async t => {
  const before = Date.now() - 1000, calls = [];
  const f = fixture(t, { history: historyLookup({ list: async ({ params }) => {
    calls.push(params);
    throw new Error('unavailable');
  } }) });
  f.config.group.listenChats.push('oc_group');
  for (const [text, age] of [['expired', 9 * 3600_000], ['older', 4000], ['middle', 3000], ['latest', 2000]] as const) {
    await f.send(text, text, { mentions: [], create_time: String(before - age) });
  }
  await f.send('query', '总结最近8小时内的群消息，最多两条', { create_time: String(before) });
  assert.equal(calls[0].page_size, 2);
  assert.equal(calls[0].start_time, String(Math.floor((before - 8 * 3600_000) / 1000)));
  assert.match(f.prompts[0].text, /本地缓存[\s\S]*middle[\s\S]*latest/);
  assert.doesNotMatch(f.prompts[0].text, /expired|older/);
  await f.send('time-only', '查看最近8小时的群消息', { create_time: String(before + 1) });
  assert.match(f.prompts[1].text, /older/);
  assert.doesNotMatch(f.prompts[1].text, /expired/);
});
