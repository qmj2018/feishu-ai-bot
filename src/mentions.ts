import type { FeishuMessageEvent } from './types.js';

type Mention = NonNullable<NonNullable<FeishuMessageEvent['message']>['mentions']>[number];

export function resolveMentions(input: string, mentions: Mention[], botId?: string, notify = false) {
  const entries = new Map(mentions.filter(m => m.key).map(m => [m.key, m]));
  if (!entries.size) return { text: input.trim() };
  // Replace placeholders in one pass so a member name cannot introduce a second mention.
  const pattern = [...entries.keys()].sort((a, b) => b.length - a.length)
    .map(key => key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const targets = new Set<string>();
  const people: { id: string; name: string }[] = [];
  const marked = input.replaceAll('\u0000', '').replace(new RegExp(pattern, 'g'), key => {
    const member = entries.get(key)!;
    const id = member.id?.open_id;
    if (!id || id === botId || !/^ou_[\w-]{1,100}$/.test(id)) return '';
    people.push({ id, name: member.name?.replace(/[\r\n]/g, ' ').trim() || '群成员' });
    return '\u0000';
  });
  let index = 0;
  const text = marked.replace(/\0(?:[ \t、,，和及与]*\0)*/g, (group, offset) => {
    const before = marked.slice(0, offset).trimEnd();
    const after = marked.slice(offset + group.length).trimStart();
    const requested = /(?:通知|提醒|告知|转告|抄送|mention|@)(?:一下)?\s*[:：]?$/i.test(before)
      || /^(?:告知|通知|提醒|转告|发送|同步)(?:一下)?(?:他|她|他们)?(?:审查|审核|执行|处理|检查|任务)?(?:结果|结论|进度|报告)/.test(after)
      || (/(?:完成后|结束后|审查后|回复时|然后)\s*$/.test(before) && /^[。！!]*$/.test(after));
    const negative = /(?:不要|不用|不必|不需要|不想|不再|不通知|别|勿|无需|禁止|取消|避免)[^。！？\n]*$/.test(before)
      || /^(?:不用|不需要|无需|不要|吗|么|[?？])/.test(after);
    return group.replace(/\0/g, () => {
      const person = people[index++];
      if (notify && requested && !negative) targets.add(person.id);
      return '@' + person.name;
    });
  }).trim();
  return targets.size ? { text, notifyIds: [...targets] } : { text };
}
