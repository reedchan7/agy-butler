import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { transcriptPathFor } from './paths.ts';
import type { LiveActivityAction, LiveActivitySnapshot } from './types.ts';

const PEEK_TAIL_BYTES = 65536;

function readTail(filePath: string, maxBytes = PEEK_TAIL_BYTES): string {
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
        // ignore close error
      }
    }
  }
}

function unquoteArg(val: unknown): string {
  if (typeof val !== 'string') return '';
  const trimmed = val.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
function summarizeToolCall(tc: Record<string, any>): { tool: string; target: string } {
  let tool = String(tc?.name || tc?.tool_name || 'tool');
  const args = (tc?.args || tc?.arguments || {}) as Record<string, unknown>;

  if (tool === 'call_mcp_tool') {
    const fn = unquoteArg(args.ToolName || args.toolName);
    if (fn) tool = fn;
    return { tool, target: unquoteArg(args.ServerName || '') };
  }

  if (tool === 'read_file' || tool === 'edit_file' || tool === 'write_file') {
    const p = unquoteArg(args.Path || args.path);
    return { tool, target: p ? basename(p) : '' };
  }

  if (tool === 'run_command') {
    const summary = unquoteArg(args.toolSummary);
    if (summary) return { tool, target: summary.slice(0, 64) };
    const cmd = unquoteArg(args.CommandLine || args.command)
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('cd ')) || '';
    return { tool, target: cmd.slice(0, 64) };
  }

  return { tool, target: '' };
}

function resolveExistingTranscriptPath(appDataDir: string, conversationId: string): string | null {
  const primary = transcriptPathFor(appDataDir, conversationId);
  if (primary && existsSync(primary)) return primary;
  const desktopFallback = transcriptPathFor(join(homedir(), '.gemini', 'antigravity'), conversationId);
  if (desktopFallback && desktopFallback !== primary && existsSync(desktopFallback)) return desktopFallback;
  const cliFallback = transcriptPathFor(join(homedir(), '.gemini', 'antigravity-cli'), conversationId);
  if (cliFallback && cliFallback !== primary && existsSync(cliFallback)) return cliFallback;
  return null;
}

/**
 * Bounded O(1)-memory read of a worker/verifier conversation transcript tail so
 * the Command Center and Butler Main Chat can inspect live progress & token usage
 * without opening separate tabs or reading megabytes of history.
 */
export function peekConversationActivity(
  appDataDir: string,
  conversationId: string,
  { maxActions = 5 }: { maxActions?: number } = {},
): LiveActivitySnapshot | null {
  if (!conversationId) return null;
  const path = resolveExistingTranscriptPath(appDataDir, conversationId);
  if (!path) return null;

  const tail = readTail(path, PEEK_TAIL_BYTES);
  if (!tail) return null;

  const lines = tail.trim().split('\n');
  const actions: LiveActivityAction[] = [];
  let model = '';
  let stepCount = 0;
  let lastEventAtMs = 0;
  let contextTokens = 0;
  let outputTokens = 0;
  let lastAssistantSnippet = '';

  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i].trim();
    if (!raw) continue;
    try {
      const obj = JSON.parse(raw) as Record<string, any>;
      const idx = Number(obj?.step_index ?? obj?.stepIndex ?? 0);
      if (Number.isFinite(idx) && idx > stepCount) stepCount = idx;

      const createdStr = String(obj?.created_at || obj?.timestamp || '');
      if (!lastEventAtMs && createdStr) {
        const parsedTs = Date.parse(createdStr);
        if (Number.isFinite(parsedTs)) lastEventAtMs = parsedTs;
      }

      const typeUpper = String(obj?.type || '').toUpperCase();
      const isPlanner = typeUpper === 'PLANNER_RESPONSE' || Boolean(obj?.plannerResponse);
      if (!isPlanner) continue;

      if (!model && obj?.model) model = String(obj.model);

      if (contextTokens === 0) {
        const u = obj?.usage || obj?.plannerResponse?.usage || obj;
        const input = Number(u?.input_tokens ?? u?.inputTokens ?? 0) || 0;
        const cacheRead = Number(u?.cache_read_tokens ?? u?.cacheReadTokens ?? 0) || 0;
        const out = Number(u?.output_tokens ?? u?.outputTokens ?? 0) || 0;
        if (input + cacheRead > 0) {
          contextTokens = input + cacheRead;
          outputTokens = out;
        }
      }

      if (!lastAssistantSnippet && typeof obj?.content === 'string' && obj.content.trim()) {
        lastAssistantSnippet = obj.content.replace(/\s+/g, ' ').trim().slice(0, 140);
      }

      const tcs = obj?.tool_calls || obj?.plannerResponse?.toolCalls || obj?.toolCalls;
      if (Array.isArray(tcs) && actions.length < maxActions) {
        for (let j = tcs.length - 1; j >= 0 && actions.length < maxActions; j--) {
          const { tool, target } = summarizeToolCall(tcs[j]);
          if (tool === 'update_focus' || tool === 'update_steps') continue;
          actions.push({
            step: idx || stepCount,
            tool,
            target,
            createdAt: createdStr,
          });
        }
      }
    } catch {
      // ignore truncated first line of bounded tail slice
    }
  }

  const current = actions[0] || null;
  const currentAction = current ? (current.target ? `${current.tool}: ${current.target}` : current.tool) : '';

  return {
    available: true,
    conversationId,
    model,
    stepCount,
    lastEventAtMs,
    contextTokens,
    outputTokens,
    currentAction,
    recentActions: actions,
    lastAssistantSnippet,
  };
}
