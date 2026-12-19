import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadBotProfile } from '../src/bot-profile.js';
import { secureConfig } from '../src/core.js';
import { PROJECT_ROOT } from '../src/paths.js';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-profile-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, load(data) {
    const file = path.join(root, 'profile.json');
    fs.writeFileSync(file, JSON.stringify(data));
    return loadBotProfile(file);
  } };
}

test('the sample profile works without a Git repository, with guest knowledge disabled', t => {
  const { root, load } = fixture(t);
  const profile = loadBotProfile(path.join(PROJECT_ROOT, 'config/profile.example.json'));
  const current = { project: { path: root, workspaceMode: 'project-directory' as const },
    agents: { codexMode: 'read-only' as const, instructionsFile: 'old.md' },
    group: { historyChats: ['oc_saved'], guestRepos: ['/old'] } };
  const next = secureConfig(current, { profile });
  assert.deepEqual(next.group.guestRepos, []);
  assert.deepEqual(next.group.guestDocs, []);
  assert.deepEqual(next.group.historyChats, current.group.historyChats);
  assert.ok(next.help.title);
  assert.equal(next.agents.instructionsFile, undefined);
  assert.equal(next.agents.persona, profile.persona);
  assert.equal(next.agents.codexMode, 'read-only');
  const reset = secureConfig(next, { profile: load({ cwd: '.' }) });
  assert.equal(reset.help, undefined);
  assert.equal(reset.agents.persona, undefined);
  assert.equal(reset.project.path, fs.realpathSync(root));
  assert.deepEqual(fs.readdirSync(root), ['profile.json']);
});

test('rejects unknown settings, invalid paths, private file types, symlinks and unbounded documents', t => {
  const { root, load } = fixture(t);
  fs.writeFileSync(path.join(root, 'large.md'), 'a'.repeat(12001));
  fs.symlinkSync('large.md', path.join(root, 'link.txt'));
  for (const entry of [{ feishu: {} }, { codexMode: 'agent-full-access' }, { guestFiles: 'faq.md' }, { guestRepos: ['.'] },
    { guestFiles: ['link.txt'] }, { guestFiles: ['profile.json'] }, { guestFiles: ['large.md', 'large.md'] },
    { help: { title: 1 } }, { help: { typo: 'value' } }, { prompt: 32 }, { agentsFile: 'missing.md' }])
    assert.throws(() => load(entry));
});
