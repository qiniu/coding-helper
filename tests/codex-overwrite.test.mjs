import assert from 'node:assert/strict';
import test from 'node:test';
import { runPrompt } from './helpers/prompt-pty.mjs';

const setup = `
  import fs from 'node:fs';
  import { CodexTool } from './dist/lib/tools/codex-tool.js';
  import { confirmAndWrite } from './dist/lib/wizard/ui/write-plan.js';
  import { i18n } from './dist/lib/i18n.js';
  i18n.init('en_US');
  const tool = new CodexTool();
  tool.checkModel = async () => undefined;
  const connection = { apiKey: 'dummy-secret', endpoint: 'international', baseUrl: 'https://api.modelink.ai' };
  await tool.loadConfig(connection.apiKey, connection.baseUrl, {codexModel:'openai/gpt-5.5'});
  const file = process.env.HOME + '/.codex/config.toml';
  const current = fs.readFileSync(file, 'utf8').replace('openai/gpt-5.5', 'external');
  fs.writeFileSync(file, current);
  const main = 'openai/gpt-6-astra';
`;
const check = `
  const config = fs.readFileSync(file, 'utf8');
  const root = process.env.HOME + '/.coding-helper/backups';
  const copies = (fs.existsSync(root) ? fs.readdirSync(root) : []).filter(n => n.startsWith('overwrite-codex-'));
  console.log('CHECK', config === current, config.includes(main), copies.length);
`;
const wizard = setup + `
  await confirmAndWrite('Overwrite test', [{ tool, connection, changes: [], main, models: {codexModel:main} }]);
` + check;
const choose = ['Back up and overwrite Codex settings', '\x1b[B\r'];
const yes = ['Back up and overwrite Codex settings?', '\x1b[B\r'];

test('wizard defaults to no and canceling after approval leaves the conflict untouched', { skip: process.platform === 'win32' }, async () => {
  for (const steps of [
    [choose, [yes[0], '\r'], [choose[0], '\x1b']],
    [choose, yes, ['Backup and overwrite selected', '\x1b']],
  ]) {
    const out = await runPrompt(wizard, steps, 110);
    assert.match(out, /CHECK true false 0/);
    assert.doesNotMatch(out, /dummy-secret/);
  }
});

test('wizard writes only after overwrite approval and final confirmation', { skip: process.platform === 'win32' }, async () => {
  const out = await runPrompt(wizard, [choose, yes, ['Backup and overwrite selected', '\r']], 110);
  assert.match(out, /CHECK false true 1/);
  assert.match(out, /overwrite-codex-[a-zA-Z0-9]+/);
  assert.doesNotMatch(out, /dummy-secret/);
});

const quick = options => setup + `
  import { quickCommand } from './dist/commands/quick.js';
  import { toolManager } from './dist/lib/tool-manager.js';
  import { i18n as lang } from './dist/lib/i18n.js';
  lang.init = () => {};
  toolManager.get('codex').checkModel = async () => undefined;
  globalThis.fetch = async () => new Response(JSON.stringify({ status:true, data:[{id:main,features:['工具调用']}], choices:[] }));
  await quickCommand('codex', [], { key:connection.apiKey, model:main, intl:true, ...${JSON.stringify(options)} });
  console.log('EXIT', process.exitCode);
  process.exitCode = 0;
` + check;

test('interactive quick setup requires explicit approval and never prompts for dry runs or JSON', { skip: process.platform === 'win32' }, async () => {
  for (const options of [{json:true}, {dryRun:true}, {dryRun:true,json:true}]) {
    const out = await runPrompt(quick(options), []);
    assert.match(out, /CHECK true false 0/);
    assert.doesNotMatch(out, /dummy-secret|overwriteOffer|Back up and overwrite/);
  }
  const declined = await runPrompt(quick({}), [[yes[0], '\r']]);
  assert.match(declined, /CHECK true false 0/);
  const accepted = await runPrompt(quick({}), [yes]);
  assert.match(accepted, /CHECK false true 1/);
  assert.doesNotMatch(accepted, /dummy-secret/);
});
