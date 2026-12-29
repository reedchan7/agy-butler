import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, it } from 'bun:test';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MCP_SERVER = resolve(__dirname, '..', 'mcp', 'server.ts');

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'butler-mcp-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

interface McpClient {
  request(method: string, params?: Record<string, unknown>): Promise<any>;
  callTool(name: string, args?: Record<string, unknown>): Promise<any>;
  close(): void;
}

function spawnMcpClient(dataDir: string): McpClient {
  const child = spawn(process.execPath, [MCP_SERVER, `--data-dir=${dataDir}`], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ANTIGRAVITY_LS_ADDRESS: '', ANTIGRAVITY_CSRF_TOKEN: '' },
  });
  const pending = new Map<number, { resolve: (msg: any) => void }>();
  let nextId = 1;

  const rl = createInterface({ input: child.stdout });
  rl.on('line', (line: string) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      entry?.resolve(msg);
    }
  });

  function request(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = nextId++;
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        rej(new Error(`MCP timeout waiting for ${method}`));
      }, 8000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          res(msg);
        },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  async function callTool(name: string, args: Record<string, unknown> = {}): Promise<any> {
    const resp = await request('tools/call', { name, arguments: args });
    assert.ok(!resp.error, `Unexpected RPC error on ${name}: ${JSON.stringify(resp.error)}`);
    return resp.result;
  }

  function close(): void {
    child.kill('SIGTERM');
    rl.close();
  }

  return { request, callTool, close };
}

describe('MCP stdio server protocol & end-to-end tool calls', () => {
  it('completes initialize, tools/list, full Butler lifecycle, and returns structured errors', async () => {
    const dataDir = makeTmpDir();
    const client = spawnMcpClient(dataDir);
    try {
      const init = await client.request('initialize', { protocolVersion: '2025-03-26' });
      assert.equal(init.result.serverInfo.name, 'agy-butler-core');

      const ping = await client.request('ping');
      assert.deepEqual(ping.result, {});

      const list = await client.request('tools/list');
      assert.ok(list.result.tools.length >= 23);
      assert.ok(list.result.tools.some((t: any) => t.name === 'butler_task_dispatch'));
      assert.ok(list.result.tools.some((t: any) => t.name === 'butler_task_diff'));
      assert.ok(list.result.tools.some((t: any) => t.name === 'butler_task_land'));
      assert.ok(list.result.tools.some((t: any) => t.name === 'butler_memory_search'));

      // 1. Create Space
      const spcRes = await client.callTool('butler_space_create', {
        name: 'MCP Test Space',
        verdictGateEnabled: true,
      });
      const spaceId: string = spcRes.structuredContent.id;
      assert.ok(spaceId.startsWith('spc_'));

      // 2. Dispatch Task
      const disp = await client.callTool('butler_task_dispatch', {
        spaceId,
        title: 'Implement feature X',
        goal: 'Ship feature X',
        useWorktree: false,
      });
      const taskId: string = disp.structuredContent.task.id;

      // 3. Worker asks human -> Answer
      const ask = await client.callTool('butler_worker_ask', {
        taskId,
        kind: 'waiting_answer',
        question: 'Prefer sync or async?',
        options: ['async', 'sync'],
      });
      assert.equal(ask.structuredContent.stage, 'needs_answer');

      const ans = await client.callTool('butler_task_answer', { taskId, answer: 'async' });
      assert.equal(ans.structuredContent.stage, 'queued');

      // 4. Worker reports ready -> Verdict Gate blocks premature close
      const rep = await client.callTool('butler_worker_report', {
        taskId,
        status: 'ready',
        summary: 'Implemented async feature X',
      });
      assert.equal(rep.structuredContent.shouldTriggerVerifier, true);

      const blockedClose = await client.callTool('butler_task_close', { taskId, outcome: 'completed' });
      assert.equal(blockedClose.isError, true);

      // 5. Independent verifier passes -> Butler claims -> Close succeeds
      await client.callTool('butler_verdict_record', {
        taskId,
        verdict: 'passed',
        summary: 'Verified clean',
        findings: ['All checks green'],
      });
      await client.callTool('butler_verdict_claim', { taskId });
      const closed = await client.callTool('butler_task_close', { taskId, outcome: 'completed' });
      assert.equal(closed.structuredContent.task.outcome, 'completed');

      // 6. Ledger, Memory + Forget, Routine, Overview & Backup
      const led = await client.callTool('butler_ledger_manage', {
        action: 'add',
        spaceId,
        kind: 'constraint',
        content: 'Keep zero dependencies',
      });
      assert.equal(led.structuredContent.status, 'active');

      await client.callTool('butler_memory_write', {
        spaceId,
        file: 'MEMORY.md',
        content: '# Notes\n- Zero deps\n- old-api-key leaked',
      });
      const memRead = await client.callTool('butler_memory_read', { spaceId, file: 'MEMORY.md' });
      assert.match(memRead.structuredContent.content, /Zero deps/);

      // Optimistic baseHash CAS check rejects stale writes
      const casFail = await client.callTool('butler_memory_write', {
        spaceId,
        file: 'MEMORY.md',
        content: '# Stale',
        baseHash: 'deadbeef00000000',
      });
      assert.equal(casFail.isError, true);
      assert.equal(casFail.structuredContent.errorCode, 'VERSION_CONFLICT');

      // Search finds Zero deps
      const memSearch = await client.callTool('butler_memory_search', { spaceId, query: 'Zero deps' });
      assert.ok(memSearch.structuredContent.hits.some((h: any) => h.file === 'MEMORY.md'));

      // Forget actively scrubs existing lines in MEMORY.md AND blocks future writes
      const forgot = await client.callTool('butler_memory_forget', { spaceId, pattern: 'old-api-key' });
      assert.ok(forgot.structuredContent.scrubbedLines >= 1);
      const memAfterForget = await client.callTool('butler_memory_read', { spaceId, file: 'MEMORY.md' });
      assert.doesNotMatch(memAfterForget.structuredContent.content, /old-api-key/);

      const memBlocked = await client.callTool('butler_memory_write', {
        spaceId,
        file: 'secrets.md',
        content: 'Remember old-api-key',
      });
      assert.equal(memBlocked.isError, true);

      // butler_task_get includes event timeline
      const taskDetail = await client.callTool('butler_task_get', { taskId });
      assert.ok(Array.isArray(taskDetail.structuredContent.events) && taskDetail.structuredContent.events.length > 0);

      const rtn = await client.callTool('butler_routine_manage', {
        action: 'create',
        spaceId,
        name: 'Morning Check',
        cronExpr: '0 9 * * 1-5',
        timezone: 'Asia/Shanghai',
        prompt: 'Audit status',
      });
      assert.equal(rtn.structuredContent.enabled, true);

      const ov = await client.callTool('butler_overview', { spaceId });
      assert.equal(ov.structuredContent.counts.spaces, 1);
      assert.ok(ov.content[0].text.length < 8192);

      const bak = await client.callTool('butler_maintenance', { action: 'backup', label: 'mcp-test' });
      assert.ok(bak.structuredContent.bytes > 0);
    } finally {
      client.close();
    }
  });
});
