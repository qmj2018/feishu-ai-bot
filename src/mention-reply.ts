import type { Client } from '@larksuiteoapi/node-sdk';

export const MAX_MENTION_GROUP_MEMBERS = 20;

type ChatApi = Pick<Client['im']['v1']['chat'], 'get'>;
type ChatMembersApi = Pick<Client['im']['v1']['chatMembers'], 'get'>;
export interface GroupMentionResolution { markdown: string; notifyIds: string[] }
export type GroupMentionResolver = (chatId: string, markdown: string, notifyIds?: string[]) => Promise<GroupMentionResolution>;

const openId = /^ou_[A-Za-z0-9_-]+$/;
const emailPrefix = /[A-Za-z0-9._%+-]/;
const mentionBoundary = /[\s.,!?;:，。！？、；：（）()\[\]{}<>《》"'“”‘’/\\|]/u;

function count(value: unknown) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
}

export function sanitizeFeishuAtMarkup(markdown: string) {
  return markdown.replace(/<(\s*\/?\s*at\b[^>]*)>/giu, '&lt;$1&gt;');
}

function mapInlineCode(line: string, transform: (text: string) => string) {
  let result = '', start = 0, marker = 0;
  for (let index = 0; index < line.length;) {
    if (line[index] !== '`') { index++; continue; }
    let end = index + 1;
    while (line[end] === '`') end++;
    const run = end - index;
    if (!marker) {
      result += transform(line.slice(start, index)) + line.slice(index, end);
      marker = run; start = end;
    } else if (run === marker) {
      result += line.slice(start, end);
      marker = 0; start = end;
    }
    index = end;
  }
  return result + (marker ? line.slice(start) : transform(line.slice(start)));
}

function mapProse(markdown: string, transform: (text: string) => string) {
  let fence = '';
  return (markdown.match(/[^\n]*\n|[^\n]+$/g) || []).map(line => {
    const plain = line.replace(/\r?\n$/, '');
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(plain);
    if (fence) {
      if (match && match[1][0] === fence[0] && match[1].length >= fence.length && !match[2].trim()) fence = '';
      return line;
    }
    if (match) { fence = match[1]; return line; }
    return mapInlineCode(line, transform);
  }).join('');
}

function hasPotentialMention(markdown: string) {
  let found = false;
  mapProse(markdown, text => {
    for (let index = text.indexOf('@'); index >= 0; index = text.indexOf('@', index + 1)) {
      if (!index || !emailPrefix.test(text[index - 1])) { found = true; break; }
    }
    return text;
  });
  return found;
}

function warning(markdown: string, message: string) {
  return `${markdown.trimEnd()}\n\n> ${message}`;
}

function replaceMentions(markdown: string, entries: Map<string, string[]>) {
  const names = [...entries.keys()].sort((a, b) => b.length - a.length);
  const duplicates = new Set<string>();
  const rendered = mapProse(markdown, text => {
    let result = '';
    for (let index = 0; index < text.length;) {
      if (text[index] !== '@' || (index && emailPrefix.test(text[index - 1]))) {
        result += text[index++]; continue;
      }
      const name = names.find(candidate => {
        if (!text.startsWith(candidate, index + 1)) return false;
        const next = text[index + 1 + candidate.length];
        return next === undefined || mentionBoundary.test(next);
      });
      if (!name) { result += text[index++]; continue; }
      const ids = entries.get(name)!;
      if (ids.length === 1) result += `<at user_id="${ids[0]}"></at>`;
      else { result += `@${name}`; duplicates.add(name); }
      index += name.length + 1;
    }
    return result;
  });
  return duplicates.size
    ? warning(rendered, `未执行对“${[...duplicates].join('、')}”的真实 @：群内存在同名成员，不能安全确定目标。`)
    : rendered;
}

export function createGroupMentionResolver(chat: ChatApi, chatMembers: ChatMembersApi): GroupMentionResolver {
  return async (chatId, input, requestedIds = []) => {
    const markdown = sanitizeFeishuAtMarkup(input);
    const notifyIds = [...new Set(requestedIds)].filter(id => openId.test(id));
    const namedMention = hasPotentialMention(markdown);
    if (!namedMention && !notifyIds.length) return { markdown, notifyIds: [] };
    try {
      const info = await chat.get({ path: { chat_id: chatId }, params: { user_id_type: 'open_id' } });
      const users = count(info.data?.user_count), bots = count(info.data?.bot_count);
      if (info.code || users === undefined || bots === undefined) {
        return { markdown: warning(markdown, '未执行真实 @：无法可靠确认群成员数。'), notifyIds: [] };
      }
      if (users + bots >= MAX_MENTION_GROUP_MEMBERS) {
        return { markdown: warning(markdown, `未执行真实 @：仅支持总成员数少于 ${MAX_MENTION_GROUP_MEMBERS} 人的群聊；如需调整规则，请由祁梦军确认。`), notifyIds: [] };
      }
      const listed = await chatMembers.get({ path: { chat_id: chatId }, params: {
        member_id_type: 'open_id', page_size: MAX_MENTION_GROUP_MEMBERS, check_security_conf: true,
      } });
      const total = count(listed.data?.member_total), items = listed.data?.items;
      if (listed.code || total === undefined || total !== users || total >= MAX_MENTION_GROUP_MEMBERS
        || listed.data?.has_more || listed.data?.trigger_security_conf_limit || !Array.isArray(items) || items.length !== total) {
        return { markdown: warning(markdown, '未执行真实 @：无法安全取得完整的小群成员列表。'), notifyIds: [] };
      }
      const entries = new Map<string, string[]>();
      const memberIds = new Set<string>();
      for (const item of items) {
        const name = item.name?.trim(), id = item.member_id;
        if (!name || !id || !openId.test(id)) continue;
        memberIds.add(id);
        const ids = entries.get(name) || [];
        if (!ids.includes(id)) ids.push(id);
        entries.set(name, ids);
      }
      const rendered = namedMention ? replaceMentions(markdown, entries) : markdown;
      const inlineIds = new Set([...rendered.matchAll(/<at user_id="(ou_[A-Za-z0-9_-]+)"><\/at>/g)].map(match => match[1]));
      return { markdown: rendered, notifyIds: notifyIds.filter(id => memberIds.has(id) && !inlineIds.has(id)) };
    } catch {
      return { markdown: warning(markdown, '未执行真实 @：群成员校验失败或当前应用缺少所需权限。'), notifyIds: [] };
    }
  };
}
