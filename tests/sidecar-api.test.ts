import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'bun:test';
import { ButlerEngine } from '../lib/engine.ts';
import type { HostClientLike } from '../lib/types.ts';
import { ButlerWatchdog } from '../lib/watchdog.ts';
import { startStandaloneServer } from '../sidecars/butler/main.ts';

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'butler-sidecar-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

interface MockHost extends HostClientLike {
  runStates: Map<string, string>;
  createdConvs: Array<{ id: string; tags?: string[]; [key: string]: unknown }>;
  sentMessages: Array<{ conversationId: string; content: string; [key: string]: unknown }>;
}

function createMockHost(): MockHost {
  let seq = 1;
  const runStates = new Map<string, string>();
  const createdConvs: Array<{ id: string; tags?: string[]; [key: string]: unknown }> = [];
  const sentMessages: Array<{ conversationId: string; content: string; [key: string]: unknown }> = [];

  return {
    runStates,
    createdConvs,
    sentMessages,
    isConfigured: () => true,
    async createConversation(opts) {
      const id = `mock-conv-${seq++}`;
      createdConvs.push({ id, ...opts });
      runStates.set(id, 'RUN_STATE_RUNNING');
      return { conversationId: id };
    },
    async getConversation(conversationId) {
      return {
        conversationId,
        state: { runState: runStates.get(conversationId) || 'RUN_STATE_IDLE', numSteps: 1 },
      };
    },
    async sendMessage(conversationId, content, opts = {}) {
      sentMessages.push({ conversationId, content, ...opts });
      return { ok: true };
    },
    async updateConversation() {
      return { ok: true };
    },
  };
}

describe('ButlerWatchdog scheduler & Command Center HTTP API', () => {
  it('enforces slot backpressure, verifier launch, and strict off-turn coalesced wakeup', async () => {
    const dir = makeTmpDir();
    let now = 1_700_000_000_000;
    const engine = new ButlerEngine(dir, { now: () => now });
    const host = createMockHost();
    const watchdog = new ButlerWatchdog(engine, host, {
      useAsUser: false,
      idleGraceMs: 1000,
      useLease: false,
      logger: { warn() {}, error() {} },
    });

    try {
      const space = engine.createSpace({
        name: 'WatchdogSpace',
        mainConversationId: 'main-chat-1',
        maxWorkers: 1,
        verdictGateEnabled: true,
      });

      // Dispatch 2 tasks into a 1-slot space
      const d1 = engine.dispatchTask({ spaceId: space.id, title: 'T1', goal: 'G1', useWorktree: false });
      const d2 = engine.dispatchTask({ spaceId: space.id, title: 'T2', goal: 'G2', useWorktree: false });

      // Tick 1: only T1 launches; T2 defers due to 1-slot backpressure
      const tick1 = await watchdog.tick();
      assert.equal(host.createdConvs.length, 1);
      assert.equal(tick1.skipped, false);
      if (tick1.skipped) throw new Error('expected tick1 not skipped');
      assert.equal(tick1.effectsDeferred, 1);
      assert.equal(engine.getTask(d1.task.id)?.stage, 'working');
      assert.equal(engine.getTask(d2.task.id)?.stage, 'queued');

      // T1 reports ready -> frees slot + enqueues run_verifier; T2 & Verifier compete for slot
      engine.recordWorkerReport({ taskId: d1.task.id, status: 'ready', summary: 'Done T1' });
      now += 4000;
      await watchdog.tick();
      assert.equal(host.createdConvs.length, 2); // slot used by T2 (earlier effect)

      // Finish T2 so Verifier launches
      engine.recordWorkerReport({ taskId: d2.task.id, status: 'ready', summary: 'Done T2' });
      now += 4000;
      await watchdog.tick();
      assert.ok(host.createdConvs.some((c) => c.tags?.includes('butler:verifier')));

      // Enqueue two relays while Main Chat is BUSY (RUN_STATE_RUNNING)
      // Also enqueue a lower-priority relay for d1 to verify higher-priority verdict is preserved
      const beforeRelayMsgs = host.sentMessages.length;
      host.runStates.set('main-chat-1', 'RUN_STATE_RUNNING');
      engine.enqueueEffect({
        kind: 'relay_to_butler',
        dedupeKey: `lowprio:${d1.task.id}`,
        spaceId: space.id,
        taskId: d1.task.id,
        priority: 40,
        payload: { spaceId: space.id, taskId: d1.task.id, event: 'report:ready', summary: 'Stale lower priority' },
      });
      engine.recordVerdict({ taskId: d1.task.id, verdict: 'passed', summary: 'T1 OK' });
      engine.recordVerdict({ taskId: d2.task.id, verdict: 'rejected', summary: 'T2 failed check' });
      now += 4000;
      await watchdog.tick();
      // Must NOT interrupt BUSY Main Chat
      assert.equal(host.sentMessages.length, beforeRelayMsgs);

      // Main Chat becomes IDLE -> relays coalesce into ONE single wake message preserving higher-priority verdict!
      host.runStates.set('main-chat-1', 'RUN_STATE_IDLE');
      now += 4000;
      await watchdog.tick();
      assert.equal(host.sentMessages.length, beforeRelayMsgs + 1);
      const relayMsg = host.sentMessages[host.sentMessages.length - 1]!;
      assert.equal(relayMsg.conversationId, 'main-chat-1');
      assert.match(relayMsg.content, new RegExp(d1.task.id));
      assert.match(relayMsg.content, /T1 OK/);
      assert.match(relayMsg.content, new RegExp(d2.task.id));

      // Verify idle unreported worker fallback (needs 2 ticks separated by idleGraceMs)
      const d3 = engine.dispatchTask({ spaceId: space.id, title: 'Silent', goal: 'Silent run', useWorktree: false });
      now += 4000;
      await watchdog.tick();
      const silentConv = engine.getTask(d3.task.id)?.latestRun?.conversationId;
      assert.ok(silentConv);
      host.runStates.set(silentConv, 'RUN_STATE_IDLE');
      // First tick observes IDLE
      await watchdog.tick();
      now += 2000;
      // Second tick after idleGraceMs ends run, marks blocked_failed, and relays to Main Chat
      await watchdog.tick();
      assert.equal(engine.getTask(d3.task.id)?.latestRun?.status, 'ended');
      assert.equal(engine.getTask(d3.task.id)?.stage, 'blocked_failed');
      // Last sent message is the coalesced wakeup about silent stop
      assert.ok(host.sentMessages.some((m) => /without submitting a structured report|Silent/.test(m.content)));
    } finally {
      engine.close();
    }
  });

  it('recovers crash-safely on transient sendMessage errors, delivers follow-ups on ended runs, gates dependencies, and executes stop_worker', async () => {
    const dir = makeTmpDir();
    let now = 1_700_000_000_000;
    const engine = new ButlerEngine(dir, { now: () => now });
    const host = createMockHost();
    let failNextSend = true;
    const origSend = host.sendMessage.bind(host);
    host.sendMessage = async (convId, content, opts) => {
      if (failNextSend) {
        failNextSend = false;
        throw new Error('transient network timeout');
      }
      return origSend(convId, content, opts);
    };

    const watchdog = new ButlerWatchdog(engine, host, {
      useAsUser: false,
      useLease: false,
      logger: { warn() {}, error() {} },
    });

    try {
      const space = engine.createSpace({ name: 'CrashSafe', mainConversationId: 'main-cs', maxWorkers: 2 });
      const parent = engine.dispatchTask({ spaceId: space.id, title: 'Parent', goal: 'Do parent', useWorktree: false });
      const child = engine.dispatchTask({
        spaceId: space.id,
        title: 'Child',
        goal: 'Do child',
        dependsOn: [parent.task.id],
        useWorktree: false,
      });
      assert.ok(parent.run && child.run);

      // Tick 1: parent creates conversation, Phase 2 sendMessage fails transiently; child deferred by dependsOn!
      await watchdog.tick();
      assert.equal(host.createdConvs.length, 1);
      const persistedConvId = engine.getRun(parent.run.id)?.conversationId;
      assert.ok(persistedConvId);
      assert.equal(engine.getRun(parent.run.id)?.status, 'pending'); // NOT erroneously marked running!

      // Tick 2 after backoff: reuses SAME persisted conversationId (no duplicate conversation!), succeeds!
      now += 5000;
      await watchdog.tick();
      assert.equal(host.createdConvs.length, 1);
      assert.equal(engine.getRun(parent.run.id)?.status, 'running');
      assert.equal(engine.getRun(child.run.id)?.status, 'pending'); // still waiting on parent

      // Parent finishes -> sendToTask follow-up on ended run wakes SAME conversation via new gen-2 Run!
      engine.recordWorkerReport({ taskId: parent.task.id, runId: parent.run.id, status: 'ready', summary: 'Done' });
      const beforeFollow = host.sentMessages.length;
      engine.sendToTask(parent.task.id, 'Please polish README');
      now += 5000;
      await watchdog.tick();
      assert.ok(host.sentMessages.slice(beforeFollow).some((m) => m.conversationId === persistedConvId && /polish README/.test(m.content)));
      assert.equal(engine.getTask(parent.task.id)?.stage, 'working');

      // Complete parent -> child dependency unlocks and launches!
      engine.closeTask(parent.task.id, { outcome: 'completed' });
      now += 5000;
      await watchdog.tick();
      assert.equal(host.createdConvs.length, 2);
      assert.equal(engine.getTask(child.task.id)?.stage, 'working');

      // Cancel child -> Watchdog delivers stop_worker notice!
      const childConv = engine.getTask(child.task.id)?.latestRun?.conversationId;
      engine.closeTask(child.task.id, { outcome: 'cancelled', summary: 'User cancelled' });
      now += 5000;
      await watchdog.tick();
      assert.ok(host.sentMessages.some((m) => m.conversationId === childConv && /Butler STOP/i.test(m.content)));
    } finally {
      engine.close();
    }
  });

  it('serves Command Center HTML/CSS/JS and full JSON REST API in standalone mode', async () => {
    const dir = makeTmpDir();
    const srv = await startStandaloneServer({ port: 0, dataDir: dir, enableWatchdog: false });
    try {
      const htmlFull = await fetch(`${srv.url}/full`).then((r) => r.text());
      assert.match(htmlFull, /data-view="full"/);
      const htmlAux = await fetch(`${srv.url}/`).then((r) => r.text());
      assert.match(htmlAux, /data-view="aux"/);
      const preload = await fetch(`${srv.url}/preload.js`).then((r) => r.text());
      assert.match(preload, /window\.sidecar/);

      // CSRF/XSSI protections: unauthenticated POST returns 401; foreign/cross-port Origin & cross-site preload return 403
      const unauth = await fetch(`${srv.url}/api/space/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'NoToken' }),
      });
      assert.equal(unauth.status, 401);

      const evilOrigin = await fetch(`${srv.url}/api/space/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': srv.token, Origin: 'https://evil.example' },
        body: JSON.stringify({ name: 'Evil' }),
      });
      assert.equal(evilOrigin.status, 403);

      const crossPortOrigin = await fetch(`${srv.url}/api/space/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': srv.token, Origin: 'http://127.0.0.1:3000' },
        body: JSON.stringify({ name: 'CrossPort' }),
      });
      assert.equal(crossPortOrigin.status, 403);

      const crossSitePreload = await fetch(`${srv.url}/preload.js`, {
        headers: { 'Sec-Fetch-Site': 'cross-site' },
      });
      assert.equal(crossSitePreload.status, 403);

      const authHeaders = { 'Content-Type': 'application/json', 'X-Sidecar-Token': srv.token };

      // Create Space via REST
      const spc = (await fetch(`${srv.url}/api/space/create`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ name: 'API Space', maxWorkers: 4 }),
      }).then((r) => r.json())) as any;
      assert.ok(spc.space.id.startsWith('spc_'));

      // Dispatch task via REST
      const tsk = (await fetch(`${srv.url}/api/task/dispatch`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ spaceId: spc.space.id, title: 'UI Task', goal: 'Ship UI', useWorktree: false }),
      }).then((r) => r.json())) as any;
      assert.equal(tsk.task.title, 'UI Task');

      // Ledger, Memory, Routine, Backup via REST
      const led = (await fetch(`${srv.url}/api/ledger/add`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ spaceId: spc.space.id, kind: 'constraint', content: 'Stay monochrome' }),
      }).then((r) => r.json())) as any;
      assert.equal(led.entry.kind, 'constraint');

      const mem = (await fetch(`${srv.url}/api/memory/write`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ spaceId: spc.space.id, file: 'MEMORY.md', content: '# UI Notes\n关键主题：单色设计' }),
      }).then((r) => r.json())) as any;
      assert.equal(mem.ok, true);

      // Search memory + task events + bind current chat REST endpoints
      const memSearch = (await fetch(
        `${srv.url}/api/memory/search?spaceId=${spc.space.id}&q=${encodeURIComponent('单色设计')}`,
      ).then((r) => r.json())) as any;
      assert.equal(memSearch.ok, true);
      assert.ok(memSearch.hits.some((h: any) => h.file === 'MEMORY.md'));

      const evs = (await fetch(`${srv.url}/api/task/events?taskId=${tsk.task.id}`).then((r) => r.json())) as any;
      assert.ok(Array.isArray(evs.events) && evs.events.length > 0);

      const bound = (await fetch(`${srv.url}/api/space/bind-current`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ spaceId: spc.space.id, conversationId: 'conv-current-chat' }),
      }).then((r) => r.json())) as any;
      assert.equal(bound.space.mainConversationId, 'conv-current-chat');

      const ov = (await fetch(`${srv.url}/api/overview`).then((r) => r.json())) as any;
      assert.equal(ov.counts.spaces, 1);
      assert.equal(ov.counts.activeThreads, 1);
      assert.ok(ov.signature);

      const bak = (await fetch(`${srv.url}/api/backup`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ label: 'api' }),
      }).then((r) => r.json())) as any;
      assert.ok(bak.bytes > 0);
    } finally {
      await srv.close();
    }
  });
});
