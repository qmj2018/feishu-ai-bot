import fs from 'node:fs';
import path from 'node:path';
import type { BridgeState } from './types.js';

export function taskName(input: string) {
  const text = input.trim().split(/[\r\n]/)[0].replace(/^\/tech-design\s+/, '')
    .replace(/^(?:麻烦你|请你|帮我|帮忙|请)\s*/, '').trim();
  if (!text || /密码|密钥|令牌|凭证|secret|password|token|api[-_ ]?key|bearer|https?:\/\/|[a-z0-9_-]{24,}/i.test(input)) return;
  const chars = Array.from(text);
  return chars.length > 24 ? chars.slice(0, 23).join('') + '…' : text;
}

const PAGE_SIZE = 20;

// Only project safe metadata. Engine IDs, paths and stored message IDs stay local.
export function sessionList(state: BridgeState, queues?: ReadonlyMap<string, unknown>) {
  const keys = new Set(Object.keys(state.sessions));
  // A task waiting for a scheduler slot may not have initialized its session yet.
  if (queues) for (const key of queues.keys()) keys.add(key);
  return [...keys].map(key => {
    const session = state.sessions[key];
    const scope = session?.scopeKey || key;
    return {
      id: key.slice(0, 8),
      scope: scope.slice(0, 8),
      provider: session?.provider === 'claude' ? 'claude' : 'codex',
      selected: (state.routes?.[scope] || scope) === key,
      busy: queues?.has(key),
    };
  });
}

export function savedSessions(root: string) {
  const file = path.join(root, 'sessions.json');
  if (!fs.existsSync(file)) return [];
  try {
    const state: BridgeState = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!state.sessions || typeof state.sessions !== 'object' || Array.isArray(state.sessions)) throw Error();
    return sessionList(state);
  } catch {
    throw new Error('会话文件读取失败，请检查 sessions.json 的格式和权限。');
  }
}

export function formatSessions(rows: ReturnType<typeof sessionList>, page?: number) {
  if (page !== undefined && (!Number.isSafeInteger(page) || page < 1)) return '用法：/sessions all [正整数页码]';
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  if (page && page > pages) return `共 ${pages} 页，请发送 /sessions all 1 查看首页。`;
  if (!rows.length) return '当前机器人尚无会话。';
  const shown = page ? rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE) : rows;
  const title = `当前机器人共 ${rows.length} 个会话` + (page
    ? `，执行中或排队中 ${rows.filter(row => row.busy).length} 个（第 ${page}/${pages} 页）`
    : '（本地快照，不含实时状态）');
  const lines = shown.map(row => [
    row.id, row.provider, `对话分组 ${row.scope}`, row.selected ? '已选中' : '',
    row.busy === undefined ? '' : row.busy ? '执行中/排队中' : '空闲',
  ].filter(Boolean).join(' · '));
  if (page && page < pages) lines.push(`下一页 /sessions all ${page + 1}`);
  return [title, ...lines].join('\n');
}
