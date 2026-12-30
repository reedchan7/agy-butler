import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'bun:test';
import { readConversationMessages } from '../lib/chat-stream.ts';
import { ButlerEngine } from '../lib/engine.ts';
import type { HostClientLike } from '../lib/types.ts';
import { ButlerWatchdog } from '../lib/watchdog.ts';
import { createButlerApiHandlers, startStandaloneServer } from '../sidecars/butler/main.ts';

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
    async listModels() {
      return [
        { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)', tag: 'New' },
        { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
        { id: 'gemini-helium-medium', label: 'Gemini Helium (Medium)' },
      ];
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

      // Bare unauthenticated /preload.js without Sec-Fetch-Site: same-origin is blocked (403); same-origin browser script succeeds
      const barePreload = await fetch(`${srv.url}/preload.js`);
      assert.equal(barePreload.status, 403);
      const preload = await fetch(`${srv.url}/preload.js`, { headers: { 'Sec-Fetch-Site': 'same-origin' } }).then((r) => r.text());
      assert.match(preload, /window\.sidecar/);

      // CSRF/XSSI protections: unauthenticated GET & POST /api/* return 401; foreign/cross-port Origin & cross-site preload return 403
      const unauthGet = await fetch(`${srv.url}/api/overview`);
      assert.equal(unauthGet.status, 401);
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
        { headers: authHeaders },
      ).then((r) => r.json())) as any;
      assert.equal(memSearch.ok, true);
      assert.ok(memSearch.hits.some((h: any) => h.file === 'MEMORY.md'));

      const evs = (await fetch(`${srv.url}/api/task/events?taskId=${tsk.task.id}`, { headers: authHeaders }).then((r) => r.json())) as any;
      assert.ok(Array.isArray(evs.events) && evs.events.length > 0);

      const bound = (await fetch(`${srv.url}/api/space/bind-current`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ spaceId: spc.space.id, conversationId: 'conv-current-chat' }),
      }).then((r) => r.json())) as any;
      assert.equal(bound.space.mainConversationId, 'conv-current-chat');

      const ov = (await fetch(`${srv.url}/api/overview`, { headers: authHeaders }).then((r) => r.json())) as any;
      assert.equal(ov.counts.spaces, 1);
      assert.equal(ov.counts.activeThreads, 1);
      assert.ok(ov.signature);
      assert.ok(ov.liveSignature);

      // Heartbeat activity updates on an active run MUST NOT churn the structural signature
      srv.engine.markRunStarted(tsk.run.id, 'conv-hb-1');
      const ovRunning1 = (await fetch(`${srv.url}/api/overview`, { headers: authHeaders }).then((r) => r.json())) as any;
      await new Promise((r) => setTimeout(r, 15));
      srv.engine.touchRunActivity('conv-hb-1');
      const ovRunning2 = (await fetch(`${srv.url}/api/overview`, { headers: authHeaders }).then((r) => r.json())) as any;
      assert.equal(ovRunning2.signature, ovRunning1.signature, 'Run heartbeat timestamp must not churn structural signature');

      // Standalone HTML propagates Accept-Language as data-host-locale so UI follows IDE language
      const zhHtml = await fetch(`${srv.url}/full`, { headers: { 'Accept-Language': 'zh-CN,zh;q=0.9' } }).then((r) => r.text());
      assert.match(zhHtml, /data-host-locale="zh-CN"/);
      const enHtml = await fetch(`${srv.url}/full`, { headers: { 'Accept-Language': 'en-US,en;q=0.9' } }).then((r) => r.text());
      assert.match(enHtml, /data-host-locale="en-US"/);

      // Archive and restore Space via REST
      const arch = (await fetch(`${srv.url}/api/space/archive`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ spaceId: spc.space.id }),
      }).then((r) => r.json())) as any;
      assert.ok(arch.space.archivedAtMs);
      const ovArch = (await fetch(`${srv.url}/api/overview?includeArchived=1`, { headers: authHeaders }).then((r) => r.json())) as any;
      assert.equal(ovArch.counts.spaces, 0);
      assert.equal(ovArch.archivedSpaces.length, 1);

      const rest = (await fetch(`${srv.url}/api/space/archive`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ spaceId: spc.space.id, restore: true }),
      }).then((r) => r.json())) as any;
      assert.equal(rest.space.archivedAtMs, null);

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

  it('uses --as-user only for 0-step Worker/Verifier kickoff in Sidecar mode while keeping Main Chat relays as agent notifications', async () => {
    const dir = makeTmpDir();
    let now = 1_700_000_000_000;
    const engine = new ButlerEngine(dir, { now: () => now });
    const host = createMockHost();
    const watchdog = new ButlerWatchdog(engine, host, {
      useLease: false,
      useAsUser: true,
      idleGraceMs: 1000,
    });
    try {
      const space = engine.createSpace({
        name: '中文空间',
        mainConversationId: 'main-zh-1',
        verdictGateEnabled: true,
        modelPreset: 'fast',
      });
      host.runStates.set('main-zh-1', 'RUN_STATE_IDLE');

      const d = engine.dispatchTask({
        spaceId: space.id,
        title: '新增接口校验',
        goal: '实现校验并提交',
        useWorktree: false,
        requireVerdict: true,
      });
      await watchdog.tick();
      const kickoff = host.sentMessages[0]!;
      assert.equal(kickoff.asUser, true, '0-step Worker kickoff must use --as-user in Sidecar mode');
      assert.equal(kickoff.model, 'flash_lite');

      // Worker completes -> triggers Verifier kickoff (also 0-step -> asUser: true)
      engine.recordWorkerReport({ taskId: d.task.id, status: 'ready', headline: '接口校验完成' });
      now += 1000;
      await watchdog.tick();
      const verifierKickoff = host.sentMessages.find((m) => m.content.includes('independent read-only verification'));
      assert.ok(verifierKickoff, 'Verifier kickoff should be sent');
      assert.equal(verifierKickoff.asUser, true, '0-step Verifier kickoff must use --as-user in Sidecar mode');

      // Verifier passes -> Main Chat coalesced relay uses agent notification (asUser: false) in Chinese
      engine.recordVerdict({ taskId: d.task.id, verdict: 'passed', summary: '核验全部通过' });
      now += 3000;
      await watchdog.tick();
      const relay = host.sentMessages.find((m) => m.conversationId === 'main-zh-1');
      assert.ok(relay, 'Coalesced relay should reach Main Chat');
      assert.equal(relay.asUser, false, 'Main Chat relay must stay asUser: false');
      assert.match(String(relay.title || ''), /Butler 动态/);

      // Follow-up on gen >= 2 reuses already-started worker thread with agent notification (asUser: false)
      engine.sendToTask(d.task.id, '补充一条边界测试', { reason: 'supplement', humanPriority: true });
      now += 1000;
      await watchdog.tick();
      const followUp = host.sentMessages.find((m) => m.content.includes('补充一条边界测试'));
      assert.ok(followUp, 'Follow-up should be delivered');
      assert.equal(followUp.asUser, false, 'Gen >= 2 follow-up must stay asUser: false');
    } finally {
      engine.close();
    }
  });

  it('parses conversational transcripts into messages, inline thread pills, tool steps, and supports direct chat APIs', async () => {
    const dir = makeTmpDir();
    const fakeAppData = makeTmpDir();
    const convId = 'conv-stream-demo';
    const logsDir = join(fakeAppData, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(
      join(logsDir, 'transcript_full.jsonl'),
      [
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          created_at: '2026-12-30T01:00:00Z',
          content: '<USER_REQUEST>\nInitialized Butler Main Chat for Space "Demo" (spc_demo)\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-30T01:00:05Z',
          model: 'Gemini Pro',
          content: '已就绪，请直接发任务。',
        }),
        JSON.stringify({
          step_index: 2,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          created_at: '2026-12-30T01:01:00Z',
          content: '<USER_REQUEST>\n帮我重构路由模块并补单测\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>',
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-30T01:01:05Z',
          model: 'Gemini Pro',
          input_tokens: 1800,
          cache_read_tokens: 4200,
          output_tokens: 160,
          tool_calls: [
            {
              name: 'read_file',
              args: { Path: '/home/user/.gemini/antigravity/mcp/agy-butler_core/butler_task_dispatch.json' },
            },
            {
              name: 'call_mcp_tool',
              args: {
                ToolName: 'butler_task_dispatch',
                Arguments: JSON.stringify({ title: '重构路由模块', goal: '拆分 router 并补单测' }),
              },
            },
          ],
          content: '',
        }),
        JSON.stringify({
          step_index: 3,
          source: 'MODEL',
          type: 'GENERIC',
          created_at: '2026-12-30T01:01:06Z',
          content: '{"task":{"id":"tsk_demo1234abcd","title":"重构路由模块"}}',
        }),
        JSON.stringify({
          step_index: 4,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-30T01:01:10Z',
          model: 'Gemini Pro',
          content: '已派发独立线程去拆路由并补单测，跑完会通知你。',
        }),
        JSON.stringify({
          step_index: 5,
          source: 'SYSTEM',
          type: 'CHECKPOINT',
          created_at: '2026-12-30T01:05:00Z',
          content: 'compacted',
        }),
      ].join('\n') + '\n',
    );

    const snap = readConversationMessages(fakeAppData, convId, { roleHint: 'main_chat' });
    assert.equal(snap.available, true);
    assert.equal(snap.contextTokens, 6000);
    assert.equal(snap.messages.length, 3); // user, assistant (with attached tool + linkedTaskId), milestone
    assert.equal(snap.messages[0]!.role, 'user');
    assert.equal(snap.messages[0]!.text, '帮我重构路由模块并补单测');
    assert.equal(snap.messages[1]!.role, 'assistant');
    assert.equal(snap.messages[1]!.tools?.length, 1);
    assert.deepEqual(snap.messages[1]!.linkedTaskIds, ['tsk_demo1234abcd']);
    assert.equal(snap.messages[2]!.role, 'milestone');

    // Direct chat, thread reply, and delete Space APIs
    const engine = new ButlerEngine(dir);
    const host = createMockHost();
    const handlers = createButlerApiHandlers(engine, host, { isSidecar: true });
    try {
      const modelsRes = (await handlers['GET /api/models']!({})) as any;
      assert.equal(modelsRes.ok, true);
      assert.equal(modelsRes.models[0].id, 'gemini-4-neon-high');

      const space = engine.createSpace({
        name: 'ChatSpace',
        maxWorkers: 2,
        coordinatorModel: 'claude-opus-5-5-high',
        workerModel: 'gemini-helium-medium',
      });
      assert.equal(space.coordinatorModel, 'claude-opus-5-5-high');
      assert.equal(space.workerModel, 'gemini-helium-medium');

      const sent = (await handlers['POST /api/chat/send']!({
        spaceId: space.id,
        message: '我们先整理下目录结构',
      })) as any;
      assert.equal(sent.ok, true);
      assert.equal(sent.spawned, true);
      assert.ok(sent.conversationId);
      assert.equal(host.createdConvs[0]!.model, 'claude-opus-5-5-high');
      assert.equal(host.sentMessages[0]!.asUser, true);
      assert.equal(host.sentMessages[0]!.model, 'claude-opus-5-5-high');
      assert.equal(host.sentMessages[0]!.content, '我们先整理下目录结构');

      // Dispatched thread inherits exact space.workerModel even when default modelTier is supplied!
      const d = engine.dispatchTask({
        spaceId: space.id,
        title: '子线程',
        goal: '做点事',
        modelTier: 'flash',
        useWorktree: false,
      });
      assert.equal(d.task.modelId, 'gemini-helium-medium');
      assert.equal(d.run?.modelTier, 'gemini-helium-medium');
      engine.markRunStarted(d.run!.id, 'worker-conv-1');
      engine.markRunWaiting(d.run!.id, 'waiting_answer', { question: '选 A 还是 B？' });
      const r1 = (await handlers['POST /api/thread/reply']!({ taskId: d.task.id, message: '选 A' })) as any;
      assert.equal(r1.mode, 'answer');
      assert.equal(engine.getTask(d.task.id)?.stage, 'queued');

      const r2 = (await handlers['POST /api/thread/reply']!({ taskId: d.task.id, message: '顺便把日志格式也统一了' })) as any;
      assert.equal(r2.mode, 'send');

      engine.closeTask(d.task.id, { outcome: 'cancelled' });
      const r3 = (await handlers['POST /api/thread/reply']!({ taskId: d.task.id, message: '还是继续做吧' })) as any;
      assert.equal(r3.mode, 'retry');
      assert.equal(engine.getTask(d.task.id)?.stage, 'queued');

      // Delete Space removes space, purges memory_fts, and stops running workers
      engine.memory.write(space.id, 'MEMORY.md', '# Delete FTS Test\n独有检索关键词_DELETE_ME');
      const ftsBefore = engine.db.prepare('SELECT COUNT(*) AS c FROM memory_fts WHERE space_id = ?').get(space.id) as { c: number };
      assert.ok(ftsBefore.c > 0);
      const dActive = engine.dispatchTask({ spaceId: space.id, title: '活跃线程', goal: '运行中', useWorktree: false });
      engine.markRunStarted(dActive.run!.id, 'worker-active-stop');
      const beforeStops = host.sentMessages.length;
      const del = (await handlers['POST /api/space/delete']!({ spaceId: space.id })) as any;
      assert.equal(del.ok, true);
      assert.equal(engine.getSpace(space.id), null);
      const ftsAfter = engine.db.prepare('SELECT COUNT(*) AS c FROM memory_fts WHERE space_id = ?').get(space.id) as { c: number };
      assert.equal(ftsAfter.c, 0, 'deleteSpace must purge memory_fts rows');
      assert.ok(
        host.sentMessages.slice(beforeStops).some((m) => m.conversationId === 'worker-active-stop' && /Butler STOP/i.test(m.content)),
        'deleteSpace must send stop notice to running workers',
      );
      assert.equal(
        del.runConversationIds.includes(sent.conversationId),
        false,
        'deleteSpace runConversationIds must exclude user mainConversationId so it is not archived',
      );

      // Concurrent POST /api/chat/send on a fresh Space must only spawn ONE Main Chat conversation
      const space2 = engine.createSpace({ name: 'ConcurrentChat', maxWorkers: 2, coordinatorModel: 'gemini-4-neon-high' });
      const prevConvs = host.createdConvs.length;
      const origCreate = host.createConversation.bind(host);
      host.createConversation = async (opts) => {
        await new Promise((r) => setTimeout(r, 25));
        return origCreate(opts);
      };
      const [c1, c2] = (await Promise.all([
        handlers['POST /api/chat/send']!({ spaceId: space2.id, message: '并发消息 A' }),
        handlers['POST /api/chat/send']!({ spaceId: space2.id, message: '并发消息 B' }),
      ])) as any[];
      assert.equal(host.createdConvs.length, prevConvs + 1, 'Concurrent sends must spawn exactly one Main Chat');
      assert.equal(c1.conversationId, c2.conversationId);

      // Oversized (>1.5 MiB) final JSONL line must salvage earlier complete messages instead of returning empty
      const bigConv = 'conv-oversized-tail';
      const bigDir = join(fakeAppData, 'brain', bigConv, '.system_generated', 'logs');
      mkdirSync(bigDir, { recursive: true });
      const bigPayload = 'X'.repeat(1_700_000);
      writeFileSync(
        join(bigDir, 'transcript_full.jsonl'),
        [
          JSON.stringify({ step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-12-30T02:00:00Z', content: '<USER_REQUEST>\n早期有效消息\n</USER_REQUEST>' }),
          JSON.stringify({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-30T02:00:05Z', content: '早期有效回复' }),
          JSON.stringify({ step_index: 3, source: 'MODEL', type: 'GENERIC', created_at: '2026-12-30T02:00:10Z', content: bigPayload }),
        ].join('\n') + '\n',
      );
      const bigSnap = readConversationMessages(fakeAppData, bigConv, { roleHint: 'main_chat' });
      assert.equal(bigSnap.available, true);
      assert.equal(bigSnap.messages.length, 2, `Expected salvaged messages from oversized tail, got ${bigSnap.messages.length}`);

      // File exceeding 1.5 MiB with normal tail lines marks truncated: true while preserving recent messages
      const truncConv = 'conv-truncated-tail';
      const truncDir = join(fakeAppData, 'brain', truncConv, '.system_generated', 'logs');
      mkdirSync(truncDir, { recursive: true });
      writeFileSync(
        join(truncDir, 'transcript_full.jsonl'),
        [
          JSON.stringify({ step_index: 0, source: 'MODEL', type: 'GENERIC', created_at: '2026-12-30T01:00:00Z', content: 'P'.repeat(1_700_000) }),
          JSON.stringify({ step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-12-30T02:00:00Z', content: '<USER_REQUEST>\n近期消息\n</USER_REQUEST>' }),
          JSON.stringify({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-30T02:00:05Z', content: '近期回复' }),
        ].join('\n') + '\n',
      );
      const truncSnap = readConversationMessages(fakeAppData, truncConv, { roleHint: 'main_chat' });
      assert.equal(truncSnap.available, true);
      assert.equal(truncSnap.truncated, true);
      assert.equal(truncSnap.messages.length, 2);

      // [Human Decision] reply produced by answerHumanQuestion must render as a visible user bubble in thread chat
      const decConv = 'conv-human-decision';
      const decDir = join(fakeAppData, 'brain', decConv, '.system_generated', 'logs');
      mkdirSync(decDir, { recursive: true });
      writeFileSync(
        join(decDir, 'transcript_full.jsonl'),
        [
          JSON.stringify({
            step_index: 1,
            source: 'SYSTEM',
            type: 'SYSTEM_MESSAGE',
            created_at: '2026-12-30T02:10:00Z',
            content: '[Human Decision]\n请走方案 B，并保留向后兼容',
          }),
          JSON.stringify({
            step_index: 2,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            created_at: '2026-12-30T02:10:05Z',
            content: '好的，我按方案 B 实施。',
          }),
        ].join('\n') + '\n',
      );
      const decSnap = readConversationMessages(fakeAppData, decConv, { roleHint: 'worker' });
      assert.equal(decSnap.messages.length, 2);
      assert.equal(decSnap.messages[0]!.role, 'user');
      assert.equal(decSnap.messages[0]!.text, '请走方案 B，并保留向后兼容');

      // P2-4 & P2-5: Queued Additional instruction inside kickoff prompt stays visible, and singular English "Butler Update (1)" extracts linkedTaskIds
      const extraConv = 'conv-queued-extra';
      const extraDir = join(fakeAppData, 'brain', extraConv, '.system_generated', 'logs');
      mkdirSync(extraDir, { recursive: true });
      writeFileSync(
        join(extraDir, 'transcript_full.jsonl'),
        [
          JSON.stringify({
            step_index: 1,
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            created_at: '2026-12-30T02:11:00Z',
            content:
              '<USER_REQUEST>\nStart executing task "Queued". Follow contract.\nAdditional instruction: 请顺便补性能测试\n</USER_REQUEST>',
          }),
          JSON.stringify({
            step_index: 2,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            created_at: '2026-12-30T02:11:05Z',
            content: '已补充性能测试。',
          }),
        ].join('\n') + '\n',
      );
      const extraSnap = readConversationMessages(fakeAppData, extraConv, { roleHint: 'worker' });
      assert.equal(extraSnap.messages.length, 2);
      assert.equal(extraSnap.messages[0]!.role, 'user');
      assert.equal(extraSnap.messages[0]!.text, '请顺便补性能测试');

      const enRelayConv = 'conv-en-relay';
      const enRelayDir = join(fakeAppData, 'brain', enRelayConv, '.system_generated', 'logs');
      mkdirSync(enRelayDir, { recursive: true });
      writeFileSync(
        join(enRelayDir, 'transcript_full.jsonl'),
        [
          JSON.stringify({
            step_index: 1,
            source: 'SYSTEM',
            type: 'SYSTEM_MESSAGE',
            created_at: '2026-12-30T02:12:00Z',
            content:
              '<SYSTEM_MESSAGE>\n[Message] title="Butler Update (1)" content=1. "Auth Fix" (tsk_enrelay1234): Completed\n</SYSTEM_MESSAGE>',
          }),
          JSON.stringify({
            step_index: 2,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            created_at: '2026-12-30T02:12:05Z',
            content: 'Auth Fix is ready for review.',
          }),
        ].join('\n') + '\n',
      );
      const enRelaySnap = readConversationMessages(fakeAppData, enRelayConv, { roleHint: 'main_chat' });
      assert.deepEqual(enRelaySnap.messages[0]?.linkedTaskIds, ['tsk_enrelay1234']);

      // Ledger resolve, Routine toggle & delete, and queued thread reply append (no duplicate run!)
      const spOps = engine.createSpace({ name: 'OpsSpace', maxWorkers: 2 });
      const led = engine.addLedgerEntry({ spaceId: spOps.id, kind: 'constraint', content: '禁止跳过测试' });
      const ledRes = (await handlers['POST /api/ledger/resolve']!({ entryId: led.id })) as any;
      assert.equal(ledRes.entry.status, 'done');

      const rt = engine.createRoutine({ spaceId: spOps.id, name: 'Daily', prompt: 'Check', cronExpr: '0 9 * * *' });
      const rtOff = (await handlers['POST /api/routine/toggle']!({ routineId: rt.id, enabled: false })) as any;
      assert.equal(rtOff.routine.enabled, false);
      await handlers['POST /api/routine/delete']!({ routineId: rt.id });
      assert.equal(engine.listRoutines(spOps.id).length, 0);

      const qTask = engine.dispatchTask({ spaceId: spOps.id, title: 'QueuedTask', goal: 'Initial goal', useWorktree: false });
      const qRep = (await handlers['POST /api/thread/reply']!({ taskId: qTask.task.id, message: '补充要求：顺手补单测' })) as any;
      assert.equal(qRep.mode, 'queued_append');
      const launchEff = engine.db
        .prepare("SELECT payload_json FROM effects WHERE task_id = ? AND kind = 'launch_worker' AND status = 'pending'")
        .get(qTask.task.id) as { payload_json: string };
      assert.match(launchEff.payload_json, /补充要求：顺手补单测/);
      const runCount = engine.db.prepare('SELECT COUNT(*) AS c FROM runs WHERE task_id = ?').get(qTask.task.id) as { c: number };
      assert.equal(runCount.c, 1, 'Queued reply must not spawn a duplicate run');

      // Watchdog mid-flight deleteSpace race: abort before sendMessage, archive & revoke newly created orphan conv!
      const raceEngine = new ButlerEngine(makeTmpDir());
      try {
        const raceSpace = raceEngine.createSpace({ name: 'RaceSpace', maxWorkers: 2 });
        raceEngine.dispatchTask({ spaceId: raceSpace.id, title: 'RaceTask', goal: 'Race', useWorktree: false });
        const raceHost = createMockHost();
        const origRaceCreate = raceHost.createConversation.bind(raceHost);
        raceHost.createConversation = async (opts) => {
          const res = await origRaceCreate(opts);
          // Simulate Space being deleted right while CreateConversation RPC was in flight!
          raceEngine.deleteSpace(raceSpace.id);
          return res;
        };
        const raceWatchdog = new ButlerWatchdog(raceEngine, raceHost, { useLease: false, useAsUser: true });
        await raceWatchdog.tick();
        assert.equal(raceHost.sentMessages.length, 0, 'Watchdog must NOT sendMessage after mid-flight deleteSpace');
        assert.equal(raceHost.createdConvs.length, 1);
        const orphanCid = raceHost.createdConvs[0]!.id;
        const revRow = raceEngine.db
          .prepare('SELECT reason FROM revoked_conversations WHERE conversation_id = ?')
          .get(orphanCid) as { reason: string } | null;
        assert.ok(revRow && /deleted/i.test(revRow.reason), 'Orphan conversation must be revoked');
      } finally {
        raceEngine.close();
      }
    } finally {
      engine.close();
    }
  });
});
