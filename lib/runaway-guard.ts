import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import type { IsolationMode, RunawayRingEntry } from './types.ts';

export const BUTLER_ROUND_REMIND_AT = 3;
export const BUTLER_ROUND_BLOCK_AT = 6;
export const RUNAWAY_REMIND_AFTER = 3;
export const MAX_RING_ENTRIES = 24;

export interface GuardDecision {
  decision: 'allow' | 'deny' | 'force_ask';
  reason?: string;
  reminder?: string;
  counted?: boolean;
  markFirstLookupIntercepted?: boolean;
  overwrite?: Record<string, unknown>;
  highImpactLabel?: string;
}

const FREE_COORDINATION_TOOLS = new Set([
  'invoke_subagent',
  'send_message',
  'manage_subagents',
  'ask_question',
  'update_focus',
  'update_steps',
  'list_resources',
  'read_resource',
]);

const FREE_MCP_PREFIXES = ['butler_', 'agy-butler_', 'memory_'];

const WORKER_ALLOWED_BUTLER_TOOLS = new Set([
  'butler_worker_report',
  'butler_worker_ask',
  'butler_task_get',
  'butler_task_list',
  'butler_task_diff',
  'butler_space_get',
  'butler_memory_read',
  'butler_memory_search',
  'butler_overview',
]);

const VERIFIER_ALLOWED_BUTLER_TOOLS = new Set([
  'butler_verdict_record',
  'butler_task_get',
  'butler_task_list',
  'butler_task_diff',
  'butler_space_get',
  'butler_memory_read',
  'butler_memory_search',
  'butler_overview',
]);

const MAIN_CHAT_FORBIDDEN_BUTLER_TOOLS = new Set([
  'butler_verdict_record',
  'butler_worker_report',
  'butler_worker_ask',
]);

const SPACE_SCOPED_MAIN_TOOLS = new Set([
  'butler_task_dispatch',
  'butler_task_list',
  'butler_ledger_manage',
  'butler_memory_read',
  'butler_memory_write',
  'butler_memory_forget',
  'butler_memory_search',
  'butler_routine_manage',
  'butler_space_update',
  'butler_space_rotate',
  'butler_space_get',
]);

const TASK_BOUND_AGENT_TOOLS = new Set([
  'butler_worker_report',
  'butler_worker_ask',
  'butler_verdict_record',
]);

export function resolveButlerMcpCall(
  toolName: string,
  toolArgs: Record<string, unknown> = {},
): { isButlerMcp: boolean; viaWrapper: boolean; fn: string; args: Record<string, unknown> } {
  if (toolName === 'call_mcp_tool') {
    const srv = String(toolArgs?.ServerName || '');
    const fn = String(toolArgs?.ToolName || '');
    if (srv.includes('butler') || fn.startsWith('butler_')) {
      return {
        isButlerMcp: true,
        viaWrapper: true,
        fn,
        args: (toolArgs?.Arguments as Record<string, unknown>) || {},
      };
    }
    return { isButlerMcp: false, viaWrapper: false, fn: '', args: {} };
  }
  const raw = String(toolName || '');
  const m = /(?:^|_)((?:butler)_[a-z0-9_]+)$/.exec(raw);
  if (m) {
    return { isButlerMcp: true, viaWrapper: false, fn: m[1], args: toolArgs || {} };
  }
  return { isButlerMcp: false, viaWrapper: false, fn: '', args: {} };
}

function buildOverwrite(
  viaWrapper: boolean,
  toolArgs: Record<string, unknown>,
  patchArgs: Record<string, unknown>,
): Record<string, unknown> {
  if (viaWrapper) {
    return {
      Arguments: { ...((toolArgs?.Arguments as Record<string, unknown>) || {}), ...patchArgs },
    };
  }
  return patchArgs;
}

export function evaluateRoleMcpTool(
  role: string,
  toolName: string,
  toolArgs: Record<string, unknown> = {},
  { boundSpaceId = '', boundTaskId = '', boundRunId = '' }: { boundSpaceId?: string; boundTaskId?: string; boundRunId?: string } = {},
): GuardDecision | null {
  const { isButlerMcp, viaWrapper, fn, args } = resolveButlerMcpCall(toolName, toolArgs);
  if (!isButlerMcp) return null;

  if (role === 'worker' || role === 'verifier') {
    const allowed = role === 'worker' ? WORKER_ALLOWED_BUTLER_TOOLS : VERIFIER_ALLOWED_BUTLER_TOOLS;
    if (!allowed.has(fn)) {
      return {
        decision: 'deny',
        reason:
          role === 'worker'
            ? `[Butler Role Guard] Worker cannot invoke "${fn}". Workers may only report/ask (butler_worker_report, butler_worker_ask) and read Space/Task/Memory context.`
            : `[Butler Role Guard] Independent verifier is strictly read-only and cannot invoke "${fn}". Record findings via butler_verdict_record.`,
        counted: false,
      };
    }

    if (TASK_BOUND_AGENT_TOOLS.has(fn) && boundTaskId) {
      if (args.taskId && args.taskId !== boundTaskId) {
        return {
          decision: 'deny',
          reason: `[Butler Ownership Guard] Cross-task call blocked: this ${role} session is bound to task "${boundTaskId}", not "${String(args.taskId)}". Omit taskId or pass "${boundTaskId}".`,
          counted: false,
        };
      }
      const patch: Record<string, unknown> = {};
      if (!args.taskId) patch.taskId = boundTaskId;
      if (role === 'worker' && boundRunId && !args.runId) patch.runId = boundRunId;
      if (role === 'verifier' && boundRunId && !args.verifierRunId) patch.verifierRunId = boundRunId;
      if (Object.keys(patch).length > 0) {
        return {
          decision: 'allow',
          overwrite: buildOverwrite(viaWrapper, toolArgs, patch),
          counted: false,
        };
      }
    }

    if ((fn === 'butler_memory_read' || fn === 'butler_memory_search') && boundSpaceId && !args.spaceId) {
      return {
        decision: 'allow',
        overwrite: buildOverwrite(viaWrapper, toolArgs, { spaceId: boundSpaceId }),
        counted: false,
      };
    }

    return null;
  }

  if (role === 'main_chat') {
    if (MAIN_CHAT_FORBIDDEN_BUTLER_TOOLS.has(fn)) {
      return {
        decision: 'deny',
        reason: `[Butler Role Guard] Butler Main Chat cannot invoke "${fn}" (reserved for independent workers/verifiers).`,
        counted: false,
      };
    }
    if (fn === 'butler_task_close' && (args?.forceSkipVerdict || args?.forceReleaseWorktree)) {
      return {
        decision: 'force_ask',
        reason: '[Butler Safety Gate] Closing a task with forceSkipVerdict or forceReleaseWorktree requires explicit human confirmation.',
        counted: false,
      };
    }
    if (fn === 'butler_task_land' && args?.action === 'merge') {
      return {
        decision: 'force_ask',
        reason: '[Butler Safety Gate] Landing/merging a task branch onto the target branch requires explicit human confirmation.',
        counted: false,
      };
    }
    if (fn === 'butler_maintenance' && args?.force) {
      return {
        decision: 'force_ask',
        reason: '[Butler Safety Gate] Forced worktree sweep discards dirty/unpushed changes and requires explicit human confirmation.',
        counted: false,
      };
    }
    if (
      (fn === 'butler_space_update' &&
        (args?.addFolder || args?.verdictGateEnabled === false || Boolean(String(args?.worktreeSetupCmd || '').trim()))) ||
      (fn === 'butler_space_create' && Boolean(String(args?.worktreeSetupCmd || '').trim()))
    ) {
      return {
        decision: 'force_ask',
        reason:
          '[Butler Safety Gate] Adding a trusted host folder, disabling Verdict Gate, or configuring a host-executed worktreeSetupCmd requires explicit human confirmation.',
        counted: false,
      };
    }
    if (
      fn === 'butler_task_dispatch' &&
      Array.isArray(args?.doneWhen) &&
      args.doneWhen.some(
        (d) =>
          d &&
          typeof d === 'object' &&
          ['command_exit_0', 'command', 'cmd', 'shell'].includes(String((d as { kind?: string }).kind ?? '').trim()),
      )
    ) {
      return {
        decision: 'force_ask',
        reason: '[Butler Safety Gate] Dispatching a task with a host-executed command_exit_0 acceptance check requires explicit human confirmation.',
        counted: false,
      };
    }

    if (SPACE_SCOPED_MAIN_TOOLS.has(fn) && boundSpaceId && !args.spaceId) {
      return {
        decision: 'allow',
        overwrite: buildOverwrite(viaWrapper, toolArgs, { spaceId: boundSpaceId }),
        counted: false,
      };
    }
  }

  return null;
}

export function isFreeCoordinationTool(toolName: string, toolArgs: Record<string, unknown> = {}): boolean {
  if (FREE_COORDINATION_TOOLS.has(toolName)) return true;
  if (toolName === 'call_mcp_tool') {
    const srv = String(toolArgs?.ServerName || '');
    const fn = String(toolArgs?.ToolName || '');
    if (srv.includes('butler') || srv === 'ai-memory') return true;
    return FREE_MCP_PREFIXES.some((p) => fn.startsWith(p));
  }
  return FREE_MCP_PREFIXES.some((p) => String(toolName || '').startsWith(`mcp_${p}`) || String(toolName || '').startsWith(p));
}

const HEAVY_SURVEY_CMD_RE =
  /\b(?:git\s+(?:log|diff|blame|shortlog)|gh\s+(?:pr|issue|run)\s+(?:list|view|checks)|glab\s+|rg\s+|fd\s+|find\s+|pytest|vitest|jest|npm\s+test|pnpm\s+test|bun\s+test|cargo\s+test|go\s+test|make\s+test)\b/i;

const SLEEP_OR_POLL_CMD_RE = /\b(?:sleep\s+\d+|watch\s+-n|while\s+true\b|until\s+)/i;

export function normalizeGitCommand(cmd: string): string {
  return String(cmd || '').replace(
    /\bgit\s+(?:(?:-[Cc]\s+(?:"[^"]*"|'[^']*'|[^\s;|&]+)|--(?:git-dir|work-tree)(?:=|\s+)(?:"[^"]*"|'[^']*'|[^\s;|&]+)|--no-pager|--paginate)\s+)*/g,
    'git ',
  );
}

function stripQuotedAndSafeRedirects(cmd: string): string {
  return String(cmd || '')
    .replace(/'[^']*'/g, "''")
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/\b[012]?>&\d+\b/g, ' ')
    .replace(/\b[012]?>>?\s*\/dev\/null\b/g, ' ');
}

const HIGH_IMPACT_CMD_PATTERNS = [
  { re: /\bgit\s+push\b/i, label: 'git push (publishes commits externally)' },
  { re: /\bgit\s+reset\s+--hard\b/i, label: 'git reset --hard (discards uncommitted work)' },
  { re: /\bgit\s+clean\s+-[a-zA-Z]*f/i, label: 'git clean -f (deletes untracked files)' },
  { re: /\bgit\s+branch\s+-D\b/, label: 'git branch -D (force-deletes branch)' },
  { re: /\bgit\s+merge(?!-base\b)\b/i, label: 'git merge (modifies target branch history)' },
  { re: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f|\brm\s+-[a-zA-Z]*f[a-zA-Z]*r/i, label: 'rm -rf (recursive forced deletion)' },
  { re: /\bgh\s+pr\s+merge\b/i, label: 'gh pr merge (merges pull request)' },
];

const VERIFIER_MUTATING_CMD_RE =
  /(?:^|[;&|]\s*|\$\(\s*)(?:rm|mv|cp|chmod|chown|truncate|dd|tee|touch|mkdir)\b|\bgit\s+(?:add|commit|checkout|switch|reset|clean|rebase|merge(?!-base\b)|cherry-pick|push|apply|am|stash\s+(?:drop|pop|apply))\b|(?:^|[;&|]\s*)(?:sed|perl)\s+-i\b|(?:^|[^0-9])>>?\s*[^\s&|;]+/i;

function resolveRealPathBestEffort(rawPath: string, cwd = ''): string {
  if (!rawPath) return '';
  const abs = isAbsolute(rawPath) ? resolve(rawPath) : cwd ? resolve(cwd, rawPath) : resolve(rawPath);
  let cur = abs;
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

function isInsideRootOrTmp(targetPath: string, allowedRoot: string, cwd = ''): boolean {
  const realTarget = resolveRealPathBestEffort(targetPath, cwd);
  const realAllowed = resolveRealPathBestEffort(allowedRoot);
  const isTmp = realTarget.startsWith('/tmp/') || realTarget.startsWith('/private/tmp/');
  return isTmp || realTarget === realAllowed || realTarget.startsWith(`${realAllowed}/`);
}

function checkWorkerShellEscape(cmd: string, worktreePath: string, cwd = ''): string {
  if (!worktreePath) return '';
  const allowedRoot = resolveRealPathBestEffort(worktreePath);
  const baseDir = cwd || allowedRoot;
  const stripped = stripQuotedAndSafeRedirects(cmd);
  const norm = normalizeGitCommand(stripped);

  const isMutatingGit = /\bgit\s+(?:add|commit|checkout|switch|reset|clean|rebase|merge(?!-base\b)|cherry-pick|push|apply|am)\b/i.test(norm);
  if (isMutatingGit) {
    for (const m of cmd.matchAll(/\bgit\s+-C\s+("([^"]+)"|'([^']+)'|([^\s;|&]+))/g)) {
      const targetDir = m[2] || m[3] || m[4] || '';
      if (targetDir && !isInsideRootOrTmp(targetDir, allowedRoot, baseDir)) {
        return `[Butler Worktree Guard] Refusing mutating git -C "${targetDir}" outside assigned worktree "${allowedRoot}".`;
      }
    }
  }

  if (VERIFIER_MUTATING_CMD_RE.test(norm)) {
    let curDir = baseDir;
    for (const m of cmd.matchAll(/(?:^|[;&|]\s*)cd\s+("([^"]+)"|'([^']+)'|([^\s;|&]+))/g)) {
      const targetDir = m[2] || m[3] || m[4] || '';
      if (!targetDir || targetDir === '-') continue;
      curDir = resolveRealPathBestEffort(targetDir, curDir);
      if (!isInsideRootOrTmp(curDir, allowedRoot, baseDir)) {
        return `[Butler Worktree Guard] Refusing mutating shell command after cd "${targetDir}" outside assigned worktree "${allowedRoot}".`;
      }
    }
  }

  return '';
}

export function evaluateButlerPreToolUse({
  toolName,
  toolArgs = {},
  turnState = { countedToolRounds: 0, firstLookupIntercepted: false },
  dataDir = '',
  cwd = '',
  boundSpaceId = '',
}: {
  toolName: string;
  toolArgs?: Record<string, unknown>;
  turnState?: { countedToolRounds: number; firstLookupIntercepted: boolean };
  dataDir?: string;
  cwd?: string;
  boundSpaceId?: string;
}): GuardDecision {
  const roleMcp = evaluateRoleMcpTool('main_chat', toolName, toolArgs, { boundSpaceId });
  if (roleMcp) return roleMcp;

  const protectedViolation = checkProtectedPaths(toolName, toolArgs, dataDir, cwd);
  if (protectedViolation) {
    return { decision: 'deny', reason: protectedViolation, counted: false };
  }

  const highImpact = checkHighImpactCommand(toolName, toolArgs);
  if (highImpact) {
    return {
      decision: 'force_ask',
      reason: `[Butler Safety Gate] Irreversible action detected: ${highImpact}. Explicit human confirmation required.`,
      counted: false,
    };
  }

  if (isFreeCoordinationTool(toolName, toolArgs)) {
    return { decision: 'allow', counted: false };
  }

  if (toolName === 'run_command') {
    const cmd = String(toolArgs?.CommandLine || '');
    if (SLEEP_OR_POLL_CMD_RE.test(cmd)) {
      return {
        decision: 'deny',
        reason:
          '[Butler Guardrail] Never run sleep or polling loops in Butler Main Chat. End the turn after dispatching tasks — Watchdog wakes you automatically when workers settle.',
        counted: false,
      };
    }
  }

  if (toolName === 'write_file' || toolName === 'edit_file') {
    return {
      decision: 'deny',
      reason:
        '[Butler Guardrail] Butler Main Chat coordinates work and does not directly edit repository files. Dispatch a worker via `butler_task_dispatch` (persistent worktree thread) or `invoke_subagent` (fast branch worker).',
      counted: true,
    };
  }

  const nextRounds = (turnState.countedToolRounds || 0) + 1;

  if (
    toolName === 'run_command' &&
    nextRounds === 1 &&
    !turnState.firstLookupIntercepted &&
    HEAVY_SURVEY_CMD_RE.test(normalizeGitCommand(String(toolArgs?.CommandLine || '')))
  ) {
    return {
      decision: 'deny',
      markFirstLookupIntercepted: true,
      reason:
        '[Butler FirstLookupDispatchCheck] This looks like a heavy repository survey or test run. Prefer delegating to `butler-explorer` / `butler-worker` (`butler_task_dispatch` or `invoke_subagent`) to keep Main Chat context lean. If this is genuinely a tiny one-line lookup, retry once to proceed.',
      counted: false,
    };
  }

  if (nextRounds >= BUTLER_ROUND_BLOCK_AT) {
    return {
      decision: 'deny',
      reason: `[Butler RoundBudget] Reached hard limit (${BUTLER_ROUND_BLOCK_AT} non-coordination tool calls in one Main Chat turn). Delegate remaining exploration/execution to a worker via \`butler_task_dispatch\` or \`invoke_subagent\`.`,
      counted: true,
    };
  }

  const reminder =
    nextRounds >= BUTLER_ROUND_REMIND_AT
      ? `[Butler RoundBudget] You have used ${nextRounds}/${BUTLER_ROUND_BLOCK_AT - 1} direct tool calls in this coordinator turn. Delegate remaining investigation or implementation to a worker.`
      : '';

  return { decision: 'allow', reminder, counted: true };
}

export function evaluateWorkerPreToolUse({
  toolName,
  toolArgs = {},
  worktreePath = '',
  dataDir = '',
  cwd = '',
  role = 'worker',
  boundSpaceId = '',
  boundTaskId = '',
  boundRunId = '',
  taskEnded = false,
  taskOutcome = '',
  runEnded = false,
  isolationMode = 'worktree',
}: {
  toolName: string;
  toolArgs?: Record<string, unknown>;
  worktreePath?: string;
  dataDir?: string;
  cwd?: string;
  role?: string;
  boundSpaceId?: string;
  boundTaskId?: string;
  boundRunId?: string;
  taskEnded?: boolean;
  taskOutcome?: string;
  runEnded?: boolean;
  isolationMode?: IsolationMode;
}): GuardDecision {
  if (taskEnded || runEnded) {
    return {
      decision: 'deny',
      reason: `[Butler Stop Fence] Task ${boundTaskId || ''} has already ended (${taskOutcome || 'ended'}). Stop immediately without running further tools or modifying files.`,
    };
  }

  const roleMcp = evaluateRoleMcpTool(role, toolName, toolArgs, { boundSpaceId, boundTaskId, boundRunId });
  if (roleMcp) return roleMcp;

  if (role === 'verifier' || isolationMode === 'read_only') {
    if (toolName === 'write_file' || toolName === 'edit_file') {
      return {
        decision: 'deny',
        reason:
          role === 'verifier'
            ? '[Butler Verifier Guard] Independent verifiers are strictly read-only and cannot edit workspace files. Report findings via butler_verdict_record.'
            : '[Butler Read-Only Guard] This task runs in read_only isolation mode and cannot edit files.',
      };
    }
    if (toolName === 'run_command') {
      const sanitized = normalizeGitCommand(stripQuotedAndSafeRedirects(String(toolArgs?.CommandLine || '')));
      if (VERIFIER_MUTATING_CMD_RE.test(sanitized)) {
        return {
          decision: 'deny',
          reason:
            role === 'verifier'
              ? '[Butler Verifier Guard] Independent verifiers cannot execute mutating shell commands. Run read-only inspection or test commands without modifying files.'
              : '[Butler Read-Only Guard] Mutating shell commands are disallowed in read_only mode.',
        };
      }
    }
  }

  const protectedViolation = checkProtectedPaths(toolName, toolArgs, dataDir, cwd);
  if (protectedViolation) {
    return { decision: 'deny', reason: protectedViolation };
  }

  if (worktreePath && (toolName === 'write_file' || toolName === 'edit_file')) {
    const rawPath = String(toolArgs?.Path || '');
    if (rawPath) {
      const target = resolveRealPathBestEffort(rawPath, cwd);
      const allowedRoot = resolveRealPathBestEffort(worktreePath);
      const isTmp = target.startsWith('/tmp/') || target.startsWith('/private/tmp/');
      if (!isTmp && target !== allowedRoot && !target.startsWith(`${allowedRoot}/`)) {
        return {
          decision: 'deny',
          reason: `[Butler Worktree Guard] This worker is bound to isolated worktree "${allowedRoot}". Refusing write to outside path "${target}". Make all edits inside your assigned worktree.`,
        };
      }
    }
  }

  if (worktreePath && toolName === 'run_command') {
    const escapeViolation = checkWorkerShellEscape(String(toolArgs?.CommandLine || ''), worktreePath, cwd);
    if (escapeViolation) {
      return { decision: 'deny', reason: escapeViolation };
    }
  }

  const highImpact = checkHighImpactCommand(toolName, toolArgs);
  if (highImpact) {
    return {
      decision: 'force_ask',
      highImpactLabel: highImpact,
      reason: `[Butler Safety Gate] Worker attempted irreversible action: ${highImpact}. Human approval required.`,
    };
  }

  return { decision: 'allow' };
}

export function checkProtectedPaths(toolName: string, toolArgs: Record<string, unknown>, dataDir: string, cwd = ''): string {
  if (!dataDir) return '';
  const protectedRoot = resolveRealPathBestEffort(dataDir);
  if (toolName === 'write_file' || toolName === 'edit_file') {
    const p = resolveRealPathBestEffort(String(toolArgs?.Path || ''), cwd);
    if (p === protectedRoot || p.startsWith(`${protectedRoot}/`)) {
      return `[Butler Protected Root] Direct file writes under "${protectedRoot}" are forbidden. Use Butler MCP tools instead.`;
    }
  }
  if (toolName === 'run_command') {
    const cmd = String(toolArgs?.CommandLine || '');
    const stripped = stripQuotedAndSafeRedirects(cmd);
    const mutatingOp = /(?:^|[\s;|&])(?:rm|mv|cp|sqlite3|truncate|dd|tee|chmod|chown)\b|[<>]{1,2}\s*/i;
    if (
      cmd.includes('butler.sqlite') ||
      cmd.includes('space-trust.key') ||
      ((cmd.includes(protectedRoot) || cmd.includes(resolve(dataDir))) && mutatingOp.test(stripped))
    ) {
      return `[Butler Protected Root] Shell mutations against Butler internal storage ("${protectedRoot}") are forbidden.`;
    }
  }
  return '';
}

export function checkHighImpactCommand(toolName: string, toolArgs: Record<string, unknown>): string {
  if (toolName !== 'run_command') return '';
  const cmd = normalizeGitCommand(stripQuotedAndSafeRedirects(String(toolArgs?.CommandLine || '')));
  for (const { re, label } of HIGH_IMPACT_CMD_PATTERNS) {
    if (re.test(cmd)) return label;
  }
  return '';
}

function shortHash(text: string): string {
  return createHash('sha256').update(String(text || '')).digest('hex').slice(0, 16);
}

function normalizeErrorFamily(errorText: string): string {
  return String(errorText || '')
    .toLowerCase()
    .replace(/\b0x[0-9a-f]+\b/g, '<hex>')
    .replace(/\b\d+\b/g, '<n>')
    .replace(/\/[\w./-]+/g, '<path>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140);
}

function isPollingCall(toolName: string, args: Record<string, unknown>): boolean {
  if (toolName === 'manage_task' && args?.Action === 'status') return true;
  if (toolName === 'run_command') {
    const cmd = String(args?.CommandLine || '');
    return /\b(?:curl|gh\s+run\s+view|gh\s+pr\s+checks|ps\s+|lsof\s+|tail\s+)\b/i.test(cmd);
  }
  return false;
}

export function updateRunawayRing(
  ring: RunawayRingEntry[],
  { toolName, toolArgs = {}, result = '', error = '' }: { toolName: string; toolArgs?: Record<string, unknown>; result?: string; error?: string },
): { ring: RunawayRingEntry[]; signals: Array<{ kind: string; count: number; family?: string }>; nudge: string } {
  const prev = Array.isArray(ring) ? ring.slice(-(MAX_RING_ENTRIES - 1)) : [];
  const rawResult = String(result || '');
  const hasResult = rawResult.trim().length > 0;
  const actionKey = `${toolName}:${shortHash(JSON.stringify(toolArgs || {}))}`;
  const resultHash = hasResult ? shortHash(rawResult.slice(0, 4096)) : '';
  const errFamily = error
    ? normalizeErrorFamily(error)
    : hasResult && /command exited with code [1-9]|error:|exception|failed/i.test(rawResult.slice(0, 600))
      ? normalizeErrorFamily(rawResult.slice(0, 240))
      : '';

  const entry: RunawayRingEntry = {
    toolName,
    actionKey,
    hasResult,
    resultHash,
    errFamily,
    isPoll: isPollingCall(toolName, toolArgs),
    mutated: toolName === 'edit_file' || toolName === 'write_file',
    ts: Date.now(),
  };

  const next = [...prev, entry];
  const signals: Array<{ kind: string; count: number; family?: string }> = [];

  const tailStreak = (pred: (x: RunawayRingEntry, cur: RunawayRingEntry) => boolean): number => {
    let n = 0;
    for (let i = next.length - 1; i >= 0; i--) {
      if (pred(next[i], entry)) n++;
      else break;
    }
    return n;
  };

  const exactAction = tailStreak((x) => x.actionKey === entry.actionKey);
  if (exactAction >= RUNAWAY_REMIND_AFTER) {
    signals.push({ kind: 'exact_action_repeat', count: exactAction });
  }

  if (entry.isPoll && entry.hasResult) {
    const polls = tailStreak((x) => x.isPoll && x.hasResult && x.resultHash === entry.resultHash);
    if (polls >= RUNAWAY_REMIND_AFTER) {
      signals.push({ kind: 'polling_repeat', count: polls });
    }
  }

  if (entry.hasResult) {
    const exactRes = tailStreak((x) => x.toolName === entry.toolName && x.hasResult && x.resultHash === entry.resultHash);
    if (exactRes >= RUNAWAY_REMIND_AFTER) {
      signals.push({ kind: 'exact_result_repeat', count: exactRes });
    }
  }

  if (entry.errFamily) {
    const sameErr = tailStreak((x) => x.errFamily === entry.errFamily);
    if (sameErr >= RUNAWAY_REMIND_AFTER) {
      signals.push({ kind: 'same_error_family', count: sameErr, family: entry.errFamily });
    }
  }

  if (next.length >= 6) {
    const last6 = next.slice(-6);
    const anyMutation = last6.some((x) => x.mutated);
    const allHaveResults = last6.every((x) => x.hasResult);
    const uniqueResults = new Set(last6.map((x) => x.resultHash)).size;
    if (!anyMutation && allHaveResults && uniqueResults <= 2) {
      signals.push({ kind: 'unchanged_progress_repeat', count: 6 });
    }
  }

  if (next.length >= 4) {
    const [a1, b1, a2, b2] = next.slice(-4);
    if (a1.actionKey !== b1.actionKey && a1.actionKey === a2.actionKey && b1.actionKey === b2.actionKey) {
      signals.push({ kind: 'abab_action_cycle', count: 4 });
    }
  }

  const nudge =
    signals.length > 0
      ? `[Butler RunawayGuard] Loop pattern detected (${signals.map((s) => s.kind).join(', ')}). Stop repeating the same sequence — inspect the root cause, change strategy, or report \`blocked\` via \`butler_worker_report\`.`
      : '';

  return { ring: next, signals, nudge };
}
