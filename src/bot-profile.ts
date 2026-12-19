import fs from 'node:fs';
import path from 'node:path';
import { readAgentInstructions } from './agent-instructions.js';
import { resolveProjectPath, run, validateDisplayName } from './core.js';
import { MAX_GUEST_BYTES, MAX_GUEST_DOCS } from './group-defaults.js';
import type { BotProfile } from './types.js';

function readText(file: string, limit: number) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > limit) throw new Error(`文件不存在、不是普通文件或超出大小限制: ${file}`);
  const text = new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file)).trim();
  if (!text || text.includes('\0')) throw new Error(`文件必须是非空 UTF-8 文本: ${file}`);
  return text;
}

function fields(input: unknown, keys: string[]): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('场景配置必须是 JSON 对象');
  for (const key of Object.keys(input)) {
    if (!keys.includes(key)) throw new Error(`场景配置包含未知字段: ${key}`);
  }
  return input as Record<string, unknown>;
}

function text(value: unknown, field: string, max = 4096) {
  if (value === undefined) return;
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0'))
    throw new Error(`场景配置 ${field} 必须是非空字符串，最长 ${max} 个字符`);
  return value.trim();
}

export function loadBotProfile(file: string): BotProfile {
  const base = path.dirname(path.resolve(file));
  let parsed: unknown;
  const raw = readText(file, 64_000);
  try { parsed = JSON.parse(raw); } catch { throw new Error('场景配置不是有效的 JSON'); }
  const profile = fields(parsed, ['name', 'cwd', 'persona', 'prompt', 'agentsFile', 'help', 'guestRepos', 'guestFiles']);
  const name = text(profile.name, 'name', 64);
  const cwd = text(profile.cwd, 'cwd');
  const agentsFile = text(profile.agentsFile, 'agentsFile');
  const agents = { persona: text(profile.persona, 'persona', 8000), systemPrompt: text(profile.prompt, 'prompt', 16000),
    instructionsFile: agentsFile && path.resolve(base, agentsFile) };
  readAgentInstructions({ agents }, base);
  const help = profile.help === undefined ? undefined : fields(profile.help, ['title', 'intro', 'details']);
  function paths(key: string) {
    const list = profile[key];
    if (list === undefined) return [];
    if (!Array.isArray(list)) throw new Error(`${key} 必须是路径数组`);
    return list.map(item => path.resolve(base, text(item, key)!));
  }
  const guestRepos = paths('guestRepos').map(repo => {
    const root = resolveProjectPath(repo);
    const result = run('git', ['-C', root, 'rev-parse', '--verify', 'refs/remotes/origin/HEAD^{commit}'], { allowFailure: true });
    if (result.status !== 0) throw new Error(`访客仓库缺少 origin/HEAD: ${root}`);
    return root;
  });
  const files = paths('guestFiles');
  if (files.length > MAX_GUEST_DOCS) throw new Error(`guestFiles 最多 ${MAX_GUEST_DOCS} 个文件`);
  let remaining = MAX_GUEST_BYTES;
  const guestDocs = files.map(source => {
    if (path.basename(source).toLowerCase() === 'agents.md' || source === agents.instructionsFile)
      throw new Error('请将访客资料与 Agent 指令文件分开存放');
    if (!/\.(md|txt)$/i.test(source)) throw new Error('guestFiles 仅支持 .md 和 .txt 文件');
    const content = readText(source, remaining);
    remaining -= Buffer.byteLength(content);
    return { name: path.basename(source), text: content };
  });
  return { ...agents, name: name && validateDisplayName(name), cwd: cwd && path.resolve(base, cwd), guestRepos, guestDocs,
    help: help && { title: text(help.title, 'help.title', 64), intro: text(help.intro, 'help.intro', 500),
      details: text(help.details, 'help.details', 1500) } };
}
