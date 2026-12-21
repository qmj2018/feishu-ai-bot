const HOUR = 3600_000;
export const RETENTION_MS = 7 * 24 * HOUR;
export const MAX_PER_CHAT = 100;

export interface HistoryRange {
  since: number;
  before: number;
  limit: number;
  hours: number;
}

// Normalize a range to “最近” before checking the surrounding intent.
const rangePattern = /(?:最近|过去|近|最新|最后|最多|上|只看|只取)([0-9零一二两三四五六七八九十百]+)个?(小时|天|条|分钟|周|月)(?:以内|之内|内)?/g;
const action = /分析|读取|查看|回查|翻看|回看|回顾|总结|归纳|梳理|复盘|回溯|查一下|查查|查询|看看|看下|看一下|结合|根据|参考|翻一下|翻翻|读一下|读读|读(?=历史|群|之前|上面|上下文)/;
const history = /(?:历史|之前|前面|上面|刚才|最近|今天|昨天|本群|群里|群内|这段|过去)(?:的|\d+条)?(?:群聊?|聊天|讨论)?(?:消息|记录|对话|讨论|聊天)|聊天记录|群聊记录|群消息|群聊历史|群历史|历史会话|(?:这个|本|当前)?话题(?:的)?(?:历史|讨论|消息|上下文)|(?:群聊|聊天|讨论|对话|本群)上下文/;
const context = /(?:分析|读取|查看|翻看|回看|看看|看下|看一下|结合|根据|参考|总结|梳理|读)(?:一下)?(?:前面|之前|上面|刚才|历史|当前)?的?上下文|^上下文(?:帮我|请)?(?:分析|总结)/;

function numberValue(value: string) {
  if (/^\d+$/.test(value)) return Number(value);
  if (value === '一百') return 100;
  const digits = '零一二三四五六七八九';
  const normalized = value.replace(/两/g, '二');
  if (normalized.length === 1 && normalized !== '十') return digits.indexOf(normalized);
  const tens = /^([一二三四五六七八九]?)十([一二三四五六七八九]?)$/.exec(normalized);
  return tens ? 10 * digits.indexOf(tens[1] || '一') + digits.indexOf(tens[2] || '零') : NaN;
}

function wantsHistory(text: string, ranged: boolean) {
  if (/不要|不用|无需|别再|^别|禁止|不需要|请勿|别看|别读|别分析|不(?:读取|查看|分析|翻看|查阅|回查)/.test(text)) return false;
  if (/(?:是否支持|支持|开发|实现|增加|添加|接入|如何|怎么).*(?:回查|读取|查看|查询|总结|历史消息|群消息|聊天记录|群聊记录)/.test(text)) return false;
  if (/^(?:请问)?你(?:能|可以|会|支持).*(?:吗|么|嘛)[?。!]*$/.test(text)) return false;
  const parts = text.split(/[，。！？；,!?;]/).filter(Boolean);
  return parts.some(part => {
    if (/^(?:你)?(?:如何|怎么|是否支持)|(?:能力|功能|接口|权限)(?:吗|么|呢|嘛)?$/.test(part)) return false;
    if (context.test(part) || (action.test(part) && history.test(part))) return true;

    // Questions about the conversation itself do not need an explicit “查看”.
    const chat = /群里|本群|群内|群聊|话题|大家/.test(part);
    const discussion = /(?:聊|讨论|说)(?:了|过|的|些)*(?:什么|啥|哪些)/.test(part);
    if (discussion && (chat || /^最近(?:都|在|都在)?(?:聊|讨论|说)/.test(part))) return true;
    if (!ranged) return false;
    if (chat && /(?:有什么|有啥|有哪些|发生了什么|发生了啥|有何)(?:进展|结论|决定|消息|讨论|共识|变化|事|$)/.test(part)) return true;
    if (chat && action.test(part) && /讨论|聊了|说了|进展|结论|消息/.test(part)) return true;
    if (/最近的?(?:群聊?|聊天)?(?:消息|聊天记录|对话|讨论)(?:里|中)?(?:讲了|说了|提到|有|是)(?:什么|哪些|啥)/.test(part)) return true;
    // A short standalone request may omit “群消息”. Never infer this from a time clause in a longer task.
    return parts.length === 1 && /^(?:请|帮我|给我|请帮我)?(?:总结|查看|看看|看下|看一下|查询|回查|回顾|梳理|回看|查一下)?(?:一下)?(?:本群|群里|群内|当前话题)?最近的?(?:群聊?|聊天)?(?:消息|记录|讨论|对话)?$/.test(part);
  });
}

export function historyRange(text: string, createdAt?: number): HistoryRange | string | undefined {
  const request = text.normalize('NFKC').replace(/\s+/g, '');
  let hours: number | undefined, limit: number | undefined;
  const intent = request.replace(rangePattern, (_, value: string, unit: string) => {
    const n = numberValue(value);
    if (unit === '条') limit = limit === undefined ? n : NaN;
    else if (unit === '小时' || unit === '天') hours = hours === undefined ? n * (unit === '天' ? 24 : 1) : NaN;
    else hours = NaN;
    return '最近';
  });
  if (!wantsHistory(intent, hours !== undefined || limit !== undefined)) return;
  hours ??= RETENTION_MS / HOUR;
  limit ??= MAX_PER_CHAT;
  if (!(hours >= 1 && hours <= RETENTION_MS / HOUR && limit >= 1 && limit <= MAX_PER_CHAT)) {
    return '未读取群历史。请提示用户按小时（1 至 168）、天（1 至 7）或条数（1 至 100）指定范围，可同时指定一个时间范围和一个条数。';
  }
  const now = Date.now();
  const before = Math.min(createdAt || now, now);
  return { before, since: Math.max(before - hours * HOUR, now - RETENTION_MS), limit, hours };
}
