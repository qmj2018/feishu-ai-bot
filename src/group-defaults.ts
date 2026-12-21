import path from 'node:path';
import type { RuntimeConfig } from './types.js';

export function groupDefaults(group: RuntimeConfig['group']) {
  return { ...group, guestRepos: group?.guestRepos === undefined ? [] : group.guestRepos };
}

export const NO_GUEST_KNOWLEDGE = '尚未配置公开资料，请管理员先为本机器人配置 guestFiles 或 guestRepos。';
export const MAX_GUEST_DOCS = 8;
export const MAX_GUEST_BYTES = 24_000;

export function hasGuestKnowledge(group: RuntimeConfig['group']) {
  return validGuestSources(group) && !!(group?.guestRepos?.length || group?.guestDocs?.length);
}

export function validGuestSources(group: RuntimeConfig['group']) {
  const { guestRepos: repos = [], guestDocs: docs = [] } = group || {};
  return Array.isArray(repos) && repos.every(repo => typeof repo === 'string' && path.isAbsolute(repo))
    && Array.isArray(docs) && docs.length <= MAX_GUEST_DOCS
    && docs.every(doc => typeof doc?.name === 'string' && doc.name === path.basename(doc.name)
      && typeof doc.text === 'string' && !!doc.text.trim())
    && docs.reduce((sum, doc) => sum + Buffer.byteLength(doc.text), 0) <= MAX_GUEST_BYTES;
}

// A queued answer or a follow-up may only use the original public context.
export function guestContextKey({ group, agents }: RuntimeConfig) {
  return JSON.stringify([group?.historyChats, group?.listenChats, group?.guestRepos || [], group?.guestDocs || [], agents?.persona, agents?.systemPrompt]);
}
