import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { checkHighImpactCommand, checkProtectedPaths } from './runaway-guard.ts';

export const WORKTREE_CONTAINER_DIR = '.butler-worktrees';

export interface WorktreeEntry {
  path: string;
  head: string;
  branch: string;
  detached: boolean;
  locked: boolean;
  isMain: boolean;
  isButlerManaged: boolean;
}

export type RepoBaseInspectResult =
  | {
      ok: true;
      repoRoot: string;
      currentBranch: string;
      defaultBranch: string;
      baseRef: string;
      baseSha: string;
      targetRef: string;
      dirtyCount: number;
      warnings: string[];
    }
  | {
      ok: false;
      nonGit?: boolean;
      unbornHead?: boolean;
      repoRoot?: string;
      reason: string;
    };

export type WorktreeAcquireResult =
  | {
      ok: true;
      created: boolean;
      reused: boolean;
      repoRoot: string;
      worktreePath: string;
      branchName: string;
      baseRef: string;
      baseSha: string;
      targetRef: string;
      warnings: string[];
    }
  | {
      ok: false;
      collision?: boolean;
      nonGit?: boolean;
      unbornHead?: boolean;
      repoRoot?: string;
      reason: string;
    };

export interface WorktreeSafety {
  exists: boolean;
  dirty: boolean;
  unpushedCommits: number;
  headSha: string;
  landed?: boolean;
}

export interface DiffChangedFile {
  path: string;
  status: string;
  insertions: number;
  deletions: number;
}

export type WorktreeDiffResult =
  | {
      ok: true;
      baseSha: string;
      headSha: string;
      aheadCommits: number;
      dirty: boolean;
      dirtyFiles: string[];
      changedFiles: DiffChangedFile[];
      totalInsertions: number;
      totalDeletions: number;
      diffBytes: number;
      statSummary: string;
      patch: string;
      patchError?: string;
    }
  | { ok: false; error: string };

export type MergePreviewResult =
  | {
      ok: true;
      clean: boolean;
      targetRef: string;
      targetSha: string;
      branchName: string;
      branchSha: string;
      conflictFiles: string[];
      detail?: string;
    }
  | { ok: false; error: string };

export type LandBranchResult =
  | {
      ok: true;
      noop?: boolean;
      landedSha: string;
      targetRef: string;
      branchName?: string;
      strategy?: string;
    }
  | {
      ok: false;
      conflict?: boolean;
      dirtyMain?: boolean;
      conflictFiles?: string[];
      error: string;
    };

export type ReleaseWorktreeResult =
  | { ok: true; removed: string; branch: string }
  | { ok: false; refused?: boolean; safety?: WorktreeSafety; error: string };

const GIT_MAX_BUFFER_BYTES = 16 * 1024 * 1024; // 16 MiB so large diffs never silently truncate via ENOBUFS

function runGit(cwd: string, args: string[], timeoutMs = 30000): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: GIT_MAX_BUFFER_BYTES,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function tryGit(cwd: string, args: string[], timeoutMs = 10000): { ok: boolean; stdout: string; stderr?: string } {
  try {
    return { ok: true, stdout: runGit(cwd, args, timeoutMs) };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: String(e?.stdout || '').trim(),
      stderr: String(e?.stderr || e?.message || '').trim(),
    };
  }
}

function canonicalPath(p: string): string {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

export function getGitRoot(folderPath: string): string | null {
  const res = tryGit(folderPath, ['rev-parse', '--show-toplevel'], 5000);
  return res.ok ? res.stdout : null;
}

export function sanitizeSlug(input: string, fallback = 'task', maxLen = 32): string {
  const cleaned = String(input || '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen);
  return cleaned || fallback;
}

export function buildUniqueTaskSlug(title: string, taskId: string, explicitSlug = ''): string {
  const idPart =
    String(taskId || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '')
      .slice(-12) || 'id';
  const base = sanitizeSlug(explicitSlug || title, 'task', 28);
  return `${base}-${idPart}`;
}

export class WorktreePool {
  list(repoPath: string): WorktreeEntry[] {
    const root = getGitRoot(repoPath);
    if (!root) return [];
    const res = tryGit(root, ['worktree', 'list', '--porcelain'], 10000);
    if (!res.ok) return [];

    const items: WorktreeEntry[] = [];
    let current: WorktreeEntry | null = null;
    const managedPrefix = `${canonicalPath(join(root, WORKTREE_CONTAINER_DIR))}/`;
    const realRoot = canonicalPath(root);

    for (const line of res.stdout.split('\n')) {
      if (!line.trim()) {
        if (current) items.push(current);
        current = null;
        continue;
      }
      const [key, ...rest] = line.split(' ');
      const val = rest.join(' ');
      if (key === 'worktree') {
        const realVal = canonicalPath(val);
        current = {
          path: realVal,
          head: '',
          branch: '',
          detached: false,
          locked: false,
          isMain: realVal === realRoot,
          isButlerManaged: realVal.startsWith(managedPrefix),
        };
      } else if (current) {
        if (key === 'HEAD') current.head = val;
        else if (key === 'branch') current.branch = val.replace(/^refs\/heads\//, '');
        else if (key === 'detached') current.detached = true;
        else if (key === 'locked') current.locked = true;
      }
    }
    if (current) items.push(current);
    return items;
  }

  inspectRepositoryBase(repoPath: string, preferredBaseRef = ''): RepoBaseInspectResult {
    const root = getGitRoot(repoPath);
    if (!root) {
      return { ok: false, nonGit: true, reason: 'Directory is not a Git repository.' };
    }
    const headRes = tryGit(root, ['rev-parse', '--verify', 'HEAD'], 5000);
    if (!headRes.ok) {
      return { ok: false, unbornHead: true, repoRoot: root, reason: 'Git repository has no initial commit yet.' };
    }

    const currentBranchRes = tryGit(root, ['symbolic-ref', '--short', 'HEAD'], 3000);
    const currentBranch = currentBranchRes.ok ? currentBranchRes.stdout : '';

    let defaultBranch = '';
    const originHead = tryGit(root, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], 3000);
    if (originHead.ok && originHead.stdout) {
      const stripped = originHead.stdout.replace(/^origin\//, '');
      if (tryGit(root, ['rev-parse', '--verify', `refs/heads/${stripped}`], 3000).ok) {
        defaultBranch = stripped;
      } else {
        defaultBranch = originHead.stdout;
      }
    }
    if (!defaultBranch) {
      for (const candidate of ['main', 'master']) {
        if (tryGit(root, ['rev-parse', '--verify', `refs/heads/${candidate}`], 3000).ok) {
          defaultBranch = candidate;
          break;
        }
      }
    }
    if (!defaultBranch) defaultBranch = currentBranch || 'HEAD';

    const resolvedBaseRef = preferredBaseRef || currentBranch || defaultBranch || 'HEAD';
    const baseShaRes = tryGit(root, ['rev-parse', '--verify', `${resolvedBaseRef}^{commit}`], 5000);
    if (!baseShaRes.ok) {
      return { ok: false, repoRoot: root, reason: `Base ref "${resolvedBaseRef}" does not resolve to a commit.` };
    }

    const dirtyStatus = tryGit(root, ['status', '--porcelain'], 5000);
    const dirtyLines = dirtyStatus.ok && dirtyStatus.stdout ? dirtyStatus.stdout.split('\n').filter(Boolean) : [];
    const warnings: string[] = [];
    if (dirtyLines.length > 0) {
      warnings.push(
        `Main repository has ${dirtyLines.length} uncommitted change(s); the isolated worktree branches from committed SHA ${baseShaRes.stdout.slice(0, 8)} and will not include uncommitted edits.`,
      );
    }
    if (!preferredBaseRef && currentBranch && defaultBranch && currentBranch !== defaultBranch && defaultBranch !== 'HEAD') {
      warnings.push(`Main repository is currently on branch "${currentBranch}" (default branch is "${defaultBranch}"); task will branch from the current commit.`);
    }

    return {
      ok: true,
      repoRoot: canonicalPath(root),
      currentBranch,
      defaultBranch,
      baseRef: resolvedBaseRef,
      baseSha: baseShaRes.stdout,
      targetRef: currentBranch || defaultBranch,
      dirtyCount: dirtyLines.length,
      warnings,
    };
  }

  acquire(
    repoPath: string,
    uniqueSlug: string,
    {
      baseRef = '',
      allowReuse = false,
      copyFiles = [],
      setupCommand = '',
      dataDir = '',
    }: { baseRef?: string; allowReuse?: boolean; copyFiles?: string[]; setupCommand?: string; dataDir?: string } = {},
  ): WorktreeAcquireResult {
    const baseInfo = this.inspectRepositoryBase(repoPath, baseRef);
    if (!baseInfo.ok) {
      return baseInfo;
    }

    const root = baseInfo.repoRoot;
    const safeSlug = String(uniqueSlug || '')
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64);
    if (!safeSlug) {
      return { ok: false, reason: 'Worktree slug cannot be empty.' };
    }

    const container = join(root, WORKTREE_CONTAINER_DIR);
    mkdirSync(container, { recursive: true });
    const gitignorePath = join(container, '.gitignore');
    if (!existsSync(gitignorePath)) {
      writeFileSync(gitignorePath, '*\n', 'utf8');
    }

    const worktreePath = canonicalPath(join(container, safeSlug));
    const branchName = `butler/${safeSlug}`;

    const existing = this.list(root).find((w) => canonicalPath(w.path) === worktreePath);
    if (existing && existsSync(worktreePath)) {
      if (!allowReuse) {
        return {
          ok: false,
          collision: true,
          reason: `Worktree path "${worktreePath}" already exists for another task.`,
        };
      }
      return {
        ok: true,
        created: false,
        reused: true,
        repoRoot: root,
        worktreePath,
        branchName: existing.branch || branchName,
        baseRef: baseInfo.baseRef,
        baseSha: baseInfo.baseSha,
        targetRef: baseInfo.targetRef,
        warnings: baseInfo.warnings,
      };
    }

    tryGit(root, ['worktree', 'prune'], 10000);

    const branchExists = tryGit(root, ['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`], 5000).ok;
    if (branchExists && !allowReuse) {
      return {
        ok: false,
        collision: true,
        reason: `Branch "${branchName}" already exists; refusing to reuse another task's branch.`,
      };
    }

    const args = branchExists
      ? ['worktree', 'add', worktreePath, branchName]
      : ['worktree', 'add', '-b', branchName, worktreePath, baseInfo.baseSha];
    runGit(root, args, 60000);

    const warnings = [...baseInfo.warnings];

    for (const rel of Array.isArray(copyFiles) ? copyFiles : []) {
      const cleanRel = String(rel || '').trim();
      if (!cleanRel || cleanRel.includes('..') || cleanRel.startsWith('/')) continue;
      const src = join(root, cleanRel);
      const dst = join(worktreePath, cleanRel);
      if (existsSync(src) && !existsSync(dst)) {
        try {
          mkdirSync(dirname(dst), { recursive: true });
          copyFileSync(src, dst);
        } catch (err) {
          warnings.push(`Failed to copy config file "${cleanRel}": ${(err as Error)?.message || String(err)}`);
        }
      }
    }

    if (setupCommand && String(setupCommand).trim()) {
      const cmd = String(setupCommand).trim();
      const highImpact = checkHighImpactCommand('run_command', { CommandLine: cmd });
      const protectedErr = dataDir ? checkProtectedPaths('run_command', { CommandLine: cmd }, dataDir) : '';
      if (highImpact) {
        warnings.push(`Refused high-impact worktree setup command: ${highImpact}`);
      } else if (protectedErr) {
        warnings.push(`Refused worktree setup command targeting protected path: ${protectedErr}`);
      } else {
        try {
          execFileSync('/bin/sh', ['-c', cmd], {
            cwd: worktreePath,
            encoding: 'utf8',
            timeout: 60000,
            stdio: ['ignore', 'pipe', 'pipe'],
          });
        } catch (err) {
          const e = err as { stderr?: string; message?: string };
          warnings.push(`Worktree setup command failed: ${String(e?.stderr || e?.message || '').slice(0, 160)}`);
        }
      }
    }

    return {
      ok: true,
      created: true,
      reused: false,
      repoRoot: root,
      worktreePath: canonicalPath(worktreePath),
      branchName,
      baseRef: baseInfo.baseRef,
      baseSha: baseInfo.baseSha,
      targetRef: baseInfo.targetRef,
      warnings,
    };
  }

  inspectSafety(
    worktreePath: string,
    { landedSha = '', landedHeadSha = '' }: { landedSha?: string; landedHeadSha?: string } = {},
  ): WorktreeSafety {
    if (!worktreePath || !existsSync(worktreePath)) {
      return { exists: false, dirty: false, unpushedCommits: 0, headSha: '' };
    }
    const statusRes = tryGit(worktreePath, ['status', '--porcelain'], 10000);
    const headRes = tryGit(worktreePath, ['rev-parse', 'HEAD'], 5000);
    if (!statusRes.ok || !headRes.ok) {
      return { exists: true, dirty: true, unpushedCommits: 0, headSha: '' };
    }
    const dirty = statusRes.stdout.length > 0;
    const headSha = headRes.stdout;

    if (!dirty && landedSha) {
      const landedVerified =
        landedSha === headSha ||
        (Boolean(landedHeadSha) && landedHeadSha === headSha) ||
        tryGit(worktreePath, ['merge-base', '--is-ancestor', headSha, landedSha], 5000).ok ||
        (!landedHeadSha && landedSha.length >= 7 && tryGit(worktreePath, ['diff', '--quiet', headSha, landedSha], 5000).ok);
      if (landedVerified) {
        return { exists: true, dirty: false, unpushedCommits: 0, headSha, landed: true };
      }
    }

    let unpushedCommits = 0;
    const remotesRes = tryGit(worktreePath, ['remote'], 5000);
    if (remotesRes.ok && remotesRes.stdout.length > 0) {
      const cnt = tryGit(worktreePath, ['rev-list', '--count', 'HEAD', '--not', '--remotes'], 5000);
      if (!cnt.ok) return { exists: true, dirty: true, unpushedCommits: 1, headSha };
      unpushedCommits = Number(cnt.stdout) || 0;
    } else {
      let baseRef = '';
      for (const candidate of ['main', 'master']) {
        if (tryGit(worktreePath, ['rev-parse', '--verify', `refs/heads/${candidate}`], 3000).ok) {
          baseRef = candidate;
          break;
        }
      }
      if (!baseRef) {
        const mainRoot = getGitRoot(worktreePath);
        if (mainRoot) {
          const cur = tryGit(mainRoot, ['symbolic-ref', '--short', 'HEAD'], 3000);
          if (cur.ok && cur.stdout && !cur.stdout.startsWith('butler/')) {
            baseRef = cur.stdout;
          }
        }
      }
      if (baseRef) {
        const cnt = tryGit(worktreePath, ['rev-list', '--count', `${baseRef}..HEAD`], 5000);
        unpushedCommits = cnt.ok ? Number(cnt.stdout) || 0 : 1;
      }
    }
    return { exists: true, dirty, unpushedCommits, headSha };
  }

  /**
   * Resolve the effective comparison base commit for a task branch: uses `git merge-base <targetRef> <headRef>`
   * so that after rebasing onto an updated target branch, diff/reviewTier/touchedFiles only reflect this task's own commits.
   */
  resolveEffectiveBaseSha(worktreePath: string, targetRef = '', headRef = 'HEAD', fallbackBaseSha = ''): string {
    if (!worktreePath || !existsSync(worktreePath)) return fallbackBaseSha;
    const cleanTarget = String(targetRef || '').trim();
    if (cleanTarget) {
      const mb = tryGit(worktreePath, ['merge-base', cleanTarget, headRef], 5000);
      if (mb.ok && mb.stdout) return mb.stdout;
    }
    return fallbackBaseSha;
  }

  /**
   * Fast-forward an untouched worktree (0 worker commits, clean working tree) to the latest targetRef commit
   * right before a dependency-gated worker launches, so downstream tasks always see landed upstream changes.
   */
  fastForwardUntouchedWorktree(
    worktreePath: string,
    expectedBaseSha: string,
    targetRef: string,
  ): { ok: boolean; updated: boolean; newBaseSha: string } {
    if (!worktreePath || !existsSync(worktreePath) || !expectedBaseSha || !targetRef) {
      return { ok: false, updated: false, newBaseSha: expectedBaseSha };
    }
    const statusRes = tryGit(worktreePath, ['status', '--porcelain'], 5000);
    if (!statusRes.ok || statusRes.stdout.length > 0) {
      return { ok: true, updated: false, newBaseSha: expectedBaseSha };
    }
    const headRes = tryGit(worktreePath, ['rev-parse', 'HEAD'], 5000);
    if (!headRes.ok || headRes.stdout !== expectedBaseSha) {
      return { ok: true, updated: false, newBaseSha: expectedBaseSha };
    }
    const targetRes = tryGit(worktreePath, ['rev-parse', '--verify', `${targetRef}^{commit}`], 5000);
    if (!targetRes.ok || !targetRes.stdout || targetRes.stdout === expectedBaseSha) {
      return { ok: true, updated: false, newBaseSha: expectedBaseSha };
    }
    // Only fast-forward strictly forward along ancestry (never rewind or discard a diverged/custom baseRef)
    const isAncestor = tryGit(worktreePath, ['merge-base', '--is-ancestor', expectedBaseSha, targetRes.stdout], 5000);
    if (!isAncestor.ok) {
      return { ok: true, updated: false, newBaseSha: expectedBaseSha };
    }
    const resetRes = tryGit(worktreePath, ['reset', '--hard', targetRes.stdout], 10000);
    if (!resetRes.ok) {
      return { ok: false, updated: false, newBaseSha: expectedBaseSha };
    }
    return { ok: true, updated: true, newBaseSha: targetRes.stdout };
  }

  inspectDiff(worktreePath: string, baseSha = '', { maxPatchBytes = 24000 }: { maxPatchBytes?: number } = {}): WorktreeDiffResult {
    if (!worktreePath || !existsSync(worktreePath)) {
      return { ok: false, error: 'Worktree directory does not exist.' };
    }
    const headRes = tryGit(worktreePath, ['rev-parse', 'HEAD'], 5000);
    if (!headRes.ok) {
      return { ok: false, error: 'Worktree is not a valid Git checkout.' };
    }
    const headSha = headRes.stdout;
    const statusRes = tryGit(worktreePath, ['status', '--porcelain'], 5000);
    const dirtyFiles =
      statusRes.ok && statusRes.stdout
        ? statusRes.stdout
            .split('\n')
            .filter(Boolean)
            .map((line) => line.replace(/^\s*[MADRCU?!]{1,2}\s+/, '').replace(/^.* -> /, '').trim())
            .filter(Boolean)
        : [];

    const compareBase = baseSha || headSha;
    const aheadRes = tryGit(worktreePath, ['rev-list', '--count', `${compareBase}..HEAD`], 5000);
    const aheadCommits = aheadRes.ok ? Number(aheadRes.stdout) || 0 : 0;

    const numstatRes = tryGit(worktreePath, ['diff', '--numstat', compareBase], 10000);
    const nameStatusRes = tryGit(worktreePath, ['diff', '--name-status', compareBase], 10000);
    const statusMap = new Map<string, string>();
    if (nameStatusRes.ok && nameStatusRes.stdout) {
      for (const line of nameStatusRes.stdout.split('\n')) {
        const parts = line.split('\t');
        if (parts.length >= 2) statusMap.set(parts[parts.length - 1], parts[0]);
      }
    }

    const changedFiles: DiffChangedFile[] = [];
    let totalInsertions = 0;
    let totalDeletions = 0;
    if (numstatRes.ok && numstatRes.stdout) {
      for (const line of numstatRes.stdout.split('\n')) {
        const [ins, del, ...pathParts] = line.split('\t');
        const filePath = pathParts.join('\t');
        if (!filePath) continue;
        const insertions = ins === '-' ? 0 : Number(ins) || 0;
        const deletions = del === '-' ? 0 : Number(del) || 0;
        totalInsertions += insertions;
        totalDeletions += deletions;
        changedFiles.push({
          path: filePath,
          status: statusMap.get(filePath) || 'M',
          insertions,
          deletions,
        });
      }
    }

    const untrackedRes = tryGit(worktreePath, ['ls-files', '--others', '--exclude-standard'], 5000);
    if (untrackedRes.ok && untrackedRes.stdout) {
      for (const f of untrackedRes.stdout.split('\n').filter(Boolean)) {
        if (!changedFiles.some((c) => c.path === f)) {
          changedFiles.push({ path: f, status: '??', insertions: 0, deletions: 0 });
        }
      }
    }

    const patchRes = tryGit(worktreePath, ['diff', '--stat', compareBase], 10000);
    const fullDiffRes = tryGit(worktreePath, ['diff', compareBase], 15000);
    const rawPatch = fullDiffRes.ok ? fullDiffRes.stdout : '';
    // Fail-safe: if reading the full diff failed (e.g. >16 MiB ENOBUFS or timeout), never treat it as 0 bytes
    // so classifyReviewTier escalates to 'heavy' instead of silently downgrading to 'light'.
    const patchError = fullDiffRes.ok ? undefined : fullDiffRes.stderr || 'Failed to read full diff output.';
    const diffBytes = fullDiffRes.ok ? Buffer.byteLength(rawPatch, 'utf8') : GIT_MAX_BUFFER_BYTES;
    const patchPreview = rawPatch.length > maxPatchBytes ? `${rawPatch.slice(0, maxPatchBytes)}\n... (truncated)` : rawPatch;

    return {
      ok: true,
      baseSha: compareBase,
      headSha,
      aheadCommits,
      dirty: dirtyFiles.length > 0,
      dirtyFiles,
      changedFiles,
      totalInsertions,
      totalDeletions,
      diffBytes,
      statSummary: patchRes.ok ? patchRes.stdout : '',
      patch: patchPreview,
      ...(patchError ? { patchError } : {}),
    };
  }

  previewMerge(repoPath: string, targetRef: string, branchName: string): MergePreviewResult {
    const root = getGitRoot(repoPath);
    if (!root) return { ok: false, error: 'Not a Git repository.' };
    if (!targetRef || !branchName) {
      return { ok: false, error: 'Both targetRef and branchName are required for merge preview.' };
    }
    const targetRes = tryGit(root, ['rev-parse', '--verify', `${targetRef}^{commit}`], 5000);
    const branchRes = tryGit(root, ['rev-parse', '--verify', `${branchName}^{commit}`], 5000);
    if (!targetRes.ok) return { ok: false, error: `Target ref "${targetRef}" not found.` };
    if (!branchRes.ok) return { ok: false, error: `Task branch "${branchName}" not found.` };

    const mergeTree = tryGit(root, ['merge-tree', '--write-tree', '--name-only', targetRes.stdout, branchRes.stdout], 15000);
    if (mergeTree.ok) {
      return {
        ok: true,
        clean: true,
        targetRef,
        targetSha: targetRes.stdout,
        branchName,
        branchSha: branchRes.stdout,
        conflictFiles: [],
      };
    }

    const rawLines = mergeTree.stdout.split('\n');
    const conflictSet = new Set<string>();
    for (let i = 1; i < rawLines.length; i++) {
      const line = rawLines[i].trim();
      if (!line || line.startsWith('Auto-merging ') || line.startsWith('CONFLICT')) break;
      if (!/^[0-9a-f]{40}$/.test(line)) conflictSet.add(line);
    }
    const conflictFiles = [...conflictSet];
    const detailLines = rawLines.map((l) => l.trim()).filter((l) => l.startsWith('CONFLICT'));
    return {
      ok: true,
      clean: false,
      targetRef,
      targetSha: targetRes.stdout,
      branchName,
      branchSha: branchRes.stdout,
      conflictFiles,
      detail: detailLines.join('\n') || mergeTree.stderr,
    };
  }

  landBranch(
    repoPath: string,
    { targetRef, branchName, commitMessage, strategy = 'squash' }: { targetRef: string; branchName: string; commitMessage?: string; strategy?: string },
  ): LandBranchResult {
    const root = getGitRoot(repoPath);
    if (!root) return { ok: false, error: 'Not a Git repository.' };

    const isLocalBranch = tryGit(root, ['show-ref', '--verify', '--quiet', `refs/heads/${targetRef}`], 3000).ok;
    if (!isLocalBranch) {
      return {
        ok: false,
        error: `Target ref "${targetRef}" is not a local branch (refs/heads/${targetRef}). Specify an existing local branch to avoid detached-HEAD commits.`,
      };
    }

    const preview = this.previewMerge(root, targetRef, branchName);
    if (!preview.ok) return preview;
    if (!preview.clean) {
      return {
        ok: false,
        conflict: true,
        conflictFiles: preview.conflictFiles,
        error: `Merge preview detected ${preview.conflictFiles.length} conflicting file(s): ${preview.conflictFiles.join(', ')}`,
      };
    }

    const curBranch = tryGit(root, ['symbolic-ref', '--short', 'HEAD'], 3000);
    const mainDirty = tryGit(root, ['status', '--porcelain'], 10000);
    const isTargetCheckedOut = curBranch.ok && curBranch.stdout === targetRef;

    if (isTargetCheckedOut && !mainDirty.ok) {
      return {
        ok: false,
        dirtyMain: true,
        error: `Failed to verify main working tree status on "${targetRef}" (${mainDirty.stderr || 'git status error'}); refusing to merge to protect uncommitted work.`,
      };
    }

    if (isTargetCheckedOut && mainDirty.stdout.length > 0) {
      return {
        ok: false,
        dirtyMain: true,
        error: `Main working tree has uncommitted changes on target branch "${targetRef}"; commit or stash them before landing.`,
      };
    }

    if (isTargetCheckedOut) {
      if (strategy === 'squash') {
        const sq = tryGit(root, ['merge', '--squash', branchName], 30000);
        if (!sq.ok) {
          tryGit(root, ['reset', '--hard', 'HEAD'], 10000);
          return { ok: false, error: `Squash merge failed: ${sq.stderr}` };
        }
        const staged = tryGit(root, ['diff', '--cached', '--name-only'], 5000);
        if (!staged.ok || !staged.stdout) {
          return { ok: true, noop: true, landedSha: preview.targetSha, targetRef };
        }
        const cm = tryGit(root, ['commit', '-m', commitMessage || `Land ${branchName}`], 15000);
        if (!cm.ok) {
          tryGit(root, ['reset', '--hard', 'HEAD'], 10000);
          return { ok: false, error: `Commit failed: ${cm.stderr}` };
        }
      } else {
        const mg = tryGit(root, ['merge', '--no-ff', '-m', commitMessage || `Merge ${branchName}`, branchName], 30000);
        if (!mg.ok) {
          tryGit(root, ['merge', '--abort'], 10000);
          return { ok: false, error: `Merge failed: ${mg.stderr}` };
        }
      }
      const landedSha = runGit(root, ['rev-parse', 'HEAD'], 5000);
      return { ok: true, landedSha, targetRef, branchName, strategy };
    }

    const tempDir = join(root, WORKTREE_CONTAINER_DIR, `.land-${Date.now()}-${randomBytes(4).toString('hex')}`);
    let addedTemp = false;
    try {
      const addRes = tryGit(root, ['worktree', 'add', tempDir, targetRef], 30000);
      if (!addRes.ok) {
        return { ok: false, error: `Failed to check out target branch "${targetRef}" in temporary worktree: ${addRes.stderr}` };
      }
      addedTemp = true;
      if (strategy === 'squash') {
        const sq = tryGit(tempDir, ['merge', '--squash', branchName], 30000);
        if (!sq.ok) return { ok: false, error: `Squash merge failed: ${sq.stderr}` };
        const staged = tryGit(tempDir, ['diff', '--cached', '--name-only'], 5000);
        if (!staged.ok || !staged.stdout) {
          return { ok: true, noop: true, landedSha: preview.targetSha, targetRef };
        }
        const cm = tryGit(tempDir, ['commit', '-m', commitMessage || `Land ${branchName}`], 15000);
        if (!cm.ok) return { ok: false, error: `Commit failed: ${cm.stderr}` };
      } else {
        const mg = tryGit(tempDir, ['merge', '--no-ff', '-m', commitMessage || `Merge ${branchName}`, branchName], 30000);
        if (!mg.ok) return { ok: false, error: `Merge failed: ${mg.stderr}` };
      }
      const landedSha = runGit(tempDir, ['rev-parse', 'HEAD'], 5000);
      return { ok: true, landedSha, targetRef, branchName, strategy };
    } finally {
      if (addedTemp || existsSync(tempDir)) {
        tryGit(root, ['worktree', 'remove', '--force', tempDir], 15000);
      }
      tryGit(root, ['worktree', 'prune'], 10000);
    }
  }

  release(
    repoPath: string,
    worktreePath: string,
    {
      force = false,
      deleteBranch = false,
      landedSha = '',
      landedHeadSha = '',
    }: { force?: boolean; deleteBranch?: boolean; landedSha?: string; landedHeadSha?: string } = {},
  ): ReleaseWorktreeResult {
    const root = getGitRoot(repoPath);
    if (!root) return { ok: false, error: 'Not a git repository.' };
    const absTarget = canonicalPath(worktreePath);
    const managedPrefix = `${canonicalPath(join(root, WORKTREE_CONTAINER_DIR))}/`;
    if (!absTarget.startsWith(managedPrefix)) {
      return { ok: false, error: `Refusing to remove worktree outside ${WORKTREE_CONTAINER_DIR}: ${absTarget}` };
    }

    const safety = this.inspectSafety(absTarget, { landedSha, landedHeadSha });
    if (!force && (safety.dirty || safety.unpushedCommits > 0)) {
      return {
        ok: false,
        refused: true,
        safety,
        error: `Worktree has ${safety.dirty ? 'uncommitted changes' : ''}${safety.dirty && safety.unpushedCommits ? ' and ' : ''}${safety.unpushedCommits > 0 ? `${safety.unpushedCommits} unpushed commit(s)` : ''} (HEAD ${safety.headSha.slice(0, 8)}). Pass force=true after confirming with the user.`,
      };
    }

    const entry = this.list(root).find((w) => canonicalPath(w.path) === absTarget);
    if (existsSync(absTarget)) {
      const args = force ? ['worktree', 'remove', '--force', absTarget] : ['worktree', 'remove', absTarget];
      runGit(root, args, 30000);
    } else {
      tryGit(root, ['worktree', 'prune'], 10000);
    }

    if (deleteBranch && entry?.branch && entry.branch.startsWith('butler/')) {
      tryGit(root, ['branch', force || safety.landed ? '-D' : '-d', entry.branch], 10000);
    }
    return { ok: true, removed: absTarget, branch: entry?.branch || '' };
  }

  sweepOrphans(
    repoPath: string,
    activeWorktreePaths: Iterable<string> = [],
    {
      force = false,
      landedByPath = new Map<string, string | { landedSha: string; landedHeadSha?: string }>(),
    }: { force?: boolean; landedByPath?: Map<string, string | { landedSha: string; landedHeadSha?: string }> } = {},
  ): {
    removed: Array<{ worktreePath: string; name: string }>;
    skipped: Array<Record<string, unknown>>;
    skippedDirty: Array<Record<string, unknown>>;
  } {
    const root = getGitRoot(repoPath);
    if (!root) return { removed: [], skipped: [], skippedDirty: [] };
    const container = join(root, WORKTREE_CONTAINER_DIR);
    if (!existsSync(container)) return { removed: [], skipped: [], skippedDirty: [] };

    const active = new Set([...activeWorktreePaths].map((p) => canonicalPath(p)));
    const removed: Array<{ worktreePath: string; name: string }> = [];
    const skippedDirty: Array<Record<string, unknown>> = [];
    for (const name of readdirSync(container)) {
      if (name === '.gitignore' || name.startsWith('.')) continue;
      const candidate = canonicalPath(join(container, name));
      if (active.has(candidate)) continue;
      const rawLanded = landedByPath.get(candidate);
      const landedSha = typeof rawLanded === 'string' ? rawLanded : rawLanded?.landedSha || '';
      const landedHeadSha = typeof rawLanded === 'string' ? '' : rawLanded?.landedHeadSha || '';
      const safety = this.inspectSafety(candidate, { landedSha, landedHeadSha });
      if (!force && (safety.dirty || safety.unpushedCommits > 0)) {
        skippedDirty.push({ path: candidate, name: basename(candidate), ...safety });
        continue;
      }
      try {
        const res = this.release(root, candidate, {
          force,
          deleteBranch: Boolean(safety.landed || force),
          landedSha,
          landedHeadSha,
        });
        if (res.ok) removed.push({ worktreePath: candidate, name: basename(candidate) });
        else skippedDirty.push({ path: candidate, name: basename(candidate), error: res.error || 'refused' });
      } catch (err) {
        if (force) {
          try {
            rmSync(candidate, { recursive: true, force: true });
            runGit(root, ['worktree', 'prune'], 10000);
            removed.push({ worktreePath: candidate, name: basename(candidate) });
          } catch {
            skippedDirty.push({ path: candidate, name: basename(candidate), error: 'cleanup_failed' });
          }
        } else {
          skippedDirty.push({ path: candidate, name: basename(candidate), error: (err as Error)?.message || 'release_failed' });
        }
      }
    }
    return { removed, skipped: skippedDirty, skippedDirty };
  }
}
