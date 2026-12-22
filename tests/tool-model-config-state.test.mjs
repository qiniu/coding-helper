import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parse } from 'smol-toml';

process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-helper-test-'));

const { configManager } = await import('../dist/lib/config.js');
const {
  hasSavedToolModelConfig,
} = await import('../dist/lib/wizard/menus/tool-menu.js');
const { CodexTool } = await import('../dist/lib/tools/codex-tool.js');
const { promptHelper } = await import('../dist/lib/wizard/ui/prompt-helper.js');

test('Codex model setup saves the fixed model in coding-helper config', async () => {
  configManager.clearConfig();
  const tool = new CodexTool();
  const originalPressEnter = promptHelper.pressEnter;
  promptHelper.pressEnter = async () => {};

  try {
    assert.equal(tool.defaultModel, 'openai/gpt-6.3-astra');
    assert.equal(hasSavedToolModelConfig(tool, configManager.getModels()), false);

    await tool.runModelConfigFlow();

    assert.equal(hasSavedToolModelConfig(tool, configManager.getModels()), true);
    assert.equal(configManager.getModels().codexModel, tool.defaultModel);
  } finally {
    promptHelper.pressEnter = originalPressEnter;
  }
});

test('Codex includes GPT-6.3 Astra by default and respects explicit model choices', async () => {
  const tool = new CodexTool();
  const dir = path.join(os.homedir(), '.codex');
  const config = () => parse(fs.readFileSync(path.join(dir, 'config.toml'), 'utf8'));
  await tool.loadConfig('test-key', 'https://api.modelink.ai', {});
  assert.equal(config().model, 'openai/gpt-6.3-astra');
  const { models } = JSON.parse(fs.readFileSync(config().model_catalog_json, 'utf8'));
  const matches = models.filter(model => model.slug === tool.defaultModel);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].context_window, 1050000);
  assert.ok(models.some(model => model.slug === 'openai/gpt-6-astra'));

  await tool.loadConfig('test-key', 'https://api.modelink.ai', { codexModel: 'openai/gpt-6-astra' });
  assert.equal(config().model, 'openai/gpt-6-astra');
});

test('hasSavedToolModelConfig recognizes saved tool model fields', () => {
  configManager.clearConfig();

  assert.equal(
    hasSavedToolModelConfig({ name: 'claude-code' }, { claudeCode: { useDefaultModels: true } }),
    true,
  );
  assert.equal(
    hasSavedToolModelConfig({ name: 'codebuddy' }, { codeBuddyModels: ['model-a'] }),
    true,
  );
  assert.equal(
    hasSavedToolModelConfig({ name: 'workbuddy' }, { workbuddyModels: ['model-b'] }),
    true,
  );
});

test('OpenCode saved generic models bypass first-time setup without affecting legacy tools', () => {
  assert.equal(hasSavedToolModelConfig({ name: 'opencode' }, { toolModels: { opencode: 'vision' } }), true);
  assert.equal(hasSavedToolModelConfig({ name: 'opencode' }, { defaultModel: 'default' }), true);
  assert.equal(hasSavedToolModelConfig({ name: 'opencode' }, { toolModels: { other: 'model' } }), false);
  assert.equal(hasSavedToolModelConfig({ name: 'claude-code' }, { defaultModel: 'default' }), false);
});
