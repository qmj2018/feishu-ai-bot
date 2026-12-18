import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildAgentPrompt, readAgentInstructions, validateAgentSettings } from '../src/agent-instructions.js';

test('persona, system prompt and an AGENTS.md file are composed ahead of the user request', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-instructions-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'AGENTS.md'), '# Workspace\nOnly answer after being mentioned.');
  const config = { agents: { persona: 'You are Qimengjun’s assistant.', systemPrompt: 'Think carefully.', instructionsFile: 'AGENTS.md' } };
  const prompt = buildAgentPrompt('Review this change.', config, root);
  assert.match(prompt, /Qimengjun’s assistant/);
  assert.match(prompt, /Think carefully/);
  assert.match(prompt, /Only answer after being mentioned/);
  assert.ok(prompt.indexOf('Qimengjun') < prompt.indexOf('Review this change'));
  assert.equal(readAgentInstructions(config, root, false).includes('Workspace'), false);
});

test('instruction files must be bounded, regular Markdown files', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-instructions-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'rules.txt'), 'rules');
  assert.throws(() => validateAgentSettings({ instructionsFile: 'rules.txt' }), /Markdown/);
  const target = path.join(root, 'target.md');
  fs.writeFileSync(target, 'rules');
  fs.symlinkSync(target, path.join(root, 'AGENTS.md'));
  assert.throws(() => readAgentInstructions({ agents: { instructionsFile: 'AGENTS.md' } }, root), /符号链接/);
});

