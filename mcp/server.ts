#!/usr/bin/env bun
/**
 * Zero-dependency stdio MCP server (newline-delimited JSON-RPC 2.0) for agy-butler.
 * Exposes cohesive Butler domain tools backed by the single SQLite WAL store.
 */
import { createInterface } from 'node:readline';
import { ButlerEngine, resolveSpaceModels } from '../lib/engine.ts';
import { AntigravityHostClient } from '../lib/host-client.ts';
import { resolveAppDataDir, resolveDataDir } from '../lib/paths.ts';
import { peekConversationActivity } from '../lib/transcript-peek.ts';
import type { ModelPreset } from '../lib/types.ts';

function parseDataDirArg(argv: string[]): string {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--data-dir=')) {
      const val = arg.slice('--data-dir='.length).trim();
      if (val) return val;
    } else if (arg === '--data-dir' && argv[i + 1]) {
      return argv[i + 1].trim();
    }
  }
  return '';
}

const cliDataDir = parseDataDirArg(process.argv.slice(2));
const dataDir = resolveDataDir({ explicitDir: cliDataDir });
const engine = new ButlerEngine(dataDir);
const hostClient = new AntigravityHostClient();

const TOOLS = [
  {
    name: 'butler_overview',
    title: 'Butler Overview',
    description:
      'Return the compact attention-first Butler overview across all Spaces or one Space: needs-me queue, active threads, problems, Watchdog health, and slot utilization.',
    inputSchema: {
      type: 'object',
      properties: {
        spaceId: { type: 'string', description: 'Optional Space ID to scope the overview.' },
        detailed: { type: 'boolean', description: 'Return full task payloads including ended tasks (default false for lean context).' },
      },
    },
  },
  {
    name: 'butler_space_create',
    title: 'Create Butler Space',
    description:
      'Create a persistent Butler Space bound to one or more trusted workspace folders (HMAC-signed), with model preset, concurrency cap, optional worktree defaults, and Main Chat binding.',
    inputSchema: {
      type: 'object',
      required: ['name'],
      properties: {
        name: { type: 'string', description: 'Human-readable Space name.' },
        description: { type: 'string', description: 'Short Space goal or summary.' },
        instructions: { type: 'string', description: 'Standing Space instructions injected into Main Chat and Workers.' },
        projectId: { type: 'string', description: 'Antigravity projectId for spawned worker threads.' },
        mainConversationId: { type: 'string', description: 'Conversation ID to bind as this Space Main Chat.' },
        folders: { type: 'array', items: { type: 'string' }, description: 'Absolute folder paths owned by this Space.' },
        policyMode: { type: 'string', enum: ['manual', 'observe', 'auto'], description: 'Intake policy mode (default manual).' },
        modelPreset: { type: 'string', enum: ['fast', 'balanced', 'ultimate'], description: 'Coordinator/worker/verifier tier preset (default balanced).' },
        coordinatorModel: { type: 'string', description: 'Optional exact Antigravity modelId for the Coordinator (empty = preset default).' },
        workerModel: { type: 'string', description: 'Optional exact Antigravity modelId for Threads (empty = preset default).' },
        maxWorkers: { type: 'integer', minimum: 1, maximum: 20, description: 'Concurrent worker slot limit (default 6).' },
        verdictGateEnabled: { type: 'boolean', description: 'Require independent verifier verdict before closing completed tasks.' },
        defaultBaseRef: { type: 'string', description: 'Default Git base ref for new worktrees (e.g. main).' },
        worktreeSetupCmd: { type: 'string', description: 'Optional one-time setup command run inside newly created worktrees.' },
        worktreeCopyFiles: { type: 'array', items: { type: 'string' }, description: 'Relative untracked config files to copy into new worktrees (e.g. .env.local).' },
      },
    },
  },
  {
    name: 'butler_space_list',
    title: 'List Butler Spaces',
    description: 'List Butler Spaces with verified folder paths, slot usage, and pause state.',
    inputSchema: {
      type: 'object',
      properties: {
        includeArchived: { type: 'boolean', description: 'Include archived Spaces (default false).' },
      },
    },
  },
  {
    name: 'butler_space_get',
    title: 'Get Butler Space',
    description: 'Inspect one Space by spaceId, or resolve the Space bound to conversationId or projectId.',
    inputSchema: {
      type: 'object',
      properties: {
        spaceId: { type: 'string', description: 'Space ID (auto-injected in bound chats).' },
        conversationId: { type: 'string', description: 'Resolve Space bound to this conversation ID.' },
        projectId: { type: 'string', description: 'Resolve Space bound to this Antigravity project ID.' },
      },
    },
  },
  {
    name: 'butler_space_update',
    title: 'Update Butler Space',
    description:
      'Update Space metadata, instructions, modelPreset, maxWorkers, verdictGateEnabled, worktree defaults, mainConversationId, add/remove trusted folders, or pause/resume the Space.',
    inputSchema: {
      type: 'object',
      required: ['spaceId'],
      properties: {
        spaceId: { type: 'string' },
        name: { type: 'string' },
        description: { type: 'string' },
        instructions: { type: 'string' },
        projectId: { type: 'string' },
        mainConversationId: { type: 'string' },
        policyMode: { type: 'string', enum: ['manual', 'observe', 'auto'] },
        modelPreset: { type: 'string', enum: ['fast', 'balanced', 'ultimate'] },
        coordinatorModel: { type: 'string', description: 'Optional exact Antigravity modelId for the Coordinator (empty = preset default).' },
        workerModel: { type: 'string', description: 'Optional exact Antigravity modelId for Threads (empty = preset default).' },
        maxWorkers: { type: 'integer', minimum: 1, maximum: 20 },
        verdictGateEnabled: { type: 'boolean' },
        defaultBaseRef: { type: 'string' },
        worktreeSetupCmd: { type: 'string' },
        worktreeCopyFiles: { type: 'array', items: { type: 'string' } },
        addFolder: { type: 'string', description: 'Absolute folder path to sign and add to this Space.' },
        addFolderPrimary: { type: 'boolean', description: 'Mark addFolder as primary repo folder.' },
        removeFolder: { type: 'string', description: 'Absolute folder path to remove from this Space.' },
        paused: { type: 'boolean', description: 'Pause (true) or resume (false) the Space; resume disables expired one-shot routines.' },
        archived: { type: 'boolean', description: 'Archive (true) or restore (false) the Space.' },
        stopActiveWorkers: { type: 'boolean', description: 'When pausing or archiving, also stop currently running worker threads.' },
      },
    },
  },
  {
    name: 'butler_space_rotate',
    title: 'Rotate Space Main Chat',
    description:
      'Build an 8-section loss-aware rotation checkpoint for a Space. When spawning a new Main Chat via host API, delivers the checkpoint first before rebinding and archiving the old conversation.',
    inputSchema: {
      type: 'object',
      required: ['spaceId'],
      properties: {
        spaceId: { type: 'string' },
        customSummary: { type: 'string', description: 'Key decisions or handoff notes to embed in section 6.' },
        spawnNewConversation: { type: 'boolean', description: 'Create and bind a fresh Main Chat conversation via host API (default true when host is available).' },
        newConversationId: { type: 'string', description: 'Explicit conversation ID to bind instead of creating one.' },
        tokenEstimate: { type: 'integer', description: 'Optional estimated context tokens before rotation.' },
      },
    },
  },
  {
    name: 'butler_task_dispatch',
    title: 'Dispatch Butler Task',
    description:
      'Dispatch a unit of work in a Space on track="thread" (persistent Watchdog-launched worker in an isolated git worktree) or track="subagent" (in-session worker). Supports strict isolationMode, writeScopes conflict detection, dependsOn ordering, idempotent requestId, doneWhen checks, and takesOverTaskId.',
    inputSchema: {
      type: 'object',
      required: ['spaceId', 'title', 'goal'],
      properties: {
        spaceId: { type: 'string' },
        title: { type: 'string', description: 'Short descriptive task title.' },
        goal: { type: 'string', description: 'Clear outcome expected from the worker.' },
        scope: { type: 'string', description: 'Optional module/file boundaries and constraints.' },
        slug: { type: 'string', description: 'Optional ASCII branch/worktree slug prefix.' },
        track: { type: 'string', enum: ['thread', 'subagent'], description: 'Execution track (default thread).' },
        modelTier: { type: 'string', enum: ['flash_lite', 'flash', 'pro'], description: 'Fallback model tier when Space has no explicit workerModel.' },
        modelId: { type: 'string', description: 'Optional exact Antigravity modelId override (defaults to Space workerModel).' },
        priority: { type: 'integer', description: 'Higher values sort earlier in queues.' },
        isolationMode: {
          type: 'string',
          enum: ['worktree', 'shared_serial', 'read_only'],
          description: 'Workspace isolation mode (default worktree for thread tasks; fails loudly instead of silently downgrading).',
        },
        baseRef: { type: 'string', description: 'Optional Git base ref to fork the worktree from.' },
        writeScopes: {
          type: 'array',
          items: { type: 'string' },
          description: 'Relative files or directories this task intends to edit; used to detect parallel overlaps.',
        },
        dependsOn: {
          type: 'array',
          items: { type: 'string' },
          description: 'Upstream task IDs that must complete before Watchdog launches this worker.',
        },
        doneWhen: {
          type: 'array',
          description:
            'Acceptance checks: strings (judgment or embedded ⟦check:{...}⟧) or objects {kind: "file_exists"|"contains"|"not_contains"|"heading"|"command_exit_0", file?, text?, all?, any?, heading?, command?, timeoutMs?}.',
          items: {},
        },
        requireVerdict: { type: 'boolean', description: 'Override Space default for two-step Verdict Gate.' },
        useWorktree: { type: 'boolean', description: 'Legacy alias for isolationMode="worktree" (default true).' },
        requestId: { type: 'string', description: 'Optional idempotency key per Space.' },
        takesOverTaskId: { type: 'string', description: 'Optional prior task ID replaced by this successor task.' },
        conversationId: { type: 'string', description: 'Optional already-created subagent conversation ID.' },
      },
    },
  },
  {
    name: 'butler_task_list',
    title: 'List Butler Tasks',
    description: 'List tasks for a Space (or across all Spaces) ordered by attention priority.',
    inputSchema: {
      type: 'object',
      properties: {
        spaceId: { type: 'string' },
        includeEnded: { type: 'boolean', description: 'Include closed/ended tasks (default false).' },
      },
    },
  },
  {
    name: 'butler_task_get',
    title: 'Get Butler Task',
    description: 'Read full task state, latest worker and verifier runs, worktree path, done_when results, verdict, human question, artifacts, and recent events.',
    inputSchema: {
      type: 'object',
      required: ['taskId'],
      properties: {
        taskId: { type: 'string' },
      },
    },
  },
  {
    name: 'butler_task_diff',
    title: 'Inspect Task Git Diff',
    description: 'Inspect a task worktree Git diff: changed files, insertions/deletions, dirty status, bounded patch, and file overlaps with other active tasks.',
    inputSchema: {
      type: 'object',
      required: ['taskId'],
      properties: {
        taskId: { type: 'string' },
      },
    },
  },
  {
    name: 'butler_task_land',
    title: 'Preview, Rebase, or Land Task Branch',
    description:
      'Preview merge conflicts zero-mutation via git merge-tree (action="preview"), send a rebase-and-reverify instruction to resolve conflicts (action="rebase"), or cleanly land a task branch onto targetRef and clean up its worktree (action="merge", requires human approval).',
    inputSchema: {
      type: 'object',
      required: ['taskId'],
      properties: {
        taskId: { type: 'string' },
        action: { type: 'string', enum: ['preview', 'merge', 'rebase'], description: 'preview (default, read-only conflict check), rebase (instruct worker to rebase onto latest targetRef), or merge (lands branch onto targetRef).' },
        strategy: { type: 'string', enum: ['squash', 'merge'], description: 'Landing strategy (default squash).' },
        targetRef: { type: 'string', description: 'Target Git branch (defaults to task targetRef/baseRef).' },
        expectedHeadSha: { type: 'string', description: 'Optional branch HEAD SHA pinned from preview to guard against concurrent commits.' },
        commitMessage: { type: 'string', description: 'Optional commit message for squash/merge landing.' },
        cleanupWorktree: { type: 'boolean', description: 'Remove worktree and butler/* branch after clean merge (default true).' },
      },
    },
  },
  {
    name: 'butler_task_send',
    title: 'Send Message to Worker Task',
    description:
      'Deliver a follow-up, correction, or stop instruction to a worker thread via the Watchdog outbox. Automatically opens a fresh run if the previous worker run already ended.',
    inputSchema: {
      type: 'object',
      required: ['taskId', 'message'],
      properties: {
        taskId: { type: 'string' },
        message: { type: 'string' },
        reason: { type: 'string', description: 'Short label such as supplement, redirect, or stop (default supplement).' },
        humanPriority: { type: 'boolean', description: 'Use the reserved +1 human emergency concurrency slot when normal slots are full.' },
      },
    },
  },
  {
    name: 'butler_task_answer',
    title: 'Answer Task Human Prompt',
    description: 'Record the user decision for a needs_approval or needs_answer task and immediately resume the waiting worker on the +1 human priority slot.',
    inputSchema: {
      type: 'object',
      required: ['taskId', 'answer'],
      properties: {
        taskId: { type: 'string' },
        answer: { type: 'string' },
      },
    },
  },
  {
    name: 'butler_task_retry',
    title: 'Retry Butler Task',
    description: 'Retry a blocked, failed, ended, or stalled task, recreating its worktree automatically if previously cleaned up.',
    inputSchema: {
      type: 'object',
      required: ['taskId'],
      properties: {
        taskId: { type: 'string' },
        instruction: { type: 'string', description: 'Optional guidance for the retry attempt.' },
      },
    },
  },
  {
    name: 'butler_task_close',
    title: 'Close Butler Task',
    description:
      'Close a task with outcome completed, cancelled, dropped, or failed. Enforces machine checks and fresh Verdict Gate on completed tasks, stops live workers on non-completed close, and optionally releases clean worktrees.',
    inputSchema: {
      type: 'object',
      required: ['taskId'],
      properties: {
        taskId: { type: 'string' },
        outcome: { type: 'string', enum: ['completed', 'cancelled', 'dropped', 'failed'] },
        summary: { type: 'string' },
        releaseWorktree: { type: 'boolean', description: 'Remove the isolated git worktree if clean (refuses dirty/unpushed unless landed or forceReleaseWorktree).' },
        forceReleaseWorktree: { type: 'boolean', description: 'Force-remove worktree even if uncommitted or unpushed changes exist.' },
        forceSkipVerdict: { type: 'boolean', description: 'Explicit human override to close without a passed claimed verdict.' },
      },
    },
  },
  {
    name: 'butler_worker_report',
    title: 'Submit Worker Report',
    description:
      'Submit a structured worker status update (progress, waiting, ready, blocked, failed, dropped). In bound worker sessions taskId and runId are auto-injected if omitted. On worktree tasks, commit cleanly before reporting status="ready".',
    inputSchema: {
      type: 'object',
      required: ['status'],
      properties: {
        taskId: { type: 'string', description: 'Task ID (auto-injected in bound worker sessions if omitted).' },
        runId: { type: 'string', description: 'Run ID (auto-injected in bound worker sessions if omitted).' },
        status: { type: 'string', enum: ['progress', 'waiting', 'ready', 'blocked', 'failed', 'dropped'] },
        headline: { type: 'string', description: 'One concise plain-language sentence stating the outcome.' },
        summary: { type: 'string', description: 'Short factual summary of the work and remaining risks.' },
        changed: { type: 'array', items: { type: 'string' }, description: '1-5 concise bullet points describing what changed.' },
        verified: { type: 'string', description: 'What tests, commands, or checks were actually run and passed.' },
        decision: { type: 'string', description: 'Optional decision or follow-up needed from the user.' },
        learnings: { type: 'array', items: { type: 'string' }, description: 'Up to 3 durable repo facts or pitfalls discovered (auto-consolidated into Space memory).' },
        prRef: { type: 'string', description: 'Optional PR/MR URL or branch reference.' },
        allowDirty: { type: 'boolean', description: 'Only set true when intentionally reporting ready with uncommitted files.' },
        artifacts: {
          type: 'array',
          items: {
            type: 'object',
            required: ['filePath'],
            properties: {
              name: { type: 'string' },
              filePath: { type: 'string' },
              summary: { type: 'string' },
              sizeBytes: { type: 'integer' },
            },
          },
        },
        humanAction: {
          type: 'object',
          properties: {
            question: { type: 'string' },
            options: { type: 'array', items: { type: 'string' } },
          },
        },
      },
    },
  },
  {
    name: 'butler_worker_ask',
    title: 'Ask Human from Worker',
    description:
      'Pause the worker to request human approval or an answer, immediately yielding its concurrency slot and notifying Butler Main Chat. End your turn immediately after calling this tool.',
    inputSchema: {
      type: 'object',
      required: ['kind', 'question'],
      properties: {
        taskId: { type: 'string', description: 'Task ID (auto-injected in bound worker sessions if omitted).' },
        runId: { type: 'string', description: 'Run ID (auto-injected in bound worker sessions if omitted).' },
        kind: { type: 'string', enum: ['waiting_approval', 'waiting_answer'] },
        question: { type: 'string' },
        options: { type: 'array', items: { type: 'string' } },
        context: { type: 'string' },
      },
    },
  },
  {
    name: 'butler_verdict_record',
    title: 'Record Independent Verdict',
    description:
      'Record a verifier verdict (passed or rejected) pinned to the current worktree commit SHA, waking Butler Main Chat off-turn.',
    inputSchema: {
      type: 'object',
      required: ['verdict', 'summary'],
      properties: {
        taskId: { type: 'string', description: 'Task ID (auto-injected in bound verifier sessions if omitted).' },
        verdict: { type: 'string', enum: ['passed', 'rejected'] },
        summary: { type: 'string' },
        findings: { type: 'array', items: { type: 'string' } },
        verifierRunId: { type: 'string', description: 'Verifier run ID (auto-injected if omitted).' },
      },
    },
  },
  {
    name: 'butler_verdict_claim',
    title: 'Claim Task Verdict',
    description: 'Acknowledge that Butler Main Chat has reviewed the recorded verifier verdict and findings, unlocking task closure.',
    inputSchema: {
      type: 'object',
      required: ['taskId'],
      properties: {
        taskId: { type: 'string' },
      },
    },
  },
  {
    name: 'butler_ledger_manage',
    title: 'Manage Working-State Ledger',
    description:
      'Add, resolve, or list short-term working-state entries (correction, constraint, open_question, context_gap) for a Space.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['add', 'resolve', 'list'] },
        spaceId: { type: 'string', description: 'Required for add and list (auto-injected in Main Chat).' },
        kind: { type: 'string', enum: ['correction', 'constraint', 'open_question', 'context_gap'] },
        content: { type: 'string' },
        supersedesId: { type: 'string' },
        source: { type: 'string' },
        operationId: { type: 'string' },
        ttlMs: { type: 'integer' },
        entryId: { type: 'string', description: 'Required for resolve.' },
        status: { type: 'string', enum: ['done', 'superseded', 'active'], description: 'Target status for resolve (default done).' },
        includeRecentlyClosed: { type: 'boolean', description: 'For list, include entries closed within 7 days (default true).' },
      },
    },
  },
  {
    name: 'butler_memory_read',
    title: 'Read Space Project Memory',
    description:
      'List Space memory files (MEMORY.md + bare topic *.md files) or read one file with its current content hash. Returned content is framed as untrusted historical data.',
    inputSchema: {
      type: 'object',
      required: ['spaceId'],
      properties: {
        spaceId: { type: 'string' },
        file: { type: 'string', description: 'Optional bare *.md filename (omit to list directory and index).' },
      },
    },
  },
  {
    name: 'butler_memory_search',
    title: 'Search Space Project Memory',
    description:
      'Search Space project memory using FTS5 + CJK snippet matching, automatically excluding forgotten suppression patterns.',
    inputSchema: {
      type: 'object',
      required: ['spaceId', 'query'],
      properties: {
        spaceId: { type: 'string' },
        query: { type: 'string', description: 'Keywords or phrase to search across Space memory files.' },
        limit: { type: 'integer', minimum: 1, maximum: 20, description: 'Max matching files to return (default 5).' },
      },
    },
  },
  {
    name: 'butler_memory_write',
    title: 'Write or Delete Space Project Memory',
    description:
      'Atomically write or append a bare *.md file (max 256 KiB, max 200 files, optional baseHash CAS lock, checked against forgotten.md) or delete an obsolete topic file when delete=true.',
    inputSchema: {
      type: 'object',
      required: ['spaceId', 'file'],
      properties: {
        spaceId: { type: 'string' },
        file: { type: 'string', description: 'Bare *.md filename (no slashes or path segments).' },
        content: { type: 'string', description: 'Markdown content to write (required unless delete=true).' },
        baseHash: { type: 'string', description: 'Optional optimistic concurrency hash from butler_memory_read.' },
        append: { type: 'boolean', description: 'Append content to existing file instead of replacing.' },
        delete: { type: 'boolean', description: 'Delete the specified topic file instead of writing.' },
      },
    },
  },
  {
    name: 'butler_memory_forget',
    title: 'Forget Space Memory Pattern',
    description:
      'Record a suppression rule in forgotten.md and immediately scrub matching lines from existing Space memory files so forgotten facts never resurface.',
    inputSchema: {
      type: 'object',
      required: ['spaceId', 'pattern'],
      properties: {
        spaceId: { type: 'string' },
        pattern: { type: 'string', description: 'Fact or phrase to suppress and scrub (at least 2 characters).' },
        reason: { type: 'string' },
      },
    },
  },
  {
    name: 'butler_routine_manage',
    title: 'Manage Space Routines',
    description: 'Create, list, toggle, or delete pause-aware Space routines (5-field Vixie CRON_TZ schedules or one-shot timestamps).',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['create', 'list', 'toggle', 'delete'] },
        spaceId: { type: 'string' },
        routineId: { type: 'string' },
        name: { type: 'string' },
        description: { type: 'string' },
        prompt: { type: 'string' },
        cronExpr: { type: 'string', description: '5-field cron expression (min hour dom month dow).' },
        timezone: { type: 'string', description: 'IANA timezone such as Asia/Shanghai or UTC.' },
        runOnceAtMs: { type: 'integer', description: 'Unix epoch ms for a one-shot routine.' },
        modelTier: { type: 'string', enum: ['flash_lite', 'flash', 'pro'] },
        enabled: { type: 'boolean' },
      },
    },
  },
  {
    name: 'butler_maintenance',
    title: 'Butler Maintenance',
    description:
      'Run maintenance actions: online SQLite backup (action="backup"), orphan worktree sweep (action="sweep_worktrees"), or immediate memory candidate consolidation (action="consolidate_memory").',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['backup', 'sweep_worktrees', 'consolidate_memory'] },
        spaceId: { type: 'string', description: 'Required for sweep_worktrees and consolidate_memory.' },
        label: { type: 'string', description: 'Optional backup filename label.' },
        force: { type: 'boolean', description: 'Force-remove dirty/unpushed orphaned worktrees (default false).' },
      },
    },
  },
];

function okResult(summaryText: string, data: unknown) {
  const compactJson = JSON.stringify(data);
  const text =
    compactJson.length > 16000
      ? `${summaryText}\n\n${compactJson.slice(0, 15800)}...[truncated; inspect structuredContent or fetch individual item]`
      : `${summaryText}\n\n${compactJson}`;
  return {
    content: [{ type: 'text', text }],
    structuredContent: data,
  };
}

function errResult(errorCode: string, message: string, { retryable = false, details = null }: { retryable?: boolean; details?: unknown } = {}) {
  const payload = { ok: false, errorCode, message, retryable, ...(details ? { details } : {}) };
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

function classifyEngineError(err: unknown): { code: string; retryable: boolean; msg: string } {
  const msg = String((err as Error)?.message || 'Tool execution failed.');
  if (msg.startsWith('TASK_BINDING_MISMATCH:')) return { code: 'TASK_BINDING_MISMATCH', retryable: false, msg };
  if (msg.startsWith('STALE_REVISION:')) return { code: 'STALE_REVISION', retryable: true, msg };
  if (msg.includes('Verdict Gate blocked')) return { code: 'VERDICT_REQUIRED', retryable: false, msg };
  if (msg.includes('Acceptance Gate blocked')) return { code: 'ACCEPTANCE_FAILED', retryable: true, msg };
  if (msg.includes('Worktree isolation failed')) return { code: 'WORKTREE_ISOLATION_FAILED', retryable: false, msg };
  if (/not found/i.test(msg)) return { code: 'NOT_FOUND', retryable: false, msg };
  if (/required|cannot be empty|invalid|unsupported|doneWhen\[/i.test(msg)) {
    return { code: 'INVALID_ARGUMENT', retryable: false, msg };
  }
  return { code: 'EXECUTION_ERROR', retryable: false, msg };
}

function buildLandedByPathMap(): Map<string, string> {
  const map = new Map<string, string>();
  const ended = engine.listTasks('', { includeEnded: true, limit: 500 });
  for (const t of ended) {
    if (t.worktreePath && t.landedSha) {
      map.set(t.worktreePath, t.landedSha);
    }
  }
  return map;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
async function handleToolCall(name: string, args: Record<string, any> = {}) {
  switch (name) {
    case 'butler_overview': {
      const ov = engine.getOverview({ spaceId: args.spaceId || '', compact: !args.detailed });
      const healthNote = ov.watchdogAlive ? 'watchdog=alive' : 'watchdog=inactive';
      const text = `Butler overview (${healthNote}): ${ov.counts.spaces} space(s), ${ov.counts.needsMe} needs-me, ${ov.counts.activeThreads} active, ${ov.counts.problems} problem(s).`;
      return okResult(text, ov);
    }

    case 'butler_space_create': {
      const space = engine.createSpace({
        name: args.name,
        description: args.description,
        instructions: args.instructions,
        projectId: args.projectId || process.env.ANTIGRAVITY_PROJECT_ID || '',
        mainConversationId: args.mainConversationId || '',
        folders: args.folders || [],
        policyMode: args.policyMode || 'manual',
        modelPreset: args.modelPreset || 'balanced',
        coordinatorModel: args.coordinatorModel || '',
        workerModel: args.workerModel || '',
        maxWorkers: args.maxWorkers ?? 6,
        verdictGateEnabled: Boolean(args.verdictGateEnabled),
        defaultBaseRef: args.defaultBaseRef || '',
        worktreeSetupCmd: args.worktreeSetupCmd || '',
        worktreeCopyFiles: args.worktreeCopyFiles || [],
      });
      return okResult(`Created Space ${space.id} ("${space.name}").`, space);
    }

    case 'butler_space_list': {
      const spaces = engine.listSpaces({ includeArchived: Boolean(args.includeArchived) }).map((s) => ({
        ...s,
        slots: engine.getSlotStats(s.id),
      }));
      return okResult(`Found ${spaces.length} Space(s).`, { spaces });
    }

    case 'butler_space_get': {
      let space = null;
      let binding = null;
      if (args.spaceId) {
        space = engine.getSpace(args.spaceId);
      } else if (args.conversationId) {
        binding = engine.findSpaceByConversation(args.conversationId);
        space = binding?.space || null;
      } else if (args.projectId) {
        space = engine.findSpaceByFolderOrProject({ projectId: args.projectId });
      }
      if (!space) {
        return errResult('NOT_FOUND', 'No matching Space found for the provided identifier.');
      }
      const detail = {
        ...space,
        role: binding?.role || null,
        slots: engine.getSlotStats(space.id),
        tasks: engine.listTasks(space.id, { includeEnded: false }),
        ledger: engine.listLedger(space.id, { includeRecentlyClosed: true }),
        memory: engine.memory.list(space.id),
        routines: engine.listRoutines(space.id),
      };
      return okResult(`Space ${space.id} ("${space.name}"): ${detail.tasks.length} open task(s).`, detail);
    }

    case 'butler_space_update': {
      let space = engine.updateSpace(args.spaceId, args);
      if (args.addFolder) {
        space = engine.addSpaceFolder(args.spaceId, args.addFolder, { isPrimary: Boolean(args.addFolderPrimary) });
      }
      if (args.removeFolder) {
        space = engine.removeSpaceFolder(args.spaceId, args.removeFolder);
      }
      let expiredOneShots: string[] = [];
      let stoppedWorkers = 0;
      if (typeof args.paused === 'boolean') {
        const res = engine.setSpacePaused(args.spaceId, args.paused, {
          stopActiveWorkers: Boolean(args.stopActiveWorkers),
        });
        space = res.space;
        expiredOneShots = res.expiredOneShots;
        stoppedWorkers = res.stoppedWorkers || 0;
      }
      if (typeof args.archived === 'boolean') {
        if (args.archived) {
          const res = engine.archiveSpace(args.spaceId, {
            stopActiveWorkers: args.stopActiveWorkers !== false,
          });
          space = res.space;
          stoppedWorkers += res.stoppedWorkers;
        } else {
          space = engine.restoreSpace(args.spaceId);
        }
      }
      return okResult(`Updated Space ${space.id}.`, { space, expiredOneShots, stoppedWorkers });
    }

    case 'butler_space_rotate': {
      const space = engine.getSpace(args.spaceId);
      if (!space) return errResult('NOT_FOUND', `Space not found: ${args.spaceId}`);
      const checkpointMarkdown = engine.buildRotationCheckpoint(args.spaceId, args.customSummary || '');
      const oldConversationId = space.mainConversationId || '';
      let newConversationId = String(args.newConversationId || '');
      let spawned = false;
      let archivedOld = false;

      const shouldSpawn = !newConversationId && args.spawnNewConversation !== false && hostClient.isConfigured();
      if (shouldSpawn) {
        const models = resolveSpaceModels(space);
        const created = await hostClient.createConversation({
          projectId: space.projectId || process.env.ANTIGRAVITY_PROJECT_ID || '',
          title: `${space.name} · Butler`,
          model: models.coordinator,
          tags: ['butler', 'butler:main', `butler:space:${space.id}`],
        });
        newConversationId = created.conversationId || created.id || '';
        spawned = Boolean(newConversationId);

        if (newConversationId) {
          const initialPrompt = `Main Chat rotated cleanly for Space "${space.name}" (${space.id}). Acknowledge this checkpoint briefly and wait for user or Watchdog events.\n\n${checkpointMarkdown}`;
          try {
            await hostClient.sendMessage(newConversationId, initialPrompt, {
              title: `Space Rotation: ${space.name}`,
              asUser: false,
              projectId: space.projectId || undefined,
            });
          } catch (err) {
            try {
              await hostClient.updateConversation(newConversationId, { archived: true });
            } catch {
              // best-effort cleanup
            }
            return errResult('ROTATION_DELIVERY_FAILED', `Failed to deliver rotation checkpoint to new chat: ${(err as Error)?.message || err}`, {
              retryable: true,
            });
          }
        }
      }

      const rec = engine.recordMainChatRotation(args.spaceId, {
        oldConversationId,
        newConversationId,
        checkpointMarkdown,
        tokenEstimate: Number(args.tokenEstimate) || 0,
      });

      if (spawned && newConversationId && oldConversationId && oldConversationId !== newConversationId) {
        try {
          await hostClient.updateConversation(oldConversationId, { archived: true });
          archivedOld = true;
        } catch {
          archivedOld = false;
        }
      }

      return okResult(
        newConversationId
          ? `Rotated Space ${space.id} Main Chat to ${newConversationId}.`
          : `Built rotation checkpoint ${rec.id} for Space ${space.id} (no new conversation spawned).`,
        { ...rec, spawned, archivedOld, checkpointMarkdown },
      );
    }

    case 'butler_task_dispatch': {
      const res = engine.dispatchTask({
        spaceId: args.spaceId,
        title: args.title,
        goal: args.goal,
        scope: args.scope || '',
        slug: args.slug || '',
        track: args.track || 'thread',
        modelTier: args.modelTier,
        modelId: args.modelId || '',
        priority: args.priority ?? 0,
        isolationMode: args.isolationMode,
        baseRef: args.baseRef || '',
        writeScopes: args.writeScopes || [],
        dependsOn: args.dependsOn || [],
        doneWhen: args.doneWhen || [],
        requireVerdict: args.requireVerdict,
        useWorktree: args.useWorktree !== false,
        requestId: args.requestId || null,
        takesOverTaskId: args.takesOverTaskId || null,
        conversationId: args.conversationId || '',
      });
      const extras: string[] = [];
      if (res.scopeConflicts?.length) extras.push(`${res.scopeConflicts.length} scope overlap(s)`);
      if (res.warnings?.length) extras.push(`${res.warnings.length} warning(s)`);
      const note = res.deduplicated
        ? `Deduplicated existing task ${res.task.id} for requestId=${args.requestId}.`
        : `Dispatched task ${res.task.id} ("${res.task.title}") isolation=${res.task.isolationMode}, stage=${res.task.stage}${extras.length ? ` [${extras.join(', ')}]` : ''}.`;
      return okResult(note, res);
    }

    case 'butler_task_list': {
      const tasks = engine.listTasks(args.spaceId || '', { includeEnded: Boolean(args.includeEnded) });
      return okResult(`Listed ${tasks.length} task(s).`, { tasks });
    }

    case 'butler_task_get': {
      const task = engine.getTask(args.taskId);
      if (!task) return errResult('NOT_FOUND', `Task not found: ${args.taskId}`);
      const events = engine.getTaskEvents(args.taskId, 20);
      const appData = resolveAppDataDir();
      const activeConv =
        task.verdictStatus === 'pending' && task.latestVerifierRun?.conversationId
          ? task.latestVerifierRun.conversationId
          : task.latestRun?.conversationId || '';
      const liveActivity = activeConv ? peekConversationActivity(appData, activeConv, { maxActions: 5 }) : null;
      return okResult(`Task ${task.id} (${task.stage}): ${task.title}`, { ...task, events, liveActivity });
    }

    case 'butler_task_diff': {
      const diff = engine.getTaskDiff(args.taskId);
      if (!diff.ok) return errResult('DIFF_UNAVAILABLE', diff.error || 'Task diff unavailable.', { details: diff });
      return okResult(
        `Diff for ${args.taskId}: ${diff.changedFiles.length} file(s), +${diff.totalInsertions}/-${diff.totalDeletions}, dirty=${diff.dirty}, overlaps=${diff.overlaps?.length || 0}.`,
        diff,
      );
    }

    case 'butler_task_land': {
      const action = String(args.action || 'preview');
      if (action === 'rebase') {
        const res = engine.requestTaskRebase(args.taskId, {
          targetRef: args.targetRef || '',
        });
        return okResult(
          `Queued rebase-and-reverify instruction on ${args.taskId} onto ${res.targetRef}.`,
          { ok: true, action: 'rebase', ...res },
        );
      }
      const res = engine.landTask(args.taskId, {
        action: action as 'preview' | 'merge',
        strategy: args.strategy || 'squash',
        targetRef: args.targetRef || '',
        expectedHeadSha: args.expectedHeadSha || '',
        commitMessage: args.commitMessage || '',
        cleanupWorktree: args.cleanupWorktree !== false,
      });
      const text =
        res.action === 'preview'
          ? `Merge preview for ${args.taskId} -> ${res.targetRef}: cleanMerge=${res.cleanMerge}, conflicts=${res.conflictFiles.length}, dirty=${res.dirty}.`
          : `Landed ${args.taskId} onto ${res.targetRef} at ${String(res.landedSha || '').slice(0, 8)}${res.invalidatedSiblings?.length ? ` (${res.invalidatedSiblings.length} sibling task(s) now have conflicts)` : ''}.`;
      return okResult(text, res);
    }

    case 'butler_task_send': {
      const task = engine.sendToTask(args.taskId, args.message, {
        reason: args.reason || 'supplement',
        humanPriority: Boolean(args.humanPriority),
      });
      return okResult(`Queued ${args.reason || 'supplement'} delivery to task ${task.id}.`, task);
    }

    case 'butler_task_answer': {
      const task = engine.answerHumanQuestion(args.taskId, args.answer);
      return okResult(`Recorded answer and queued high-priority wake for task ${task.id}.`, task);
    }

    case 'butler_task_retry': {
      const res = engine.retryTask(args.taskId, { instruction: args.instruction || '' });
      return okResult(`Queued retry run ${res.run.id} for task ${res.task.id}.`, res);
    }

    case 'butler_task_close': {
      const task = engine.closeTask(args.taskId, {
        outcome: args.outcome || 'completed',
        summary: args.summary || '',
        forceSkipVerdict: Boolean(args.forceSkipVerdict),
      });
      let worktreeRelease = null;
      if (args.releaseWorktree && task.worktreePath) {
        const space = engine.getSpace(task.spaceId);
        if (space?.verifiedPrimaryFolder && task.worktreePath !== space.verifiedPrimaryFolder) {
          worktreeRelease = engine.worktrees.release(space.verifiedPrimaryFolder, task.worktreePath, {
            force: Boolean(args.forceReleaseWorktree),
            deleteBranch: Boolean(task.landedSha || args.forceReleaseWorktree),
            landedSha: task.landedSha || '',
          });
        }
      }
      return okResult(`Closed task ${task.id} with outcome=${task.outcome}.`, { task, worktreeRelease });
    }

    case 'butler_worker_report': {
      if (!args.taskId) {
        return errResult('INVALID_ARGUMENT', 'taskId is required when calling butler_worker_report outside a bound worker session.');
      }
      const res = engine.recordWorkerReport({
        taskId: args.taskId,
        runId: args.runId || '',
        status: args.status,
        headline: args.headline || '',
        summary: args.summary || '',
        changed: args.changed || [],
        verified: args.verified || '',
        decision: args.decision || '',
        learnings: args.learnings || [],
        artifacts: args.artifacts || [],
        humanAction: args.humanAction || null,
        prRef: args.prRef || '',
        allowDirty: Boolean(args.allowDirty),
      });

      if (res.completionAccepted === false) {
        const msg =
          res.message ||
          `Report status="ready" rejected (${res.errorCode || 'ACCEPTANCE_FAILED'}). Fix the failing items and report again.`;
        return errResult(res.errorCode || 'ACCEPTANCE_FAILED', msg, {
          retryable: true,
          details: {
            completionAccepted: false,
            nextAction: res.nextAction || 'fix_and_report_again',
            dirtyFiles: res.dirtyFiles || [],
            doneCheckResult: res.doneCheckResult || null,
            taskId: res.task?.id || args.taskId,
            stage: res.task?.stage || '',
          },
        });
      }

      return okResult(
        `Recorded worker report status=${args.status} on ${res.task.id} (stage=${res.task.stage}, reviewTier=${res.reviewTier}).`,
        res,
      );
    }

    case 'butler_worker_ask': {
      if (!args.taskId) {
        return errResult('INVALID_ARGUMENT', 'taskId is required when calling butler_worker_ask outside a bound worker session.');
      }
      const task = engine.getTask(args.taskId);
      if (!task) return errResult('NOT_FOUND', `Task not found: ${args.taskId}`);
      const runId = args.runId || task.latestRun?.id;
      if (!runId) return errResult('INVALID_STATE', `Task ${args.taskId} has no active run to pause.`);
      const updated = engine.markRunWaiting(runId, args.kind, {
        question: args.question,
        options: Array.isArray(args.options) ? args.options : [],
        context: args.context || '',
      });
      return okResult(
        `Slot yielded (${args.kind}) and Butler notified for ${updated.id}. End your turn now and wait for the user's decision.`,
        updated,
      );
    }

    case 'butler_verdict_record': {
      if (!args.taskId) {
        return errResult('INVALID_ARGUMENT', 'taskId is required when calling butler_verdict_record outside a bound verifier session.');
      }
      const task = engine.recordVerdict({
        taskId: args.taskId,
        verdict: args.verdict,
        summary: args.summary,
        findings: args.findings || [],
        verifierRunId: args.verifierRunId || '',
      });
      return okResult(`Recorded verdict=${args.verdict} for task ${task.id}.`, task);
    }

    case 'butler_verdict_claim': {
      const task = engine.claimVerdict(args.taskId);
      return okResult(`Claimed verdict (${task.verdictStatus}) for task ${task.id}.`, task);
    }

    case 'butler_ledger_manage': {
      if (args.action === 'add') {
        const entry = engine.addLedgerEntry({
          spaceId: args.spaceId,
          kind: args.kind,
          content: args.content,
          supersedesId: args.supersedesId || null,
          source: args.source || 'agent',
          operationId: args.operationId || null,
          ttlMs: args.ttlMs ?? null,
        });
        return okResult(`Added ledger entry ${entry.id} (${entry.kind}).`, entry);
      }
      if (args.action === 'resolve') {
        const entry = engine.resolveLedgerEntry(args.entryId, args.status || 'done');
        if (!entry) return errResult('NOT_FOUND', `Ledger entry not found: ${args.entryId}`);
        return okResult(`Updated ledger entry ${entry.id} to status=${entry.status}.`, entry);
      }
      if (args.action === 'list') {
        if (!args.spaceId) return errResult('INVALID_ARGUMENT', 'spaceId is required for ledger list.');
        const entries = engine.listLedger(args.spaceId, {
          includeRecentlyClosed: args.includeRecentlyClosed !== false,
        });
        return okResult(`Listed ${entries.length} ledger entry(ies).`, { entries });
      }
      return errResult('INVALID_ARGUMENT', `Unsupported ledger action: ${args.action}`);
    }

    case 'butler_memory_read': {
      const res = engine.memory.read(args.spaceId, args.file || '');
      if (!res.ok) return errResult(res.kind?.toUpperCase() || 'MEMORY_ERROR', res.error);
      const summary = 'file' in res ? `Read ${res.file} (${res.bytes} bytes).` : `Listed ${res.files.length} memory file(s).`;
      return okResult(summary, res);
    }

    case 'butler_memory_search': {
      const res = engine.memory.search(args.spaceId, args.query || '', { limit: args.limit ?? 5 });
      return okResult(`Found ${res.hits.length} memory match(es) for "${args.query || ''}".`, res);
    }

    case 'butler_memory_write': {
      if (args.delete) {
        const res = engine.memory.delete(args.spaceId, args.file);
        if (!res.ok) return errResult(res.kind?.toUpperCase() || 'MEMORY_ERROR', res.error);
        return okResult(`Deleted memory file ${res.file}.`, res);
      }
      const res = engine.memory.write(args.spaceId, args.file, args.content, {
        baseHash: args.baseHash || '',
        append: Boolean(args.append),
      });
      if (!res.ok) {
        return errResult(res.kind?.toUpperCase() || 'MEMORY_ERROR', res.error, {
          retryable: res.kind === 'version_conflict',
          details: res.currentHash ? { currentHash: res.currentHash } : null,
        });
      }
      return okResult(`${res.created ? 'Created' : 'Updated'} memory file ${res.file} (${res.bytes} bytes).`, res);
    }

    case 'butler_memory_forget': {
      const res = engine.memory.forget(args.spaceId, args.pattern, args.reason || '');
      if (!res.ok) return errResult(res.kind?.toUpperCase() || 'MEMORY_ERROR', res.error);
      return okResult(
        `Recorded forgotten rule and scrubbed ${res.scrubbedLines} matching line(s) across ${res.scrubbedFiles.length} file(s).`,
        res,
      );
    }

    case 'butler_routine_manage': {
      if (args.action === 'create') {
        const routine = engine.createRoutine({
          spaceId: args.spaceId,
          name: args.name,
          description: args.description || '',
          prompt: args.prompt,
          cronExpr: args.cronExpr || '',
          timezone: args.timezone || 'UTC',
          runOnceAtMs: args.runOnceAtMs ?? null,
          modelTier: args.modelTier || 'flash',
        });
        return okResult(`Created routine ${routine.id} ("${routine.name}").`, routine);
      }
      if (args.action === 'list') {
        const routines = engine.listRoutines(args.spaceId || '');
        return okResult(`Listed ${routines.length} routine(s).`, { routines });
      }
      if (args.action === 'toggle') {
        const routine = engine.toggleRoutine(args.routineId, Boolean(args.enabled));
        return okResult(`Routine ${routine.id} enabled=${routine.enabled}.`, routine);
      }
      if (args.action === 'delete') {
        const res = engine.deleteRoutine(args.routineId);
        return okResult(`Deleted routine ${args.routineId}.`, res);
      }
      return errResult('INVALID_ARGUMENT', `Unsupported routine action: ${args.action}`);
    }

    case 'butler_maintenance': {
      if (args.action === 'backup') {
        const res = engine.store.createBackup(args.label || 'manual');
        return okResult(`Created SQLite backup (${res.bytes} bytes).`, res);
      }
      if (args.action === 'consolidate_memory') {
        if (!args.spaceId) return errResult('INVALID_ARGUMENT', 'spaceId is required for consolidate_memory.');
        const res = engine.consolidateMemory(args.spaceId);
        return okResult(
          `Consolidated ${res.consolidated} memory candidate(s) (skipped=${res.skipped}, conflicts=${res.conflicts}).`,
          res,
        );
      }
      if (args.action === 'sweep_worktrees') {
        const space = engine.getSpace(args.spaceId);
        if (!space) return errResult('NOT_FOUND', `Space not found: ${args.spaceId}`);
        if (!space.verifiedPrimaryFolder) {
          return errResult('INVALID_STATE', `Space ${space.id} has no verified primary folder.`);
        }
        const activePaths = engine
          .listTasks('', { includeEnded: false, limit: 500 })
          .map((t) => t.worktreePath)
          .filter(Boolean);
        const res = engine.worktrees.sweepOrphans(space.verifiedPrimaryFolder, activePaths, {
          force: Boolean(args.force),
          landedByPath: buildLandedByPathMap(),
        });
        return okResult(`Worktree sweep completed: ${res.removed.length} removed, ${res.skipped.length} skipped.`, res);
      }
      return errResult('INVALID_ARGUMENT', `Unsupported maintenance action: ${args.action}`);
    }

    default:
      return null;
  }
}

function send(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function handleRequest(req: Record<string, any>): Promise<void> {
  const { id, method, params } = req || {};

  if (method === 'initialize') {
    const clientProto = params?.protocolVersion || '2025-03-26';
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: clientProto,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: {
          name: 'agy-butler-core',
          version: '1.0.0',
        },
      },
    });
  }

  if (method === 'notifications/initialized' || id === undefined) {
    return;
  }

  if (method === 'ping') {
    return send({ jsonrpc: '2.0', id, result: {} });
  }

  if (method === 'tools/list') {
    return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
  }

  if (method === 'tools/call') {
    const toolName = String(params?.name || '');
    const args = (params?.arguments || {}) as Record<string, any>;
    try {
      const result = await handleToolCall(toolName, args);
      if (!result) {
        return send({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Unknown tool: ${toolName}` },
        });
      }
      return send({ jsonrpc: '2.0', id, result });
    } catch (err) {
      const classified = classifyEngineError(err);
      return send({
        jsonrpc: '2.0',
        id,
        result: errResult(classified.code, classified.msg, { retryable: classified.retryable }),
      });
    }
  }

  return send({
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req: Record<string, any>;
  try {
    req = JSON.parse(trimmed);
  } catch (err) {
    process.stderr.write(`[agy-butler-mcp] invalid json: ${(err as Error).message}\n`);
    send({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: `Parse error: ${(err as Error).message}` },
    });
    return;
  }
  handleRequest(req).catch((err) => {
    process.stderr.write(`[agy-butler-mcp] handler error: ${(err as Error)?.message || err}\n`);
    if (req?.id !== undefined) {
      send({
        jsonrpc: '2.0',
        id: req.id,
        error: { code: -32603, message: 'Internal server error' },
      });
    }
  });
});

rl.on('close', () => {
  engine.close();
  process.exit(0);
});

process.on('SIGTERM', () => {
  engine.close();
  process.exit(0);
});
process.on('SIGINT', () => {
  engine.close();
  process.exit(0);
});
