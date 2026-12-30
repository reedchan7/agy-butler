import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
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

const SAFE_DONE_CHECK_CMD_RE =
  /^(?:bun\s+test|bun\s+run\s+(?:test|typecheck|lint|check|build)|(?:npm|pnpm)\s+(?:test|run\s+(?:test|typecheck|lint|check|build))|yarn\s+(?:test|typecheck|lint|check|build)|(?:npx\s+)?tsc\s+--noEmit|pytest|cargo\s+(?:test|check|clippy)|go\s+(?:test|vet)|vitest(?:\s+run)?|jest)(?:\s+[A-Za-z0-9_./:@=+-]+)*$/;

function isSafeStandardDoneCheckCommand(command: unknown): boolean {
  const cmd = String(command ?? '').trim();
  if (!cmd || cmd.length > 200) return false;
  if (/[;&|`$()<>\n\r'"\\]/.test(cmd) || cmd.includes('..')) return false;
  if (/(?:^|\s)(?:-e|--eval|-c|--config|--preload|-r|--require)(?:\s|=|$)/.test(cmd)) return false;
  return SAFE_DONE_CHECK_CMD_RE.test(cmd);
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
        (args?.addFolder ||
          args?.verdictGateEnabled === false ||
          args?.archived === true ||
          args?.mainConversationId !== undefined ||
          Boolean(String(args?.worktreeSetupCmd || '').trim()))) ||
      (fn === 'butler_space_rotate' && Boolean(String(args?.newConversationId || '').trim())) ||
      (fn === 'butler_space_create' && Boolean(String(args?.worktreeSetupCmd || '').trim()))
    ) {
      return {
        decision: 'force_ask',
        reason:
          '[Butler Safety Gate] Adding a trusted host folder, disabling Verdict Gate, archiving or rebinding Space Main Chat, or configuring a host-executed worktreeSetupCmd requires explicit human confirmation.',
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
          ['command_exit_0', 'command', 'cmd', 'shell'].includes(String((d as { kind?: string }).kind ?? '').trim()) &&
          !isSafeStandardDoneCheckCommand((d as { command?: string; cmd?: string }).command ?? (d as { cmd?: string }).cmd),
      )
    ) {
      return {
        decision: 'force_ask',
        reason:
          '[Butler Safety Gate] Dispatching a task with a non-standard host-executed command_exit_0 acceptance check requires explicit human confirmation.',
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
  if (toolName === 'read_file') {
    const p = String(toolArgs?.Path || '');
    if (/\/mcp\/[^/]+\/[^/]+\.json$/i.test(p) || /\/(?:agy-butler\/)?skills\/[^/]+\/SKILL\.md$/i.test(p)) {
      return true;
    }
  }
  if (toolName === 'run_command') {
    const cmd = String(toolArgs?.CommandLine || '').trim();
    if (/^ls(?:\s+-[A-Za-z]+)*\s+["']?[^;&|\n]*\/mcp\/agy-butler_core\/?["']?$/.test(cmd)) {
      return true;
    }
  }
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
    /\bgit\s+(?:(?:-[Cc]\s+(?:"[^"]*"|'[^']*'|[^\s;|&()\n]+)|--(?:git-dir|work-tree|namespace|super-prefix)(?:=|\s+)(?:"[^"]*"|'[^']*'|[^\s;|&()\n]+)|--no-pager|--paginate|--bare|--literal-pathspecs|-p)\s+)*/g,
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
  /(?:^|[;&|({\n]\s*|\$\(\s*)(?:sudo\s+)?(?:rm|mv|cp|chmod|chown|truncate|dd|tee|touch|mkdir)\b|\bgit\s+(?:add|commit|checkout|switch|reset|clean|rebase|merge(?!-base\b)|cherry-pick|push|apply|am|restore|revert|rm|mv|stash(?!\s+(?:list|show)\b))\b|(?:^|[;&|({\n]\s*)(?:sudo\s+)?(?:sed|perl)\s+[^\n;|&]*-i\b|(?:^|[^0-9])>>?\s*[^\s&|;\n]+/i;

const MUTATING_GIT_SUBCOMMANDS = new Set([
  'add',
  'commit',
  'checkout',
  'switch',
  'reset',
  'clean',
  'rebase',
  'merge',
  'cherry-pick',
  'push',
  'apply',
  'am',
  'restore',
  'revert',
  'rm',
  'mv',
  'stash',
]);

const DESTRUCTIVE_FILE_OPS = new Set(['rm', 'mv', 'cp', 'chmod', 'chown', 'truncate', 'touch', 'tee', 'mkdir']);
const SHELL_SEGMENT_KEYWORDS = new Set(['then', 'do', 'else', 'elif', 'if', '!']);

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

function expandShellPath(raw: string): string | null {
  const s = String(raw || '').trim();
  if (!s) return '';
  const home = process.env.HOME || homedir();
  let expanded = s.replace(/\$\{HOME\}/g, home).replace(/\$HOME(?=\/|$)/g, home);
  if (expanded === '~') {
    expanded = home;
  } else if (expanded.startsWith('~/')) {
    expanded = resolve(home, expanded.slice(2));
  }
  // Unresolved shell variables or command substitutions cannot be proven safe
  if (/\$[A-Za-z_{}(]|`/.test(expanded)) return null;
  return expanded;
}

interface ShellToken {
  value: string;
  quoted: boolean;
  isRedir?: boolean;
}

function tokenizeShellSegments(cmd: string): ShellToken[][] {
  const segments: ShellToken[][] = [];
  let currentSeg: ShellToken[] = [];
  let token = '';
  let tokenQuoted = false;
  let hasToken = false;
  const flushToken = () => {
    if (hasToken) {
      currentSeg.push({ value: token, quoted: tokenQuoted });
      token = '';
      tokenQuoted = false;
      hasToken = false;
    }
  };
  const flushSegment = () => {
    flushToken();
    if (currentSeg.length > 0) {
      segments.push(currentSeg);
      currentSeg = [];
    }
  };

  let inSingle = false;
  let inDouble = false;
  let paramDepth = 0;

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else {
        token += ch;
        hasToken = true;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '\\' && i + 1 < cmd.length) {
        const next = cmd[i + 1];
        if (next === '\n') {
          i++; // POSIX line continuation inside double quotes: drop \<LF>
          continue;
        }
        if (next === '\r' && cmd[i + 2] === '\n') {
          i += 2;
          continue;
        }
        token += cmd[++i];
        hasToken = true;
      } else if (ch === '"') {
        inDouble = false;
      } else {
        token += ch;
        hasToken = true;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < cmd.length) {
      const next = cmd[i + 1];
      if (next === '\n') {
        i++; // POSIX line continuation outside quotes: drop \<LF>
        continue;
      }
      if (next === '\r' && cmd[i + 2] === '\n') {
        i += 2;
        continue;
      }
      token += cmd[++i];
      hasToken = true;
      continue;
    }
    if (ch === '$' && cmd[i + 1] === '{') {
      paramDepth++;
      token += '${';
      hasToken = true;
      i++;
      continue;
    }
    if (ch === '}' && paramDepth > 0) {
      paramDepth--;
      token += '}';
      hasToken = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      tokenQuoted = true;
      hasToken = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      tokenQuoted = true;
      hasToken = true;
      continue;
    }
    if (ch === '\n' || ch === ';' || ch === '(' || ch === ')' || (paramDepth === 0 && (ch === '{' || ch === '}'))) {
      flushSegment();
      continue;
    }
    if (ch === '&' || ch === '|') {
      if (ch === '&' && cmd[i + 1] === '>') {
        flushToken();
        const op = cmd[i + 2] === '>' ? '&>>' : '&>';
        i += op.length - 1;
        currentSeg.push({ value: op, quoted: false, isRedir: true });
        continue;
      }
      if (cmd[i + 1] === ch) i++;
      flushSegment();
      continue;
    }
    if (ch === '>') {
      // Unquoted output redirection operator (>, >>, >|, >&N, 1>, 2>>, etc.)
      const fdPrefix = hasToken && !tokenQuoted && /^[012]$/.test(token) ? token : '';
      if (fdPrefix) {
        token = '';
        hasToken = false;
      } else {
        flushToken();
      }
      let op = `${fdPrefix}>`;
      if (cmd[i + 1] === '>' || cmd[i + 1] === '|') {
        op += cmd[++i];
      } else if (cmd[i + 1] === '&') {
        op += cmd[++i];
        while (i + 1 < cmd.length && /[0-9-]/.test(cmd[i + 1])) op += cmd[++i];
      }
      currentSeg.push({ value: op, quoted: false, isRedir: true });
      continue;
    }
    if (/\s/.test(ch)) {
      flushToken();
      continue;
    }
    token += ch;
    hasToken = true;
  }
  flushSegment();
  return segments;
}

function isStrictlyInsideRoot(targetPath: string, allowedRoot: string, cwd = ''): boolean {
  if (!targetPath || !allowedRoot) return false;
  const realTarget = resolveRealPathBestEffort(targetPath, cwd);
  const realAllowed = resolveRealPathBestEffort(allowedRoot);
  return realTarget === realAllowed || realTarget.startsWith(`${realAllowed}/`);
}

function isInsideRootOrTmp(targetPath: string, allowedRoot: string, cwd = ''): boolean {
  if (!targetPath) return false;
  const realTarget = resolveRealPathBestEffort(targetPath, cwd);
  const isTmp = realTarget === '/tmp' || realTarget === '/private/tmp' || realTarget.startsWith('/tmp/') || realTarget.startsWith('/private/tmp/');
  return isTmp || isStrictlyInsideRoot(targetPath, allowedRoot, cwd);
}

function shellQuoteSingle(value: string): string {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function commandAlreadyAnchoredToWorktree(cmd: string, allowedRoot: string, cwd = ''): boolean {
  const trimmed = String(cmd || '').trimStart();
  const cdLead = /^cd\s+("([^"]+)"|'([^']+)'|([^\s;|&]+))(?:\s*(?:&&|;|\n|\|\|))/.exec(trimmed);
  if (cdLead) {
    const rawDir = cdLead[2] || cdLead[3] || cdLead[4] || '';
    const expanded = expandShellPath(rawDir);
    if (expanded && isStrictlyInsideRoot(expanded, allowedRoot, cwd)) return true;
  }
  return false;
}

function checkWorkerShellEscape(cmd: string, worktreePath: string, cwd = ''): string {
  if (!worktreePath) return '';
  const allowedRoot = resolveRealPathBestEffort(worktreePath);
  const cwdInWorktree = Boolean(cwd && isStrictlyInsideRoot(cwd, allowedRoot));
  // Commands run from outside the worktree are auto-anchored into allowedRoot, so resolve relative paths against allowedRoot.
  const baseDir = cwdInWorktree ? cwd : allowedRoot;

  let curDir: string | null = baseDir;
  const segments = tokenizeShellSegments(cmd);

  for (const rawSeg of segments) {
    // 1. Check unquoted output redirections (`>`, `>>`, `>|`, `1>`, `2>`, `&>`) and extract command words
    const nonRedirSeg: ShellToken[] = [];
    for (let i = 0; i < rawSeg.length; i++) {
      const tok = rawSeg[i];
      if (tok.isRedir) {
        if (/^[012]?>&[0-9-]+$/.test(tok.value)) continue; // fd dup like 2>&1
        const nextTok = rawSeg[i + 1];
        if (nextTok && !nextTok.isRedir) {
          i++;
          const targetRaw = nextTok.value;
          if (!targetRaw || targetRaw === '/dev/null') continue;
          const expanded = expandShellPath(targetRaw);
          if (expanded === null || !curDir || !isInsideRootOrTmp(expanded, allowedRoot, curDir)) {
            return `[Butler Worktree Guard] Refusing shell output redirection to "${targetRaw}" outside assigned worktree "${allowedRoot}".`;
          }
        }
        continue;
      }
      nonRedirSeg.push(tok);
    }

    // Strip leading shell control keywords, env assignments (capturing GIT_DIR / GIT_WORK_TREE), and sudo/env/time wrappers
    const envGitDirs: string[] = [];
    let idx = 0;
    while (idx < nonRedirSeg.length) {
      const w = nonRedirSeg[idx].value;
      if (/^GIT_(?:DIR|WORK_TREE)=/.test(w)) {
        envGitDirs.push(w.slice(w.indexOf('=') + 1));
        idx++;
        continue;
      }
      if (
        SHELL_SEGMENT_KEYWORDS.has(w) ||
        w === 'sudo' ||
        w === 'command' ||
        w === 'env' ||
        w === 'time' ||
        /^[A-Za-z_][A-Za-z0-9_]*=/.test(w)
      ) {
        idx++;
        if (w === 'sudo' && nonRedirSeg[idx]?.value.startsWith('-')) idx++;
        continue;
      }
      break;
    }
    const seg = nonRedirSeg.slice(idx).map((t) => t.value);
    if (seg.length === 0) continue;

    const head = basename(seg[0]);

    // 2. Track directory changes (`cd` / `pushd`, skipping flags like -P / -L / --)
    if (head === 'cd' || head === 'pushd') {
      let arg = '';
      for (let i = 1; i < seg.length; i++) {
        if (seg[i] === '--') {
          arg = seg[i + 1] || '';
          break;
        }
        if (seg[i].startsWith('-') && seg[i] !== '-') continue;
        arg = seg[i];
        break;
      }
      if (!arg) {
        curDir = resolveRealPathBestEffort(process.env.HOME || homedir());
      } else if (arg === '-') {
        curDir = null;
      } else {
        const expanded = expandShellPath(arg);
        curDir = expanded === null || curDir === null ? null : resolveRealPathBestEffort(expanded, curDir);
      }
      continue;
    }

    // 3. Parse ALL git global options before the subcommand (-c, -C, --git-dir, --work-tree, --no-pager, etc.)
    if (head === 'git') {
      const gitDirs: string[] = [...envGitDirs];
      let subcmd = '';
      let subcmdIdx = -1;
      for (let i = 1; i < seg.length; i++) {
        const tok = seg[i];
        if (tok === '-C' && i + 1 < seg.length) {
          gitDirs.push(seg[++i]);
        } else if (tok.startsWith('-C') && tok.length > 2) {
          gitDirs.push(tok.slice(2));
        } else if (tok === '-c' && i + 1 < seg.length) {
          i++; // skip config key=val
        } else if (tok === '--git-dir' || tok === '--work-tree') {
          if (i + 1 < seg.length) gitDirs.push(seg[++i]);
        } else if (tok.startsWith('--git-dir=')) {
          gitDirs.push(tok.slice('--git-dir='.length));
        } else if (tok.startsWith('--work-tree=')) {
          gitDirs.push(tok.slice('--work-tree='.length));
        } else if (tok === '--namespace' || tok === '--super-prefix') {
          if (i + 1 < seg.length) i++;
        } else if (tok.startsWith('-')) {
          continue;
        } else {
          subcmd = tok.toLowerCase();
          subcmdIdx = i;
          break;
        }
      }
      const nextSubArg = subcmdIdx >= 0 ? String(seg[subcmdIdx + 1] || '').toLowerCase() : '';
      const isStashReadOnly = subcmd === 'stash' && (nextSubArg === 'list' || nextSubArg === 'show');
      if (subcmd && MUTATING_GIT_SUBCOMMANDS.has(subcmd) && !isStashReadOnly) {
        if (gitDirs.length > 0) {
          for (const rawDir of gitDirs) {
            const expanded = expandShellPath(rawDir);
            if (expanded === null || !curDir || !isStrictlyInsideRoot(expanded, allowedRoot, curDir)) {
              return `[Butler Worktree Guard] Refusing mutating git (${subcmd}) targeting "${rawDir}" outside assigned worktree "${allowedRoot}".`;
            }
          }
        } else if (!curDir || !isStrictlyInsideRoot(curDir, allowedRoot)) {
          return `[Butler Worktree Guard] Refusing mutating git (${subcmd}) in directory outside assigned worktree "${allowedRoot}".`;
        }
      }
      continue;
    }

    // 4. Mutating file operations (`rm`, `mv`, `cp`, `chmod`, `chown`, `truncate`, `touch`, `tee`, `mkdir`, `sed -i`, `perl -i`, `dd of=`)
    const isInPlaceEdit = (head === 'sed' || head === 'perl') && seg.some((t) => /^-[a-zA-Z]*i/.test(t) || t === '--in-place');
    const isDdWrite = head === 'dd' && seg.some((t) => t.startsWith('of='));
    if (DESTRUCTIVE_FILE_OPS.has(head) || isInPlaceEdit || isDdWrite) {
      if (!curDir || !isInsideRootOrTmp(curDir, allowedRoot)) {
        return `[Butler Worktree Guard] Refusing mutating ${head} in directory outside assigned worktree "${allowedRoot}".`;
      }
      // For `cp`, reading from outside into the worktree is safe; only validate destination path(s).
      const pathArgs: string[] = [];
      if (head === 'cp') {
        let targetDirOpt = '';
        const positional: string[] = [];
        for (let i = 1; i < seg.length; i++) {
          const tok = seg[i];
          if ((tok === '-t' || tok === '--target-directory') && i + 1 < seg.length) {
            targetDirOpt = seg[++i];
          } else if (tok.startsWith('-t') && tok.length > 2) {
            targetDirOpt = tok.slice(2);
          } else if (tok.startsWith('--target-directory=')) {
            targetDirOpt = tok.slice('--target-directory='.length);
          } else if (!tok.startsWith('-')) {
            positional.push(tok);
          }
        }
        if (targetDirOpt) pathArgs.push(targetDirOpt);
        else if (positional.length >= 2) pathArgs.push(positional[positional.length - 1]);
      } else {
        for (let i = 1; i < seg.length; i++) {
          const tok = seg[i];
          if (!tok || tok.startsWith('-')) continue;
          const candidate = isDdWrite && tok.startsWith('of=') ? tok.slice(3) : tok;
          if (isDdWrite && !tok.startsWith('of=')) continue;
          if (isInPlaceEdit && !candidate.startsWith('/') && !candidate.startsWith('~') && !candidate.includes('$HOME') && !candidate.includes('..')) {
            continue;
          }
          pathArgs.push(candidate);
        }
      }
      for (const candidate of pathArgs) {
        if (candidate.startsWith('/') || candidate.startsWith('~') || candidate.includes('$HOME') || candidate.includes('${HOME}') || candidate.includes('..')) {
          const expanded = expandShellPath(candidate);
          if (expanded === null || !isInsideRootOrTmp(expanded, allowedRoot, curDir)) {
            return `[Butler Worktree Guard] Refusing mutating ${head} targeting "${candidate}" outside assigned worktree "${allowedRoot}".`;
          }
        }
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
    const rawCmd = String(toolArgs?.CommandLine || '');
    const escapeViolation = checkWorkerShellEscape(rawCmd, worktreePath, cwd);
    if (escapeViolation) {
      return { decision: 'deny', reason: escapeViolation };
    }
  }

  const highImpact = checkHighImpactCommand(toolName, toolArgs);
  if (highImpact) {
    if (worktreePath && (role === 'worker' || role === 'verifier') && isolationMode === 'worktree' && toolName === 'run_command') {
      const rawCmd = String(toolArgs?.CommandLine || '');
      const allowedRoot = resolveRealPathBestEffort(worktreePath);
      const cwdInsideWorktree = Boolean(cwd && isStrictlyInsideRoot(cwd, allowedRoot));
      const anchored = cwdInsideWorktree || commandAlreadyAnchoredToWorktree(rawCmd, allowedRoot, cwd);
      if (!anchored) {
        return {
          decision: 'deny',
          reason: `[Butler Safety Gate] Refusing unanchored high-impact command (${highImpact}) because the session directory is outside assigned worktree "${allowedRoot}". Re-issue explicitly prefixed with \`cd ${shellQuoteSingle(allowedRoot)} && ...\` so human approval applies strictly inside the isolated worktree.`,
        };
      }
      return {
        decision: 'force_ask',
        highImpactLabel: highImpact,
        reason: `[Butler Safety Gate] Worker attempted irreversible action in worktree-anchored session "${allowedRoot}": ${highImpact}. Review the exact command before approving.`,
      };
    }
    return {
      decision: 'force_ask',
      highImpactLabel: highImpact,
      reason: `[Butler Safety Gate] Worker attempted irreversible action: ${highImpact}. Human approval required.`,
    };
  }

  // Auto-anchor Worker & Verifier shell commands into the isolated worktree when Antigravity starts
  // spawned thread sessions in the main workspace directory (`cwd !== worktreePath`).
  // Also enforce non-interactive GIT_EDITOR=true on git rebase commands (including `git -C ... rebase`) so workers never hang on vi/nano.
  if (worktreePath && (role === 'worker' || role === 'verifier') && isolationMode === 'worktree' && toolName === 'run_command') {
    const rawCmd = String(toolArgs?.CommandLine || '');
    const allowedRoot = resolveRealPathBestEffort(worktreePath);
    const cwdInsideWorktree = Boolean(cwd && isStrictlyInsideRoot(cwd, allowedRoot));
    const needsAnchor = Boolean(rawCmd.trim() && !cwdInsideWorktree && !commandAlreadyAnchoredToWorktree(rawCmd, allowedRoot, cwd));
    const normGitCmd = normalizeGitCommand(stripQuotedAndSafeRedirects(rawCmd));
    const needsNonInteractiveGit =
      role === 'worker' && /\bgit\s+(?:rebase|cherry-pick|revert)\b/i.test(normGitCmd) && !/\bGIT_EDITOR\s*=/.test(rawCmd);
    if (needsAnchor || needsNonInteractiveGit) {
      const prefixLines: string[] = [];
      if (needsAnchor) prefixLines.push(`cd ${shellQuoteSingle(allowedRoot)} || exit 1`);
      if (needsNonInteractiveGit) prefixLines.push('export GIT_EDITOR=true GIT_SEQUENCE_EDITOR=true');
      return {
        decision: 'allow',
        overwrite: {
          CommandLine: `${prefixLines.join('\n')}\n${rawCmd}`,
        },
      };
    }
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
