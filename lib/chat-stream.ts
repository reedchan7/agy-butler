import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { transcriptPathFor } from './paths.ts';

const MAX_CHAT_BYTES = 1_572_864; // 1.5 MiB bounded tail
const MAX_EXPANDED_CHAT_BYTES = 6_291_456; // 6 MiB salvage ceiling for oversized final JSONL records

export interface ChatToolStep {
  step: number;
  tool: string;
  label: string;
  target: string;
  taskId?: string;
}

export interface ChatMessageItem {
  id: string;
  role: 'user' | 'assistant' | 'milestone';
  text: string;
  timestampMs: number;
  model?: string;
  tools?: ChatToolStep[];
  linkedTaskIds?: string[];
  artifacts?: string[];
}

export interface ChatStreamSnapshot {
  available: boolean;
  conversationId: string;
  model: string;
  stepCount: number;
  contextTokens: number;
  outputTokens: number;
  currentAction: string;
  messages: ChatMessageItem[];
  truncated?: boolean;
  readError?: string;
  hash: string;
}

function readTailUtf8(
  filePath: string,
  maxBytes = MAX_CHAT_BYTES,
): { text: string; truncated: boolean; error?: string } {
  if (!filePath || !existsSync(filePath)) return { text: '', truncated: false };
  let fd: number | null = null;
  try {
    const size = statSync(filePath).size;
    if (size <= 0) return { text: '', truncated: false };
    fd = openSync(filePath, 'r');

    let windowBytes = Math.min(size, maxBytes);
    while (true) {
      const offset = Math.max(0, size - windowBytes);
      const buf = Buffer.allocUnsafe(windowBytes);
      const bytesRead = readSync(fd, buf, 0, windowBytes, offset);
      const raw = buf.subarray(0, bytesRead).toString('utf8');
      if (offset === 0) {
        return { text: raw, truncated: false };
      }
      const nl = raw.indexOf('\n');
      if (nl >= 0) {
        const after = raw.slice(nl + 1);
        if (after.trim().length > 0) {
          return { text: after, truncated: true };
        }
      }
      // Last JSONL line itself exceeded current window: expand backward up to ceiling to salvage complete records
      if (windowBytes >= size || windowBytes >= MAX_EXPANDED_CHAT_BYTES) {
        // Best-effort: return any complete line before the oversized tail, or raw if single line
        const lastNl = raw.lastIndexOf('\n');
        return {
          text: lastNl > 0 ? raw.slice(raw.indexOf('\n') + 1, lastNl) : raw,
          truncated: true,
        };
      }
      windowBytes = Math.min(size, Math.min(windowBytes * 2, MAX_EXPANDED_CHAT_BYTES));
    }
  } catch (err) {
    return { text: '', truncated: false, error: (err as Error)?.message || String(err) };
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

function resolveTranscriptFile(appDataDir: string, conversationId: string): string | null {
  const candidates = [
    transcriptPathFor(appDataDir, conversationId),
    transcriptPathFor(join(homedir(), '.gemini', 'antigravity'), conversationId),
    transcriptPathFor(join(homedir(), '.gemini', 'antigravity-cli'), conversationId),
  ];
  for (const compactPath of candidates) {
    if (!compactPath) continue;
    const fullPath = join(dirname(compactPath), 'transcript_full.jsonl');
    if (existsSync(fullPath)) return fullPath;
    if (existsSync(compactPath)) return compactPath;
  }
  return null;
}

function unquote(val: unknown): string {
  if (typeof val !== 'string') return '';
  const t = val.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    try {
      const p = JSON.parse(t);
      if (typeof p === 'string') return p;
    } catch {
      return t.slice(1, -1);
    }
  }
  return t;
}

function parseJsonLoose(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw !== 'string') return {};
  try {
    const first = JSON.parse(raw);
    if (typeof first === 'string') return JSON.parse(first) as Record<string, unknown>;
    if (first && typeof first === 'object') return first as Record<string, unknown>;
  } catch {
    // ignore
  }
  return {};
}

function extractUserText(raw: string): string {
  const reqMatch = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(raw);
  let text = reqMatch ? reqMatch[1].trim() : raw.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '').trim();
  // Strip Butler internal routing prefixes for clean conversational bubbles
  text = text
    .replace(/^\[Butler\s+(?:user_reply|supplement|rebase|answer)\]\s*\n?/i, '')
    .replace(/^\[Human (?:Answer|Decision)\]\s*\n?/i, '')
    .replace(/^\[Retry Requested\]\s*\n?/i, '')
    .trim();
  return text;
}

function isInternalBootstrapPrompt(text: string): { kind: 'init' | 'rotation' | 'kickoff' | null; summary?: string } {
  if (/^Initialized Butler Main Chat for Space\s+"/i.test(text)) {
    return { kind: 'init' };
  }
  if (/^Main Chat rotated cleanly for Space\s+"/i.test(text)) {
    return { kind: 'rotation', summary: 'Context rotated — Handoff checkpoint loaded' };
  }
  if (/^Start executing task\s+"|^Start independent read-only verification for task\s+"/i.test(text)) {
    return { kind: 'kickoff' };
  }
  return { kind: null };
}

/* eslint-disable @typescript-eslint/no-explicit-any */
function describeToolCall(tc: Record<string, any>, step: number): ChatToolStep | null {
  let tool = String(tc?.name || tc?.tool_name || 'tool');
  if (tool === 'update_focus' || tool === 'update_steps') return null;

  const args = (tc?.args || tc?.arguments || {}) as Record<string, unknown>;
  let target = '';
  let label = tool;
  let taskId: string | undefined;

  if (tool === 'call_mcp_tool') {
    const fn = unquote(args.ToolName || args.toolName) || 'mcp_tool';
    const parsedArgs = parseJsonLoose(args.Arguments || args.arguments);
    tool = fn;
    if (typeof parsedArgs.taskId === 'string') taskId = parsedArgs.taskId;

    if (fn === 'butler_task_dispatch') {
      const title = String(parsedArgs.title || '').slice(0, 60);
      label = title ? `Dispatched "${title}"` : 'Dispatched task';
      target = title;
    } else if (fn === 'butler_ledger_manage') {
      const act = String(parsedArgs.action || 'update');
      label = act === 'add' ? 'Updated Working Ledger' : `Ledger (${act})`;
      target = String(parsedArgs.content || '').slice(0, 60);
    } else if (fn === 'butler_memory_write') {
      const file = String(parsedArgs.file || 'memory');
      label = `Updated memory ${file}`;
      target = file;
    } else if (fn === 'butler_memory_search' || fn === 'butler_memory_read') {
      label = 'Checked project memory';
      target = String(parsedArgs.query || parsedArgs.file || '').slice(0, 50);
    } else if (fn === 'butler_task_answer') {
      label = 'Sent answer to thread';
      target = taskId || '';
    } else if (fn === 'butler_task_land') {
      const act = String(parsedArgs.action || 'preview');
      label = act === 'merge' ? 'Landed branch' : act === 'rebase' ? 'Requested rebase' : 'Previewed merge diff';
      target = taskId || '';
    } else if (fn === 'butler_task_diff') {
      label = 'Inspected worktree diff';
      target = taskId || '';
    } else if (fn === 'butler_verdict_claim') {
      label = 'Claimed independent verdict';
      target = taskId || '';
    } else if (fn === 'butler_verdict_record') {
      label = `Recorded verdict (${String(parsedArgs.verdict || '')})`;
      target = taskId || '';
    } else if (fn === 'butler_worker_report') {
      label = `Reported status (${String(parsedArgs.status || '')})`;
      target = String(parsedArgs.headline || '').slice(0, 60);
    } else if (fn === 'butler_worker_ask') {
      label = 'Asked for human decision';
      target = String(parsedArgs.question || '').slice(0, 60);
    } else if (fn === 'butler_overview') {
      label = 'Checked Space overview';
    } else {
      label = fn;
    }
    return { step, tool, label, target, taskId };
  }

  if (tool === 'read_file') {
    const p = unquote(args.Path || args.path);
    // Hide internal Antigravity MCP tool schema JSON reads from user-facing step summaries
    if (p && /\/mcp\/[^/]+\/[^/]+\.json$/i.test(p.replace(/\\/g, '/'))) return null;
    target = p ? basename(p) : '';
    label = target ? `Read ${target}` : 'Read file';
  } else if (tool === 'edit_file' || tool === 'write_file') {
    const p = unquote(args.Path || args.path);
    target = p ? basename(p) : '';
    label = target ? `${tool === 'write_file' ? 'Created' : 'Edited'} ${target}` : 'Edited file';
  } else if (tool === 'run_command') {
    const summary = unquote(args.toolSummary);
    const cmd = unquote(args.CommandLine || args.command)
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('cd ') && !l.startsWith('export ')) || '';
    target = (summary || cmd).slice(0, 64);
    label = target ? `Run: ${target}` : 'Ran command';
  } else if (tool === 'invoke_subagent') {
    target = unquote(args.Role || args.TypeName);
    label = target ? `Subagent: ${target}` : 'Launched subagent';
  }

  return { step, tool, label, target };
}

function extractTaskIds(text: string): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(/\btsk_[a-zA-Z0-9]{8,24}\b/g)) {
    found.add(m[0]);
  }
  return [...found];
}

/**
 * Parse an Antigravity conversation transcript into a clean, Claude-Projects-style
 * conversational timeline suitable for live rendering in both the Coordinator pane
 * and the right-hand Thread pane.
 */
export function readConversationMessages(
  appDataDir: string,
  conversationId: string,
  { roleHint = 'main_chat' }: { roleHint?: 'main_chat' | 'worker' | 'verifier' } = {},
): ChatStreamSnapshot {
  if (!conversationId) {
    return {
      available: false,
      conversationId: '',
      model: '',
      stepCount: 0,
      contextTokens: 0,
      outputTokens: 0,
      currentAction: '',
      messages: [],
      hash: 'empty',
    };
  }

  const filePath = resolveTranscriptFile(appDataDir, conversationId);
  if (!filePath) {
    return {
      available: false,
      conversationId,
      model: '',
      stepCount: 0,
      contextTokens: 0,
      outputTokens: 0,
      currentAction: '',
      messages: [],
      hash: 'missing',
    };
  }

  const readRes = readTailUtf8(filePath);
  if (readRes.error) {
    return {
      available: false,
      conversationId,
      model: '',
      stepCount: 0,
      contextTokens: 0,
      outputTokens: 0,
      currentAction: '',
      messages: [],
      truncated: false,
      readError: readRes.error,
      hash: `err-${readRes.error.slice(0, 16)}`,
    };
  }
  const lines = readRes.text.trim().split('\n').filter(Boolean);

  let messages: ChatMessageItem[] = [];
  let pendingTools: ChatToolStep[] = [];
  let pendingTaskIds = new Set<string>();
  let lastToolWasButler = false;
  let skipNextInitAck = false;
  let model = '';
  let stepCount = 0;
  let contextTokens = 0;
  let outputTokens = 0;
  let currentAction = '';
  let lastCreatedMs = 0;

  const flushToolsAsStandalone = (tsMs: number, stepIdx: number) => {
    if (pendingTools.length === 0) return;
    const linked = [
      ...new Set([
        ...pendingTools.map((t) => t.taskId).filter((v): v is string => Boolean(v)),
        ...pendingTaskIds,
      ]),
    ];
    messages.push({
      id: `tools-${stepIdx}-${messages.length}`,
      role: 'assistant',
      text: '',
      timestampMs: tsMs || lastCreatedMs,
      model,
      tools: pendingTools,
      linkedTaskIds: linked.length > 0 ? linked : undefined,
    });
    pendingTools = [];
    pendingTaskIds = new Set<string>();
    lastToolWasButler = false;
  };

  for (let i = 0; i < lines.length; i++) {
    let obj: Record<string, any>;
    try {
      obj = JSON.parse(lines[i]) as Record<string, any>;
    } catch {
      continue;
    }

    const idx = Number(obj?.step_index ?? i);
    if (Number.isFinite(idx) && idx > stepCount) stepCount = idx;
    const tsMs = obj?.created_at ? Date.parse(String(obj.created_at)) || lastCreatedMs : lastCreatedMs;
    if (tsMs) lastCreatedMs = tsMs;

    const typeUpper = String(obj?.type || '').toUpperCase();
    const sourceUpper = String(obj?.source || '').toUpperCase();

    if (typeUpper === 'CHECKPOINT' || typeUpper.includes('CHECKPOINT')) {
      flushToolsAsStandalone(tsMs, idx);
      messages.push({
        id: `cp-${idx}`,
        role: 'milestone',
        text: 'Context compacted automatically',
        timestampMs: tsMs,
      });
      continue;
    }

    if (typeUpper === 'USER_INPUT') {
      flushToolsAsStandalone(tsMs, idx);
      const clean = extractUserText(String(obj?.content || ''));
      if (!clean) continue;
      const boot = isInternalBootstrapPrompt(clean);
      if (boot.kind === 'init' || (boot.kind === 'kickoff' && roleHint !== 'main_chat')) {
        // Skip internal bootstrap prompt; also suppress the single synthetic "I'm ready" ack after init.
        // Preserve any user-queued "Additional instruction:" suffix so replies sent while queued stay visible.
        if (boot.kind === 'init') skipNextInitAck = true;
        if (boot.kind === 'kickoff') {
          const addMatch = /\nAdditional instruction:\s*([\s\S]+)$/.exec(clean);
          const extra = addMatch ? addMatch[1].trim() : '';
          if (extra) {
            messages.push({
              id: `u-extra-${idx}`,
              role: 'user',
              text: extra,
              timestampMs: tsMs,
            });
          }
        }
        continue;
      }
      skipNextInitAck = false;
      if (boot.kind === 'rotation') {
        messages.push({
          id: `rot-${idx}`,
          role: 'milestone',
          text: boot.summary || 'Main Chat rotated cleanly',
          timestampMs: tsMs,
        });
        continue;
      }
      messages.push({
        id: `u-${idx}`,
        role: 'user',
        text: clean,
        timestampMs: tsMs,
      });
      continue;
    }

    // Handle agentapi send-message (non --as-user) messages that are genuine user/coordinator replies in threads
    if (typeUpper === 'SYSTEM_MESSAGE' && sourceUpper === 'SYSTEM') {
      const content = String(obj?.content || '');
      const msgMatch = /\[Message\][^\n]*content=([\s\S]*?)(?:\n<\/SYSTEM_MESSAGE>|$)/.exec(content);
      const body = (msgMatch ? msgMatch[1] : content.replace(/^<SYSTEM_MESSAGE>\s*/i, '').replace(/\s*<\/SYSTEM_MESSAGE>$/i, '')).trim();
      if (body) {
        // Surface direct human replies in worker threads; capture relayed task IDs for main_chat inline pills
        if (
          roleHint !== 'main_chat' &&
          /^\[Butler (?:user_reply|supplement|rebase|answer)\]|^\[Human (?:Answer|Decision)\]|^\[Retry Requested\]/i.test(body)
        ) {
          flushToolsAsStandalone(tsMs, idx);
          messages.push({
            id: `reply-${idx}`,
            role: 'user',
            text: extractUserText(body),
            timestampMs: tsMs,
          });
        } else if (roleHint === 'main_chat' && /Butler (?:动态|Activity|Updates?|Relay)/i.test(content)) {
          for (const tid of extractTaskIds(body)) pendingTaskIds.add(tid);
        }
      }
      continue;
    }

    // Extract task IDs returned by butler_* MCP tool calls (e.g. butler_task_dispatch returns {"task":{"id":"tsk_..."}})
    if (typeUpper === 'GENERIC' && sourceUpper === 'MODEL') {
      if (lastToolWasButler) {
        const content = String(obj?.content || '');
        for (const tid of extractTaskIds(content)) pendingTaskIds.add(tid);
        lastToolWasButler = false;
      }
      continue;
    }

    if (typeUpper === 'PLANNER_RESPONSE' || Boolean(obj?.plannerResponse)) {
      if (obj?.model) model = String(obj.model);
      const u = obj?.usage || obj?.plannerResponse?.usage || obj;
      const inp = Number(u?.input_tokens ?? u?.inputTokens ?? 0) || 0;
      const cr = Number(u?.cache_read_tokens ?? u?.cacheReadTokens ?? 0) || 0;
      const out = Number(u?.output_tokens ?? u?.outputTokens ?? 0) || 0;
      if (inp + cr > 0) {
        contextTokens = inp + cr;
        outputTokens = out;
      }

      const tcs = obj?.tool_calls || obj?.plannerResponse?.toolCalls || obj?.toolCalls;
      if (Array.isArray(tcs)) {
        for (const tc of tcs) {
          const stepInfo = describeToolCall(tc, idx);
          if (stepInfo) {
            pendingTools.push(stepInfo);
            currentAction = stepInfo.label;
            if (stepInfo.tool.startsWith('butler_')) lastToolWasButler = true;
          }
        }
      }

      const text = typeof obj?.content === 'string' ? obj.content.trim() : '';
      if (text) {
        if (skipNextInitAck && pendingTools.length === 0 && pendingTaskIds.size === 0) {
          skipNextInitAck = false;
          continue;
        }
        skipNextInitAck = false;
        const linkedFromTools = pendingTools.map((t) => t.taskId).filter((v): v is string => Boolean(v));
        const linkedFromText = extractTaskIds(text);
        const linkedTaskIds = [...new Set([...linkedFromTools, ...pendingTaskIds, ...linkedFromText])];
        messages.push({
          id: `a-${idx}`,
          role: 'assistant',
          text,
          timestampMs: tsMs,
          model,
          tools: pendingTools.length > 0 ? pendingTools : undefined,
          linkedTaskIds: linkedTaskIds.length > 0 ? linkedTaskIds : undefined,
        });
        pendingTools = [];
        pendingTaskIds = new Set<string>();
        lastToolWasButler = false;
        currentAction = '';
      }
    }
  }

  // If the model is currently in the middle of tool calls before emitting final prose, expose them live
  if (pendingTools.length > 0) {
    flushToolsAsStandalone(lastCreatedMs, stepCount);
  }

  const hash = createHash('sha1')
    .update(
      JSON.stringify({
        stepCount,
        count: messages.length,
        last: messages[messages.length - 1] || null,
        contextTokens,
        truncated: readRes.truncated,
      }),
    )
    .digest('hex')
    .slice(0, 12);

  return {
    available: true,
    conversationId,
    model,
    stepCount,
    contextTokens,
    outputTokens,
    currentAction,
    messages,
    truncated: readRes.truncated,
    hash,
  };
}
