import type { Client } from '@larksuiteoapi/node-sdk';

export interface WorkingReaction {
  add(messageId: string): Promise<string | undefined>;
  remove(messageId: string, reactionId: string): Promise<void>;
}

// Start the request immediately. A late response still needs cleanup if the work
// has already finished or been cancelled.
export function startWorkingReaction(api: WorkingReaction | undefined, messageId: string, signal?: AbortSignal) {
  const pending = (async () => {
    try { return await api?.add(messageId); }
    catch { console.error('无法添加执行状态表情，请检查 im:message.reactions:write_only 权限及网络。'); }
  })();
  let cleanup: Promise<void> | undefined;
  function stop() {
    signal?.removeEventListener('abort', stop);
    return cleanup ??= pending.then(async reactionId => {
      if (!reactionId) return;
      try { await api?.remove(messageId, reactionId); }
      catch { console.error('无法移除执行状态表情，请检查 im:message.reactions:write_only 权限及网络。'); }
    });
  }
  signal?.addEventListener('abort', stop, { once: true });
  return stop;
}

// Use the bot's own reaction record so other people's reactions remain intact.
export function createWorkingReaction(api: Pick<Client['im']['v1']['messageReaction'], 'create' | 'delete'>): WorkingReaction {
  return {
    async add(messageId) {
      const result = await api.create({ path: { message_id: messageId },
        data: { reaction_type: { emoji_type: 'Typing' } } });
      if (result.code || !result.data?.reaction_id) {
        throw new Error(`添加执行状态表情失败 (${result.code ?? 'missing reaction_id'})`);
      }
      return result.data.reaction_id;
    },
    async remove(messageId, reactionId) {
      const result = await api.delete({ path: { message_id: messageId, reaction_id: reactionId } });
      if (result.code) throw new Error(`移除执行状态表情失败 (${result.code})`);
    },
  };
}
