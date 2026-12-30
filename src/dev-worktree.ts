import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { readOnlyIntent } from './task-intent.js';

const exec = promisify(execFile);
const projectName = /^[\p{L}\p{N}][\p{L}\p{N}_.-]{0,63}$/u;
const development = /开发|实现|修复|修一下|修改|改一下|改下|改成|重构|新增|添加|优化|补充测试|编写|适配|\b(?:fix|implement|refactor|develop|edit)\b/i;
const existingWork = /继续|接着|分支|工作树|本地改动|提交|合入|合并|推送|部署|重启|发布|回滚|不要改|不要修改|别改|只读|只分析|\b(?:worktree|checkout|commit|merge|push|deploy|rebase)\b/i;

function isRepository(root: string, name: string) {
  if (!projectName.test(name)) return false;
  const dir = path.join(root, name);
  // Only a primary checkout. Skip links, linked worktrees and submodule gitfiles.
  return !!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()
    && !!fs.lstatSync(path.join(dir, '.git'), { throwIfNoEntry: false })?.isDirectory();
}

export function developmentTarget(root: string, text: string) {
  const explicit = /^\/dev\s+(\S+)\s+([\s\S]+)$/.exec(text);
  if (explicit) {
    if (!isRepository(root, explicit[1]) || explicit[2].trimStart().startsWith('/')) throw new Error('invalid project');
    return { repos: [explicit[1]], task: explicit[2], fresh: true };
  }
  if (text.startsWith('/') || !development.test(text) || existingWork.test(text) || readOnlyIntent(text)
    || /^(?:请|帮我|麻烦)*(?:分析|看看|调研|审查|排查|解释|如何|怎么|能否|设计|评估)|[?？]$|\b(?:review|explain)\b/i.test(text)) return;
  const names = fs.readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && isRepository(root, entry.name)).map(entry => entry.name);
  const words = new Set(text.toLowerCase().match(/[a-z0-9_.-]+/g)?.map(word => word.replace(/\.$/, '')));
  const direct = names.filter(name => /^[\w.-]+$/.test(name) ? words.has(name.toLowerCase()) : text.includes(name));
  const repos = new Set(direct);
  const both = /前后端/.test(text) || (text.includes('前端') && text.includes('后端'));
  if (both || !direct.length) {
    for (const [requested, pattern] of [
      [both || text.includes('前端'), /(?:^|[-_.])(?:fe|frontend|web)$/i],
      [both || text.includes('后端'), /(?:bff|backend|(?:^|[-_.])be)$/i],
    ] as const) {
      if (!requested || direct.some(name => pattern.test(name))) continue;
      const candidates = names.filter(name => pattern.test(name));
      if (candidates.length !== 1) return;
      repos.add(candidates[0]);
    }
  }
  if (!repos.size || repos.size > 2) return;
  return { repos: [...repos], task: text, fresh: false };
}

export function devDirectory(runtime: string, id: string) {
  if (!/^[a-f0-9]{32}$/.test(id)) throw new Error('invalid worktree ID');
  return path.join(fs.realpathSync(runtime), 'worktrees', id);
}

export function repositoryTree(runtime: string, id: string, name: string) {
  if (!projectName.test(name)) throw new Error('invalid project');
  return path.join(devDirectory(runtime, id), name);
}

export async function createDevTree(root: string, repo: string, cwd: string, branch: string, signal: AbortSignal) {
  if (!isRepository(root, repo)) throw new Error('invalid project');
  const source = path.join(fs.realpathSync(root), repo);
  const git = async (...args: string[]) => (await exec('git', ['-c', 'core.hooksPath=/dev/null', '-C', source, ...args], {
    encoding: 'utf8', signal, timeout: 120_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })).stdout.trim();
  const parent = path.dirname(cwd);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (fs.realpathSync(parent) !== parent || fs.lstatSync(cwd, { throwIfNoEntry: false })) throw new Error('unsafe destination');
  if (fs.realpathSync(await git('rev-parse', '--show-toplevel')) !== source) throw new Error('invalid checkout');
  let base: string;
  if ((await git('remote')).split('\n').includes('origin')) {
    const head = await git('ls-remote', '--symref', 'origin', 'HEAD');
    const match = /^([0-9a-f]{40,64})\s+HEAD$/m.exec(head);
    if (!match) throw new Error('missing origin HEAD');
    base = match[1];
    // Do not race on FETCH_HEAD or remote tracking refs when two sessions start together.
    await git('fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--refmap=', 'origin', base);
  } else {
    base = await git('rev-parse', '--verify', 'HEAD');
  }
  await git('worktree', 'add', '--no-track', '-b', branch, cwd, base);
  return base;
}
