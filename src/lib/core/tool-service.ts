import { OverwriteConflict, type OverwriteOffer } from './config-transaction.js';
import { configManager, type ModelConfig } from '../config.js';
import { isExternallyModified, rebaselineTool } from './rebaseline.js';
import type { ITool } from '../tools/base-tool.js';
import { stateStore } from './state-store.js';
import { isPreview } from './safe-write.js';

export interface ToolResult {
  tool: ITool;
  status: 'success' | 'skipped' | 'failed';
  appliedModels?: string[];
  skippedModels?: string[];
  // 跳过原因是翻译键，失败原因是翻译键或适配器错误信息。
  reason?: string;
  overwriteOffer?: OverwriteOffer;
}

export interface ToolDetection {
  tool: ITool;
  installed: boolean | null;
  version: string | null;
  configured: boolean | null;
  errors: string[];
}

// 启动接入不写客户端文件；安装、连接和模型均就绪，且本地启动配置没有冲突时才计为已接入。
export function isLauncherReady(tool: ITool, installed = tool.isInstalled()): boolean {
  if (!tool.launchOnly || installed !== true || !tool.getLaunchEnv) return false;
  const connection = configManager.getConnection(tool.name);
  const models = configManager.getModels();
  if (!connection.apiKey?.trim() || !hasSavedToolModelConfig(tool, models)) return false;
  tool.getLaunchEnv(connection.apiKey, connection.baseUrl, models);
  return true;
}

// 检测失败与“未接入”分开；不把可能包含配置正文的解析错误直接写进 JSON。
export function detectTool(tool: ITool): ToolDetection {
  const result: ToolDetection = { tool, installed: null, version: null, configured: null, errors: [] };
  try { result.installed = tool.isInstalled(); }
  catch { result.errors.push('installation_detection_failed'); }
  if (result.installed === true) {
    try { result.version = tool.getVersion(); }
    catch { result.errors.push('version_detection_failed'); }
  }
  if (!tool.isConfigured) result.errors.push('configuration_detection_unsupported');
  else try { result.configured = tool.isConfigured(); }
  catch { result.errors.push('configuration_detection_failed'); }
  return result;
}

// 判断 helper 是否保存过模型；菜单不能仅根据客户端是否已接入决定首次引导。
export function hasSavedToolModelConfig(tool: Pick<ITool, 'name'>, models: ModelConfig): boolean {
  switch (tool.name) {
    case 'claude-code':
      return !!(models.claudeCode?.useDefaultModels || models.claudeCode?.haikuModel ||
        models.claudeCode?.sonnetModel || models.claudeCode?.opusModel || models.claudeCode?.subagentModel);
    case 'codex': return !!models.codexModel;
    case 'codebuddy': return !!models.codeBuddyModels?.length;
    case 'workbuddy': return !!models.workbuddyModels?.length;
    case 'hermes': return !!models.hermesModel;
    default: return !!(models.toolModels?.[tool.name] ?? models.defaultModel);
  }
}

// 原值、写入快照和恢复日志仍由各适配器的事务维护，不另写一份按工具名的状态。
export async function applyTool(tool: ITool, connection?: { apiKey: string; baseUrl: string; models?: ModelConfig }, overwriteSnapshot?: string): Promise<ToolResult> {
  if (tool.launchOnly) return { tool, status: 'skipped', reason: 'setup_reason_launch_only' };
  if (isPreview() && tool.supportsPreview !== true) return { tool, status: 'failed', reason: 'setup_preview_unsupported' };
  let apiKey: string | undefined;
  let rollbackBaseline: (() => void) | undefined;
  try {
    const resolved = connection ?? configManager.getConnection(tool.name);
    apiKey = resolved.apiKey;
    if (!apiKey) return { tool, status: 'failed', reason: 'apikey_not_set' };
    const models = connection?.models ?? configManager.getModels();
    if (tool.requiresModelSelection && !hasSavedToolModelConfig(tool, models)) return { tool, status: 'skipped', reason: 'setup_reason_models_required' };
    // 外部已切到其他服务：直接以当前配置为还原基线（旧记录与当前文件先归档到 backups/），再接入七牛
    if (!overwriteSnapshot && isExternallyModified(tool)) {
      try { rollbackBaseline = rebaselineTool(tool).rollback; } catch { return { tool, status: 'failed', reason: 'rebaseline_failed' }; }
    }
    const written = await tool.loadConfig(apiKey, resolved.baseUrl, models, overwriteSnapshot);
    return { tool, status: 'success', ...(written ? { appliedModels: written.appliedModels, skippedModels: written.skippedModels } : {}) };
  } catch (error) {
    try { rollbackBaseline?.(); }
    catch { return { tool, status: 'failed', reason: 'rebaseline_recovery_failed' }; }
    const message = error instanceof Error ? error.message : String(error);
    return { tool, status: 'failed', ...(error instanceof OverwriteConflict ? { overwriteOffer: error.offer } : {}), reason: apiKey ? message.split(apiKey).join('[REDACTED]') : message };
  }
}

export async function removeTool(tool: ITool): Promise<ToolResult> {
  if (tool.launchOnly) return { tool, status: 'skipped', reason: 'setup_reason_launch_only' };
  try {
    // 已由外部切走时，归档旧记录即可；不能再用旧凭据覆盖当前官方或第三方配置。
    if (isExternallyModified(tool)) {
      stateStore.withLock(() => {
        rebaselineTool(tool);
        stateStore.removeToolRecords(tool.name);
      });
      return { tool, status: 'success' };
    }
    // 只有适配器能确认哪些文件已还原；失败时不能由公共层清除其恢复记录。
    await tool.unloadConfig();
    return { tool, status: 'success' };
  } catch (error) {
    return { tool, status: 'failed', reason: error instanceof Error ? error.message : String(error) };
  }
}

// 即使用户改了线路或配置路径，也保留有记录的工具，让适配器给出准确恢复指引。
export function getRestoreTargets(tools: ITool[]): ITool[] {
  const recorded = new Set(stateStore.getRecordedTools());
  return tools.filter(tool => {
    if (tool.launchOnly) return false;
    if (recorded.has(tool.name)) return true;
    try { return tool.isConfigured?.() ?? false; }
    catch { return false; }
  });
}

// 当前已切到其他服务商或无法解析的配置不强行覆盖。
export function getSyncTargets(tools: ITool[]): ITool[] {
  return tools.filter(tool => {
    if (tool.launchOnly) return false;
    try { return tool.isConfigured?.() ?? false; } catch { return false; }
  });
}

export async function syncConfiguredTools(tools: ITool[]): Promise<ToolResult[]> {
  const results: ToolResult[] = [];
  for (const tool of tools) {
    const result = await applyTool(tool);
    // 已明确选择同步的目标不能把缺少模型、没有写入算成成功。
    results.push(result.status === 'skipped' ? { ...result, status: 'failed' } : result);
  }
  return results;
}

// 全部失败为 1、部分失败为 2；没有失败（含跳过）为 0。
export function exitCodeFor(results: ToolResult[]): number {
  const failed = results.filter(result => result.status === 'failed').length;
  return failed === 0 ? 0 : failed === results.length ? 1 : 2;
}
