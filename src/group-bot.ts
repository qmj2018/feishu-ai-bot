import fs from 'node:fs';
import path from 'node:path';
import { TaskScheduler } from './task-scheduler.js';
import { saveJson } from './storage.js';
import type { ChatMessage, RuntimeConfig } from './types.js';

type Peer = { id: string; name: string };
type Grant = { inviter: string; peers: Peer[] };
type BotAnswer = (question: string, repos: string[], signal: AbortSignal,
  agents?: RuntimeConfig['agents']) => Promise<string>;

const botId = /^(?:ou|cli|on|u)_[A-Za-z0-9_-]{1,100}$/;

export class GroupBots {
  private file: string;
  private grants = new Map<string, Grant>();
  private active = new Map<string, AbortController>();
  private recent = new Map<string, number[]>();
  constructor(root: string, private config: () => RuntimeConfig | undefined,
    private send: (id: string, text: string) => Promise<unknown>, private answer: BotAnswer,
    private internal: (chat: string) => Promise<boolean> = async () => false,
    private now: () => number = Date.now, private scheduler = new TaskScheduler()) {
    this.file = path.join(root, 'group-bots.json');
    if (fs.existsSync(this.file)) {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.grants = new Map(Object.entries(parsed));
    }
  }
  peers(chat: string) { return this.grants.get(chat)?.peers || []; }
  update(chat: string, inviter: string, peers: Peer[], enabled: boolean) {
    const clean = [...new Map(peers.filter(peer => botId.test(peer.id))
      .map(peer => [peer.id, { id: peer.id, name: peer.name.replace(/[\r\n]/g, ' ').trim().slice(0, 100) || '机器人' }])).values()];
    if (enabled) {
      const previous = this.grants.get(chat);
      const merged = new Map((previous?.peers || []).map(peer => [peer.id, peer]));
      clean.forEach(peer => merged.set(peer.id, peer));
      if (merged.size) this.grants.set(chat, { inviter, peers: [...merged.values()] });
    } else if (clean.length) {
      const previous = this.grants.get(chat);
      if (previous) {
        const removed = new Set(clean.map(peer => peer.id));
        const remaining = previous.peers.filter(peer => !removed.has(peer.id));
        if (remaining.length) this.grants.set(chat, { inviter, peers: remaining });
        else this.grants.delete(chat);
      }
    } else this.grants.delete(chat);
    this.active.get(chat)?.abort();
    saveJson(this.file, Object.fromEntries(this.grants));
  }
  allowed(chat: string, senderIds: string[], config = this.config()) {
    const grant = this.grants.get(chat);
    return !!grant && !!config?.feishu?.allowedUsers?.includes(grant.inviter)
      && Array.isArray(config.group?.guestRepos) && config.group.guestRepos.length > 0
      && config.group.guestRepos.every(repo => typeof repo === 'string' && path.isAbsolute(repo))
      && senderIds.some(id => grant.peers.some(peer => peer.id === id));
  }
  private rateLimited(chat: string, senderIds: string[]) {
    const now = this.now();
    const key = chat + '\0' + senderIds.slice().sort().join(',');
    const recent = (this.recent.get(key) || []).filter(time => time > now - 60_000);
    if (recent.length >= 3) return true;
    recent.push(now); this.recent.set(key, recent); return false;
  }
  async ask(message: ChatMessage, senderIds: string[]) {
    const { chat, text, id } = message;
    const config = this.config();
    if (!config || !this.allowed(chat, senderIds, config)) return;
    const grant = this.grants.get(chat);
    if (!await this.internal(chat) || this.grants.get(chat) !== grant) return;
    if (text.startsWith('/') || text.length > 2000) {
      await this.send(id, '机器人协作仅支持明确 @ 后的 2000 字以内只读问答，不执行命令。'); return;
    }
    if (this.rateLimited(chat, senderIds)) {
      await this.send(id, '机器人协作请求过于频繁，请一分钟后再试。'); return;
    }
    if (this.active.has(chat) || this.active.size >= 3) {
      await this.send(id, '当前已有机器人协作问答在执行，请稍后再试。'); return;
    }
    const controller = new AbortController();
    this.active.set(chat, controller);
    const repos = config.group!.guestRepos!;
    try {
      await this.scheduler.run({ signal: controller.signal }, async () => {
        const valid = async () => {
          if (controller.signal.aborted || !await this.internal(chat)) return false;
          const latest = this.config();
          return !controller.signal.aborted && latest && this.grants.get(chat) === grant
            && this.allowed(chat, senderIds, latest)
            && JSON.stringify(latest.group?.guestRepos) === JSON.stringify(repos);
        };
        if (!await valid()) return;
        let result: string;
        try { result = await this.answer(text, repos, controller.signal, config.agents); }
        catch { result = '机器人协作问答暂时不可用，请稍后重试。'; }
        if (await valid()) await this.send(id, result);
      });
    } finally { this.active.delete(chat); }
  }
  close() { for (const pending of this.active.values()) pending.abort(); }
}
