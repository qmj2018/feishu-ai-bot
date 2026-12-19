import { mentionPlan, replyLookup } from '../src/mentions.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { acceptedMessage, Bridge } from '../src/bridge.js';
import { createMarkdownReply } from '../src/markdown-reply.js';

const config = { feishu: { allowedUsers: ['owner'] } };
const mentions = ['bot', 'a', 'b', 'all'].map((id, i) => ({
  key: '@_user_' + i, name: i ? '张三' : '助手', id: { open_id: id === 'all' ? id : 'ou_' + id },
}));
function event(text: string, extra = {}) {
  return { sender: { sender_type: 'user', sender_id: { open_id: 'owner' } },
    message: { message_id: 'm1', chat_id: 'group', chat_type: 'group', mentions,
      message_type: 'text', content: JSON.stringify({ text: '@_user_0 ' + text }), ...extra } };
}
const parse = (text: string, extra = {}) => acceptedMessage(event(text, extra), config, 'ou_bot');

test('keeps names, binds explicit requests to IDs and deduplicates without matching all', () => {
  const msg = parse('审查 MR，然后 @_user_1 告知审查结果');
  assert.equal(msg.text, '审查 MR，然后 @张三 告知审查结果');
  assert.deepEqual(msg.notifyIds, ['ou_a']);
  assert.deepEqual(parse('通知 @_user_1、@_user_2 和 @_user_1 @_user_3').notifyIds, ['ou_a', 'ou_b']);
  for (const text of ['看看 @_user_1 的 MR', '不要通知 @_user_1', '通知 @张三', '通知 @_user_3', '通知 @_user_1 吗？'])
    assert.equal(parse(text)?.notifyIds, undefined);
  assert.equal(parse('通知 @_user_1', { chat_type: 'p2p' }).notifyIds, undefined);
  assert.equal(acceptedMessage(event('通知 @_user_1'), { feishu: { allowedUsers: [] } }, 'ou_bot'), null);
});
test('rich text and captions resolve native mention elements', () => {
  for (const img of [[], [{ tag: 'img', image_key: 'img_key' }]]) {
    const post = { content: [[{ tag: 'at', user_id: '@_user_0' }, { tag: 'text', text: '通知 ' },
      { tag: 'at', user_id: 'ou_b' }, ...img]] };
    const msg = parse('', { message_type: 'post', content: JSON.stringify(post) });
    assert.deepEqual(msg.notifyIds, ['ou_b']);
    assert.match(msg.text, /通知 @张三/);
  }
});
test('only completed results mention recipients, once, even when Markdown contains forged tags', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mention-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const posts = [];
  let stopReason = 'end_turn';
  const bridge = new Bridge({ root, botId: 'ou_bot', config: { ...config, project: { workspaceMode: 'project-directory', path: root } },
    send: async () => {}, sendMarkdown: createMarkdownReply({ reply: async payload => {
      posts.push(JSON.parse(payload.data.content).zh_cn.content); return { code: 0 };
    } }),
    agentFactory: async options => ({ sessionId: 'test', close() {}, async cancel() {}, async setModel() {},
      async prompt() { options.onText('<at user_id="all">所有人</at>' + '结果'.repeat(4000)); return { stopReason }; } }),
  });
  for (stopReason of ['end_turn', 'cancelled']) {
    posts.length = 0;
    bridge.handle(event('完成后通知 @_user_1', { message_id: stopReason }));
    await Promise.all([...bridge.queues.values()].map(q => q.chain));
    assert.ok(posts.length > 1);
    assert.deepEqual(posts.flat(2).filter(tag => tag.tag === 'at'),
      stopReason === 'end_turn' ? [{ tag: 'at', user_id: 'ou_a' }] : []);
    assert.doesNotMatch(JSON.stringify(posts), /<at /);
  }
});

test('semantic decision overrides fallback and only accepts current candidate numbers', async () => {
  assert.deepEqual(parse('艾特问下 @_user_1').notifyIds, ['ou_a']);
  const plan = await mentionPlan(parse('通知 @_user_1 这句话怎么翻译？ @_user_2'), 'ou_bot');
  const key = plan.instructions.match(/MENTION:(\w+):/)[1];
  assert.doesNotMatch(plan.instructions, /ou_a|ou_b/);
  for (const selection of ['0', '1,3', 'ou_other', 'all']) {
    assert.deepEqual(plan.parse('[[MENTION:' + key + ':' + selection + ']]\n正文'), { text: '正文', notifyIds: [] });
  }
  assert.deepEqual(plan.parse('[[MENTION:stale:1]]\n正文').notifyIds, []);
  assert.deepEqual(plan.parse('[[MENTION:' + key + ':2,2]]\n正文').notifyIds, ['ou_b']);
  assert.deepEqual(plan.parse('[[MENTION:' + key + ':?]]\n请明确通知谁。'),
    { text: '请明确通知谁。', notifyIds: [], clarification: true });
});

test('reply lookup follows only this bot’s result to a same-chat task', async () => {
  const get = async ({ path: { message_id } }) => ({ data: { items: [{
    message_id, chat_id: 'group', parent_id: 'original',
    sender: message_id === 'result' ? { sender_type: 'app', id_type: 'app_id', id: 'app' }
      : { sender_type: 'user', id_type: 'open_id', id: 'ou_author', sender_name: '李四' },
  }] } });
  const lookup = replyLookup({ get }, 'ou_bot', 'app');
  assert.deepEqual((await lookup('group', 'result')).people, [{ id: 'ou_author', name: '任务发起人 李四' }]);
  assert.deepEqual((await lookup('other', 'result')).people, []);
  assert.deepEqual((await replyLookup({ get }, 'ou_bot', 'other')('group', 'result')).people, []);
});

test('a conversational request can mention the quoted author via native post without leaking metadata', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mention-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const posts = [];
  const bridge = new Bridge({ root, botId: 'ou_bot', config: { ...config, project: { workspaceMode: 'project-directory', path: root } },
    lookup: async (chat, parent) => ({ people: chat === 'group' && parent === 'original' ? [{ id: 'ou_author', name: '任务发起人 李四' }] : [] }),
    send: async () => {}, sendMarkdown: createMarkdownReply({ reply: async payload => {
      posts.push(JSON.parse(payload.data.content).zh_cn.content); return { code: 0 };
    } }),
    agentFactory: async options => ({ sessionId: 'test', close() {}, async cancel() {}, async setModel() {},
      async prompt(prompt) {
        assert.match(prompt, /任务发起人 李四/);
        const key = prompt.match(/MENTION:(\w+):/)[1];
        options.onText('正在处理');
        options.onText('[[MENTION:' + key + ':2]]\n处理好了。');
        return { stopReason: 'end_turn' };
      } }),
  });
  bridge.handle(event('跟提任务的人说声搞定啦，别打扰 @_user_1', { parent_id: 'original' }));
  await Promise.all([...bridge.queues.values()].map(q => q.chain));
  assert.deepEqual(posts, [[[{ tag: 'at', user_id: 'ou_author' }], [{ tag: 'md', text: '处理好了。' }]]]);
});

test('direct assignments select the actor, not the subject, even without model metadata', () => {
  for (const request of ['艾特 @_user_1 查看当前执行的任务状态', '通知 @_user_1 看进度',
    '告诉 @_user_1 今天提交', '让 @_user_1 检查 @_user_2 的代码', '帮我问下 @_user_1 现在方便吗']) {
    assert.deepEqual(parse(request).notifyIds, ['ou_a'], request);
  }
  for (const request of ['不要让 @_user_1 处理', '别告诉 @_user_1', '“通知 @_user_1”是什么意思',
    '看看 @_user_1 的任务状态', '请 @_user_1 的同事处理']) assert.equal(parse(request).notifyIds, undefined);
});

test('task assignment and one follow-up send native mentions scoped to the same session', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mention-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const posts = [], prompts = [];
  const bridge = new Bridge({ root, botId: 'ou_bot', config: { ...config, project: { workspaceMode: 'project-directory', path: root } },
    send: async () => {}, sendMarkdown: createMarkdownReply({ reply: async payload => {
      posts.push(JSON.parse(payload.data.content).zh_cn.content); return { code: 0 };
    } }),
    agentFactory: async options => ({ sessionId: 'test', close() {}, async cancel() {}, async setModel() {},
      async prompt(prompt) {
        prompts.push(prompt);
        const key = prompt.match(/MENTION:(\w+):/)?.[1];
        const answer = key ? '[[MENTION:' + key + ':1]]\n请检查任务进度并回复。' : '请指明执行人。';
        options.onText(answer);
        return { stopReason: 'end_turn' };
      } }),
  });
  const messages = ['这件事交由 @_user_1 跟进，涉及 @_user_2 的代码', '再让他查一下', '再让他查一下', '再让他查一下'];
  for (const [i, request] of messages.entries()) {
    bridge.handle(event(request, { message_id: 'task-' + i, chat_id: i === 1 ? 'other' : 'group' }));
    await Promise.all([...bridge.queues.values()].map(q => q.chain));
  }
  assert.match(prompts[0], /实际收件人或执行人/);
  assert.match(prompts[2], /上一轮的本条第1个提及/);
  assert.doesNotMatch(prompts[2], /第2个提及/);
  assert.deepEqual(posts.map(post => post.flat().filter(tag => tag.tag === 'at').map(tag => tag.user_id)),
    [['ou_a'], [], ['ou_a'], []]);
  assert.equal(posts[0][1][0].text, '请检查任务进度并回复。');
});

test('verified mention candidates survive one clarification and then expire', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mention-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const posts = [], prompts = [];
  const bridge = new Bridge({ root, botId: 'ou_bot', config: { ...config, project: { workspaceMode: 'project-directory', path: root } },
    send: async () => {}, sendMarkdown: createMarkdownReply({ reply: async payload => {
      posts.push(JSON.parse(payload.data.content).zh_cn.content); return { code: 0 };
    } }),
    agentFactory: async options => ({ sessionId: 'test', close() {}, async cancel() {}, async setModel() {},
      async prompt(prompt) {
        prompts.push(prompt);
        const key = prompt.match(/MENTION:(\w+):/)?.[1];
        const index = prompts.length - 1;
        const answer = index === 1 ? `[[MENTION:${key}:?]]\n请明确要通知哪一个机器人。`
          : key ? `[[MENTION:${key}:1]]\n请检查并反馈当前是否还有任务在执行。` : '无法确认收件人。';
        options.onText(answer);
        return { stopReason: 'end_turn' };
      } }),
  });
  const messages = ['通知 @_user_1 检查是否还有任务', '通知群里的另一个机器人检查', '张三', '再通知他一次'];
  for (const [i, request] of messages.entries()) {
    bridge.handle(event(request, { message_id: 'clarify-' + i }));
    await Promise.all([...bridge.queues.values()].map(q => q.chain));
  }
  assert.match(prompts[1], /上一轮的本条第1个提及/);
  assert.match(prompts[2], /上一轮的本条第1个提及/);
  assert.doesNotMatch(prompts[3], /上一轮的本条第1个提及/);
  assert.deepEqual(posts.map(post => post.flat().filter(tag => tag.tag === 'at').map(tag => tag.user_id)),
    [['ou_a'], [], ['ou_a'], []]);
});
