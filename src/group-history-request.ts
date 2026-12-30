const HOUR = 3600_000;
export const RETENTION_MS = 7 * 24 * HOUR;
export const MAX_PER_CHAT = 100;

export interface HistoryRange {
  since: number;
  before: number;
  limit: number;
  hours: number;
  automatic?: boolean;
}

// Normalize a range to “最近” before checking the surrounding intent.
const rangePattern = /(?<![0-9零一二两三四五六七八九十百])(?:最近|过去|近|最新|最后|最多|前面|之前|前|上|只看|只取|取|限定)?([0-9零一二两三四五六七八九十百]+)个?(小时|天|条|分钟|周|月)(?:以内|之内|内)?/g;
const action = /^(?:麻烦|请|帮我|帮忙|给我|你|先|再){0,5}(?:分析|读|获取|调取|补拉|拉取|翻|查看|看|回查|回看|回顾|总结|归纳|梳理|复盘|回溯|查|结合|根据|参考|回忆)/;
const history = /(?:历史|之前|前面|上面|刚才|最近|今天|昨天|本群|群里|群内|这段|过去)的?(?:群聊?|聊天|讨论)?(?:消息|对话|讨论|聊天)|聊天记录|群聊记录|群消息|群聊历史|群历史|历史会话|话题的?(?:历史|讨论|消息|上下文)|(?:群聊|聊天|讨论|对话|本群|前面|之前|上面|刚才)的?上下文|(?:前面|之前|上面|刚才)的?(?:发言|内容|聊的|说的)/;

function numberValue(value: string) {
  if (/^\d+$/.test(value)) return Number(value);
  if (value === '一百') return 100;
  const digits = '零一二三四五六七八九';
  const normalized = value.replace(/两/g, '二');
  if (normalized.length === 1 && normalized !== '十') return digits.indexOf(normalized);
  const tens = /^([一二三四五六七八九]?)十([一二三四五六七八九]?)$/.exec(normalized);
  return tens ? 10 * digits.indexOf(tens[1] || '一') + digits.indexOf(tens[2] || '零') : NaN;
}

export function declinesHistory(text: string) {
  return /(?:不要|不用|无需|不必|不想|禁止|不需要|勿|别|不允许|不能|不再|不应|不去|不许|不)(?:再|去|自动|主动|帮我|尝试|直接|随便|擅自|继续|向前|使用|调用|进行|任何|\s){0,6}(?:读|获取|拉|查|看|回|翻|分析|参考|总结|结合|访问|历史|群消息|前面|上下文|调取)/.test(text);
}

function wantsHistory(text: string, counted: boolean) {
  if (declinesHistory(text) || /不要|不用|无需|不必|不想|别再|别去|^别|禁止|不需要|勿|其他群|别的群|另一个群/.test(text)) return false;
  if (/^(?:请问)?(?:如何|怎么|能否|能不能|是否可以|可不可以)|是否支持|支持.*(?:历史|消息)|(?:开发|实现|增加|添加|接入|如何|怎么).*(?:回查|读取|查看|查询|总结|历史消息|群消息|聊天记录|群聊记录)|(?:能否|可否|有没有权限|能不能|是否可以|你能|你可以|你会).*(?:吗|么|嘛|[?？])/.test(text)) return false;
  return text.split(/[，。！？；,!?;]/).some(part => {
    if (/功能|接口|权限|能力|示例|脚本|正则|测试用例|翻译|怎么实现|开关|代码实现|配置项/.test(part)) return false;
    if (action.test(part) && (history.test(part) ||
        /(?:读|读取|查看|回查|翻看|看看|看下|查询|总结|回顾|拉取)(?:一下)?(?:群聊?)?历史$/.test(part))) return true;
    const question = part.replace(action, '').replace(/^(?:一下|下|看|问)?/, '');
    if (/^(?:请问|今天|昨天|最近){0,2}(?:群里|本群|当前群|群内|群聊|话题|大家|最近|刚才|前面|之前)(?:最近|刚才|之前|大家|都|在|的|又){0,5}(?:聊|讨论|说)(?:了|过|的|些)*(?:什么|啥|哪些)/.test(question)) return true;
    if (/^(?:最近|前面|之前|上面|刚才|今天|昨天)的?(?:群聊?|聊天)?(?:消息|聊天记录|对话|讨论)(?:里|中)?(?:讲了|说了|都说了|提到|有|是)(?:什么|哪些|啥)/.test(part)) return true;
    return counted && /^(?:请|帮我|给我|请帮我)?(?:总结|查看|看看|看下|看一下|查询|回查|回顾|梳理|回看|查一下|读取|读)?(?:一下)?(?:本群|群里|群内|当前话题)?最近的?(?:群聊?|聊天)?(?:消息|聊天记录|讨论|对话)?$/.test(part);
  });
}

export function historyRange(text: string, createdAt?: number): HistoryRange | string | undefined {
  // Never infer a request from quoted examples or pasted code.
  if (text.length > 2000) return;
  const request = text.normalize('NFKC').replace(/“[^”]*”|「[^」]*」|"[^"]*"|\x60[^\x60]*\x60/g, ' ').replace(/\s+/g, '');
  let hours: number | undefined, limit: number | undefined;
  const now = Date.now();
  const asked = Math.min(createdAt || now, now);
  const midnight = Math.floor((asked + 8 * HOUR) / (24 * HOUR)) * 24 * HOUR - 8 * HOUR;
  const clock = /(?:今天|昨天)?(\d{1,2})(?::(\d{2})|点)(?:到|至|[-~])(\d{1,2})(?::(\d{2})|点)/.exec(request);
  const normalized = clock ? request.replace(clock[0], '最近') : request;
  const intent = normalized.replace(/半小时/g, '30分钟').replace(rangePattern, (_, value: string, unit: string) => {
    const n = numberValue(value);
    if (unit === '条') limit = limit === undefined ? n : NaN;
    else if (hours !== undefined) hours = NaN;
    else hours = unit === '分钟' ? n / 60 : unit === '小时' ? n : unit === '天' ? n * 24 : NaN;
    return '最近';
  });
  if (!wantsHistory(intent, limit !== undefined)) return;
  let before = asked;
  const day = normalized.match(/今天|昨天/g);
  if (clock) {
    const start = midnight - (clock[0].startsWith('昨天') ? 24 * HOUR : 0);
    const time = (h: string, m = '0') => +h < 24 && +m < 60 ? start + (+h * 60 + +m) * 60000 : NaN;
    before = Math.min(asked, time(clock[3], clock[4]));
    hours = day || hours !== undefined ? NaN : (before - time(clock[1], clock[2])) / HOUR;
  } else if (day) {
    hours = hours !== undefined || day.length !== 1 ? NaN : day[0] === '昨天' ? 24 : (before - midnight) / HOUR;
    if (day[0] === '昨天') before = midnight;
  }
  hours ??= RETENTION_MS / HOUR;
  limit ??= 10;
  if (!(hours > 0 && hours <= RETENTION_MS / HOUR && limit >= 1 && limit <= MAX_PER_CHAT)
      || /[0-9]+[:点时]|[0-9]+[.\-到至~][0-9]+|前天|本周|上周|上午|下午|晚上|小时前|天前|分钟前/.test(normalized)) {
    return '未读取群历史。请提示用户按最近多少分钟、小时、天（最多 7 天）、今天、昨天、今天09:00至11:00或条数（1 至 100）指定范围，可同时指定一个时间范围和一个条数。';
  }
  return { before, since: Math.max(before - hours * HOUR, now - RETENTION_MS), limit, hours };
}
