import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { checkHighImpactCommand, checkProtectedPaths } from './runaway-guard.ts';
import type { DoneWhenCheckObject, DoneWhenEvaluation, DoneWhenItem, MachineCheckResult, ReviewTier } from './types.ts';

export const MAX_CHECK_FILE_BYTES = 32 * 1024 * 1024;
export const VALID_CHECK_KINDS = ['file_exists', 'contains', 'not_contains', 'heading', 'command_exit_0'] as const;
const KIND_ALIASES: Record<string, string> = {
  file: 'file_exists',
  exists: 'file_exists',
  command: 'command_exit_0',
  cmd: 'command_exit_0',
  shell: 'command_exit_0',
};
const EMBEDDED_CHECK_RE = /⟦check:([\s\S]*?)⟧/;

function resolveRealAncestor(targetPath: string): string {
  let cur = resolve(targetPath);
  const tail: string[] = [];
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    tail.unshift(cur.slice(parent.length + (parent.endsWith('/') ? 0 : 1)));
    cur = parent;
  }
  const realBase = existsSync(cur) ? realpathSync(cur) : cur;
  return tail.length > 0 ? resolve(realBase, ...tail) : realBase;
}

function resolveTargetFile(baseDir: string, file?: string): string | null {
  if (!file || typeof file !== 'string' || file.includes('\0')) return null;
  if (!baseDir || !existsSync(baseDir)) return null;
  const realRoot = realpathSync(resolve(baseDir));
  const candidate = isAbsolute(file) ? resolve(file) : resolve(realRoot, file);
  const realTarget = resolveRealAncestor(candidate);
  if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}/`)) {
    return null;
  }
  return realTarget;
}

function readBoundedFile(filePath: string): { ok: true; size: number; content: string } | { ok: false; error: string } {
  if (!existsSync(filePath)) return { ok: false, error: `File does not exist: ${filePath}` };
  const st = statSync(filePath);
  if (!st.isFile()) return { ok: false, error: `Path is not a regular file: ${filePath}` };
  if (st.size > MAX_CHECK_FILE_BYTES) {
    return { ok: false, error: `File exceeds ${MAX_CHECK_FILE_BYTES} bytes (${st.size})` };
  }
  return { ok: true, size: st.size, content: readFileSync(filePath, 'utf8') };
}

export function hasMachineDoneWhenChecks(doneWhenList: unknown): boolean {
  if (!Array.isArray(doneWhenList) || doneWhenList.length === 0) return false;
  return doneWhenList.some((item) => parseDoneWhenItem(item as DoneWhenItem).type === 'machine');
}

export function validateAndNormalizeDoneWhen(doneWhenList: unknown): DoneWhenItem[] {
  if (doneWhenList === undefined || doneWhenList === null) return [];
  if (!Array.isArray(doneWhenList)) {
    throw new Error('doneWhen must be an array of criteria strings or check objects.');
  }

  const normalized: DoneWhenItem[] = [];
  for (let i = 0; i < doneWhenList.length; i++) {
    const raw = doneWhenList[i];
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      if (trimmed.includes('⟦check:')) {
        const parsed = parseDoneWhenItem(trimmed);
        if (parsed.type === 'machine') {
          if (parsed.spec.kind === 'malformed_check' || parsed.spec.kind === 'disallowed_embedded_command') {
            throw new Error(`doneWhen[${i}]: ${parsed.spec.detail}`);
          }
          if (!(VALID_CHECK_KINDS as readonly string[]).includes(parsed.spec.kind)) {
            throw new Error(
              `doneWhen[${i}]: unsupported embedded check kind "${parsed.spec.kind}". Valid kinds: ${VALID_CHECK_KINDS.join(', ')}.`,
            );
          }
        }
      }
      normalized.push(trimmed);
      continue;
    }

    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(`doneWhen[${i}] must be a string or check object with "kind".`);
    }

    const rawObj = raw as DoneWhenCheckObject;
    const rawKind = String(rawObj.kind || '').trim();
    const kind = KIND_ALIASES[rawKind] || rawKind;
    if (!(VALID_CHECK_KINDS as readonly string[]).includes(kind)) {
      throw new Error(
        `doneWhen[${i}]: unsupported check kind "${rawKind || '(missing)'}". Valid kinds: ${VALID_CHECK_KINDS.join(', ')}.`,
      );
    }

    const item: DoneWhenCheckObject = { ...rawObj, kind };
    if (kind === 'file_exists') {
      if (!item.file || typeof item.file !== 'string') {
        throw new Error(`doneWhen[${i}] (file_exists) requires a non-empty "file" string.`);
      }
    } else if (kind === 'heading') {
      if (!item.file || !(item.heading || item.text)) {
        throw new Error(`doneWhen[${i}] (heading) requires "file" and "heading" (or "text").`);
      }
    } else if (kind === 'contains' || kind === 'not_contains') {
      const hasAll = Array.isArray(item.all) && item.all.some((s) => typeof s === 'string' && s.length > 0);
      const hasAny = Array.isArray(item.any) && item.any.some((s) => typeof s === 'string' && s.length > 0);
      const hasText = typeof item.text === 'string' && item.text.length > 0;
      if (!item.file || (!hasAll && !hasAny && !hasText)) {
        throw new Error(`doneWhen[${i}] (${kind}) requires "file" and non-empty "text", "all", or "any".`);
      }
    } else if (kind === 'command_exit_0') {
      if (!item.command || typeof item.command !== 'string' || !item.command.trim()) {
        throw new Error(`doneWhen[${i}] (command_exit_0) requires a non-empty "command" string.`);
      }
    }
    normalized.push(item);
  }
  return normalized;
}

export type ParsedDoneWhenItem =
  | { type: 'machine'; label: string; spec: DoneWhenCheckObject }
  | { type: 'judgment'; label: string };

export function parseDoneWhenItem(item: DoneWhenItem): ParsedDoneWhenItem {
  if (typeof item === 'string') {
    const m = EMBEDDED_CHECK_RE.exec(item);
    if (m) {
      try {
        const parsed = JSON.parse(m[1]) as DoneWhenCheckObject;
        if (parsed && typeof parsed.kind === 'string') {
          const kind = KIND_ALIASES[parsed.kind] || parsed.kind;
          if (kind === 'command_exit_0') {
            return {
              type: 'machine',
              label: item,
              spec: { kind: 'disallowed_embedded_command', detail: 'command_exit_0 is disallowed inside embedded string checks' },
            };
          }
          return { type: 'machine', label: item, spec: { ...parsed, kind } };
        }
      } catch (err) {
        return {
          type: 'machine',
          label: item,
          spec: { kind: 'malformed_check', detail: `Malformed embedded check JSON: ${(err as Error)?.message || 'parse error'}` },
        };
      }
      return {
        type: 'machine',
        label: item,
        spec: { kind: 'malformed_check', detail: 'Embedded check missing string "kind"' },
      };
    }
    return { type: 'judgment', label: item };
  }
  if (item && typeof item === 'object' && typeof item.kind === 'string') {
    const kind = KIND_ALIASES[item.kind] || item.kind;
    return {
      type: 'machine',
      label: item.label || `${kind}:${item.file || item.command || ''}`,
      spec: { ...item, kind },
    };
  }
  return { type: 'judgment', label: String(item ?? '') };
}

export function runSingleCheck(
  spec: DoneWhenCheckObject,
  baseDir: string,
  { maxCommandTimeoutMs = 120000, dataDir = '' }: { maxCommandTimeoutMs?: number; dataDir?: string } = {},
): Omit<MachineCheckResult, 'label'> {
  const kind = spec.kind;
  if (kind === 'malformed_check' || kind === 'disallowed_embedded_command') {
    return { passed: false, kind, detail: spec.detail || 'Invalid check spec' };
  }

  if (kind === 'file_exists') {
    const target = resolveTargetFile(baseDir, spec.file);
    if (!target) return { passed: false, kind, detail: `Path outside worktree or invalid: ${spec.file}` };
    const ok = existsSync(target) && statSync(target).isFile();
    return { passed: ok, kind, file: spec.file, detail: ok ? 'exists' : `missing: ${spec.file}` };
  }

  if (kind === 'contains' || kind === 'not_contains' || kind === 'heading') {
    const target = resolveTargetFile(baseDir, spec.file);
    if (!target) return { passed: false, kind, detail: `Path outside worktree or invalid: ${spec.file}` };
    const read = readBoundedFile(target);
    if (!read.ok) return { passed: false, kind, file: spec.file, detail: read.error };

    if (kind === 'heading') {
      const want = String(spec.heading || spec.text || '').trim();
      if (!want) return { passed: false, kind, file: spec.file, detail: 'Empty heading criterion' };
      const re = new RegExp(`^#{1,6}\\s+${want.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'm');
      const ok = re.test(read.content);
      return { passed: ok, kind, file: spec.file, detail: ok ? `found heading "${want}"` : `missing heading "${want}"` };
    }

    const all = Array.isArray(spec.all)
      ? spec.all.filter((s) => typeof s === 'string' && s.length > 0)
      : typeof spec.text === 'string' && spec.text.length > 0
        ? [spec.text]
        : [];
    const any = Array.isArray(spec.any) ? spec.any.filter((s) => typeof s === 'string' && s.length > 0) : [];

    if (all.length === 0 && any.length === 0) {
      return { passed: false, kind, file: spec.file, detail: `${kind} check requires non-empty text, all, or any` };
    }

    if (kind === 'contains') {
      const missingAll = all.filter((needle) => !read.content.includes(needle));
      const anyOk = any.length === 0 || any.some((needle) => read.content.includes(needle));
      const ok = missingAll.length === 0 && anyOk;
      return {
        passed: ok,
        kind,
        file: spec.file,
        detail: ok
          ? 'matched'
          : `missing ${missingAll.length ? `all=[${missingAll.join(', ')}]` : `any=[${any.join(', ')}]`}`,
      };
    }

    const targets = [...new Set([...all, ...any])];
    const found = targets.filter((needle) => read.content.includes(needle));
    const ok = found.length === 0;
    return {
      passed: ok,
      kind,
      file: spec.file,
      detail: ok ? 'absent' : `forbidden text present: [${found.join(', ')}]`,
    };
  }

  if (kind === 'command_exit_0') {
    const cmd = String(spec.command || '').trim();
    if (!cmd) return { passed: false, kind, detail: 'Empty command' };
    const highImpact = checkHighImpactCommand('run_command', { CommandLine: cmd });
    if (highImpact) {
      return { passed: false, kind, command: cmd, detail: `Refused high-impact command in done_when: ${highImpact}` };
    }
    if (dataDir) {
      const prot = checkProtectedPaths('run_command', { CommandLine: cmd }, dataDir);
      if (prot) {
        return { passed: false, kind, command: cmd, detail: prot };
      }
    }
    const timeoutMs = Math.min(Math.max(Number(spec.timeoutMs) || 30000, 1000), maxCommandTimeoutMs);
    try {
      execFileSync('/bin/sh', ['-c', cmd], {
        cwd: baseDir,
        encoding: 'utf8',
        timeout: timeoutMs,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { passed: true, kind, command: cmd, detail: 'exit 0' };
    } catch (err) {
      const e = err as { stderr?: string; stdout?: string; message?: string; status?: number };
      const stderr = String(e?.stderr || e?.stdout || e?.message || 'non-zero exit').slice(0, 300);
      return { passed: false, kind, command: cmd, detail: `failed (${e?.status ?? 'err'}): ${stderr.trim()}` };
    }
  }

  return { passed: false, kind: String(kind), detail: `Unsupported check kind: ${kind}` };
}

export interface EvaluateDoneWhenOptions {
  maxCommandTimeoutMs?: number;
  totalCommandBudgetMs?: number;
  skipCommands?: boolean;
  dataDir?: string;
}

export function evaluateDoneWhen(
  doneWhenList: DoneWhenItem[],
  baseDir: string,
  options: EvaluateDoneWhenOptions = {},
): DoneWhenEvaluation {
  const items = Array.isArray(doneWhenList) ? doneWhenList.map(parseDoneWhenItem) : [];
  const machineResults: MachineCheckResult[] = [];
  const judgmentCriteria: string[] = [];
  const totalBudgetMs = Number(options.totalCommandBudgetMs) || 0;
  const startedAt = Date.now();

  for (const item of items) {
    if (item.type === 'machine') {
      if (!baseDir || !existsSync(baseDir)) {
        machineResults.push({
          label: item.label,
          passed: false,
          kind: item.spec.kind,
          detail: 'Assigned worktree/base directory is missing or unverified',
        });
      } else if (item.spec.kind === 'command_exit_0' && options.skipCommands) {
        machineResults.push({
          label: item.label,
          passed: true,
          skippedInHook: true,
          kind: item.spec.kind,
          detail: 'deferred to butler_worker_report full check',
        });
      } else {
        let effectiveOpts = options;
        if (item.spec.kind === 'command_exit_0' && totalBudgetMs > 0) {
          const remaining = totalBudgetMs - (Date.now() - startedAt);
          if (remaining < 1000) {
            machineResults.push({
              label: item.label,
              passed: false,
              kind: item.spec.kind,
              detail: 'Command check budget exhausted; run butler_worker_report to execute full checks',
            });
            continue;
          }
          effectiveOpts = {
            ...options,
            maxCommandTimeoutMs: Math.min(options.maxCommandTimeoutMs || remaining, remaining),
          };
        }
        machineResults.push({ label: item.label, ...runSingleCheck(item.spec, baseDir, effectiveOpts) });
      }
    } else if (item.label.trim()) {
      judgmentCriteria.push(item.label.trim());
    }
  }

  const failed = machineResults.filter((r) => !r.passed);
  return {
    allMachinePassed: failed.length === 0,
    totalMachine: machineResults.length,
    failedMachine: failed.length,
    machineResults,
    judgmentCriteria,
    checkedAt: new Date().toISOString(),
  };
}

export function classifyReviewTier({
  fileCount = 0,
  totalBytes = 0,
  judgmentCount = 0,
}: { fileCount?: number; totalBytes?: number; judgmentCount?: number } = {}): ReviewTier {
  if (totalBytes >= 200 * 1024 || (fileCount >= 20 && totalBytes >= 100 * 1024)) {
    return 'heavy';
  }
  if (fileCount <= 3 && totalBytes <= 1536 && judgmentCount <= 2) {
    return 'light';
  }
  return 'standard';
}
