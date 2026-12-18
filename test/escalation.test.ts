import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Bridge } from '../src/bridge.js';
import { escalationTarget, parseEscalation } from '../src/escalation.js';

const owner = 'ou_owner';
const config = { feishu: { allowedUsers: [owner] }, agents: { escalationUserId: owner } };

test('escalation requires a standalone first line and a trusted target in scope', () => {
  assert.equal(escalationTarget(config), owner);
  assert.equal(escalationTarget(config, 'ou_else'), undefined);
  assert.equal(escalationTarget({ ...config, feishu: { allowedUsers: [] } }), undefined);
  assert.equal(parseEscalation('示例\n[[NEEDS_OWNER]]', true).needed, false);
  assert.equal(parseEscalation('[[NEEDS_OWNER]] 是标记', true).needed, false);
  assert.equal(parseEscalation('[[NEEDS_OWNER]]\n问题', false).needed, false);
  assert.deepEqual(parseEscalation(' [[NEEDS_OWNER]]\r\n问题', true), { needed: true, text: '问题' });
});

test('owner is mentioned only on blocked turns, failures and permission requests', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-alert-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const replies = [];
  let output = '完成，是否还要详情？';
  const bridge = new Bridge({ root, config: { ...config, project: { path: root, workspaceMode: 'project-directory' } },
    send: async (_, text) => replies.push({ text }),
    sendMarkdown: async (_, text, ids) => {
      replies.push({ text, ids });
      const match = text.match(/\/deny ([a-f0-9]+)/);
      if (match) bridge.broker.answer('/deny ' + match[1], owner, 'chat');
    },
    agentFactory: async options => ({ sessionId: 'test', close() {}, async cancel() {}, async setModel() {},
      async prompt(input) {
        assert.match(input, /NEEDS_OWNER/);
        if (output === 'error') throw Error('sensitive');
        if (output === 'permission') await options.requestPermission({ toolCall: { title: 'test' }, options: [{kind: 'allow_once', optionId: '1'}, {kind: 'reject_once', optionId: '2'}] });
        options.onText(output);
        return { stopReason: 'end_turn' };
      } }),
  });
  const run = async () => {
    bridge.handle({ sender: { sender_type: 'user', sender_id: { open_id: owner } },
      message: { message_id: 'm' + replies.length, chat_id: 'chat', chat_type: 'p2p', message_type: 'text', content: '{"text":"task"}' } });
    await Promise.all([...bridge.queues.values()].map(q => q.chain));
  };
  await run();
  assert.deepEqual(replies[0], { text: output, ids: undefined });
  output = '[[NEEDS_OWNER]]\n请确认目标分支。';
  await run();
  assert.deepEqual(replies[1], { text: '请确认目标分支。', ids: [owner] });
  output = 'error';
  await run();
  assert.deepEqual(replies[2].ids, [owner]);
  assert.doesNotMatch(replies[2].text, /sensitive/);
  output = 'permission';
  await run();
  assert.match(replies[3].text, /权限确认/);
  assert.deepEqual(replies[3].ids, [owner]);
  assert.equal(replies[4].ids, undefined);
});
