import { createHash } from 'node:crypto';
import { archiveConfiguration } from './rebaseline.js';
import fs from 'node:fs';
import path from 'node:path';
import { stateStore, type ToolState } from './state-store.js';
import { atomicWriteFile, assertNotSymlink, readTextFile, safeWriteFile, writeJsonOrRemove } from './safe-write.js';

export interface ConfigEdit { file: string; build: (content: string | undefined) => string; }
interface Entry { file: string; original: string | null; applied: string; before?: string | null; }
// 仅适配器能证明托管字段未变时，返回保留外部编辑的还原原值；undefined 表示拒绝。
export type ConfigReconciler = (file: string, current: string, original: string | null, applied: string) => string | null | undefined;
export interface OverwriteOffer { snapshot: string; files: string[]; }
export class OverwriteConflict extends Error {
  constructor(message: string, readonly offer: OverwriteOffer) { super(message); }
}

interface WriteOptions {
  extend?: boolean;
  overwrite?: { snapshot?: string; label: (file: string) => string };
}

interface TransactionOptions {
  reconcile?: ConfigReconciler;
  conflict?: (file: string) => Error;
}

function conflictError(options: TransactionOptions, file: string): Error {
  return options.conflict?.(file) ?? new Error('Configuration changed since loading. Restore from backup before retrying.');
}

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

// 父目录解析别名，文件自身的链接仍拒绝；同一配置只有一份还原记录
export function canonicalConfigPath(file: string): string {
  const dir = (value: string): string => {
    try { return fs.realpathSync(value); }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || path.dirname(value) === value) throw err;
      return path.join(dir(path.dirname(value)), path.basename(value));
    }
  };
  return path.join(dir(path.dirname(path.resolve(file))), path.basename(file));
}

function entries(saved: ToolState | undefined, files: string[]): Entry[] | undefined {
  if (!saved) return undefined;
  const values = saved.priors?.files;
  if (!Array.isArray(values) || values.length !== files.length || values.some((entry, i) =>
    !record(entry) || !files.includes(entry.file as string) || !(entry.original === null || typeof entry.original === 'string') || typeof entry.applied !== 'string' || (Object.hasOwn(entry, 'before') && entry.before !== null && typeof entry.before !== 'string'))) {
    throw new Error('Invalid configuration transaction state. Restore from backup before retrying.');
  }
  if (new Set(values.map(entry => entry.file)).size !== files.length) throw new Error('Invalid configuration transaction targets.');
  return files.map(file => (values as Entry[]).find(entry => entry.file === file)!);
}
function transaction(tool: string, files: string[]): { key: string; saved: ToolState | undefined } {
  const overlapping = stateStore.getFileStates(tool).filter(({ file, state }) => files.includes(file) ||
    (Array.isArray(state.priors?.files) && state.priors.files.some(entry => record(entry) && files.includes(entry.file as string))));
  if (overlapping.length > 1) throw new Error('Overlapping configuration transactions require recovery before retrying.');
  return { key: overlapping[0]?.file ?? [...files].sort()[0], saved: overlapping[0]?.state };
}
function write(file: string, value: string | undefined, expected: string | undefined): void {
  if (value === undefined) writeJsonOrRemove(file, {}, { content: expected });
  else if (!value.trim() && readTextFile(file) === undefined) {
    // Unlike generic safeWriteFile, a transaction must materialize its recorded bytes.
    assertNotSymlink(file);
    atomicWriteFile(file, value, 0o600, () => {
      if (readTextFile(file) !== expected) throw new Error('Configuration changed before writing: ' + file);
    });
  } else safeWriteFile(file, value, 0o600, { content: expected });
}

// 整组文件校验完成后才写入。冲突需经用户确认并完成归档才能覆盖。
export function applyConfigEdits(tool: string, edits: ConfigEdit[], options: TransactionOptions & WriteOptions = {}): string | undefined {
  return stateStore.withLock(() => {
    if (!edits.length) throw new Error('Configuration transaction requires files.');
    const files = edits.map(edit => canonicalConfigPath(edit.file));
    if (new Set(files).size !== files.length) throw new Error('Duplicate configuration target.');
    files.forEach(assertNotSymlink);
    const { key, saved: previous } = transaction(tool, files);
    const recorded = previous?.priors?.files;
    const previousFiles = options.extend && Array.isArray(recorded) ? recorded.map(entry => record(entry) && typeof entry.file === 'string' ? entry.file : '') : files;
    if (previousFiles.some(file => !files.includes(file))) throw new Error('Configuration transaction targets cannot be removed during extension.');
    const recordedEntries = entries(previous, previousFiles);
    if (!previous && stateStore.getState(tool)) throw new Error('Legacy state requires recovery before configuration.');
    const before = files.map(readTextFile);
    const interrupted = recordedEntries?.some(entry => Object.hasOwn(entry, 'before'));
    const conflicts: string[] = [];
    const old = recordedEntries?.map(entry => {
      const current = before[files.indexOf(entry.file)];
      if (current === entry.applied || Object.hasOwn(entry, 'before') && (current ?? null) === entry.before) return entry;
      const original = !interrupted && current !== undefined ? options.reconcile?.(entry.file, current, entry.original, entry.applied) : undefined;
      if (original === undefined) {
        if (!options.overwrite || interrupted || previous?.pending || current === undefined) throw conflictError(options, entry.file);
        conflicts.push(entry.file);
        return entry;
      }
      return { ...entry, original };
    });
    const prior = new Map(old?.map(entry => [entry.file, entry]));
    // 确认只对预演时的整组文件和恢复记录有效。写入前在锁内重新核对。
    const overwrite = options.overwrite;
    let backupDir: string | undefined;
    const snapshot = overwrite && (conflicts.length || overwrite.snapshot)
      ? createHash('sha256').update(JSON.stringify([key, previous, files, before])).digest('hex') : undefined;
    if (overwrite?.snapshot && (!conflicts.length || overwrite.snapshot !== snapshot)) {
      throw new Error('Configuration changed before writing. Retry.');
    }
    let after: string[];
    try {
      after = edits.map((edit, i) => edit.build(before[i]));
    } catch (error) {
      if (conflicts.length) throw conflictError(options, conflicts[0]);
      throw error;
    }
    if (conflicts.length && overwrite && snapshot && previous) {
      const conflict = conflictError(options, conflicts[0]);
      if (!previousFiles.includes(key) || stateStore.getState(tool) ||
          previousFiles.some(file => before[files.indexOf(file)] === undefined)) throw conflict;
      if (!overwrite.snapshot) throw new OverwriteConflict(conflict.message, { snapshot, files: conflicts.map(overwrite.label) });
      const snapshots = new Map(files.map((file, i) => [file, before[i]]));
      try {
        // 非 UTF-8 字节不能通过文本快照无损备份。
        if (files.some((file, i) => before[i] !== undefined && !fs.readFileSync(file).equals(Buffer.from(before[i]!)))) {
          throw new Error('Invalid text snapshot.');
        }
        backupDir = archiveConfiguration(tool, snapshots, { [key]: previous }, 'overwrite');
      } catch {
        throw new Error('codex_backup_failed');
      }
      if (files.some((file, i) => readTextFile(file) !== before[i])) throw new Error('Configuration changed before writing. Retry.');
      // 新的还原目标是用户确认覆盖前的完整配置，旧记录保存在归档中。
      prior.clear();
    }
    const next: Entry[] = files.map((file, i) => ({ file, original: prior.has(file) ? prior.get(file)!.original : before[i] ?? null, applied: after[i], before: before[i] ?? null }));
    // 日志先落盘，异常退出仍保留原值；普通写入失败回滚本轮
    stateStore.setState(tool, { priors: { ...previous?.priors, files: next } }, key);
    let completed = 0;
    try {
      for (let i = 0; i < files.length; i++) { write(files[i], after[i], before[i]); completed++; }
    } catch (error) {
      // rename may have succeeded before a wrapper/cleanup reported failure.
      const failures: unknown[] = [];
      if (completed < files.length) {
        try {
          const current = readTextFile(files[completed]);
          if (current === after[completed]) completed++;
          else if (current !== before[completed]) failures.push(new Error('Failed target changed; restoration journal retained.'));
        } catch (err) { failures.push(err); }
      }
      for (let i = completed - 1; i >= 0; i--) {
        try { write(files[i], before[i], after[i]); } catch (err) { failures.push(err); }
      }
      if (!failures.length) stateStore.setState(tool, previous, key);
      if (failures.length) throw new AggregateError([error, ...failures], 'Configuration rollback failed; recover from recorded originals/backups.');
      throw error;
    }
    // Only discard the before images after every client write succeeds.
    stateStore.setState(tool, { priors: { ...previous?.priors, files: next.map(({ before: _before, ...entry }) => entry) } }, key);
    return backupDir;
  });
}

export function restoreConfigEdits(tool: string, targets: string[], options: TransactionOptions = {}): boolean {
  return stateStore.withLock(() => {
    if (!targets.length) return false;
    const files = targets.map(canonicalConfigPath);
    const { key, saved } = transaction(tool, files);
    const recordedEntries = entries(saved, files);
    if (!recordedEntries) return false;
    files.forEach(assertNotSymlink);
    const before = files.map(readTextFile);
    // 允许卸载中断后重试；原有文件被外部删除时保留唯一还原记录。
    const interrupted = recordedEntries.some(entry => Object.hasOwn(entry, 'before'));
    const old = recordedEntries.map((entry, i) => {
      const current = before[i];
      if (!(current === undefined && entry.original !== null) && (current === entry.applied || current === (entry.original ?? undefined) || Object.hasOwn(entry, 'before') && (current ?? null) === entry.before)) return entry;
      const original = !interrupted && current !== undefined ? options.reconcile?.(entry.file, current, entry.original, entry.applied) : undefined;
      if (original === undefined) throw conflictError(options, entry.file);
      return { ...entry, original, applied: current! };
    });
    // 协调后的原值先落盘；部分还原或记录清理失败时仍能安全重试。
    if (old.some((entry, i) => entry !== recordedEntries[i])) stateStore.setState(tool, { ...saved, priors: { ...saved?.priors, files: old } }, key);
    for (let i = 0; i < files.length; i++) {
      if (before[i] !== undefined) write(files[i], old[i].original ?? undefined, before[i]);
    }
    stateStore.markRemoved(tool, key);
    return true;
  });
}

// 严格 JSON 对象解析供事务内复用，空文件不当成丢失文件
export function parseConfigObject(content: string | undefined): Record<string, unknown> {
  if (content === undefined) return {};
  const parsed: unknown = JSON.parse(content);
  if (!record(parsed)) throw new Error('Configuration must contain a JSON object.');
  return parsed;
}
