import type { Environment } from './types.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PROJECT_ROOT } from './paths.js';
import { APP_ID } from './identity.js';
import { managedSkill } from './legacy.js';

interface SkillFile { name: string; relative: string; content: Buffer }

const MANAGED_MARKER = `managed-by: ${APP_ID}`;

function assertSkillDirectory(directory: string) {
  const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) {
    throw new Error(`skill 路径不是安全目录: ${directory}`);
  }
}

export const bundledSkillsRoot = path.join(PROJECT_ROOT, '.agents', 'skills');

function bundleFiles(names: readonly string[], root = bundledSkillsRoot) {
  const files: SkillFile[] = [];
  function visit(directory: string, name: string, relative = ''): void {
    assertSkillDirectory(directory);
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const child = path.join(relative, entry.name);
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(file, name, child);
      else if (entry.isFile()) files.push({ name, relative: child, content: fs.readFileSync(file) });
      else throw new Error(`skill 资源必须是普通文件或目录: ${file}`);
    }
  }
  for (const name of names) {
    const directory = path.join(root, name);
    visit(directory, name);
    const entry = files.find(file => file.name === name && file.relative === 'SKILL.md');
    if (!entry?.content.toString().includes(MANAGED_MARKER)) throw new Error(`内置 skill 缺少管理标记: ${name}`);
  }
  // Make referenced resources available before activating the entry points.
  return files.sort((a, b) => Number(a.relative === 'SKILL.md') - Number(b.relative === 'SKILL.md'));
}

function assertSkillTarget(root: string, name: string, relative: string) {
  const destination = path.join(root, name);
  const file = path.join(destination, relative);
  for (let directory = path.dirname(file); directory !== path.dirname(root); directory = path.dirname(directory)) {
    assertSkillDirectory(directory);
  }
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.isSymbolicLink())) throw new Error(`skill 目标必须是普通文件: ${file}`);
  return file;
}

export function installBundledSkills(names: readonly string[], { env = process.env, source = bundledSkillsRoot }: { env?: Environment; source?: string } = {}) {
  const home = path.resolve(env.HOME || os.homedir());
  const root = path.join(home, '.agents', 'skills');
  const files = bundleFiles(names, source);
  assertSkillDirectory(path.dirname(root));
  // Check the complete bundle before changing any existing user-level skill.
  for (const name of names) {
    const file = assertSkillTarget(root, name, 'SKILL.md');
    if (fs.existsSync(path.join(root, name)) &&
      (!fs.existsSync(file) || !managedSkill(fs.readFileSync(file, 'utf8')))) {
      throw new Error(`拒绝覆盖非本工具管理的 skill: ${path.join(root, name)}`);
    }
  }
  for (const file of files) assertSkillTarget(root, file.name, file.relative);
  for (const file of files) {
    const destination = path.join(root, file.name, file.relative);
    fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
    const temporary = `${destination}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, file.content, { flag: 'wx', mode: 0o600 });
      fs.renameSync(temporary, destination);
    } finally { fs.rmSync(temporary, { force: true }); }
  }
  return root;
}

export function bundledSkillsInstalled(names: readonly string[], env: Environment = process.env) {
  try {
    const root = path.join(path.resolve(env.HOME || os.homedir()), '.agents', 'skills');
    assertSkillDirectory(path.dirname(root));
    return bundleFiles(names).every(file => {
      const destination = assertSkillTarget(root, file.name, file.relative);
      return fs.existsSync(destination) && fs.readFileSync(destination).equals(file.content);
    });
  } catch { return false; }
}
