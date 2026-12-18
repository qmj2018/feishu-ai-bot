import assert from 'node:assert/strict';
import test from 'node:test';
import { createGroupMentionResolver, MAX_MENTION_GROUP_MEMBERS, sanitizeFeishuAtMarkup } from '../src/mention-reply.js';

function fixture({ users = '2', bots = '1', items = [
  { name: '祁梦军', member_id: 'ou_owner' }, { name: '张三', member_id: 'ou_zhangsan' },
], memberTotal = items.length, chatCode = 0, memberCode = 0, hasMore = false, limited = false } = {}) {
  const calls = { chat: 0, members: 0 };
  const chat: any = { get: async payload => {
    calls.chat++; assert.equal(payload.params.user_id_type, 'open_id');
    return { code: chatCode, data: { user_count: users, bot_count: bots } };
  } };
  const chatMembers: any = { get: async payload => {
    calls.members++; assert.equal(payload.params.page_size, MAX_MENTION_GROUP_MEMBERS);
    assert.equal(payload.params.member_id_type, 'open_id'); assert.equal(payload.params.check_security_conf, true);
    return { code: memberCode, data: { items, member_total: memberTotal, has_more: hasMore, trigger_security_conf_limit: limited } };
  } };
  return { calls, resolve: createGroupMentionResolver(chat, chatMembers) };
}

test('unique names become real mentions while code and email-like text stay literal', async () => {
  const f = fixture();
  const input = '请 @祁梦军 处理，邮箱 a@祁梦军.com。`@张三`\n```text\n@张三\n```\n再请 @张三 确认。';
  const result = await f.resolve('oc_group', input);
  assert.deepEqual(result, { markdown: '请 <at user_id="ou_owner"></at> 处理，邮箱 a@祁梦军.com。`@张三`\n```text\n@张三\n```\n再请 <at user_id="ou_zhangsan"></at> 确认。', notifyIds: [] });
  assert.deepEqual(f.calls, { chat: 1, members: 1 });
});

test('messages without prose mention syntax never query group or member information', async () => {
  const f = fixture();
  assert.deepEqual(await f.resolve('oc_group', '邮箱 user@example.com\n```text\n@祁梦军\n```'),
    { markdown: '邮箱 user@example.com\n```text\n@祁梦军\n```', notifyIds: [] });
  assert.deepEqual(f.calls, { chat: 0, members: 0 });
});

test('groups with 20 or more total members never query member open ids', async () => {
  const f = fixture({ users: '19', bots: '1' });
  const result = await f.resolve('oc_large', '请 @祁梦军 处理');
  assert.match(result.markdown, /仅支持总成员数少于 20 人/); assert.doesNotMatch(result.markdown, /<at /);
  assert.deepEqual(f.calls, { chat: 1, members: 0 });
});

test('unknown counts and incomplete member results fail closed', async () => {
  const unknown = fixture({ users: 'unknown' });
  assert.match((await unknown.resolve('oc_group', '@祁梦军 请处理')).markdown, /无法可靠确认群成员数/);
  assert.deepEqual(unknown.calls, { chat: 1, members: 0 });
  const incomplete = fixture({ hasMore: true });
  assert.match((await incomplete.resolve('oc_group', '@祁梦军 请处理')).markdown, /无法安全取得完整/);
  assert.deepEqual(incomplete.calls, { chat: 1, members: 1 });
});

test('duplicate display names remain plain text and explain why they were not mentioned', async () => {
  const items = [{ name: '张三', member_id: 'ou_first' }, { name: '张三', member_id: 'ou_second' }];
  const f = fixture({ users: '2', items });
  const result = await f.resolve('oc_group', '请 @张三 处理');
  assert.match(result.markdown, /^请 @张三 处理/); assert.match(result.markdown, /存在同名成员/); assert.doesNotMatch(result.markdown, /<at /);
});

test('model-provided Feishu at markup is escaped before any resolution', async () => {
  const f = fixture();
  const result = await f.resolve('oc_group', '<at user_id="ou_attacker">目标</at>');
  assert.deepEqual(result, { markdown: '&lt;at user_id="ou_attacker"&gt;目标&lt;/at&gt;', notifyIds: [] });
  assert.deepEqual(f.calls, { chat: 0, members: 0 });
  assert.equal(sanitizeFeishuAtMarkup('</AT>'), '&lt;/AT&gt;');
});

test('trusted notification ids use the same small-group gate and only target current members', async () => {
  const small = fixture();
  assert.deepEqual(await small.resolve('oc_group', '请确认', ['ou_owner', 'ou_missing', 'invalid']),
    { markdown: '请确认', notifyIds: ['ou_owner'] });
  assert.deepEqual(small.calls, { chat: 1, members: 1 });

  const large = fixture({ users: '19', bots: '1' });
  const suppressed = await large.resolve('oc_large', '请确认', ['ou_owner']);
  assert.match(suppressed.markdown, /仅支持总成员数少于 20 人/);
  assert.deepEqual(suppressed.notifyIds, []);
  assert.deepEqual(large.calls, { chat: 1, members: 0 });
});
