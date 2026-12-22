import { type ModelConfig } from '../config.js';

// 向导上下文只用于展示进度，不改变工具配置的保存规则。
export interface ToolModelFlowContext { step?: { current: number; total: number; keys?: string[] }; }

// 写入器返回本次实际落盘的模型，结果页不从保存的选择推测成功项。
export interface ToolLoadResult { backupDir?: string; appliedModels: string[]; skippedModels: string[]; }

// 工具接口定义
export interface ITool {
  name: string;
  displayName: string;
  command: string;
  // 未提供启动参数时使用，例如 dsh 的 web profile。
  launchArgs?: string[];
  installCommand: string;

  // 只通过启动器使用的工具，不写客户端配置文件
  launchOnly?: boolean;
  requiresModelSelection?: boolean;
  supportsPreview?: boolean;
  defaultModel?: string;
  checkModel?(model: string, connection: { apiKey: string; baseUrl: string }): Promise<string | undefined>;
  // 启动器私有临时设置文件。
  getLaunchSettings?(apiKey: string, baseUrl: string, models: ModelConfig): Record<string, unknown>;
  getLaunchEnv?(apiKey: string, baseUrl: string, models: ModelConfig): Record<string, string | undefined>;

  // 命令行别名（如 codebuddy 工具支持 'workbuddy' 别名）
  aliases?: string[];
  searchPaths?: string[];

  // 更新命令（可选，默认使用 installCommand）
  updateCommand?: string;
  // 更新前校验客户端版本，避免跨大版本覆盖安装。
  validateUpdate?(): void;

  // npm 包名（用于查询最新版本）
  npmPackageName?: string;
  // 只显示适配器支持的大版本；不支持的 registry latest 按未知处理。
  npmVersionMajor?: number;

  // 检查工具是否已安装
  // 返回 null 表示无法检测（如桌面应用）
  isInstalled(): boolean | null;

  // 获取当前安装的工具版本，未安装返回 null
  getVersion(): string | null;

  // 获取当前工具配置
  getConfig(): Record<string, unknown>;

  // 只检查持久配置是否接入七牛，不探测网络或泄露 Key。
  isConfigured?(): boolean;

  // 根据同一事务中的配置快照确认当前已切换 provider；未选中的旧定义不作为使用中的证据。
  hasSwitchedProvider?(files: readonly { file: string; applied: string; original?: string | null }[]): boolean;

  // 字段式恢复记录由适配器确认实际路由切换，未知或目录不符时返回 false。
  hasSwitchedManagedFields?(file: string, applied: Record<string, unknown>): boolean;

  // 需要保留旧事务目标归属的适配器显式开启；写入事务须支持 extend 以接受缺失/新增目标。
  preserveRebaselineTargets?: boolean;

  // 清除模型配置
  clearModelConfig(): void | Promise<void>;

  // 将完整配置写入工具
  loadConfig(apiKey: string, baseUrl: string, models: ModelConfig, overwriteSnapshot?: string): Promise<void | ToolLoadResult>;

  // 配置装载完成后需要在成功页展示的补充信息
  getLoadConfigNotes?(): string[];

  // 从工具移除配置
  unloadConfig(): void | Promise<void>;

  // 运行该工具特定的模型配置流程（角色选择、多选模型等由各工具自定义）
  // 返回 true 表示用户完成并保存了配置；false 表示用户取消、未选或前置条件不满足
  runModelConfigFlow(context?: ToolModelFlowContext): Promise<boolean>;

  // 渲染该工具的模型配置摘要（用于"查看当前配置"菜单）
  renderModelConfigSummary(): void;
}
