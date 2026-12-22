import { slotModel } from '../core/model-slots.js';
import { stateStore } from '../core/state-store.js';
import { findCommand, commandVersion } from '../../utils/find-command.js';
import { parse } from 'smol-toml';
import { backupsRoot, readTextFile } from '../core/safe-write.js';
import { applyConfigEdits, restoreConfigEdits, parseConfigObject, canonicalConfigPath } from '../core/config-transaction.js';
import { getTopLevelTomlValue, validateToml, upsertTomlTableKey, upsertTopLevelTomlKey, removeTopLevelTomlKey, removeTomlTablesWhere, inlineToml } from '../core/toml-edit.js';
import { capContextWindow, fetchModelLimits, isRecord } from './openai-compat-tool.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import type { ITool } from './base-tool.js';
import { configManager, type ModelConfig } from '../config.js';
import { DEFAULT_ENDPOINT, getBaseUrl, isQiniuBaseUrl } from '../endpoints.js';
import { t } from '../i18n.js';
import { uiRenderer } from '../wizard/ui/ui-renderer.js';
import { promptHelper } from '../wizard/ui/prompt-helper.js';

const CODEX_DIR = path.join(os.homedir(), '.codex');
const CODEX_CONFIG_FILE = path.join(CODEX_DIR, 'config.toml');
const CODEX_AUTH_FILE = path.join(CODEX_DIR, 'auth.json');
const CODEX_CATALOG_DIR = path.join(CODEX_DIR, 'model-catalogs');
const CODEX_CATALOG_FILE = path.join(CODEX_CATALOG_DIR, 'qnaigc.json');
const PROVIDER_NAME = 'qnaigc';
const PROFILE_NAME = 'qn-gpt';
const CODEX_MODEL = 'openai/gpt-6-astra';
const DEFAULT_CODEX_BASE_URL = getBaseUrl(DEFAULT_ENDPOINT);

export interface CodexCatalogModel {
  id: string;
  context_length: number;
  max_tokens: number;
  plain?: boolean;
  images?: boolean;
}

const GPT_MODELS: CodexCatalogModel[] = [
  ['openai/gpt-5-pro', 400000, 128000], ['openai/gpt-5.5', 1000000, 128000],
  ['openai/gpt-5.6-sol', 1050000, 128000], ['openai/gpt-5.6-terra', 1050000, 128000],
  ['openai/gpt-5.6-luna', 1050000, 128000], ['openai/gpt-6-astra', 1050000, 128000],
  ['openai/gpt-5.3-codex', 400000, 128000], ['openai/gpt-5-nano', 400000, 128000],
  ['openai/gpt-5.2-chat', 128000, 32000], ['openai/gpt-5-chat', 128000, 16400],
  ['openai/gpt-5-mini', 400000, 400000], ['openai/gpt-5', 400000, 128000],
  ['openai/gpt-5.2', 400000, 128000], ['openai/gpt-5.2-codex', 400000, 128000],
  ['openai/gpt-5.4-mini', 400000, 128000], ['openai/gpt-5.4-pro', 1000000, 128000],
  ['openai/gpt-5.4-nano', 400000, 128000], ['openai/gpt-5.4', 1050000, 128000],
].map(([id, context_length, max_tokens]) => ({ id: id as string, context_length: context_length as number, max_tokens: max_tokens as number }));

// Codex 工具实现
export class CodexTool implements ITool {
  supportsPreview = true;
  preserveRebaselineTargets = true;
  name = 'codex';
  displayName = 'Codex';
  defaultModel = CODEX_MODEL;
  command = 'codex';
  searchPaths?: string[];
  installCommand = 'npm install -g @openai/codex';
  updateCommand = 'npm install -g @openai/codex@latest';
  npmPackageName = '@openai/codex';
  aliases = ['openai-codex'];

  getVersion(): string | null { const file = findCommand(this.command, this.searchPaths); return file ? commandVersion(file) : null; }

  isInstalled(): boolean { return !!findCommand(this.command, this.searchPaths); }

  getConfig(): Record<string, unknown> {
    return {
      configPath: CODEX_CONFIG_FILE,
      authPath: CODEX_AUTH_FILE,
      configured: this.isConfigured(),
    };
  }

  isConfigured(): boolean {
    const content = readTextFile(CODEX_CONFIG_FILE) ?? '';
    validateToml(content);
    // 状态页允许尚未补全的路由显示为未接入；是否能替换基线仍由严格解析确认。
    try { return isQiniuBaseUrl(activeCodexProvider(content)); }
    catch { return false; }
  }

  hasSwitchedProvider(files: readonly { file: string; applied: string; original?: string | null }[]): boolean {
    const configFile = canonicalConfigPath(CODEX_CONFIG_FILE);
    const known = new Set([CODEX_CONFIG_FILE, CODEX_AUTH_FILE, CODEX_CATALOG_FILE].map(canonicalConfigPath));
    // 不能用当前目录的选择替另一个目录或未知目标的恢复记录作决定。
    if (files.some(({ file }) => !known.has(file) && (path.dirname(file) !== path.dirname(configFile) || !/^qn-[A-Za-z0-9_-]{1,32}\.config\.toml$/.test(path.basename(file))))) return false;
    const entry = files.find(({ file }) => file === configFile);
    const current = readTextFile(CODEX_CONFIG_FILE);
    if (!entry || current === undefined) return false;
    const currentProvider = activeCodexProvider(current);
    const previousProvider = activeCodexProvider(entry.applied);
    // 基线已保存而后续装载失败时，还没有 helper 改动；允许用户修正官方设置或刷新凭据后重试。
    return currentProvider !== previousProvider || files.every(file => file.original === file.applied);
  }

  clearModelConfig(): void {
    const files = codexTransactionFiles();
    if (!restoreConfigEdits(this.name, files, codexTransactionOptions(recordedProviders(files))) && files.some(file => fs.existsSync(file))) {
      throw new Error('No restoration record for Codex. Configuration is unchanged; remove legacy credentials manually or recover a known backup.');
    }
  }

  async loadConfig(apiKey: string, baseUrl: string, models: ModelConfig): Promise<void> {
    const model = models.codexModel || this.defaultModel;
    const extra: CodexCatalogModel[] = [];
    const slots = { review: slotModel(this.name, 'review', model, models), subagent: slotModel(this.name, 'subagent', model, models), memory: slotModel(this.name, 'memory', model, models) };
    for (const id of new Set([model, ...Object.values(slots)])) if (!GPT_MODELS.some(entry => entry.id === id)) {
      const limits = await fetchModelLimits(baseUrl, apiKey, id, this.name);
      extra.push({ id, context_length: limits.contextWindow, max_tokens: limits.maxOutputTokens, plain: true, images: limits.modalities?.input.includes('image') ?? false });
    }
    const profiles = configManager.listProfiles().filter(profile => !!profile.apiKey);
    const generated = new Map(profiles.map(profile => [path.join(CODEX_DIR, codexProfileName(profile.name) + '.config.toml'), buildCodexProfileFile(profile.name, model, CODEX_CATALOG_FILE)]));
    const recordedFiles = codexTransactionFiles();
    // 还原基线可能本来就带着未启用的 helper 配置档；只能凭归档中的准确快照重新认领。
    recordedFiles.push(...archivedCodexProfileFiles([...generated.keys()], new Set(recordedFiles.map(canonicalConfigPath))));
    const recorded = new Set(recordedFiles.map(canonicalConfigPath));
    // 只有事务记录中的配置档文件能证明同名 provider 由 helper 管理。
    const managedProviders = recordedProviders(recordedFiles);
    const profileFiles = [...new Set([...recordedFiles.filter(file => file.endsWith('.config.toml')), ...generated.keys()])];
    // macOS/Windows 上文件名可能不区分大小写；先拒绝冲突再启动事务。
    if (new Set(profileFiles.map(file => path.basename(file).toLowerCase())).size !== profileFiles.length) throw new Error('Codex profile filenames conflict ignoring case.');
    for (const file of generated.keys()) {
      if (!recorded.has(canonicalConfigPath(file)) && readTextFile(file) !== undefined) throw new Error('Codex profile file already exists. Choose another profile name.');
    }
    applyConfigEdits(this.name, [
      { file: CODEX_CONFIG_FILE, build: content => mergeCodexProfiles(mergeCodexConfig(applyCodexSlots(content ?? '', slots), baseUrl, model, CODEX_CATALOG_FILE), profiles, managedProviders) },
      { file: CODEX_AUTH_FILE, build: content => JSON.stringify({ ...parseConfigObject(content), auth_mode: 'apikey', OPENAI_API_KEY: apiKey }, null, 2) + '\n' },
      { file: CODEX_CATALOG_FILE, build: content => { if (content !== undefined) parseConfigObject(content); return buildCodexModelCatalog([...GPT_MODELS, ...extra].map(entry => ({ ...entry, context_length: capContextWindow(entry.context_length, this.name) }))); } },
      ...profileFiles.map(file => ({ file, build: (content: string | undefined) => {
        // 用事务内快照确认新文件仍未被外部创建，禁止接管用户文件。
        if (!recorded.has(canonicalConfigPath(file)) && content !== undefined) throw new Error('Codex profile file already exists. Choose another profile name.');
        const next = generated.get(file) ?? content;
        if (next === undefined) throw new Error('Recorded Codex profile file is missing. Restore before retrying.');
        return next;
      } })),
    ], { extend: true, ...codexTransactionOptions(managedProviders) });
  }

  async unloadConfig(): Promise<void> { this.clearModelConfig(); }

  async checkModel(model: string, connection: { apiKey: string; baseUrl: string }): Promise<string | undefined> {
    try {
      const response = await fetch(`${connection.baseUrl}/bypass/openai/v1/responses`, {
        method: 'POST', headers: { Authorization: `Bearer ${connection.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, input: 'hi', max_output_tokens: 16, stream: true }), signal: AbortSignal.timeout(60000),
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => {});
        return 'quick_model_incompatible';
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let text = '', size = 0;
      try {
        while (size <= 65536) {
          const chunk = await reader.read();
          if (chunk.done) break;
          size += chunk.value.length;
          if (size > 65536) return 'quick_model_incompatible';
          text += decoder.decode(chunk.value, { stream: true });
          if (isCodexCompatibleStream(text)) return undefined;
        }
      } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    } catch { /* 网络和非标准流都不能冒充模型兼容。 */ }
    return 'quick_model_incompatible';
  }

  async runModelConfigFlow(): Promise<boolean> {
    uiRenderer.renderHeader();
    uiRenderer.renderHint(t('codex_fixed_model_hint', { model: this.defaultModel }));
    configManager.setModels({ codexModel: this.defaultModel });
    await promptHelper.pressEnter();
    return true;
  }

  renderModelConfigSummary(): void {
    uiRenderer.renderConfigItem(t('config_view_codex_model'), configManager.getModels().codexModel || this.defaultModel);
  }
}

// 只解析持久配置当前选中的线路；默认是官方 OpenAI，旧版内嵌 profile 的覆盖优先于顶层。
// 缺失的自定义 provider、无效 profile 或 URL 不能证明切换成功，保留恢复记录并报错。
function activeCodexProvider(content: string): string {
  const config = parse(content);
  let profile: Record<string, unknown> | undefined;
  if (config.profile !== undefined) {
    const selected = typeof config.profile === 'string' && isRecord(config.profiles) ? config.profiles[config.profile] : undefined;
    if (!isRecord(selected)) throw new Error('Invalid active Codex profile.');
    profile = selected;
  }
  const provider = profile?.model_provider ?? config.model_provider ?? 'openai';
  if (typeof provider !== 'string' || !provider) throw new Error('Invalid active Codex provider.');
  const entry = isRecord(config.model_providers) ? config.model_providers[provider] : undefined;
  const baseUrl = provider === 'openai'
    ? profile?.openai_base_url ?? config.openai_base_url ?? (isRecord(entry) ? entry.base_url : undefined)
    : isRecord(entry) ? entry.base_url : undefined;
  if (baseUrl === undefined && provider === 'openai') return 'https://api.openai.com/v1';
  if (baseUrl === undefined && ['ollama', 'lmstudio'].includes(provider)) return `builtin:${provider}`;
  if (typeof baseUrl !== 'string') throw new Error('Active Codex provider has no base URL.');
  const url = new URL(baseUrl);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid active Codex provider URL.');
  return url.toString().replace(/\/+$/, '');
}

export function isCodexCompatibleStream(text: string): boolean {
  let completed = false;
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    try {
      const event: unknown = JSON.parse(data);
      if (!isRecord(event) || typeof event.type !== 'string') return false;
      if (['response.failed', 'error'].includes(event.type)) return false;
      if (event.type === 'response.incomplete') {
        const response = isRecord(event.response) ? event.response : undefined;
        const details = response && isRecord(response.incomplete_details) ? response.incomplete_details : undefined;
        if (details?.reason !== 'max_output_tokens') return false;
        completed = true;
      }
      if (event.type === 'response.completed') completed = true;
    } catch { return false; }
  }
  return completed;
}

export function buildCodexConfig(_existing: string, baseUrl?: string, model?: string, catalogPath?: string): string {
  const providerBaseUrl = `${(baseUrl || DEFAULT_CODEX_BASE_URL).replace(/\/+$/, '')}/bypass/openai/v1`;
  const sections = [
    ...(model ? [`model = "${escapeTomlString(model)}"`] : []),
    `model_provider = "${PROVIDER_NAME}"`,
    ...(catalogPath ? [`model_catalog_json = "${escapeTomlString(catalogPath)}"`] : []),
    '',
    `[model_providers.${PROVIDER_NAME}]`,
    'name = "Qiniu"',
    `base_url = "${escapeTomlString(providerBaseUrl)}"`,
    'requires_openai_auth = true',
    'wire_api = "responses"',
    '',
  ];

  // 不再写 [profiles.qn-gpt]：Codex 0.134+ 在 config.toml 里有旧式 profiles 表时，`codex --profile qn-gpt` 会直接报错；
  // 顶层 model / model_provider 已经指向七牛，旧表在写入时由 mergeCodexConfig 移除

  return normalizeToml(sections.join('\n'));
}

export function removeManagedCodexConfig(existing: string): string {
  let content = existing;
  if (hasManagedCodexConfig(content)) content = removeTopLevelModel(content);
  content = removeTopLevelCatalogPath(content);
  content = removeTopLevelQnaigcModelProvider(content);
  content = removeTomlTable(content, `model_providers.${PROVIDER_NAME}`);
  content = removeTomlTable(content, `profiles.${PROFILE_NAME}`);
  return normalizeToml(content);
}

function removeTopLevelModel(content: string): string {
  const lines = content.split('\n');
  const firstTableIndex = lines.findIndex((line) => /^\[[^\]]+\]\s*$/.test(line.trim()));
  const searchEnd = firstTableIndex >= 0 ? firstTableIndex : lines.length;
  return lines.filter((line, lineIndex) => lineIndex >= searchEnd || !/^model\s*=/.test(line.trim())).join('\n');
}

function removeTopLevelCatalogPath(content: string): string {
  const lines = content.split('\n');
  return lines.filter((line) => !/^model_catalog_json\s*=\s*"[^"\n]*(?:\/|\\\\)model-catalogs(?:\/|\\\\)qnaigc\.json"\s*$/.test(line.trim())).join('\n');
}

export function buildCodexAuthJson(existing: string, apiKey: string): string {
  const auth = parseJsonObject(existing);
  auth.auth_mode = 'apikey';
  auth.OPENAI_API_KEY = apiKey;
  return `${JSON.stringify(auth, null, 2)}\n`;
}

export function backupCodexFile(filePath: string, now = new Date()): string | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  const pad = (value: number): string => String(value).padStart(2, '0');
  const timestamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const baseBackupPath = `${filePath}.bak-fenno-${timestamp}`;
  let backupPath = baseBackupPath;
  let suffix = 1;
  while (fs.existsSync(backupPath)) {
    backupPath = `${baseBackupPath}-${suffix}`;
    suffix += 1;
  }
  fs.copyFileSync(filePath, backupPath);
  return backupPath;
}

export function formatCodexBackupNote(
  backupPath: string,
  translate: (key: string, params?: Record<string, string>) => string = t,
): string {
  const key = 'codex_backup_created';
  const translated = translate(key, { path: backupPath });
  return translated === key ? `Codex 原配置已备份到：${backupPath}` : translated;
}

export function buildCodexModelCatalog(models: CodexCatalogModel[]): string {
  const reasoningLevels = ['low', 'medium', 'high', 'xhigh'].map((effort) => ({
    effort,
    description: effort === 'low' ? 'Fast responses with lighter reasoning' :
      effort === 'medium' ? 'Balances speed and reasoning depth for everyday tasks' :
      effort === 'high' ? 'Greater reasoning depth for complex problems' :
      'Extra high reasoning depth for complex problems',
  }));
  return JSON.stringify({ models: models.map((model, index) => ({
    slug: model.id,
    display_name: model.id.replace('openai/', '').replace(/(^|[-.])([a-z])/g, (_, prefix, letter) => `${prefix}${letter.toUpperCase()}`),
    description: `${model.id.replace('openai/', '')} coding model.`,
    default_reasoning_level: model.plain ? null : 'medium',
    supported_reasoning_levels: model.plain ? [] : reasoningLevels,
    shell_type: 'unified_exec',
    visibility: 'list',
    supported_in_api: true,
    priority: index + 1,
    additional_speed_tiers: [],
    service_tiers: [],
    context_window: model.context_length,
    max_context_window: model.context_length,
    effective_context_window_percent: 95,
    input_modalities: model.plain && !model.images ? ['text'] : ['text', 'image'],
    used_fallback_model_metadata: false,
    support_verbosity: false,
    supports_parallel_tool_calls: false,
    truncation_policy: { mode: 'tokens', limit: 10000 },
    experimental_supported_tools: [],
    base_instructions: 'You are Codex, a coding agent based on GPT-5.',
  })) }) + '\n';
}

function parseJsonObject(content: string): Record<string, unknown> {
  if (!content.trim()) return {};
  try {
    const parsed = JSON.parse(content);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function upsertTopLevelModelProvider(content: string): string {
  const lines = content.split('\n');
  const firstTableIndex = lines.findIndex((line) => /^\[[^\]]+\]\s*$/.test(line.trim()));
  const searchEnd = firstTableIndex >= 0 ? firstTableIndex : lines.length;
  const index = lines.findIndex((line, lineIndex) => lineIndex < searchEnd && /^model_provider\s*=/.test(line.trim()));
  if (index >= 0) {
    lines[index] = `model_provider = "${PROVIDER_NAME}"`;
    return lines.join('\n');
  }
  return `model_provider = "${PROVIDER_NAME}"\n${content}`;
}

function removeTopLevelQnaigcModelProvider(content: string): string {
  const lines = content.split('\n');
  const firstTableIndex = lines.findIndex((line) => /^\[[^\]]+\]\s*$/.test(line.trim()));
  const searchEnd = firstTableIndex >= 0 ? firstTableIndex : lines.length;
  return lines
    .filter((line, lineIndex) => (
      lineIndex >= searchEnd ||
      !/^model_provider\s*=\s*"qnaigc"\s*$/.test(line.trim())
    ))
    .join('\n');
}

function removeTomlTable(content: string, tableName: string): string {
  const lines = content.split('\n');
  const result: string[] = [];
  let skipping = false;
  const header = `[${tableName}]`;
  const dottedHeaderPrefix = `[${tableName}.`;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === header || trimmed.startsWith(dottedHeaderPrefix)) {
      skipping = true;
      continue;
    }
    if (skipping && /^\[[^\]]+\]\s*$/.test(trimmed)) {
      skipping = false;
    }
    if (!skipping) {
      result.push(line);
    }
  }

  return result.join('\n');
}

function hasManagedCodexConfig(content: string): boolean {
  return content.includes(`[model_providers.${PROVIDER_NAME}]`);
}

function normalizeToml(content: string): string {
  const trimmed = content.trim();
  return trimmed ? `${trimmed}\n` : '';
}

function escapeTomlString(value: string): string { return JSON.stringify(value).slice(1, -1); }

function recordedProviders(files: string[]): Set<string> {
  return new Set(files.filter(file => file.endsWith('.config.toml')).map(file => codexProviderName(path.basename(file).slice(3, -'.config.toml'.length))));
}

function codexTransactionOptions(providers: ReadonlySet<string>) {
  return {
    reconcile(file: string, current: string, original: string | null, applied: string) {
      if (file !== canonicalConfigPath(CODEX_CONFIG_FILE)) return undefined;
      return reconcileCodexConfig(current, original, applied, providers);
    },
    conflict(file: string) {
      // 只传递事务已验证的文件名，不输出绝对路径、配置正文或解析异常。
      const name = file === canonicalConfigPath(CODEX_CATALOG_FILE) ? 'model-catalogs/qnaigc.json' : path.basename(file);
      return new Error(`~/.codex/${name} changed since loading. Keep recovery records and restore a trusted backup before retrying.`);
    },
  };
}

function removeCodexPaths(content: string, paths: Set<string>): string {
  // 表尾可能有用户追加的注释；重建 provider 时也必须保留。
  const prefixes = [...paths].map(key => key + '.');
  return removeTomlTablesWhere(content, name => paths.has(name) || prefixes.some(prefix => name.startsWith(prefix)), true);
}

// 仅协调主配置。凭据、模型目录和导出的配置档仍要求整份文件匹配。
function reconcileCodexConfig(current: string, original: string | null, applied: string, providers: ReadonlySet<string>): string | null | undefined {
  try {
    const before = validateToml(original ?? '');
    const written = validateToml(applied);
    const restored = validateToml(current);
    // 包含接入时删除的键、跟随主模型的各槽位，以及含凭据的完整 provider 子树。
    const managed: [string, string[]][] = [
      ['', ['model', 'model_provider', 'model_catalog_json', 'review_model', 'cli_auth_credentials_store', 'profile', 'forced_login_method']],
      ['agents', ['default_subagent_model']],
      ['memories', ['extract_model', 'consolidation_model']],
      ['profiles', [PROFILE_NAME]],
      ['model_providers', [PROVIDER_NAME, ...providers]],
    ];
    const remove = new Set<string>();
    const replace: [string, string, string][] = [];
    for (const [table, keys] of managed) {
      const prior = table ? before[table] : before;
      const expected = table ? written[table] : written;
      const value = table ? restored[table] : restored;
      if (prior !== undefined && !isRecord(prior)) return undefined;
      if (expected !== undefined && !isRecord(expected)) return undefined;
      if (value !== undefined && !isRecord(value)) return undefined;
      const actual: Record<string, unknown> = value ?? {};
      for (const key of keys) {
        if (!isDeepStrictEqual(actual[key], expected?.[key])) return undefined;
        if (isDeepStrictEqual(prior?.[key], expected?.[key])) continue;
        if (!value) restored[table] = actual;
        if (prior?.[key] === undefined) {
          delete actual[key];
          remove.add(table ? table + '.' + key : key);
        } else {
          if (isRecord(expected?.[key])) remove.add(table + '.' + key);
          actual[key] = prior[key];
          // 装载时删除的顶层键在当前文件中没有尾注可沿用，从原始语句取回值和注释。
          const removedValue = !table && expected?.[key] === undefined && original
            ? getTopLevelTomlValue(original, key)?.replace(/\r?\n/g, current.includes('\r\n') ? '\r\n' : '\n')
            : undefined;
          replace.push([table, key, removedValue ?? inlineToml(prior[key])]);
        }
      }
      if (table && !prior && expected && !Object.keys(actual).length) {
        delete restored[table];
        remove.add(table);
      }
    }
    // 仅在文件末尾追加注释或独立表时，尽量逐字保留原配置（包括旧 provider 的写法）。
    if (current.startsWith(applied) && applied.endsWith('\n')) {
      const prefix = original ?? '';
      const separator = prefix && !prefix.endsWith('\n') ? (prefix.includes('\r\n') ? '\r\n' : '\n') : '';
      const appended = prefix + separator + current.slice(applied.length);
      if (isDeepStrictEqual(validateToml(appended), restored)) return appended;
    }
    // 只在当前文本上撤销托管字段，最后按解析结果校验没有误改其他字段。
    let next = removeCodexPaths(current, remove);
    for (const [table, key, value] of replace) {
      next = table ? upsertTomlTableKey(next, table, key, value) : upsertTopLevelTomlKey(next, key, value);
    }
    if (!isDeepStrictEqual(validateToml(next), restored)) return undefined;
    return original === null && !next.trim() ? null : next;
  } catch {
    // 无法证明安全时保留事务记录，也不暴露解析错误中的配置内容。
    return undefined;
  }
}

export function mergeCodexConfig(existing: string, baseUrl: string, model: string, catalogPath: string): string {
  const newline = existing.includes('\r\n') ? '\r\n' : '\n';
  validateToml(existing);
  let content = removeCodexPaths(existing, new Set(['model_providers.qnaigc', 'profiles.qn-gpt']));
  // 新版 Codex 使用顶层路由；接入时不锁定全局登录方式，允许用户之后切回官方登录。
  content = removeTopLevelTomlKey(content, 'profile');
  content = removeTopLevelTomlKey(content, 'forced_login_method');
  for (const [key, value] of Object.entries({ model, model_provider: PROVIDER_NAME, model_catalog_json: catalogPath,
    cli_auth_credentials_store: 'file' })) {
    content = upsertTopLevelTomlKey(content, key, JSON.stringify(value));
  }
  const generated = buildCodexConfig('', baseUrl, model, catalogPath);
  const next = content.trimEnd() + newline + newline + generated.slice(generated.indexOf('[model_providers.')).replace(/\n/g, newline);
  validateToml(next);
  return next;
}

export function codexProfileName(name: string): string {
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(name) || ['__proto__', 'constructor', 'prototype'].includes(name)) throw new Error('Invalid profile name');
  return 'qn-' + name;
}
export function codexProviderName(name: string): string { return 'qnaigc-' + codexProfileName(name).slice(3); }
export function buildCodexProfileFile(name: string, model: string, catalogPath?: string): string {
  return 'model_provider = ' + JSON.stringify(codexProviderName(name)) + '\nmodel = ' + JSON.stringify(model) + '\n' + (catalogPath ? 'model_catalog_json = ' + JSON.stringify(catalogPath) + '\n' : '');
}
export function mergeCodexProfiles(content: string, profiles: { name: string; apiKey: string; baseUrl: string }[], managedProviders: ReadonlySet<string> = new Set()): string {
  validateToml(content);
  let next = content;
  const parsed = parse(content);
  const existing = isRecord(parsed.model_providers) ? parsed.model_providers : {};
  for (const profile of profiles) {
    const id = codexProviderName(profile.name);
    const entry = existing[id];
    if (Object.hasOwn(existing, id) && (!managedProviders.has(id) || !isRecord(entry) || entry.name !== 'Qiniu (' + profile.name + ')')) throw new Error('Codex profile provider name conflicts with an existing provider.');
    next = removeCodexPaths(next, new Set(['model_providers.' + id]));
    const section = '\n[model_providers.' + id + ']\nname = ' + JSON.stringify('Qiniu (' + profile.name + ')') + '\nbase_url = ' + JSON.stringify(profile.baseUrl.replace(/\/+$/, '') + '/bypass/openai/v1') + '\nexperimental_bearer_token = ' + JSON.stringify(profile.apiKey) + '\nwire_api = "responses"\n';
    next += content.includes('\r\n') ? section.replace(/\n/g, '\r\n') : section;
  }
  validateToml(next); return next;
}
function codexTransactionFiles(): string[] {
  const base = [CODEX_CONFIG_FILE, CODEX_AUTH_FILE, CODEX_CATALOG_FILE];
  const canonicalDir = path.dirname(canonicalConfigPath(CODEX_CONFIG_FILE));
  const canonicalBase = new Set(base.map(canonicalConfigPath));
  for (const { state } of stateStore.getFileStates('codex')) {
    const entries = state.priors?.files;
    if (!Array.isArray(entries) || !entries.some(entry => isRecord(entry) && entry.file === path.join(canonicalDir, 'config.toml'))) continue;
    for (const entry of entries) {
      if (!isRecord(entry) || typeof entry.file !== 'string') throw new Error('Invalid Codex transaction');
      if (canonicalBase.has(entry.file)) continue;
      if (path.dirname(entry.file) !== canonicalDir || !/^qn-[A-Za-z0-9_-]{1,32}\.config\.toml$/.test(path.basename(entry.file))) throw new Error('Invalid Codex profile transaction target');
      const logical = path.join(CODEX_DIR, path.basename(entry.file));
      if (!base.includes(logical)) base.push(logical);
    }
  }
  return base;
}

// 基线还原后事务记录会清除，但归档仍能证明旧配置档的归属。文件和 provider 都须与
// 已归档的写入快照一致；仅有相同名字或显示名称，不能授权覆盖用户自己的凭据。
function archivedCodexProfileFiles(candidates: string[], recorded: ReadonlySet<string>): string[] {
  const remaining = new Map(candidates.filter(file => !recorded.has(canonicalConfigPath(file)) && readTextFile(file) !== undefined).map(file => [canonicalConfigPath(file), file]));
  const root = backupsRoot();
  if (!remaining.size || !fs.existsSync(root)) return [];
  const current = parse(readTextFile(CODEX_CONFIG_FILE) ?? '');
  const configFile = canonicalConfigPath(CODEX_CONFIG_FILE);
  const found: string[] = [];
  for (const name of fs.readdirSync(root).filter(name => name.startsWith('rebaseline-codex-'))) {
    const content = readTextFile(path.join(root, name, 'manifest.json'));
    if (!content) continue;
    let manifest: unknown;
    try { manifest = JSON.parse(content); } catch { continue; }
    if (!isRecord(manifest) || manifest.tool !== 'codex' || !isRecord(manifest.records)) continue;
    for (const state of Object.values(manifest.records)) {
      const entries = isRecord(state) && isRecord(state.priors) ? state.priors.files : undefined;
      if (!Array.isArray(entries)) continue;
      const config = entries.find(entry => isRecord(entry) && entry.file === configFile);
      if (!isRecord(config) || typeof config.applied !== 'string') continue;
      let applied: unknown;
      try { applied = parse(config.applied); } catch { continue; }
      if (!isRecord(applied)) continue;
      for (const entry of entries) {
        if (!isRecord(entry) || typeof entry.file !== 'string' || typeof entry.applied !== 'string') continue;
        const file = remaining.get(entry.file);
        if (!file || readTextFile(file) !== entry.applied) continue;
        const provider = codexProviderName(path.basename(file).slice(3, -'.config.toml'.length));
        const expected = isRecord(applied.model_providers) ? applied.model_providers[provider] : undefined;
        const actual = isRecord(current.model_providers) ? current.model_providers[provider] : undefined;
        if (!isRecord(expected) || actual !== undefined && !isDeepStrictEqual(expected, actual)) continue;
        found.push(file);
        remaining.delete(entry.file);
      }
    }
    if (!remaining.size) break;
  }
  return found;
}

export function applyCodexSlots(content: string, slots: Record<'review' | 'subagent' | 'memory', string>): string {
  let next = upsertTopLevelTomlKey(content, 'review_model', JSON.stringify(slots.review));
  next = upsertTomlTableKey(next, 'agents', 'default_subagent_model', JSON.stringify(slots.subagent));
  next = upsertTomlTableKey(next, 'memories', 'extract_model', JSON.stringify(slots.memory));
  next = upsertTomlTableKey(next, 'memories', 'consolidation_model', JSON.stringify(slots.memory));
  validateToml(next); return next;
}
