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
