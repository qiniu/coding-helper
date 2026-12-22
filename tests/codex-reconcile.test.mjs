import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parse } from 'smol-toml';
import { isolateHome } from './helpers/isolated-home.mjs';

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-reconcile-')));
isolateHome(home);
const { CodexTool } = await import('../dist/lib/tools/codex-tool.js');
const { stateStore } = await import('../dist/lib/core/state-store.js');
const { configManager } = await import('../dist/lib/config.js');
const { marketModelService } = await import('../dist/lib/market-model-service.js');
const { previewWritePlan, commitWritePlan } = await import('../dist/lib/wizard/ui/write-plan.js');
const { removeTool } = await import('../dist/lib/core/tool-service.js');
const { safeToolFailureReason } = await import('../dist/lib/wizard/ui/tool-results.js');
const { i18n } = await import('../dist/lib/i18n.js');

const dir = path.join(home, '.codex');
const config = path.join(dir, 'config.toml');
const auth = path.join(dir, 'auth.json');
const catalog = path.join(dir, 'model-catalogs/qnaigc.json');
const profile = path.join(dir, 'qn-work.config.toml');
const journal = path.join(home, '.coding-helper/state.json');
const read = file => fs.readFileSync(file, 'utf8');
const snapshot = () => [config, auth, catalog, profile, journal].map(file => fs.existsSync(file) ? read(file) : null);
const tool = new CodexTool();
const baseUrl = 'https://api.modelink.ai';
const main = 'openai/gpt-6.3-astra';
const plan = [{ tool, main, models: { codexModel: main }, changes: [], connection: { apiKey: 'dummy-new', baseUrl, endpoint: 'international' } }];
const load = () => tool.loadConfig('dummy-old', baseUrl, { codexModel: 'openai/gpt-5.5' });
const originalAuth = '{"auth_mode":"chatgpt","tokens":{"refresh_token":"dummy-original"}}\n';

test.beforeEach(ctx => {
  ctx.mock.method(tool, 'checkModel', async () => undefined);
  ctx.mock.method(marketModelService, 'fetchModels', async () => []);
  configManager.clearConfig();
  stateStore.clear();
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir);
  fs.writeFileSync(auth, originalAuth);
});
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

test('Codex previews and switches all following slots after an appended comment, then restores the edited baseline', async () => {
  const original = '# original\nmodel = "local"\n';
  fs.writeFileSync(config, original);
  await load();
  fs.appendFileSync(config, '# external edit\n');
  const before = snapshot();
  const preview = await previewWritePlan(plan);
  assert.equal(preview.value[0].status, 'success');
  assert.deepEqual(snapshot(), before);
  assert.equal((await commitWritePlan(plan))[0].status, 'success');
  assert.equal(read(config), preview.changes.find(change => change.file === config).after);
  const parsed = parse(read(config));
  assert.deepEqual([parsed.model, parsed.review_model, parsed.agents.default_subagent_model,
    parsed.memories.extract_model, parsed.memories.consolidation_model], Array(5).fill(main));
  assert.match(read(config), /# external edit/);
  assert.equal(JSON.parse(read(auth)).OPENAI_API_KEY, 'dummy-new');
  assert.ok(JSON.parse(read(catalog)).models.some(model => model.slug === main));
  assert.equal((await removeTool(tool)).status, 'success');
  assert.equal(read(config), original + '# external edit\n');
  assert.equal(read(auth), originalAuth);
  assert.equal(fs.existsSync(catalog), false);
  assert.deepEqual(stateStore.getFileStates('codex'), []);
});

test('reload and later direct restore keep unrelated edits and recover prior login, providers and slot values', async () => {
  const original = `model = "local" # original
profile = "qn-gpt"
forced_login_method = "chatgpt"
cli_auth_credentials_store = "auto"
approval_policy = "never"
[agents]
default_subagent_model = "local-agent"
max_threads = 2
[memories]
extract_model = "local-memory"
[model_providers.qnaigc]
name = "prior"
experimental_bearer_token = "dummy-prior"
[profiles.qn-gpt]
model = "prior"
`;
  fs.writeFileSync(config, original);
  configManager.saveProfile('work', 'dummy-profile', 'international');
  await load();
  fs.writeFileSync(config, read(config).replace('never', 'on-request').replace('max_threads = 2', 'max_threads = 4 # keep')
    + '# additional project\n[projects."/tmp/demo"]\ntrust_level = "trusted"\n');
  assert.equal((await commitWritePlan(plan))[0].status, 'success');
  assert.doesNotMatch(read(config), /dummy-prior/);
  assert.match(read(config), /max_threads = 4 # keep/);
  fs.writeFileSync(config, read(config).replace('[memories]', '[memories]\nmax_raw_memories_for_consolidation = 8')
    + '[[skills.config]]\npath = "/tmp/demo"\nenabled = true\n');
  await tool.unloadConfig();
  const expected = parse(original);
  expected.approval_policy = 'on-request';
  expected.agents.max_threads = 4;
  expected.memories.max_raw_memories_for_consolidation = 8;
  expected.projects = { '/tmp/demo': { trust_level: 'trusted' } };
  expected.skills = { config: [{ path: '/tmp/demo', enabled: true }] };
  assert.deepEqual(parse(read(config)), expected);
  assert.match(read(config), /# additional project/);
  assert.match(read(config), /max_threads = 4 # keep/);
  assert.equal(read(auth), originalAuth);
  assert.equal(fs.existsSync(profile), false);
});

test('direct restore keeps new user settings when no config existed before loading', async () => {
  await load();
  fs.writeFileSync(config, 'sandbox_mode = "read-only"\n' + read(config).replace('[agents]', '[agents]\nmax_threads = 3') + '# added\n');
  await tool.unloadConfig();
  assert.deepEqual(parse(read(config)), { sandbox_mode: 'read-only', agents: { max_threads: 3 } });
  assert.match(read(config), /# added/);
  assert.equal(read(auth), originalAuth);
});

test('managed fields, credentials, catalog, exported profiles and invalid TOML block preview, reload and restore atomically', async () => {
  configManager.saveProfile('work', 'dummy-profile', 'international');
  await load();
  fs.appendFileSync(config, '# unrelated\n');
  const applied = read(config);
  const conflicts = [
    ...['model', 'model_provider', 'review_model', 'model_catalog_json', 'cli_auth_credentials_store', 'default_subagent_model',
      'extract_model', 'consolidation_model', 'wire_api', 'experimental_bearer_token'].map(key =>
      [config, applied.replace(new RegExp('^' + key + ' = .*', 'm'), key + ' = "dummy-external"')]),
    [config, 'profile = "missing"\n' + applied],
    [config, applied + '[profiles.qn-gpt]\nmodel = "dummy-external"\n'],
    [config, 'forced_login_method = "api"\n' + applied],
    [config, applied + 'bad = "dummy-external'],
    [auth, '{"OPENAI_API_KEY":"dummy-external"}'],
    [catalog, read(catalog) + '\n'],
    [profile, read(profile) + '# dummy-external\n'],
  ];
  for (const [file, content] of conflicts) {
    const saved = read(file);
    assert.notEqual(content, saved);
    fs.writeFileSync(file, content);
    const before = snapshot();
    i18n.init('en_US');
    const preview = await previewWritePlan(plan);
    const reason = preview.value[0].reason;
    assert.equal(preview.value[0].status, 'failed');
    assert.ok(reason.startsWith('~/.codex/' + path.relative(dir, file).split(path.sep).join('/') + ' '));
    assert.match(reason, /trusted backup/);
    assert.deepEqual(preview.changes, []);
    assert.equal((await commitWritePlan(plan))[0].reason, reason);
    const result = await removeTool(tool);
    assert.equal(result.status, 'failed');
    assert.equal(safeToolFailureReason(result.reason), reason);
    assert.ok(result.reason.includes(path.basename(file)));
    for (const locale of ['en_US', 'zh_CN']) {
      i18n.init(locale);
      const guidance = safeToolFailureReason(reason);
      assert.match(guidance, locale === 'en_US' ? /Keep recovery records/ : /保留恢复记录/);
      assert.doesNotMatch(guidance + result.reason, /dummy-/);
    }
    assert.deepEqual(snapshot(), before);
    fs.writeFileSync(file, saved);
  }
});

test('CRLF and inline comments survive provider regeneration without copying bearer fragments into comments', async () => {
  configManager.saveProfile('work', 'dummy#private', 'international');
  fs.writeFileSync(config, 'model = "local"\r\n');
  await load();
  fs.writeFileSync(config, read(config).replace('"dummy#private"', '"dummy#private" # keep provider note')
    .replace('review_model = "openai/gpt-5.5"', 'review_model = "openai/gpt-5.5" # keep review note'));
  await load();
  assert.match(read(config), /# keep provider note/);
  assert.doesNotMatch(read(config), /(?<!\r)\n/);
  await tool.unloadConfig();
  assert.match(read(config), /# keep provider note/);
  assert.match(read(config), /# keep review note/);
  assert.doesNotMatch(read(config), /private|dummy|(?<!\r)\n/);
  assert.deepEqual(parse(read(config)), { model: 'local' });
});

test('a pending transaction prevents reconciliation even for a harmless edit', async () => {
  await load();
  const [record] = stateStore.getFileStates('codex');
  record.state.priors.files.find(entry => entry.file === auth).before = originalAuth;
  stateStore.setState('codex', record.state, record.file);
  fs.appendFileSync(config, '# unrelated\n');
  const before = snapshot();
  await assert.rejects(load(), /config\.toml changed since loading/);
  await assert.rejects(tool.unloadConfig(), /config\.toml changed since loading/);
  assert.deepEqual(snapshot(), before);
});

for (const reload of [false, true]) {
  test(`restore preserves removed selector annotations after an unrelated edit (reload=${reload})`, async () => {
    const original = [
      'forced_login_method = "chatgpt" # account policy',
      '"profile" = "team#1"  # chosen profile',
      'approval_policy = "on-request"',
      '',
    ].join(reload ? '\r\n' : '\n');
    fs.writeFileSync(config, original);
    await load();
    fs.writeFileSync(config, read(config).replace('on-request', 'never'));
    if (reload) {
      assert.equal((await commitWritePlan(plan))[0].status, 'success');
      assert.doesNotMatch(read(config), /# account policy|# chosen profile/);
    }
    await tool.unloadConfig();
    const restored = read(config);
    assert.deepEqual(parse(restored), { ...parse(original), approval_policy: 'never' });
    assert.match(restored, /forced_login_method = "chatgpt" # account policy\r?\n/);
    assert.match(restored, /profile"? = "team#1"  # chosen profile\r?\n/);
  });
}
