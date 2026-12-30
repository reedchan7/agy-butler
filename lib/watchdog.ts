import { ButlerEngine, resolveSpaceModels, WATCHDOG_LEASE_TTL_MS } from './engine.ts';
import type { EffectRecord, HostClientLike, ModelTier } from './types.ts';

const HEALTH_OK_WRITE_INTERVAL_MS = 60_000;
const PASSIVE_TAKEOVER_INTERVAL_MS = 10_000;
const LEASE_RENEW_INTERVAL_MS = 10_000;
const WAL_CHECKPOINT_INTERVAL_MS = 5 * 60 * 1000;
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

function preferChineseLocale(spaceName: string, titles: string[] = []): boolean {
  const explicit = resolveIdeLocaleEnv();
  if (explicit.startsWith('zh')) return true;
  if (explicit.startsWith('en')) return false;
  if (CJK_RE.test(spaceName) || titles.some((t) => CJK_RE.test(t))) return true;
  const sysLang = String(process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || '').trim().toLowerCase();
  return sysLang.startsWith('zh');
}

export interface WatchdogLogger {
  log?: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
  error?: (...args: unknown[]) => void;
}

export interface WatchdogOptions {
  leaseOwner?: string;
  tickMs?: number;
  useAsUser?: boolean;
  idleGraceMs?: number;
  useLease?: boolean;
  logger?: WatchdogLogger;
}

export class ButlerWatchdog {
  readonly engine: ButlerEngine;
  readonly host: HostClientLike;
  readonly leaseOwner: string;
  readonly tickMs: number;
  readonly useAsUser: boolean;
  readonly idleGraceMs: number;
  readonly useLease: boolean;
  readonly logger: WatchdogLogger;
  timer: ReturnType<typeof setInterval> | null = null;
  takeoverTimer: ReturnType<typeof setInterval> | null = null;
  inFlight = false;
  ownsLease = false;
  lastObservedConv = new Map<string, string>();
  firstIdleSeenAt = new Map<string, number>();
  lastHealthOkAtMs = 0;
  lastHealthStatus = '';
  lastLeaseRenewAtMs = 0;
  lastWalCheckpointAtMs = 0;

  constructor(
    engine: ButlerEngine,
    hostClient: HostClientLike,
    {
      leaseOwner = `watchdog-${process.pid}-${Math.random().toString(36).slice(2, 6)}`,
      tickMs = 2000,
      useAsUser = false,
      idleGraceMs = 15_000,
      useLease = true,
      logger = console,
    }: WatchdogOptions = {},
  ) {
    this.engine = engine;
    this.host = hostClient;
    this.leaseOwner = leaseOwner;
    this.tickMs = tickMs;
    this.useAsUser = useAsUser;
    this.idleGraceMs = idleGraceMs;
    this.useLease = useLease;
    this.logger = logger;
  }

  #tryAcquireLease(force = false): boolean {
    if (!this.useLease) {
      this.ownsLease = true;
      return true;
    }
    const nowMs = this.engine.now();
    if (!force && this.ownsLease && nowMs - this.lastLeaseRenewAtMs < LEASE_RENEW_INTERVAL_MS) {
      return true;
    }
    const res = this.engine.acquireOrRenewWatchdogLease(this.leaseOwner, process.pid, WATCHDOG_LEASE_TTL_MS);
    this.ownsLease = Boolean(res.acquired);
    if (this.ownsLease) {
      this.lastLeaseRenewAtMs = nowMs;
    }
    return this.ownsLease;
  }

  start(): boolean {
    if (this.timer) return this.ownsLease;

    if (this.#tryAcquireLease(true)) {
      this.#startActiveLoop();
      return true;
    }

    this.logger.log?.('[butler-watchdog] another live Watchdog holds DB lease; standing by for 10s takeover check');
    this.takeoverTimer = setInterval(() => {
      if (this.#tryAcquireLease(true)) {
        if (this.takeoverTimer) clearInterval(this.takeoverTimer);
        this.takeoverTimer = null;
        this.logger.log?.('[butler-watchdog] took over expired DB Watchdog lease');
        this.#startActiveLoop();
      }
    }, PASSIVE_TAKEOVER_INTERVAL_MS);
    this.takeoverTimer.unref?.();
    return false;
  }

  #startActiveLoop(): void {
    this.engine.recoverStartup();
    this.engine.store.checkpointWal('TRUNCATE');
    this.lastHealthStatus = 'ok';
    this.lastHealthOkAtMs = this.engine.now();
    this.lastWalCheckpointAtMs = this.lastHealthOkAtMs;
    this.timer = setInterval(() => {
      this.tick().catch((err) => {
        this.logger.error?.(`[butler-watchdog] tick error: ${(err as Error)?.message || err}`);
      });
    }, this.tickMs);
    this.timer.unref?.();
    setTimeout(() => {
      this.tick().catch((err) => {
        this.logger.error?.(`[butler-watchdog] initial tick error: ${(err as Error)?.message || err}`);
      });
    }, 250).unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.takeoverTimer) {
      clearInterval(this.takeoverTimer);
      this.takeoverTimer = null;
    }
    if (this.ownsLease && this.useLease) {
      try {
        this.engine.releaseWatchdogLease(this.leaseOwner);
      } catch {
        // DB may already be closed
      }
      this.ownsLease = false;
    }
  }

  async tick() {
    if (this.inFlight) return { skipped: true as const };
    if (this.useLease && !this.#tryAcquireLease()) {
      return { skipped: true as const, reason: 'lease_not_owned' };
    }
    this.inFlight = true;
    const summary = {
      skipped: false as const,
      polledRuns: 0,
      stalls: 0,
      routinesFired: 0,
      effectsClaimed: 0,
      effectsCompleted: 0,
      effectsDeferred: 0,
      effectsFailed: 0,
    };

    try {
      if (this.host?.isConfigured()) {
        summary.polledRuns = await this.pollActiveRuns();
      }
      summary.stalls = this.engine.detectStalls().length;
      summary.routinesFired = this.engine.collectDueRoutines().length;

      const effectStats = await this.processEffects();
      Object.assign(summary, effectStats);

      const nowMs = this.engine.now();
      if (this.lastHealthStatus !== 'ok' || nowMs - this.lastHealthOkAtMs >= HEALTH_OK_WRITE_INTERVAL_MS) {
        this.engine.setHealth('watchdog', 'ok', 'Watchdog healthy', 0);
        this.lastHealthStatus = 'ok';
        this.lastHealthOkAtMs = nowMs;
      }
      if (summary.polledRuns === 0 && summary.effectsClaimed === 0 && nowMs - this.lastWalCheckpointAtMs >= WAL_CHECKPOINT_INTERVAL_MS) {
        this.engine.store.checkpointWal('PASSIVE');
        this.lastWalCheckpointAtMs = nowMs;
      }
    } catch (err) {
      this.lastHealthStatus = 'warn';
      this.engine.setHealth('watchdog', 'warn', String((err as Error)?.message || err).slice(0, 200), 1);
      throw err;
    } finally {
      this.inFlight = false;
    }
    return summary;
  }

  async pollActiveRuns(): Promise<number> {
    const runs = this.engine.listActiveThreadRuns();
    const nowMs = this.engine.now();
    const activeConvIds = new Set(runs.map((r) => r.conversationId));
    const activeRunIds = new Set(runs.map((r) => r.id));
    for (const cid of this.lastObservedConv.keys()) {
      if (!activeConvIds.has(cid)) this.lastObservedConv.delete(cid);
    }
    for (const rid of this.firstIdleSeenAt.keys()) {
      if (!activeRunIds.has(rid)) this.firstIdleSeenAt.delete(rid);
    }

    for (const run of runs) {
      try {
        const conv = (await this.host.getConversation(run.conversationId)) as Record<string, any>;
        const state = conv?.state || conv?.conversation?.state || {};
        const runState = String(state.runState || state.run_state || '');
        const updateMarker = state.updateTime ?? state.update_time ?? conv?.updateTime ?? state.numSteps ?? state.stepCount ?? '';
        const fingerprint = `${runState}:${updateMarker}`;
        const prevFp = this.lastObservedConv.get(run.conversationId);

        if (runState === 'RUN_STATE_RUNNING') {
          this.firstIdleSeenAt.delete(run.id);
          if (prevFp && prevFp !== fingerprint) {
            this.engine.touchRunActivity(run.conversationId);
          }
          this.lastObservedConv.set(run.conversationId, fingerprint);
          continue;
        }

        if (runState === 'RUN_STATE_IDLE') {
          const seenIdleAt = this.firstIdleSeenAt.get(run.id) ?? nowMs;
          if (!this.firstIdleSeenAt.has(run.id)) {
            this.firstIdleSeenAt.set(run.id, seenIdleAt);
          }
          if (nowMs - seenIdleAt < this.idleGraceMs) {
            continue;
          }

          this.lastObservedConv.delete(run.conversationId);
          this.firstIdleSeenAt.delete(run.id);
          const task = this.engine.getTask(run.taskId);
          this.engine.markRunEnded(run.id, '', { markTaskBlockedIfWorking: run.role === 'worker' });

          if (run.role === 'verifier' && task && task.verdictStatus === 'pending') {
            this.engine.enqueueEffect({
              kind: 'relay_to_butler',
              dedupeKey: `verifier_idle:${run.id}:${nowMs}`,
              spaceId: run.spaceId,
              taskId: run.taskId,
              priority: 85,
              payload: {
                spaceId: run.spaceId,
                taskId: run.taskId,
                event: 'verifier_idle_without_verdict',
                summary: 'Independent verifier stopped without submitting a verdict; inspect the session or retry verification.',
              },
            });
          } else if (run.role === 'worker' && task && task.stage === 'working') {
            this.engine.enqueueEffect({
              kind: 'relay_to_butler',
              dedupeKey: `worker_idle:${run.id}:${nowMs}`,
              spaceId: run.spaceId,
              taskId: run.taskId,
              priority: 80,
              payload: {
                spaceId: run.spaceId,
                taskId: run.taskId,
                event: 'worker_idle_unreported',
                summary: 'Background worker stopped without submitting a structured report; task marked as blocked.',
              },
            });
          }
        }
      } catch (err) {
        this.logger.warn?.(`[butler-watchdog] poll run ${run.id} failed: ${(err as Error)?.message || err}`);
      }
    }
    return runs.length;
  }

  async processEffects() {
    const stats = {
      effectsClaimed: 0,
      effectsCompleted: 0,
      effectsDeferred: 0,
      effectsFailed: 0,
    };

    const claimed = this.engine.claimDueEffects(this.leaseOwner, { limit: 6, leaseMs: 90000 });
    stats.effectsClaimed = claimed.length;
    if (claimed.length === 0) return stats;

    const relaysBySpace = new Map<string, EffectRecord[]>();
    const otherEffects: EffectRecord[] = [];
    for (const eff of claimed) {
      if (eff.kind === 'relay_to_butler') {
        if (!relaysBySpace.has(eff.spaceId)) relaysBySpace.set(eff.spaceId, []);
        relaysBySpace.get(eff.spaceId)!.push(eff);
      } else {
        otherEffects.push(eff);
      }
    }

    for (const eff of otherEffects) {
      const outcome = await this.#executeSingleEffect(eff);
      if (outcome === 'done') stats.effectsCompleted++;
      else if (outcome === 'deferred') stats.effectsDeferred++;
      else stats.effectsFailed++;
    }

    for (const [spaceId, batch] of relaysBySpace.entries()) {
      const outcome = await this.#executeCoalescedRelay(spaceId, batch);
      if (outcome === 'done') stats.effectsCompleted += batch.length;
      else if (outcome === 'deferred') stats.effectsDeferred += batch.length;
      else stats.effectsFailed += batch.length;
    }

    return stats;
  }

  async #executeSingleEffect(effect: EffectRecord): Promise<'done' | 'deferred' | 'failed'> {
    try {
      switch (effect.kind) {
        case 'launch_worker':
          return await this.#handleLaunchWorker(effect);
        case 'deliver_input':
          return await this.#handleDeliverInput(effect);
        case 'stop_worker':
          return await this.#handleStopWorker(effect);
        case 'run_verifier':
          return await this.#handleRunVerifier(effect);
        case 'routine_fire':
          return this.#handleRoutineFire(effect);
        case 'memory_consolidate':
          return this.#handleMemoryConsolidate(effect);
        default:
          this.engine.completeEffect(effect.id, this.leaseOwner);
          return 'done';
      }
    } catch (err) {
      this.engine.failEffect(effect.id, (err as Error)?.message || String(err), this.leaseOwner);
      return 'failed';
    }
  }

  async #abortIfStaleOrDeleted({
    spaceId,
    taskId = '',
    runId = '',
    requirePendingVerdict = false,
    orphanConversationId = '',
    reason = 'Project Space or Task was removed before dispatch.',
  }: {
    spaceId: string;
    taskId?: string;
    runId?: string;
    requirePendingVerdict?: boolean;
    orphanConversationId?: string;
    reason?: string;
  }): Promise<boolean> {
    const curSpace = this.engine.getSpace(spaceId);
    const curTask = taskId ? this.engine.getTask(taskId) : null;
    const curRun = runId ? this.engine.getRun(runId) : null;
    const invalid =
      !curSpace ||
      Boolean(curSpace.archivedAtMs) ||
      (Boolean(taskId) && (!curTask || curTask.stage === 'ended')) ||
      (Boolean(runId) && (!curRun || curRun.status === 'ended')) ||
      (requirePendingVerdict && curTask?.verdictStatus !== 'pending');
    if (!invalid) return false;

    if (orphanConversationId) {
      this.engine.revokeConversation(orphanConversationId, reason);
      try {
        await this.host.updateConversation(orphanConversationId, { archived: true });
      } catch {
        // best-effort archive of orphan conversation created during mid-flight delete
      }
    }
    return true;
  }

  async #handleLaunchWorker(effect: EffectRecord): Promise<'done' | 'deferred'> {
    const p = effect.payload as Record<string, any>;
    const space = this.engine.getSpace(String(p.spaceId || effect.spaceId));
    const task = this.engine.getTask(String(p.taskId || effect.taskId));
    const run = this.engine.getRun(String(p.runId || ''));

    if (!space || !task || !run || task.stage === 'ended' || run.status === 'ended' || (run.status === 'running' && run.kickoffSentAtMs)) {
      this.engine.completeEffect(effect.id, this.leaseOwner);
      return 'done';
    }
    if (space.pausedAtMs) {
      this.engine.deferEffect(effect.id, 5000, this.leaseOwner);
      return 'deferred';
    }

    const deps = this.engine.checkDependencies(task.id);
    if (deps.failed.length > 0) {
      this.engine.markRunEnded(run.id, 'Upstream dependency failed/cancelled', { markTaskBlockedIfWorking: false });
      this.engine.db
        .prepare("UPDATE tasks SET stage = 'blocked_failed', updated_at_ms = ?, revision = revision + 1 WHERE id = ? AND stage != 'ended'")
        .run(this.engine.now(), task.id);
      this.engine.enqueueEffect({
        kind: 'relay_to_butler',
        dedupeKey: `depfail:${task.id}`,
        spaceId: space.id,
        taskId: task.id,
        priority: 80,
        payload: {
          spaceId: space.id,
          taskId: task.id,
          event: 'dependency_failed',
          summary: `Upstream dependency failed or was cancelled (${deps.failed.map((d) => d.title || d.taskId).join(', ')}); task cannot start.`,
        },
      });
      this.engine.completeEffect(effect.id, this.leaseOwner);
      return 'done';
    }
    if (!deps.ready) {
      this.engine.deferEffect(effect.id, 4000, this.leaseOwner);
      return 'deferred';
    }

    // Only fast-forward untouched worktrees for dependency-gated tasks that waited on upstream tasks to land.
    if (task.isolationMode === 'worktree' && !run.kickoffSentAtMs && Array.isArray(task.dependsOn) && task.dependsOn.length > 0) {
      this.engine.refreshUntouchedWorktreeBase(task.id);
    }

    const slot = this.engine.canAcquireSlot(space.id, { humanPriority: false });
    if (!slot.ok) {
      this.engine.deferEffect(effect.id, 3000, this.leaseOwner);
      return 'deferred';
    }
    if (!this.host?.isConfigured()) {
      this.engine.deferEffect(effect.id, 5000, this.leaseOwner);
      return 'deferred';
    }

    const workerModel = task.modelId || run.modelTier || task.modelTier || resolveSpaceModels(space).worker;
    let convId = run.conversationId || '';
    let createdFreshConv = false;
    if (!convId) {
      const created = await this.host.createConversation({
        projectId: space.projectId || process.env.ANTIGRAVITY_PROJECT_ID || '',
        title: `[Butler] ${task.title}`,
        model: workerModel,
        tags: ['butler', 'butler:worker', `butler:space:${space.id}`, `butler:task:${task.id}`],
      });
      convId = created.conversationId || created.id || '';
      if (!convId) {
        throw new Error('CreateConversation returned empty conversationId');
      }
      createdFreshConv = true;
      if (
        await this.#abortIfStaleOrDeleted({
          spaceId: space.id,
          taskId: task.id,
          runId: run.id,
          orphanConversationId: convId,
          reason: `Space or task ${task.id} was deleted while creating worker conversation.`,
        })
      ) {
        this.engine.completeEffect(effect.id, this.leaseOwner);
        return 'done';
      }
      this.engine.bindRunConversation(run.id, convId);
    }

    if (
      await this.#abortIfStaleOrDeleted({
        spaceId: space.id,
        taskId: task.id,
        runId: run.id,
        orphanConversationId: createdFreshConv ? convId : '',
        reason: `Space or task ${task.id} was deleted before launching worker.`,
      })
    ) {
      this.engine.completeEffect(effect.id, this.leaseOwner);
      return 'done';
    }

    const triggerLines = [
      `Start executing task "${task.title}". Follow the injected <butler-worker-contract> in your system context (goal, assigned worktree, active constraints, relevant memory, and done_when criteria).`,
    ];
    if (task.isolationMode === 'worktree' && task.branchName) {
      triggerLines.push(
        `Work strictly inside "${task.worktreePath}" (shell commands are auto-anchored there; use absolute paths for file edits). Commit cleanly on branch "${task.branchName}", then report via call_mcp_tool(ServerName="agy-butler_core", ToolName="butler_worker_report", Arguments={ status: "ready", headline: "...", changed: [...], verified: "..." }).`,
      );
    } else {
      triggerLines.push(
        'When finished, report via call_mcp_tool(ServerName="agy-butler_core", ToolName="butler_worker_report", Arguments={ status: "ready", headline: "...", changed: [...], verified: "..." }). If human input or approval is needed, call butler_worker_ask on server "agy-butler_core" and end your turn immediately.',
      );
    }
    if (p.retryInstruction) {
      triggerLines.push(`Additional instruction: ${String(p.retryInstruction)}`);
    }

    await this.host.sendMessage(convId, triggerLines.join('\n'), {
      title: `Butler Task: ${task.title}`,
      asUser: this.useAsUser,
      model: workerModel,
      projectId: space.projectId || undefined,
    });

    if (!this.engine.getRun(run.id) || !this.engine.getSpace(space.id)) {
      this.engine.revokeConversation(convId, `Space or run ${run.id} vanished right after worker kickoff.`);
      try {
        await this.host.updateConversation(convId, { archived: true });
      } catch {
        // best-effort archive
      }
      this.engine.completeEffect(effect.id, this.leaseOwner);
      return 'done';
    }

    this.engine.markRunStarted(run.id, convId, { usesHumanSlot: slot.usesHumanSlot, kickoffSent: true });
    this.engine.completeEffect(effect.id, this.leaseOwner);
    return 'done';
  }

  async #handleDeliverInput(effect: EffectRecord): Promise<'done' | 'deferred'> {
    const p = effect.payload as Record<string, any>;
    const conversationId = String(p.conversationId || '');
    const space = this.engine.getSpace(effect.spaceId);
    const task = effect.taskId ? this.engine.getTask(effect.taskId) : null;
    let run = p.runId ? this.engine.getRun(String(p.runId)) : task?.latestRun || null;

    if (!space || !conversationId || task?.stage === 'ended') {
      this.engine.completeEffect(effect.id, this.leaseOwner);
      return 'done';
    }
    if (run && run.status === 'ended') {
      if (task?.latestRun && task.latestRun.status !== 'ended') {
        run = task.latestRun;
      } else {
        this.engine.completeEffect(effect.id, this.leaseOwner);
        return 'done';
      }
    }
    if (space.pausedAtMs && !p.humanPriority) {
      this.engine.deferEffect(effect.id, 5000, this.leaseOwner);
      return 'deferred';
    }

    let usesHumanSlot = false;
    if (run && run.status !== 'running') {
      const slot = this.engine.canAcquireSlot(space.id, { humanPriority: Boolean(p.humanPriority) });
      if (!slot.ok) {
        this.engine.deferEffect(effect.id, 2000, this.leaseOwner);
        return 'deferred';
      }
      usesHumanSlot = slot.usesHumanSlot;
    }

    if (!this.host?.isConfigured()) {
      this.engine.deferEffect(effect.id, 5000, this.leaseOwner);
      return 'deferred';
    }

    if (
      await this.#abortIfStaleOrDeleted({
        spaceId: space.id,
        taskId: effect.taskId || '',
        runId: run?.id || '',
      })
    ) {
      this.engine.completeEffect(effect.id, this.leaseOwner);
      return 'done';
    }

    const needsBootstrap = Boolean(this.useAsUser && run && run.generation === 1 && !run.kickoffSentAtMs);
    await this.host.sendMessage(conversationId, String(p.message || ''), {
      title: String(p.title || 'Butler Update'),
      asUser: needsBootstrap,
      model: needsBootstrap ? task?.modelId || run?.modelTier || task?.modelTier || 'flash' : undefined,
      projectId: space.projectId || undefined,
    });

    if (run && run.status !== 'running' && this.engine.getRun(run.id) && this.engine.getSpace(space.id)) {
      this.engine.markRunStarted(run.id, conversationId, { usesHumanSlot, kickoffSent: true });
    }
    if (run?.id) this.firstIdleSeenAt.delete(run.id);
    this.engine.completeEffect(effect.id, this.leaseOwner);
    return 'done';
  }

  async #handleStopWorker(effect: EffectRecord): Promise<'done' | 'failed'> {
    const p = effect.payload as Record<string, any>;
    const conversationId = String(p.conversationId || '');
    const space = this.engine.getSpace(effect.spaceId);
    if (!conversationId || !this.host?.isConfigured()) {
      this.engine.completeEffect(effect.id, this.leaseOwner);
      return 'done';
    }
    try {
      await this.host.sendMessage(
        conversationId,
        `[Butler STOP] ${String(p.reason || 'Task terminated.')} Stop work immediately and do not modify files or invoke further tools.`,
        {
          title: 'Butler Stop Signal',
          asUser: false,
          projectId: space?.projectId || undefined,
        },
      );
    } catch (err) {
      const msg = String((err as Error)?.message || err);
      const isGone = /not found|404|deleted|archived|does not exist/i.test(msg);
      if (!isGone && effect.attempts < 3) {
        this.logger.warn?.(`[butler-watchdog] stop_worker delivery failed for ${conversationId}, retrying: ${msg}`);
        this.engine.failEffect(effect.id, msg, this.leaseOwner);
        return 'failed';
      }
    }
    this.engine.completeEffect(effect.id, this.leaseOwner);
    return 'done';
  }

  async #handleRunVerifier(effect: EffectRecord): Promise<'done' | 'deferred'> {
    const p = effect.payload as Record<string, any>;
    const space = this.engine.getSpace(String(p.spaceId || effect.spaceId));
    const task = this.engine.getTask(String(p.taskId || effect.taskId));
    if (!space || !task || task.stage === 'ended' || task.verdictStatus !== 'pending') {
      this.engine.completeEffect(effect.id, this.leaseOwner);
      return 'done';
    }
    if (space.pausedAtMs) {
      this.engine.deferEffect(effect.id, 5000, this.leaseOwner);
      return 'deferred';
    }
    const slot = this.engine.canAcquireSlot(space.id, { humanPriority: false });
    if (!slot.ok) {
      this.engine.deferEffect(effect.id, 3000, this.leaseOwner);
      return 'deferred';
    }
    if (!this.host?.isConfigured()) {
      this.engine.deferEffect(effect.id, 5000, this.leaseOwner);
      return 'deferred';
    }

    const models = resolveSpaceModels(space);
    const verifierRun =
      task.latestVerifierRun && task.latestVerifierRun.status === 'pending'
        ? task.latestVerifierRun
        : this.engine.createVerifierRun(task.id);

    let convId = verifierRun.conversationId || '';
    let createdFreshConv = false;
    if (!convId) {
      const created = await this.host.createConversation({
        projectId: space.projectId || process.env.ANTIGRAVITY_PROJECT_ID || '',
        title: `[Verify] ${task.title}`,
        model: models.verifier,
        tags: ['butler', 'butler:verifier', `butler:space:${space.id}`, `butler:task:${task.id}`],
      });
      convId = created.conversationId || created.id || '';
      if (!convId) throw new Error('CreateConversation returned empty conversationId for verifier');
      createdFreshConv = true;
      if (
        await this.#abortIfStaleOrDeleted({
          spaceId: space.id,
          taskId: task.id,
          runId: verifierRun.id,
          requirePendingVerdict: true,
          orphanConversationId: convId,
          reason: `Space or task ${task.id} was removed while creating verifier conversation.`,
        })
      ) {
        this.engine.completeEffect(effect.id, this.leaseOwner);
        return 'done';
      }
      this.engine.bindRunConversation(verifierRun.id, convId);
    }

    if (
      await this.#abortIfStaleOrDeleted({
        spaceId: space.id,
        taskId: task.id,
        runId: verifierRun.id,
        requirePendingVerdict: true,
        orphanConversationId: createdFreshConv ? convId : '',
        reason: `Space or task ${task.id} was removed before starting verifier.`,
      })
    ) {
      this.engine.completeEffect(effect.id, this.leaseOwner);
      return 'done';
    }

    const trigger = [
      `Start independent read-only verification for task "${task.title}" (review tier: ${String(p.reviewTier || task.reviewTier || 'standard')}).`,
      `Inspect the actual worktree "${task.worktreePath || '(space folder)'}", git diff, tests, and done_when criteria directly without modifying any files (shell commands are auto-anchored to the worktree).`,
      'Record your verdict via call_mcp_tool(ServerName="agy-butler_core", ToolName="butler_verdict_record", Arguments={ verdict: "passed"|"rejected", summary: "...", findings: [...] }).',
    ].join('\n');

    await this.host.sendMessage(convId, trigger, {
      title: `Verify Task: ${task.title}`,
      asUser: this.useAsUser,
      model: models.verifier,
      projectId: space.projectId || undefined,
    });

    if (!this.engine.getRun(verifierRun.id) || !this.engine.getSpace(space.id)) {
      this.engine.revokeConversation(convId, `Space or verifier run ${verifierRun.id} vanished right after kickoff.`);
      try {
        await this.host.updateConversation(convId, { archived: true });
      } catch {
        // best-effort archive
      }
      this.engine.completeEffect(effect.id, this.leaseOwner);
      return 'done';
    }

    this.engine.markRunStarted(verifierRun.id, convId, { usesHumanSlot: slot.usesHumanSlot, kickoffSent: true });
    this.engine.completeEffect(effect.id, this.leaseOwner);
    return 'done';
  }

  #handleRoutineFire(effect: EffectRecord): 'done' {
    const p = effect.payload as Record<string, any>;
    const space = this.engine.getSpace(String(p.spaceId || effect.spaceId));
    if (!space || space.pausedAtMs || space.archivedAtMs) {
      this.engine.completeEffect(effect.id, this.leaseOwner);
      return 'done';
    }
    if (p.routineId) {
      const routine = this.engine.getRoutine(String(p.routineId));
      if (!routine || (!p.isOneShot && !routine.enabled)) {
        this.engine.completeEffect(effect.id, this.leaseOwner);
        return 'done';
      }
    }
    this.engine.dispatchTask({
      spaceId: space.id,
      title: `[Routine] ${String(p.name || '')}`,
      goal: String(p.prompt || ''),
      track: 'thread',
      isolationMode: space.verifiedPrimaryFolder ? 'worktree' : 'read_only',
      modelTier: (p.modelTier || undefined) as ModelTier | undefined,
      requestId: effect.dedupeKey,
    });
    this.engine.completeEffect(effect.id, this.leaseOwner);
    return 'done';
  }

  #handleMemoryConsolidate(effect: EffectRecord): 'done' {
    const spaceId = String((effect.payload as Record<string, any>)?.spaceId || effect.spaceId);
    if (spaceId) {
      this.engine.consolidateMemory(spaceId);
    }
    this.engine.completeEffect(effect.id, this.leaseOwner);
    return 'done';
  }

  async #executeCoalescedRelay(spaceId: string, batch: EffectRecord[]): Promise<'done' | 'deferred' | 'failed'> {
    const space = this.engine.getSpace(spaceId);
    if (!space || space.archivedAtMs) {
      for (const eff of batch) this.engine.completeEffect(eff.id, this.leaseOwner);
      return 'done';
    }
    if (!space.mainConversationId) {
      for (const eff of batch) this.engine.deferEffect(eff.id, 30_000, this.leaseOwner);
      return 'deferred';
    }
    if (space.pausedAtMs) {
      for (const eff of batch) this.engine.deferEffect(eff.id, 5000, this.leaseOwner);
      return 'deferred';
    }
    if (!this.host?.isConfigured()) {
      for (const eff of batch) this.engine.deferEffect(eff.id, 5000, this.leaseOwner);
      return 'deferred';
    }

    try {
      const conv = (await this.host.getConversation(space.mainConversationId)) as Record<string, any>;
      const state = conv?.state || conv?.conversation?.state || {};
      const runState = String(state.runState || state.run_state || '');

      if (runState !== 'RUN_STATE_IDLE' && runState !== '') {
        for (const eff of batch) this.engine.deferEffect(eff.id, 3000, this.leaseOwner);
        return 'deferred';
      }

      const byTask = new Map<string, EffectRecord>();
      for (const eff of batch) {
        const key = eff.taskId || `misc:${eff.id}`;
        const prev = byTask.get(key);
        if (!prev || eff.priority > prev.priority || (eff.priority === prev.priority && eff.id > prev.id)) {
          byTask.set(key, eff);
        }
      }

      const STALE_IF_ENDED = new Set([
        'report:ready',
        'needs_approval',
        'needs_answer',
        'stalled',
        'base_outdated',
        'verdict:passed',
        'verdict:rejected',
        'worker_idle_unreported',
        'silent_stop',
      ]);
      const items = [...byTask.values()].filter((eff) => {
        if (!eff.taskId) return true;
        const evName = String((eff.payload as Record<string, unknown>)?.event || '');
        if (!STALE_IF_ENDED.has(evName)) return true;
        const t = this.engine.getTask(eff.taskId);
        return Boolean(t && t.stage !== 'ended');
      });
      if (items.length === 0) {
        for (const eff of batch) this.engine.completeEffect(eff.id, this.leaseOwner);
        return 'done';
      }
      const openRunning = this.engine
        .listTasks(space.id, { includeEnded: false })
        .filter((t) => t.stage === 'working' && !t.latestRun?.stallReason).length;

      const taskTitles = items.map((eff) => (eff.taskId ? this.engine.getTask(eff.taskId)?.title || '' : '')).filter(Boolean);
      const isZh = preferChineseLocale(space.name, taskTitles);

      const lines = isZh
        ? [`[管家后台聚合汇报 · ${space.name}]`, `有 ${items.length} 项进展需要关注：`]
        : [`[Butler Watchdog Coalesced Update · ${space.name}]`, `${items.length} update(s) ready for review:`];

      items.forEach((eff, idx) => {
        const p = (eff.payload || {}) as Record<string, any>;
        const task = eff.taskId ? this.engine.getTask(eff.taskId) : null;
        const name = task ? (isZh ? `「${task.title}」` : `"${task.title}"`) : isZh ? '空间提醒' : 'Space Notice';
        let sentence = '';
        if (p.event === 'needs_approval' || p.event === 'needs_answer') {
          sentence = isZh
            ? `等你拍板：${String(p.question?.question || '有待确认的问题')}`
            : `Needs decision: ${String(p.question?.question || 'pending question')}`;
        } else if (p.event === 'verdict:passed') {
          sentence = isZh
            ? `独立核验已通过（${String(p.verdict?.summary || '').slice(0, 140)}），请认领核验结论并给出差异预演与合入建议。`
            : `Verification passed (${String(p.verdict?.summary || '').slice(0, 140)}); claim the verdict and propose landing.`;
        } else if (p.event === 'verdict:rejected') {
          sentence = isZh
            ? `独立核验未通过：${String(p.verdict?.summary || '').slice(0, 160)}`
            : `Verification rejected: ${String(p.verdict?.summary || '').slice(0, 160)}`;
        } else if (p.event === 'report:ready') {
          sentence = isZh
            ? `已完成：${String(p.headline || p.summary || '').slice(0, 160)}`
            : `Completed: ${String(p.headline || p.summary || '').slice(0, 160)}`;
        } else if (p.event === 'stalled') {
          sentence = isZh
            ? `进展停滞（${String(p.reason || '近期无活动')}），建议查看线程或发起重试。`
            : `Stalled (${String(p.reason || 'no recent progress')}); inspect the thread or retry.`;
        } else if (p.event === 'base_outdated') {
          sentence = isZh
            ? `目标分支已更新导致文件冲突（${String(p.summary || '')}），建议通知该任务变基复测。`
            : `Target branch updated with conflicts (${String(p.summary || '')}); rebase recommended.`;
        } else {
          sentence = String(p.summary || p.reason || p.event || (isZh ? '状态已更新' : 'Status updated')).slice(0, 180);
        }
        lines.push(`${idx + 1}. ${name} (${eff.taskId || space.id}): ${sentence}`);
      });
      if (openRunning > 0) {
        lines.push(
          isZh
            ? `另有 ${openRunning} 个后台任务仍在推进中。`
            : `${openRunning} other task(s) are still progressing in the background.`,
        );
      }
      lines.push(
        '',
        isZh
          ? '请用像同事当面同步一样简洁通俗的中文，第一句直接给出结论或需要用户拍板的事项，不要照搬原始内部状态名。如果独立核验已通过，先调用 butler_verdict_claim 再给出预演合入建议。'
          : "Summarize the actionable outcomes and needed decisions concisely in the user's preferred language (lead with the conclusion, avoid raw internal enums or log dumps). If verification passed, call butler_verdict_claim before offering diff preview and landing.",
      );

      await this.host.sendMessage(space.mainConversationId, lines.join('\n'), {
        title: isZh ? `Butler 动态（${items.length}）` : `Butler Update (${items.length})`,
        asUser: false,
        projectId: space.projectId || undefined,
      });

      for (const eff of batch) this.engine.completeEffect(eff.id, this.leaseOwner);
      return 'done';
    } catch (err) {
      const msg = (err as Error)?.message || String(err);
      for (const eff of batch) this.engine.failEffect(eff.id, msg, this.leaseOwner);
      return 'failed';
    }
  }
}
