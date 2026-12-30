#!/usr/bin/env bun
/**
 * Antigravity lifecycle hook handler for agy-butler (Bun + TypeScript).
 */
import { Database } from 'bun:sqlite';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { evaluateDoneWhen } from '../lib/done-checks.ts';
import { ButlerEngine, MAX_DONE_CHECK_AUTO_RETRIES } from '../lib/engine.ts';
import { UNTRUSTED_MEMORY_BANNER } from '../lib/memory.ts';
import { resolveDataDir } from '../lib/paths.ts';
import {
  BUTLER_ROUND_BLOCK_AT,
  BUTLER_ROUND_REMIND_AT,
  evaluateButlerPreToolUse,
  evaluateWorkerPreToolUse,
  isFreeCoordinationTool,
  updateRunawayRing,
} from '../lib/runaway-guard.ts';
import type { ConversationBinding, Space } from '../lib/types.ts';

const ROTATION_SOFT_TOKENS = 120_000;
const ROTATION_FALLBACK_BYTES = 420 * 1024;
const RUNAWAY_NUDGE_COOLDOWN_MS = 15000;
const TRANSCRIPT_TAIL_BYTES = 65536;

const STAGE_LABELS_EN: Record<string, string> = {
  needs_approval: 'Needs Approval',
  needs_answer: 'Needs Answer',
  awaiting_review: 'Awaiting Review',
  blocked_failed: 'Blocked',
  working: 'Working',
  queued: 'Queued',
  idle: 'Paused',
  ended: 'Ended',
};

const STAGE_LABELS_ZH: Record<string, string> = {
  needs_approval: '等你批准',
  needs_answer: '等你回答',
  awaiting_review: '待验收',
  blocked_failed: '受阻待处理',
  working: '推进中',
  queued: '排队中',
  idle: '已暂停',
  ended: '已结束',
};

const CJK_RE = /[\u4e00-\u9fff]/;

function resolveIdeLocaleEnv(): string {
  const explicit =
    String(process.env.AGY_BUTLER_LOCALE || '').trim() ||
    String(process.env.ANTIGRAVITY_LOCALE || '').trim();
  if (explicit) return explicit.toLowerCase();
  if (process.env.VSCODE_NLS_CONFIG) {
    try {
      const parsed = JSON.parse(process.env.VSCODE_NLS_CONFIG) as { locale?: string };
      if (parsed?.locale) return String(parsed.locale).trim().toLowerCase();
    } catch {
      // ignore malformed VSCODE_NLS_CONFIG
    }
  }
  return '';
}

function preferChineseFooter(space: Space, taskTitles: string[]): boolean {
  const explicit = resolveIdeLocaleEnv();
  if (explicit.startsWith('zh')) return true;
  if (explicit.startsWith('en')) return false;
  if (CJK_RE.test(space.name) || taskTitles.some((t) => CJK_RE.test(t))) return true;
  const sysLang = String(process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || '').trim().toLowerCase();
  return sysLang.startsWith('zh');
}

function readStdin(): string {
  try {
    return readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function logHookError(dataDir: string, event: string, message: string): void {
  try {
    const logsDir = join(dataDir, 'logs');
    mkdirSync(logsDir, { recursive: true, mode: 0o700 });
    appendFileSync(
      join(logsDir, 'hook-errors.log'),
      `${new Date().toISOString()} [${event}] ${String(message).slice(0, 400)}\n`,
      'utf8',
    );
  } catch {
    // never crash on logging
  }
}

function escapeHtml(str: unknown): string {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escapeMarkdownCell(str: unknown): string {
  return escapeHtml(String(str ?? '').replace(/[\r\n]+/g, ' ').replace(/\|/g, '\\|').trim());
}

/**
 * Fast read-only lookup via bun:sqlite so ordinary non-Butler conversations incur zero write locks.
 */
function getRevokedConversationReasonReadOnly(dbPath: string, conversationId: string): string | null {
  const db = new Database(dbPath, { readonly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    const row = db
      .prepare('SELECT reason FROM revoked_conversations WHERE conversation_id = ? LIMIT 1')
      .get(conversationId) as { reason?: string } | null;
    return row ? String(row.reason || 'Space was deleted.') : null;
  } catch {
    // Table may not exist on pre-v5 databases
    return null;
  } finally {
    db.close();
  }
}

function isRegisteredButlerConversationReadOnly(dbPath: string, conversationId: string): boolean {
  const db = new Database(dbPath, { readonly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    const mainRow = db
      .prepare('SELECT id FROM spaces WHERE main_conversation_id = ? AND archived_at_ms IS NULL LIMIT 1')
      .get(conversationId);
    if (mainRow) return true;
    const runRow = db
      .prepare('SELECT id FROM runs WHERE conversation_id = ? LIMIT 1')
      .get(conversationId);
    return Boolean(runRow);
  } finally {
    db.close();
  }
}

function buildWorkerContract(binding: ConversationBinding, engine: ButlerEngine): string {
  const { role, space, task, run } = binding;
  const lines = [
    `<butler-worker-contract role="${role}" space="${space.id}" task="${task?.id || ''}" run="${run?.id || ''}">`,
    `Space: ${space.name} (${space.id})`,
  ];
  if (task) {
    lines.push(`Task Title: ${task.title}`);
    lines.push(`Goal: ${task.goal}`);
    if (task.scope) lines.push(`Scope: ${task.scope}`);
    lines.push(`Isolation Mode: ${task.isolationMode || 'worktree'}`);
    if (run?.worktreePath || task.worktreePath) {
      lines.push(`Assigned Worktree: ${run?.worktreePath || task.worktreePath}`);
    }
    if (run?.branchName || task.branchName) {
      lines.push(`Assigned Branch: ${run?.branchName || task.branchName}`);
    }
    if (task.baseRef) {
      lines.push(`Base Ref: ${task.baseRef}${task.baseSha ? ` (${task.baseSha.slice(0, 8)})` : ''}`);
    }
    if (Array.isArray(task.writeScopes) && task.writeScopes.length > 0) {
      lines.push(`Write Scopes: ${task.writeScopes.join(', ')}`);
    }
    if (Array.isArray(task.doneWhen) && task.doneWhen.length > 0) {
      lines.push('done_when:');
      for (const item of task.doneWhen) {
        lines.push(`- ${typeof item === 'string' ? item : JSON.stringify(item)}`);
      }
    }
  }

  if (space.instructions) {
    lines.push(`Space Instructions:\n${space.instructions.slice(0, 1200)}`);
  }

  try {
    const ledger = engine
      .listLedger(space.id, { includeRecentlyClosed: false })
      .filter((e) => e.kind === 'constraint' || e.kind === 'correction')
      .slice(0, 8);
    if (ledger.length > 0) {
      let budget = 600;
      const items: string[] = [];
      for (const e of ledger) {
        const entryLine = `- [${e.kind}] ${e.content}`;
        if (entryLine.length > budget) break;
        items.push(entryLine);
        budget -= entryLine.length + 1;
      }
      if (items.length > 0) {
        lines.push('Active Space Constraints & Corrections:', ...items);
      }
    }
  } catch {
    // non-fatal
  }

  if (task) {
    try {
      const q = `${task.title} ${task.scope || ''} ${task.goal.slice(0, 120)}`.trim();
      const searchRes = engine.memory.search(space.id, q, { limit: 3 });
      if (searchRes.ok && searchRes.hits.length > 0) {
        let budget = 1100;
        const snippets: string[] = [];
        for (const h of searchRes.hits) {
          const piece = `- ${h.file}: ${h.excerpt.replace(/\n+/g, ' ').slice(0, 320)}`;
          if (piece.length > budget) break;
          snippets.push(piece);
          budget -= piece.length + 1;
        }
        if (snippets.length > 0) {
          lines.push('Relevant Space Memory:', UNTRUSTED_MEMORY_BANNER, ...snippets);
        }
      }
    } catch {
      // non-fatal
    }
  }

  if (role === 'verifier') {
    lines.push(
      'Role Contract (Independent Read-Only Verifier):',
      '- Strictly read-only: never edit repository files or run mutating shell commands.',
      '- Shell commands are automatically anchored to the assigned worktree; inspect real git diff, tests, and every done_when check directly.',
      '- Record your verdict via MCP server "agy-butler_core":',
      '  call_mcp_tool(ServerName="agy-butler_core", ToolName="butler_verdict_record", Arguments={ verdict: "passed"|"rejected", summary: "...", findings: ["..."] })',
      '  (taskId and verifierRunId are auto-injected when omitted.)',
    );
  } else {
    const wtNote =
      task?.isolationMode === 'worktree' && task.worktreePath
        ? `- Work strictly inside "${task.worktreePath}". Always pass absolute paths under that worktree for write_file/edit_file; run_command calls are auto-anchored inside it. Stage and commit cleanly on branch "${task.branchName}" before reporting ready.`
        : '- Stay strictly within the assigned scope and verify every done_when criterion before reporting ready.';
    lines.push(
      'Role Contract (Butler Worker):',
      wtNote,
      '- Report status via MCP server "agy-butler_core" (taskId and runId are auto-injected when omitted):',
      '  • Ready / Blocked / Progress: call_mcp_tool(ServerName="agy-butler_core", ToolName="butler_worker_report", Arguments={ status: "ready"|"blocked"|"failed"|"progress", headline: "one-line plain outcome", changed: ["..."], verified: "commands/tests run", learnings: ["optional durable repo facts"] })',
      '  • Need Human Decision: call_mcp_tool(ServerName="agy-butler_core", ToolName="butler_worker_ask", Arguments={ kind: "waiting_answer"|"waiting_approval", question: "...", options: ["..."] }) — then END YOUR TURN IMMEDIATELY.',
      '- Never touch Butler internal storage, never commit secrets, and never force-push.',
    );
  }
  lines.push('</butler-worker-contract>');
  return lines.join('\n');
}

function readBoundedTail(filePath: string, maxBytes = TRANSCRIPT_TAIL_BYTES): string {
  if (!filePath || !existsSync(filePath)) return '';
  let fd: number | null = null;
  try {
    const size = statSync(filePath).size;
    if (size <= 0) return '';
    const toRead = Math.min(size, maxBytes);
    const offset = Math.max(0, size - toRead);
    const buf = Buffer.allocUnsafe(toRead);
    fd = openSync(filePath, 'r');
    const bytesRead = readSync(fd, buf, 0, toRead, offset);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

/* eslint-disable @typescript-eslint/no-explicit-any */
function inspectTranscriptTail(transcriptPath: string) {
  const result = {
    hasPendingToolCall: false,
    latestContextTokens: 0,
    latestCheckpointStep: -1,
  };
  const tail = readBoundedTail(transcriptPath, TRANSCRIPT_TAIL_BYTES);
  if (!tail) return result;

  const lines = tail.trim().split('\n');
  let sawPlanner = false;

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const obj = JSON.parse(line) as Record<string, any>;
      const typeUpper = String(obj?.type || '').toUpperCase();

      if (typeUpper === 'CHECKPOINT' || typeUpper.includes('CHECKPOINT')) {
        const stepIdx = Number(obj?.step_index ?? obj?.stepIndex ?? obj?.index ?? i);
        if (Number.isFinite(stepIdx) && stepIdx > result.latestCheckpointStep) {
          result.latestCheckpointStep = stepIdx;
        }
      }

      const isPlanner = typeUpper === 'PLANNER_RESPONSE' || Boolean(obj?.plannerResponse);
      if (isPlanner) {
        if (!sawPlanner) {
          sawPlanner = true;
          const toolCalls = obj?.plannerResponse?.toolCalls || obj?.tool_calls || obj?.toolCalls;
          result.hasPendingToolCall = Array.isArray(toolCalls) && toolCalls.length > 0;
        }
        if (result.latestContextTokens === 0) {
          const u = obj?.usage || obj?.plannerResponse?.usage || obj?.metrics || obj;
          const input = Number(u?.input_tokens ?? u?.inputTokens ?? u?.promptTokens ?? 0) || 0;
          const cacheRead = Number(u?.cache_read_tokens ?? u?.cacheReadTokens ?? u?.cachedContentTokenCount ?? 0) || 0;
          const total = input + cacheRead;
          if (total > 0) result.latestContextTokens = total;
        }
      }
    } catch {
      // skip partial first line from tail slice
    }
  }
  return result;
}

function buildMainChatFooterMarkdown(engine: ButlerEngine, space: Space): string {
  const tasks = engine.listTasks(space.id, { includeEnded: false, limit: 20 });
  const needsMe = tasks.filter(
    (t) =>
      Boolean(t.latestRun?.stallReason) ||
      ['needs_approval', 'needs_answer', 'blocked_failed'].includes(t.stage) ||
      (t.stage === 'awaiting_review' && t.verdictStatus !== 'pending'),
  );
  const active = tasks.filter((t) => !needsMe.some((n) => n.id === t.id));

  if (needsMe.length === 0 && active.length === 0 && !space.pausedAtMs) {
    return '';
  }

  const safeName = escapeHtml(String(space.name || '').replace(/[\r\n]+/g, ' '));
  const isZh = preferChineseFooter(space, tasks.map((t) => t.title));
  const labels = isZh ? STAGE_LABELS_ZH : STAGE_LABELS_EN;
  const clauses: string[] = [];
  if (needsMe.length > 0) clauses.push(isZh ? `${needsMe.length} 件事等你处理` : `${needsMe.length} need attention`);
  if (active.length > 0) clauses.push(isZh ? `${active.length} 个任务推进中` : `${active.length} active`);
  if (space.pausedAtMs) clauses.push(isZh ? '空间已暂停' : 'paused');
  const summaryTitle = isZh
    ? `管家 · ${safeName}：${clauses.join('，') || '暂无进行中任务'}`
    : `Butler · ${safeName}: ${clauses.join(', ') || 'no active tasks'}`;

  const rows: string[] = [];
  for (const t of tasks.slice(0, 8)) {
    const label =
      t.stage === 'awaiting_review' && t.verdictStatus === 'pending'
        ? isZh ? '独立核验中' : 'Verifying'
        : t.latestRun?.stallReason
          ? isZh ? '进展停滞' : 'Stalled'
          : labels[t.stage] || t.stage;
    const branch = t.branchName ? `\`${escapeMarkdownCell(t.branchName)}\`` : '—';
    const rawNote = t.latestRun?.stallReason
      ? t.latestRun.stallReason
      : t.humanQuestion?.question
        ? t.humanQuestion.question.slice(0, 64)
        : t.verdictStatus === 'passed'
          ? isZh ? '独立核验已通过，可预演合入' : 'Verification passed, ready to land'
          : t.verdictStatus === 'rejected'
            ? `${isZh ? '核验打回：' : 'Rejected: '}${(t.verdict?.summary || '').slice(0, 52)}`
            : (t.latestReport?.headline || t.latestReport?.summary || '—').slice(0, 64);
    rows.push(`| ${escapeMarkdownCell(label)} | ${escapeMarkdownCell(t.title)} | ${branch} | ${escapeMarkdownCell(rawNote)} |`);
  }

  const lines = [
    '<details>',
    `<summary>${summaryTitle}</summary>`,
    '',
    isZh ? '打开指挥台：[Butler](sidecar://agy-butler/butler/)' : 'Open Command Center: [Butler](sidecar://agy-butler/butler/)',
  ];
  if (rows.length > 0) {
    lines.push(
      '',
      isZh ? '| 状态 | 任务 | 分支 | 当前进展 |' : '| Status | Task | Branch | Progress |',
      '| --- | --- | --- | --- |',
      ...rows,
    );
  }
  lines.push('', '</details>');
  return lines.join('\n');
}

function handleEvent(engine: ButlerEngine, binding: ConversationBinding, payload: Record<string, any>, dataDir: string): Record<string, unknown> {
  const event = String(payload.hookEventName || '');
  const convId = String(payload.conversationId || '');
  const nowMs = Date.now();

  if (event === 'SessionStart') {
    const runId = binding.run?.id || '';
    engine.store.atomic(() => {
      const prev = engine.getHookTurnState(convId);
      engine.saveHookTurnState({
        ...prev,
        role: binding.role,
        contractInjected: true,
        contractRunId: runId,
      });
    });

    if (binding.role === 'main_chat') {
      const stateBlock = engine.buildButlerStateBlock(convId, { forceFull: true, commitBaseline: true });
      if (!stateBlock) return {};
      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: stateBlock,
              metadata: { source: 'agy-butler:session-start' },
            },
          },
        ],
      };
    }
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: buildWorkerContract(binding, engine),
            metadata: { source: 'agy-butler:worker-start' },
          },
        },
      ],
    };
  }

  if (event === 'PreInvocation') {
    const invNum = Number(payload.invocationNum ?? 0);
    const turnKey = `inv:${payload.initialNumSteps ?? 0}:${invNum === 0 ? 'start' : 'cont'}`;
    const steps: Array<Record<string, unknown>> = [];
    const currentRunId = binding.run?.id || '';
    const transcriptInfo = inspectTranscriptTail(String(payload.transcriptPath || ''));

    const { pendingNudge, needsContractFallback, lastNudgeAtMs, compactedSinceLast } = engine.store.atomic(() => {
      const prevState = engine.getHookTurnState(convId);
      const pending = prevState.pendingNudge || '';
      const runChanged = Boolean(currentRunId && prevState.contractRunId && prevState.contractRunId !== currentRunId);
      const needFallback = !prevState.contractInjected || runChanged;
      const isNewTurn = invNum === 0 || prevState.role !== binding.role;
      const compacted =
        transcriptInfo.latestCheckpointStep >= 0 &&
        transcriptInfo.latestCheckpointStep > prevState.lastCheckpointStep;

      engine.saveHookTurnState({
        conversationId: convId,
        role: binding.role,
        turnKey,
        countedToolRounds: isNewTurn ? 0 : prevState.countedToolRounds,
        firstLookupIntercepted: isNewTurn ? false : prevState.firstLookupIntercepted,
        ring: isNewTurn ? [] : prevState.ring,
        lastNudgeAtMs: prevState.lastNudgeAtMs || 0,
        pendingNudge: '',
        contractInjected: true,
        contractRunId: currentRunId || prevState.contractRunId || '',
        lastToolInvocationNum: isNewTurn ? -1 : prevState.lastToolInvocationNum,
        lastCheckpointStep: compacted ? transcriptInfo.latestCheckpointStep : prevState.lastCheckpointStep,
      });

      return {
        pendingNudge: pending,
        needsContractFallback: needFallback,
        lastNudgeAtMs: prevState.lastNudgeAtMs || 0,
        compactedSinceLast: compacted,
      };
    });

    if (binding.role === 'main_chat') {
      const stateBlock = engine.buildButlerStateBlock(convId, {
        forceFull: needsContractFallback || compactedSinceLast,
        commitBaseline: true,
      });
      if (stateBlock) {
        steps.push({
          systemMessage: {
            systemMessage: stateBlock,
            metadata: {
              source: compactedSinceLast
                ? 'agy-butler:post-compact-recovery'
                : needsContractFallback
                  ? 'agy-butler:session-start'
                  : 'agy-butler:delta',
            },
          },
        });
      }
      if (pendingNudge) {
        steps.push({
          systemMessage: {
            systemMessage: pendingNudge,
            metadata: { source: 'agy-butler:guardrail-reminder' },
          },
        });
      }

      const cooledDown = nowMs - lastNudgeAtMs > 10 * 60 * 1000;
      if (cooledDown) {
        let shouldWarn = false;
        let metricLabel = '';
        if (transcriptInfo.latestContextTokens >= ROTATION_SOFT_TOKENS) {
          shouldWarn = true;
          metricLabel = `~${Math.round(transcriptInfo.latestContextTokens / 1000)}K tokens used`;
        } else if (transcriptInfo.latestContextTokens === 0 && payload.transcriptPath && existsSync(payload.transcriptPath)) {
          try {
            const size = statSync(payload.transcriptPath).size;
            if (size >= ROTATION_FALLBACK_BYTES) {
              shouldWarn = true;
              metricLabel = `transcript reached ${Math.round(size / 1024)} KiB`;
            }
          } catch {
            // ignore
          }
        }
        if (shouldWarn) {
          steps.push({
            systemMessage: {
              systemMessage: `[Butler Rotation Notice] Main Chat context is growing long (${metricLabel}). Consider calling butler_space_rotate(spaceId="${binding.space.id}") at a natural pause to hand off cleanly to a fresh Main Chat.`,
              metadata: { source: 'agy-butler:rotation-hint' },
            },
          });
          engine.store.atomic(() => {
            const cur = engine.getHookTurnState(convId);
            engine.saveHookTurnState({ ...cur, lastNudgeAtMs: nowMs });
          });
        }
      }
      return steps.length > 0 ? { injectSteps: steps } : {};
    }

    engine.touchRunActivity(convId);
    if (needsContractFallback || compactedSinceLast) {
      steps.push({
        systemMessage: {
          systemMessage: buildWorkerContract(binding, engine),
          metadata: { source: compactedSinceLast ? 'agy-butler:worker-post-compact' : 'agy-butler:worker-start-fallback' },
        },
      });
    }
    if (pendingNudge) {
      steps.push({
        systemMessage: {
          systemMessage: pendingNudge,
          metadata: { source: 'agy-butler:runaway-nudge' },
        },
      });
    }
    return steps.length > 0 ? { injectSteps: steps } : {};
  }

  if (event === 'PreToolUse') {
    const toolName = String(payload.toolCall?.name || payload.tool_name || '');
    const toolArgs = (payload.toolCall?.args || payload.tool_input || {}) as Record<string, unknown>;
    const invNum = Number(payload.invocationNum ?? -1);
    const cwd = String(payload.cwd || '');

    if (binding.role === 'main_chat') {
      const res = engine.store.atomic(() => {
        const turnState = engine.getHookTurnState(convId);
        const evalRes = evaluateButlerPreToolUse({
          toolName,
          toolArgs,
          turnState,
          dataDir,
          cwd,
          boundSpaceId: binding.space.id,
        });
        // Parallel read_file calls issued in the same model invocation count as 1 round instead of penalizing batching.
        const sameReadBatch = toolName === 'read_file' && invNum >= 0 && turnState.lastToolInvocationNum === invNum;
        const nextRounds = turnState.countedToolRounds + (evalRes.counted && !sameReadBatch ? 1 : 0);
        const queuedReminder =
          evalRes.decision === 'allow' && evalRes.reminder ? evalRes.reminder : turnState.pendingNudge;
        engine.saveHookTurnState({
          ...turnState,
          role: 'main_chat',
          countedToolRounds: nextRounds,
          firstLookupIntercepted: turnState.firstLookupIntercepted || Boolean(evalRes.markFirstLookupIntercepted),
          pendingNudge: queuedReminder,
          lastToolInvocationNum: invNum >= 0 ? invNum : turnState.lastToolInvocationNum,
        });
        return evalRes;
      });

      if (res.decision === 'deny' || res.decision === 'force_ask') {
        return { decision: res.decision, reason: res.reason };
      }
      if (res.overwrite) {
        return { overwrite: res.overwrite };
      }
      return {};
    }

    engine.touchRunActivity(convId);
    const worktreePath = binding.run?.worktreePath || binding.task?.worktreePath || '';
    const res = evaluateWorkerPreToolUse({
      toolName,
      toolArgs,
      worktreePath,
      dataDir,
      cwd,
      role: binding.role,
      boundSpaceId: binding.space.id,
      boundTaskId: binding.task?.id || '',
      boundRunId: binding.run?.id || '',
      taskEnded: binding.task?.stage === 'ended',
      taskOutcome: binding.task?.outcome || '',
      runEnded: binding.run?.status === 'ended',
      isolationMode: binding.task?.isolationMode || 'worktree',
    });

    if (res.decision === 'force_ask' && res.highImpactLabel && binding.run && binding.task?.stage !== 'ended') {
      try {
        engine.markRunWaiting(binding.run.id, 'waiting_approval', {
          question: `Approval required for high-impact operation: ${res.highImpactLabel}`,
          options: ['Approve', 'Deny and stop'],
          context: String(toolArgs?.CommandLine || '').slice(0, 260),
        });
      } catch {
        // non-fatal
      }
      return { decision: 'force_ask', reason: res.reason };
    }

    if (res.decision === 'deny' || res.decision === 'force_ask') {
      return { decision: res.decision, reason: res.reason };
    }
    if (res.overwrite) {
      return { overwrite: res.overwrite };
    }
    return {};
  }

  if (event === 'PostToolUse') {
    const toolName = String(payload.toolCall?.name || payload.tool_name || '');
    const toolArgs = (payload.toolCall?.args || payload.tool_input || {}) as Record<string, unknown>;
    const resultText = String(payload.result ?? '');
    const errorText = String(payload.error ?? '');
    const invNum = Number(payload.invocationNum ?? -1);

    if (binding.role === 'main_chat') {
      engine.store.atomic(() => {
        const turnState = engine.getHookTurnState(convId);
        let nextPending = turnState.pendingNudge;
        if (
          !isFreeCoordinationTool(toolName, toolArgs) &&
          turnState.countedToolRounds >= BUTLER_ROUND_REMIND_AT &&
          turnState.countedToolRounds < BUTLER_ROUND_BLOCK_AT
        ) {
          nextPending = `[Butler RoundBudget] Used ${turnState.countedToolRounds}/${BUTLER_ROUND_BLOCK_AT - 1} direct tool calls in this coordinator turn. Delegate remaining investigation or implementation to a worker.`;
        }
        engine.saveHookTurnState({
          ...turnState,
          role: 'main_chat',
          pendingNudge: nextPending,
          lastToolInvocationNum: invNum >= 0 ? invNum : turnState.lastToolInvocationNum,
        });
      });
      return {};
    }

    if (binding.run?.status === 'waiting_approval') {
      engine.resumeWaitingApprovalRun(binding.run.id);
    } else {
      engine.touchRunActivity(convId);
    }

    let overlapWarning = '';
    if (binding.role === 'worker' && binding.task && (toolName === 'write_file' || toolName === 'edit_file')) {
      const worktreePath = binding.run?.worktreePath || binding.task.worktreePath || '';
      const rawPath = String(toolArgs?.Path || '');
      if (worktreePath && rawPath) {
        try {
          const rel = relative(resolve(worktreePath), resolve(worktreePath, rawPath));
          if (rel && !rel.startsWith('..')) {
            const overlaps = engine.recordTouchedFiles(binding.task.id, [rel]);
            if (overlaps.length > 0) {
              const peerList = overlaps.map((o) => `"${o.title}" (${o.overlappingPaths.join(', ')})`).join('; ');
              overlapWarning = `[Butler Overlap Notice] The file you just edited overlaps with other active task(s): ${peerList}. Keep edits tightly scoped and watch for merge conflicts before committing.`;
            }
          }
        } catch {
          // non-fatal
        }
      }
    }

    engine.store.atomic(() => {
      const turnState = engine.getHookTurnState(convId);
      const { ring, nudge } = updateRunawayRing(turnState.ring, {
        toolName,
        toolArgs,
        result: resultText,
        error: errorText,
      });
      const shouldQueueRunaway = Boolean(nudge) && nowMs - (turnState.lastNudgeAtMs || 0) >= RUNAWAY_NUDGE_COOLDOWN_MS;
      const nextPending = shouldQueueRunaway ? nudge : overlapWarning || turnState.pendingNudge;
      engine.saveHookTurnState({
        ...turnState,
        role: binding.role,
        ring,
        pendingNudge: nextPending,
        lastNudgeAtMs: shouldQueueRunaway ? nowMs : turnState.lastNudgeAtMs,
        lastToolInvocationNum: invNum >= 0 ? invNum : turnState.lastToolInvocationNum,
      });
    });
    return {};
  }

  if (event === 'PostInvocation') {
    if (binding.role !== 'main_chat') return {};
    if (process.env.AGY_BUTLER_CHAT_FOOTER === '0') return {};
    const invNum = Number(payload.invocationNum ?? -1);
    const turnState = engine.getHookTurnState(convId);
    if (invNum >= 0 && turnState.lastToolInvocationNum === invNum) return {};
    if (inspectTranscriptTail(String(payload.transcriptPath || '')).hasPendingToolCall) return {};

    const md = buildMainChatFooterMarkdown(engine, binding.space);
    if (!md) return {};
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: '',
            metadata: { user_markdown: md },
          },
        },
      ],
    };
  }

  if (event === 'Stop') {
    if (payload.fullyIdle === false) return {};
    const task = binding.task;
    const run = binding.run;
    if (!task || !run) return {};

    const reason = String(payload.terminationReason || '');
    const normalCompletion = !reason || reason === 'NO_TOOL_CALL';

    if (binding.role === 'verifier') {
      if (normalCompletion && task.verdictStatus === 'pending' && !payload.continuationActive) {
        return {
          decision: 'continue',
          reason:
            '[Butler Verifier Gate] Record your independent verdict via butler_verdict_record(verdict, summary, findings) before ending this session.',
        };
      }
      if (run.status === 'running') {
        engine.markRunEnded(run.id, reason && !normalCompletion ? `stopped:${reason}` : '');
      }
      if (task.verdictStatus === 'pending') {
        engine.enqueueEffect({
          kind: 'relay_to_butler',
          dedupeKey: `verifier_stop:${run.id}`,
          spaceId: binding.space.id,
          taskId: task.id,
          priority: 85,
          payload: {
            spaceId: binding.space.id,
            taskId: task.id,
            event: 'verifier_idle_without_verdict',
            summary: `Independent verifier ended without submitting a verdict (${reason || 'natural end'}); inspect the session or re-run verification.`,
          },
        });
      }
      return {};
    }

    if (binding.role === 'worker' && task.stage === 'working' && run.status === 'running') {
      const baseDir = run.worktreePath || task.worktreePath || '';
      if (normalCompletion && Array.isArray(task.doneWhen) && task.doneWhen.length > 0) {
        const check = evaluateDoneWhen(task.doneWhen, baseDir, {
          maxCommandTimeoutMs: 7000,
          totalCommandBudgetMs: 9000,
          dataDir,
        });
        if (!check.allMachinePassed && !payload.continuationActive && run.doneCheckRetries < MAX_DONE_CHECK_AUTO_RETRIES) {
          engine.incrementDoneCheckRetry(run.id);
          const failures = check.machineResults
            .filter((r) => !r.passed)
            .map((r) => `${r.label}: ${r.detail}`)
            .join('; ');
          return {
            decision: 'continue',
            reason: `[Butler done_when Gate] Machine checks failed (${failures}). Fix them, commit cleanly, and call butler_worker_report(status="ready").`,
          };
        }
      }

      if (normalCompletion && !payload.continuationActive && run.doneCheckRetries < 1) {
        engine.incrementDoneCheckRetry(run.id);
        return {
          decision: 'continue',
          reason:
            '[Butler Stop Gate] Submit your structured status via butler_worker_report(status="ready"|"blocked"|"waiting") before finishing.',
        };
      }

      engine.markRunEnded(run.id, reason && !normalCompletion ? `stopped:${reason}` : '', {
        markTaskBlockedIfWorking: true,
      });
      engine.enqueueEffect({
        kind: 'relay_to_butler',
        dedupeKey: `silent_stop:${run.id}`,
        spaceId: binding.space.id,
        taskId: task.id,
        priority: 80,
        payload: {
          spaceId: binding.space.id,
          taskId: task.id,
          event: normalCompletion ? 'silent_stop' : `stopped:${reason}`,
          summary: `Worker thread ended without submitting a formal report (${reason || 'natural end'}); inspect artifacts or retry.`,
        },
      });
    }

    return {};
  }

  return {};
}

function main(): void {
  const raw = readStdin();
  let payload: Record<string, any> | null = null;
  try {
    payload = raw ? (JSON.parse(raw) as Record<string, any>) : {};
  } catch (err) {
    const defaultDataDir = resolveDataDir();
    if (existsSync(join(defaultDataDir, 'butler.sqlite')) && raw && raw.includes('PreToolUse')) {
      process.stdout.write(
        JSON.stringify({
          decision: 'deny',
          reason: `[Butler Safety Fallback] Malformed PreToolUse hook payload (${(err as Error)?.message || 'parse error'}); failing closed.`,
        }),
      );
      return;
    }
    process.stdout.write('{}');
    return;
  }

  const event = String(payload?.hookEventName || '');
  const convId = String(payload?.conversationId || '');
  if (!convId || !event) {
    process.stdout.write('{}');
    return;
  }

  const dataDir = resolveDataDir({ transcriptPath: String(payload?.transcriptPath || '') });
  const dbPath = join(dataDir, 'butler.sqlite');

  if (!existsSync(dbPath)) {
    process.stdout.write('{}');
    return;
  }

  let engine: ButlerEngine | null = null;
  let resolvedNonButler = false;
  try {
    const revokedReason = getRevokedConversationReasonReadOnly(dbPath, convId);
    if (revokedReason !== null) {
      if (event === 'PreToolUse') {
        process.stdout.write(
          JSON.stringify({
            decision: 'deny',
            reason: `[Butler Space Deleted] ${revokedReason} Stop immediately and end your turn without invoking any tools.`,
          }),
        );
      } else if (event === 'SessionStart' || event === 'PreInvocation' || event === 'BeforeAgent' || event === 'UserPromptSubmit') {
        process.stdout.write(
          JSON.stringify({
            injectSteps: [
              {
                systemMessage: {
                  systemMessage: `<butler-stop-fence>\n${revokedReason}\nDo not execute any tools or modify any files. End your turn immediately.\n</butler-stop-fence>`,
                  metadata: { source: 'agy-butler:revoked' },
                },
              },
            ],
          }),
        );
      } else {
        process.stdout.write('{}');
      }
      return;
    }

    if (!isRegisteredButlerConversationReadOnly(dbPath, convId)) {
      resolvedNonButler = true;
      process.stdout.write('{}');
      return;
    }

    engine = new ButlerEngine(dataDir);
    const binding = engine.findSpaceByConversation(convId);
    if (!binding) {
      resolvedNonButler = true;
      process.stdout.write('{}');
      return;
    }

    const output = handleEvent(engine, binding, payload || {}, dataDir);
    process.stdout.write(JSON.stringify(output || {}));
  } catch (err) {
    logHookError(dataDir, event, (err as Error)?.stack || (err as Error)?.message || String(err));
    if (event === 'PreToolUse' && !resolvedNonButler) {
      process.stdout.write(
        JSON.stringify({
          decision: 'deny',
          reason: `[Butler Safety Fallback] Guardrail check encountered an internal error (${(err as Error)?.message || 'unknown'}); failing closed to protect Space integrity.`,
        }),
      );
    } else {
      process.stdout.write('{}');
    }
  } finally {
    if (engine) {
      try {
        engine.close();
      } catch {
        // ignore
      }
    }
  }
}

main();
