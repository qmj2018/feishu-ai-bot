import crypto from 'node:crypto';
import { MAX_CONCURRENT_TASKS, MAX_GUESTS_PER_CHAT, MAX_SESSION_TASKS } from './task-scheduler.js';
import type { Card, CardCallback, ChatMessage, CodexMode, HelpSettings } from './types.js';

const defaultTitle = '帮助与操作';
const defaultIntro = '直接发送消息开始任务，忙碌时可选择排队或并行。';
const commands = `/usage · 查看用量
/models · 切换模型
/sessions · 切换会话
/project · 查看或切换项目子目录
/dev 仓库名 任务 · 独立分支并行开发
/permissions · 权限设置
/new · 新建会话（重置上下文，忙碌时排队）
/cancel · 停止当前任务（不清空排队任务）

/help all · 更多用法，包含审批和忙碌选择
群聊请先 @ 机器人。白名单用户可用 /group-access 管理成员只读问答，用 /bot-access 管理机器人只读协作。`;

export const CHAT_HELP_DETAILS = `飞书机器人指令

帮助与状态
/help（或 help）：打开可点击的帮助卡片；/help all 查看全部用法。
/usage：查看 Codex 账号额度和当前会话上下文用量；任务执行期间也可查询，Claude 暂不支持。

任务与会话
直接发送文字：交给当前会话处理。有任务执行时，会提示选择排队、开新会话并行或取消新消息。
页面调试：发送“打开 http://localhost:5173，检查控制台错误并截图”。可指定视口、点击目标和等待元素，每次最多回传 3 张截图。
也可以要求“把项目里的 preview.jpg 发给我”，支持 PNG 和 JPEG 图片。
/tech-design [PRD 链接、方案链接或需求]：结合当前工作区讨论技术方案。需要成稿时可补充“直接写成评审文档”。
/cancel：请求取消当前会话正在执行的任务；不取消排队任务或其他并行会话。
/new：等本会话前面的任务结束后开始新会话，重置上下文及本会话的模型、权限选择。
/project 查看当前项目，/project <项目名> 切到工作目录下的同名子目录，/project . 返回根目录。仅目录模式支持。
/project maas-fe 修改首页 · 切到已有项目并执行任务。
可写目录模式下，私聊默认沿用当前目录和会话，群聊可自动按仓库准备工作树。/dev 仓库名 任务 可显式新建工作树和会话。
/readonly 任务 · Codex 本轮只读。/write 任务 · 本轮沿用会话权限，不会提权。
/sessions（或 /session）：查看你在当前对话、线程中的会话编号、名称和执行状态。\n/rename 新名称 · 修改当前会话名称，最多 32 个字符。
/sessions all [页码]：负责人私聊查看当前机器人全部工作会话及状态，不能跨对话切换。
/session <会话编号>：切换后续消息使用的会话，不中断其他任务。编号为 /sessions 显示的 8 位字符。

模型
/models：显示 Codex 和 Claude 模型选择卡片。
/models codex：只显示 Codex 模型及推理强度选项。
/models claude：只显示 Claude 模型选项，需要本机已安装并登录 Claude Code。
/model 是 /models 的别名；选择仅影响当前会话，并按任务顺序生效。

Codex 权限
/permissions：查看当前权限及切换方法。
/permissions read-only：只读，越过沙箱边界时审批。
/permissions agent：可修改工作空间，越界或联网时审批。
/permissions full-access：Full Access，可访问工作空间外文件和网络，无需逐次审批。
full-access 也可写成 agent-full-access。权限设置按会话保存，切换在当前任务结束后、下一条 Codex 任务中生效，不影响 Claude。

单次工具审批
/approve <令牌>：允许对应工具操作一次。
/deny <令牌>：拒绝对应工具操作。
请使用机器人权限提示中的令牌；仅原发起人在原聊天中可操作，5 分钟未答复自动拒绝。

忙碌时的新消息选择
优先点击选择卡片；也可使用提示中的令牌发送：
/task <令牌> queue：在原会话排队等待。
/task <令牌> parallel：新建独立上下文并行处理，后续消息切到新会话，原任务继续。
/task <令牌> discard：取消这条待选择消息，不影响原任务。
选择有效期 10 分钟，重启后失效。并行会话继承模型和权限；目录模式中，同一目录或父子目录的可写任务按顺序执行。不同项目或独立 worktree 可并行。

使用说明
话题内 @ 机器人可接着聊，自动参考最近 7 天最多 20 条同话题公开消息。发送“忽略上下文”可跳过本轮自动回查。
群聊需要 @ 机器人，指令仅对白名单用户生效。每会话最多 ${MAX_SESSION_TASKS} 条运行中/排队任务，机器人同时执行最多 ${MAX_CONCURRENT_TASKS} 个任务，单群访客并发上限为 ${MAX_GUESTS_PER_CHAT}。
/bot-access on 并真实 @ 指定机器人：允许它在本内部群明确 @ 当前机器人后发起只读问答；/bot-access off 关闭。
任务执行上限 2 小时，执行中每 5 分钟提醒一次。超时后会保留会话和已有文件修改；切回原会话发送“继续”即可续接，不要用 /new 恢复旧上下文。`;

export function helpText(help?: HelpSettings, details = false) {
  if (details) return help?.details ? `${help.details}\n\n${CHAT_HELP_DETAILS}` : CHAT_HELP_DETAILS;
  return `${help?.title || defaultTitle}\n${help?.intro || defaultIntro}\n\n${commands}`;
}

export const CHAT_HELP = helpText();

export type HelpPage = 'main' | 'sessions' | 'permissions' | 'details';
type HelpAction = { command: string } | { page: HelpPage };
interface HelpEntry {
  message: ChatMessage; key: string; scopeKey: string; expires: number; messageId?: string;
  actions: Map<string, HelpAction>; used: Set<string>;
}
interface HelpRequest {
  help?: HelpSettings;
  message: ChatMessage; key: string; scopeKey: string; page?: HelpPage; running: boolean; codexMode: CodexMode;
  sessions: { key: string; name?: string; running: boolean }[];
}

const modeLabels: Record<CodexMode, string> = { 'read-only': '只读', agent: '工作空间读写', 'agent-full-access': '完全访问（Full Access）' };
export class HelpCards {
  entries = new Map<string, HelpEntry>();
  create({ message, key, scopeKey, help, page = 'main', running, codexMode, sessions }: HelpRequest) {
    for (const [token, entry] of this.entries) if (entry.expires <= Date.now()) this.entries.delete(token);
    while (this.entries.size >= 200) this.entries.delete(this.entries.keys().next().value!);
    const token = crypto.randomBytes(24).toString('hex');
    const entry: HelpEntry = { message, key, scopeKey, expires: Date.now() + 10 * 60_000, actions: new Map(), used: new Set() };
    this.entries.set(token, entry);
    const register = (id: string, action: HelpAction) => { entry.actions.set(id, action); return id; };
    const button = (label: string, id: string, action: HelpAction, type: 'default' | 'primary' | 'danger' = 'default') => ({
      tag: 'button', text: { tag: 'plain_text', content: label }, type,
      value: { action: 'help.select', token, choice: register(id, action) },
    });
    const titles = { main: help?.title || defaultTitle, sessions: '切换会话', permissions: 'Codex 权限设置', details: '更多用法' };
    const card: Card = { config: { wide_screen_mode: true }, header: { title: { tag: 'plain_text', content: titles[page] }, template: 'blue' }, elements: [] };
    const description = (text: string) => card.elements.push({ tag: 'div', text: { tag: 'plain_text', content: text } });
    let fallback = helpText(help, page === 'details');
    if (page === 'main') {
      description(`${help?.intro || defaultIntro}\n当前会话：${sessions.some(s => s.key === key) ? key.slice(0, 8) : '尚未建立'} · ${running ? '执行中 / 排队中' : '空闲'}。`);
      card.elements.push({ tag: 'action', actions: [
        button('查看用量', 'usage', { command: '/usage' }), button('切换模型', 'models', { command: '/models' }), button('切换会话', 'sessions', { page: 'sessions' }),
      ] }, { tag: 'action', actions: [
        button('权限设置', 'permissions', { page: 'permissions' }), button('新建会话', 'new', { command: '/new' }), button('停止任务', 'cancel', { command: '/cancel' }, 'danger'),
      ] });
      description('新建会话会重置上下文（忙碌时排队）；停止任务只取消当前任务。');
      card.elements.push({ tag: 'action', actions: [button('更多用法', 'details', { page: 'details' })] });
    } else if (page === 'permissions') {
      description(`当前：${modeLabels[codexMode]}。只影响当前 Codex 会话，下一个任务生效。`);
      card.elements.push({ tag: 'action', actions: [{ tag: 'select_static', placeholder: { tag: 'plain_text', content: '选择权限' },
        options: [
          ['read-only', '只读 · 越界需审批'], ['agent', '工作空间读写 · 越界或联网需审批'], ['full-access', '完全访问 · 文件和网络不受沙箱限制，无需审批'],
        ].map(([mode, label]) => ({ text: { tag: 'plain_text', content: label }, value: register(mode, { command: `/permissions ${mode}` }) })),
        value: { action: 'help.select', token },
      }] });
      fallback = `当前 Codex 权限：${modeLabels[codexMode]}\n/permissions read-only · 只读\n/permissions agent · 工作空间读写\n/permissions full-access · 完全访问（无需逐次审批）`;
    } else if (page === 'sessions') {
      const shown = sessions.slice(-100);
      description(shown.length ? '选择后，后续消息使用该会话；其他任务继续运行。' : '尚未建立会话，直接发送消息即可开始。');
      if (sessions.length > shown.length) description('显示最近 100 个会话；完整列表可发送 /sessions 查看。');
      const options = shown.map(s => ({ text: { tag: 'plain_text', content: `${s.key === key ? '当前 · ' : ''}${s.key.slice(0, 8)} · ${s.name || '未命名'} · ${s.running ? '执行中 / 排队中' : '空闲'}` },
        value: register(s.key, { command: `/session ${s.key.slice(0, 8)}` }) }));
      if (options.length) card.elements.push({ tag: 'action', actions: [{ tag: 'select_static', placeholder: { tag: 'plain_text', content: '选择会话' }, options, value: { action: 'help.select', token } }] });
      fallback = shown.length ? shown.map(s => `/session ${s.key.slice(0, 8)} · ${s.name || '未命名'} · ${s.running ? '执行中 / 排队中' : '空闲'}`).join('\n') : '尚未建立会话，直接发送消息即可开始。';
    } else { description(fallback); }
    if (page !== 'main') card.elements.push({ tag: 'action', actions: [button('返回帮助', 'back', { page: 'main' })] });
    description('仅发起人可用，10 分钟有效。重复操作或切换会话后，请重新发送 /help。');
    return { token, entry, card, fallback };
  }
  lookup(data: CardCallback, allowedUsers?: string[]) {
    const token = data.action?.value?.token;
    const entry = token ? this.entries.get(token) : undefined;
    const choice = data.action?.value?.choice ?? data.action?.option;
    if (!entry || data.action?.value?.action !== 'help.select' || entry.expires <= Date.now()
      || !allowedUsers?.includes(data.operator?.open_id || '') || data.operator?.open_id !== entry.message.owner
      || data.context?.open_chat_id !== entry.message.chat || !entry.messageId || data.context?.open_message_id !== entry.messageId
      || typeof choice !== 'string' || entry.used.has(choice)) return null;
    const action = entry.actions.get(choice);
    return action ? { entry, choice, action } : null;
  }
}
