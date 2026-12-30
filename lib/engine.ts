import type { Database } from 'bun:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, rmSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { computeNextCronMs, validateTimezone } from './cron.ts';
import { SpaceTrustSigner } from './crypto-trust.ts';
import { classifyReviewTier, evaluateDoneWhen, hasMachineDoneWhenChecks, validateAndNormalizeDoneWhen } from './done-checks.ts';
import { SpaceMemoryStore } from './memory.ts';
import { ButlerStore, parseJsonSafe } from './store.ts';
import type {
  ArtifactInput,
  ConversationBinding,
  DoneWhenEvaluation,
  DoneWhenItem,
  EffectKind,
  EffectRecord,
  HealthEntry,
  HealthStatus,
  HookTurnState,
  HumanQuestion,
  IsolationMode,
  LedgerEntry,
  LedgerKind,
  LedgerStatus,
  ModelPreset,
  ModelTier,
  PolicyMode,
  ReviewTier,
  Routine,
  Run,
  RunRole,
  RunStatus,
  ScopeOverlap,
  SlotStats,
  Space,
  Task,
  TaskArtifact,
  TaskEvent,
  TaskOutcome,
  TaskStage,
  TaskTrack,
  VerdictRecord,
  VerdictStatus,
  WatchdogLease,
  WorkerReportRecord,
} from './types.ts';
import { buildUniqueTaskSlug, WorktreePool, type WorktreeDiffResult } from './worktree-pool.ts';

export const MODEL_PRESETS: Record<ModelPreset, { coordinator: ModelTier; worker: ModelTier; verifier: ModelTier }> = {
  fast: { coordinator: 'flash', worker: 'flash_lite', verifier: 'flash' },
  balanced: { coordinator: 'pro', worker: 'flash', verifier: 'pro' },
  ultimate: { coordinator: 'pro', worker: 'pro', verifier: 'pro' },
};

export function resolveSpaceModels(space: Pick<Space, 'modelPreset' | 'coordinatorModel' | 'workerModel'> | null | undefined): {
  coordinator: string;
  worker: string;
  verifier: string;
} {
  const preset = MODEL_PRESETS[space?.modelPreset || 'balanced'] || MODEL_PRESETS.balanced;
  const coordinator = String(space?.coordinatorModel || '').trim() || preset.coordinator;
  const worker = String(space?.workerModel || '').trim() || preset.worker;
  const verifier = String(space?.coordinatorModel || '').trim() || preset.verifier;
  return { coordinator, worker, verifier };
}

export const STALL_IDLE_MS = 10 * 60 * 1000;
export const LEDGER_CLOSED_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_DONE_CHECK_AUTO_RETRIES = 2;
export const WATCHDOG_LEASE_TTL_MS = 30_000;

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = Record<string, any>;

function newId(prefix: string): string {
  return `${prefix}_${randomBytes(6).toString('hex')}`;
}

function sha256Short(text: string): string {
  return createHash('sha256').update(String(text || '')).digest('hex').slice(0, 16);
}

function normalizeScopePattern(raw: string): string {
  return String(raw || '')
    .trim()
    .replace(/^\.\//, '')
    .replace(/\/+$/, '')
    .replace(/\/\*\*$/, '')
    .replace(/\/\*$/, '');
}

function pathsOverlap(a: string, b: string): boolean {
  const na = normalizeScopePattern(a);
  const nb = normalizeScopePattern(b);
  if (!na || !nb) return false;
  return na === nb || na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`);
}

function taskNeedsHumanAttention(t: Task): boolean {
  if (t.stage === 'ended') return false;
  if (t.latestRun?.stallReason) return true;
  if (t.stage === 'needs_approval' || t.stage === 'needs_answer' || t.stage === 'blocked_failed') return true;
  if (t.stage === 'awaiting_review' && t.verdictStatus !== 'pending') return true;
  if (t.stage === 'awaiting_review' && t.verdictStatus === 'pending' && t.latestVerifierRun?.status === 'ended') {
    return true;
  }
  return false;
}

export class ButlerEngine {
  readonly dataDir: string;
  readonly now: () => number;
  readonly store: ButlerStore;
  readonly trust: SpaceTrustSigner;
  readonly memory: SpaceMemoryStore;
  readonly worktrees: WorktreePool;

  constructor(dataDir: string, { now = () => Date.now() }: { now?: () => number } = {}) {
    this.dataDir = dataDir;
    this.now = now;
    this.store = new ButlerStore(dataDir);
    this.trust = new SpaceTrustSigner(this.store.layout.trustKeyPath);
    this.memory = new SpaceMemoryStore(dataDir, { db: this.store.db });
    this.worktrees = new WorktreePool();
  }

  close(): void {
    this.store.close();
  }

  get db(): Database {
    return this.store.db;
  }

  // ---------------------------------------------------------------------------
  // Watchdog DB Heartbeat Lease
  // ---------------------------------------------------------------------------

  acquireOrRenewWatchdogLease(ownerId: string, pid: number, leaseMs = WATCHDOG_LEASE_TTL_MS) {
    const ts = this.now();
    const expiresAt = ts + Math.max(5000, leaseMs);
    return this.store.atomic(() => {
      const row = this.db.prepare('SELECT * FROM watchdog_lease WHERE id = 1').get() as Row | null;
      if (!row || row.owner_id === ownerId || row.lease_expires_at_ms <= ts) {
        this.db
          .prepare(
            `INSERT INTO watchdog_lease(id, owner_id, pid, heartbeat_at_ms, lease_expires_at_ms)
             VALUES (1, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               owner_id = excluded.owner_id,
               pid = excluded.pid,
               heartbeat_at_ms = excluded.heartbeat_at_ms,
               lease_expires_at_ms = excluded.lease_expires_at_ms`,
          )
          .run(ownerId, Number(pid) || 0, ts, expiresAt);
        return { acquired: true, ownerId, heartbeatAtMs: ts, leaseExpiresAtMs: expiresAt };
      }
      return {
        acquired: false,
        ownerId: String(row.owner_id),
        pid: Number(row.pid),
        heartbeatAtMs: Number(row.heartbeat_at_ms),
        leaseExpiresAtMs: Number(row.lease_expires_at_ms),
      };
    });
  }

  releaseWatchdogLease(ownerId: string): void {
    this.db.prepare('DELETE FROM watchdog_lease WHERE id = 1 AND owner_id = ?').run(ownerId);
  }

  getWatchdogLease(): WatchdogLease | null {
    const row = this.db.prepare('SELECT * FROM watchdog_lease WHERE id = 1').get() as Row | null;
    if (!row) return null;
    const ts = this.now();
    return {
      ownerId: String(row.owner_id),
      pid: Number(row.pid),
      heartbeatAtMs: Number(row.heartbeat_at_ms),
      leaseExpiresAtMs: Number(row.lease_expires_at_ms),
      alive: Number(row.lease_expires_at_ms) > ts,
      ageMs: Math.max(0, ts - Number(row.heartbeat_at_ms)),
    };
  }

  // ---------------------------------------------------------------------------
  // Spaces
  // ---------------------------------------------------------------------------

  #assertMainConversationAvailable(conversationId: string, excludeSpaceId = ''): void {
    if (!conversationId) return;
    const dup = this.db
      .prepare('SELECT id, name FROM spaces WHERE main_conversation_id = ? AND archived_at_ms IS NULL AND id != ?')
      .get(conversationId, excludeSpaceId) as Row | null;
    if (dup) {
      throw new Error(`Conversation ${conversationId} is already bound as Main Chat for Space "${dup.name}" (${dup.id}).`);
    }
  }

  createSpace({
    name,
    description = '',
    instructions = '',
    projectId = '',
    mainConversationId = '',
    folders = [],
    policyMode = 'manual',
    modelPreset = 'balanced',
    coordinatorModel = '',
    workerModel = '',
    maxWorkers = 6,
    verdictGateEnabled = false,
    defaultBaseRef = '',
    worktreeSetupCmd = '',
    worktreeCopyFiles = [],
  }: {
    name: string;
    description?: string;
    instructions?: string;
    projectId?: string;
    mainConversationId?: string;
    folders?: string[];
    policyMode?: PolicyMode;
    modelPreset?: ModelPreset;
    coordinatorModel?: string;
    workerModel?: string;
    maxWorkers?: number;
    verdictGateEnabled?: boolean;
    defaultBaseRef?: string;
    worktreeSetupCmd?: string;
    worktreeCopyFiles?: string[];
  }): Space {
    const cleanName = String(name || '').trim();
    if (!cleanName) throw new Error('Space name cannot be empty.');
    if (!MODEL_PRESETS[modelPreset]) throw new Error(`Invalid modelPreset: ${modelPreset}`);
    if (!['manual', 'observe', 'auto'].includes(policyMode)) {
      throw new Error(`Invalid policyMode: ${policyMode}`);
    }
    this.#assertMainConversationAvailable(mainConversationId);

    const workers = Math.min(Math.max(Number(maxWorkers) || 6, 1), 20);
    const ts = this.now();
    const id = newId('spc');

    this.store.atomic(() => {
      this.db
        .prepare(
          `INSERT INTO spaces(
            id, name, description, instructions, project_id, main_conversation_id,
            policy_mode, model_preset, coordinator_model, worker_model, max_workers, verdict_gate_enabled,
            default_base_ref, worktree_setup_cmd, worktree_copy_files_json,
            created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          cleanName,
          String(description || ''),
          String(instructions || ''),
          String(projectId || ''),
          String(mainConversationId || ''),
          policyMode,
          modelPreset,
          String(coordinatorModel || '').trim(),
          String(workerModel || '').trim(),
          workers,
          verdictGateEnabled ? 1 : 0,
          String(defaultBaseRef || ''),
          String(worktreeSetupCmd || ''),
          JSON.stringify(Array.isArray(worktreeCopyFiles) ? worktreeCopyFiles : []),
          ts,
          ts,
        );

      const list = Array.isArray(folders) ? folders : [];
      list.forEach((folder, idx) => {
        if (!folder || typeof folder !== 'string') return;
        const canonical = this.trust.canonicalFolderPath(folder);
        const mac = this.trust.signFolder(id, canonical);
        this.db
          .prepare(
            `INSERT OR IGNORE INTO space_folders(id, space_id, folder_path, mac, is_primary, created_at_ms)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(newId('fld'), id, canonical, mac, idx === 0 ? 1 : 0, ts);
      });
    });

    return this.getSpace(id)!;
  }

  getSpace(spaceId: string): Space | null {
    const row = this.db.prepare('SELECT * FROM spaces WHERE id = ?').get(spaceId) as Row | null;
    return row ? this.#hydrateSpace(row) : null;
  }

  listSpaces({ includeArchived = false }: { includeArchived?: boolean } = {}): Space[] {
    const rows = (
      includeArchived
        ? this.db.prepare('SELECT * FROM spaces ORDER BY updated_at_ms DESC').all()
        : this.db.prepare('SELECT * FROM spaces WHERE archived_at_ms IS NULL ORDER BY updated_at_ms DESC').all()
    ) as Row[];
    return rows.map((r) => this.#hydrateSpace(r));
  }

  findSpaceByConversation(conversationId: string): ConversationBinding | null {
    if (!conversationId) return null;
    const mainRow = this.db
      .prepare('SELECT * FROM spaces WHERE main_conversation_id = ? AND archived_at_ms IS NULL')
      .get(conversationId) as Row | null;
    if (mainRow) return { role: 'main_chat', space: this.#hydrateSpace(mainRow), run: null, task: null };

    const runRow = this.db
      .prepare('SELECT * FROM runs WHERE conversation_id = ? ORDER BY generation DESC, created_at_ms DESC, rowid DESC LIMIT 1')
      .get(conversationId) as Row | null;
    if (runRow) {
      const space = this.getSpace(runRow.space_id);
      const task = this.getTask(runRow.task_id);
      if (space) {
        return { role: (runRow.role || 'worker') as RunRole, space, run: this.#hydrateRun(runRow), task };
      }
    }
    return null;
  }

  findSpaceByFolderOrProject({ projectId = '', workspacePaths = [] }: { projectId?: string; workspacePaths?: string[] } = {}): Space | null {
    if (projectId) {
      const row = this.db
        .prepare('SELECT * FROM spaces WHERE project_id = ? AND archived_at_ms IS NULL ORDER BY updated_at_ms DESC LIMIT 1')
        .get(projectId) as Row | null;
      if (row) return this.#hydrateSpace(row);
    }
    for (const p of workspacePaths || []) {
      const canonical = this.trust.canonicalFolderPath(p);
      const f = this.db
        .prepare(
          `SELECT s.* FROM spaces s JOIN space_folders sf ON sf.space_id = s.id
           WHERE sf.folder_path = ? AND s.archived_at_ms IS NULL LIMIT 1`,
        )
        .get(canonical) as Row | null;
      if (f) return this.#hydrateSpace(f);
    }
    return null;
  }

  updateSpace(spaceId: string, patch: Record<string, any> = {}): Space {
    const existing = this.getSpace(spaceId);
    if (!existing) throw new Error(`Space not found: ${spaceId}`);
    if (patch.mainConversationId && patch.mainConversationId !== existing.mainConversationId) {
      this.#assertMainConversationAvailable(String(patch.mainConversationId), spaceId);
    }

    const ts = this.now();
    const next = {
      name: patch.name !== undefined ? String(patch.name).trim() || existing.name : existing.name,
      description: patch.description !== undefined ? String(patch.description) : existing.description,
      instructions: patch.instructions !== undefined ? String(patch.instructions) : existing.instructions,
      projectId: patch.projectId !== undefined ? String(patch.projectId) : existing.projectId,
      mainConversationId:
        patch.mainConversationId !== undefined ? String(patch.mainConversationId) : existing.mainConversationId,
      policyMode:
        patch.policyMode && ['manual', 'observe', 'auto'].includes(patch.policyMode)
          ? (patch.policyMode as PolicyMode)
          : existing.policyMode,
      modelPreset:
        patch.modelPreset && MODEL_PRESETS[patch.modelPreset as ModelPreset]
          ? (patch.modelPreset as ModelPreset)
          : existing.modelPreset,
      coordinatorModel:
        patch.coordinatorModel !== undefined ? String(patch.coordinatorModel || '').trim() : existing.coordinatorModel,
      workerModel:
        patch.workerModel !== undefined ? String(patch.workerModel || '').trim() : existing.workerModel,
      maxWorkers:
        patch.maxWorkers !== undefined
          ? Math.min(Math.max(Number(patch.maxWorkers) || existing.maxWorkers, 1), 20)
          : existing.maxWorkers,
      mutedKinds: Array.isArray(patch.mutedKinds) ? patch.mutedKinds : existing.mutedKinds,
      verdictGateEnabled:
        patch.verdictGateEnabled !== undefined ? Boolean(patch.verdictGateEnabled) : existing.verdictGateEnabled,
      defaultBaseRef: patch.defaultBaseRef !== undefined ? String(patch.defaultBaseRef) : existing.defaultBaseRef,
      worktreeSetupCmd: patch.worktreeSetupCmd !== undefined ? String(patch.worktreeSetupCmd) : existing.worktreeSetupCmd,
      worktreeCopyFiles: Array.isArray(patch.worktreeCopyFiles) ? patch.worktreeCopyFiles : existing.worktreeCopyFiles,
    };

    this.store.atomic(() => {
      this.db
        .prepare(
          `UPDATE spaces SET
            name = ?, description = ?, instructions = ?, project_id = ?, main_conversation_id = ?,
            policy_mode = ?, model_preset = ?, coordinator_model = ?, worker_model = ?, max_workers = ?, muted_kinds_json = ?,
            verdict_gate_enabled = ?, default_base_ref = ?, worktree_setup_cmd = ?,
            worktree_copy_files_json = ?, updated_at_ms = ?
           WHERE id = ?`,
        )
        .run(
          next.name,
          next.description,
          next.instructions,
          next.projectId,
          next.mainConversationId,
          next.policyMode,
          next.modelPreset,
          next.coordinatorModel,
          next.workerModel,
          next.maxWorkers,
          JSON.stringify(next.mutedKinds),
          next.verdictGateEnabled ? 1 : 0,
          next.defaultBaseRef,
          next.worktreeSetupCmd,
          JSON.stringify(next.worktreeCopyFiles),
          ts,
          spaceId,
        );
    });
    return this.getSpace(spaceId)!;
  }

  addSpaceFolder(spaceId: string, folderPath: string, { isPrimary = false }: { isPrimary?: boolean } = {}): Space {
    const space = this.getSpace(spaceId);
    if (!space) throw new Error(`Space not found: ${spaceId}`);
    const canonical = this.trust.canonicalFolderPath(folderPath);
    const mac = this.trust.signFolder(spaceId, canonical);
    const ts = this.now();
    this.store.atomic(() => {
      if (isPrimary) {
        this.db.prepare('UPDATE space_folders SET is_primary = 0 WHERE space_id = ?').run(spaceId);
      }
      this.db
        .prepare(
          `INSERT INTO space_folders(id, space_id, folder_path, mac, is_primary, created_at_ms)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(space_id, folder_path) DO UPDATE SET mac = excluded.mac, is_primary = excluded.is_primary`,
        )
        .run(newId('fld'), spaceId, canonical, mac, isPrimary ? 1 : 0, ts);
      this.db.prepare('UPDATE spaces SET updated_at_ms = ? WHERE id = ?').run(ts, spaceId);
    });
    return this.getSpace(spaceId)!;
  }

  removeSpaceFolder(spaceId: string, folderPath: string): Space {
    const canonical = this.trust.canonicalFolderPath(folderPath);
    const ts = this.now();
    this.store.atomic(() => {
      this.db.prepare('DELETE FROM space_folders WHERE space_id = ? AND folder_path = ?').run(spaceId, canonical);
      this.db.prepare('UPDATE spaces SET updated_at_ms = ? WHERE id = ?').run(ts, spaceId);
    });
    return this.getSpace(spaceId)!;
  }

  archiveSpace(
    spaceId: string,
    { stopActiveWorkers = true }: { stopActiveWorkers?: boolean } = {},
  ): { space: Space; stoppedWorkers: number } {
    const space = this.getSpace(spaceId);
    if (!space) throw new Error(`Space not found: ${spaceId}`);
    if (space.archivedAtMs) return { space, stoppedWorkers: 0 };

    const ts = this.now();
    let stoppedWorkers = 0;
    this.store.atomic(() => {
      this.db
        .prepare('UPDATE spaces SET archived_at_ms = ?, paused_at_ms = COALESCE(paused_at_ms, ?), updated_at_ms = ? WHERE id = ?')
        .run(ts, ts, ts, spaceId);
      if (stopActiveWorkers) {
        const running = this.db
          .prepare("SELECT * FROM runs WHERE space_id = ? AND status = 'running' AND conversation_id != ''")
          .all(spaceId) as Row[];
        for (const r of running) {
          this.enqueueEffect({
            kind: 'stop_worker',
            dedupeKey: `stop:archive:${r.id}:${ts}`,
            spaceId,
            taskId: r.task_id,
            priority: 95,
            payload: {
              runId: r.id,
              taskId: r.task_id,
              conversationId: r.conversation_id,
              reason: `Space "${space.name}" was archived.`,
            },
          });
          stoppedWorkers++;
        }
      }
    });
    return { space: this.getSpace(spaceId)!, stoppedWorkers };
  }

  #resumeSpaceRoutinesInTx(spaceId: string, ts: number): string[] {
    const expiredOneShots: string[] = [];
    const staleOneShots = this.db
      .prepare(
        `SELECT * FROM routines
         WHERE space_id = ? AND enabled = 1 AND run_once_at_ms IS NOT NULL AND run_once_at_ms <= ?`,
      )
      .all(spaceId, ts) as Row[];

    for (const r of staleOneShots) {
      this.db
        .prepare(
          `UPDATE routines SET enabled = 0, ended_reason = 'auto_disabled_paused_expired',
           next_run_at_ms = NULL, passed_in_pause_at_ms = ?, updated_at_ms = ? WHERE id = ?`,
        )
        .run(ts, ts, r.id);
      expiredOneShots.push(String(r.id));
    }
    const recurring = this.db
      .prepare(`SELECT * FROM routines WHERE space_id = ? AND enabled = 1 AND cron_expr != ''`)
      .all(spaceId) as Row[];
    for (const r of recurring) {
      const nextMs = computeNextCronMs(r.cron_expr, r.timezone || 'UTC', ts);
      this.db.prepare('UPDATE routines SET next_run_at_ms = ?, updated_at_ms = ? WHERE id = ?').run(nextMs, ts, r.id);
    }
    return expiredOneShots;
  }

  revokeConversation(conversationId: string, reason = 'Conversation revoked'): void {
    const cid = String(conversationId || '').trim();
    if (!cid) return;
    const ts = this.now();
    this.store.atomic(() => {
      this.db.prepare('DELETE FROM revoked_conversations WHERE revoked_at_ms < ?').run(ts - 7 * 86400 * 1000);
      this.db
        .prepare(
          `INSERT OR REPLACE INTO revoked_conversations(conversation_id, reason, revoked_at_ms)
           VALUES (?, ?, ?)`,
        )
        .run(cid, String(reason || 'Conversation revoked'), ts);
    });
  }

  restoreSpace(spaceId: string): Space {
    const space = this.getSpace(spaceId);
    if (!space) throw new Error(`Space not found: ${spaceId}`);
    if (!space.archivedAtMs) return space;
    if (space.mainConversationId) {
      this.#assertMainConversationAvailable(space.mainConversationId, spaceId);
    }
    const ts = this.now();
    this.store.atomic(() => {
      this.#resumeSpaceRoutinesInTx(spaceId, ts);
      this.db
        .prepare('UPDATE spaces SET archived_at_ms = NULL, paused_at_ms = NULL, updated_at_ms = ? WHERE id = ?')
        .run(ts, spaceId);
    });
    return this.getSpace(spaceId)!;
  }

  deleteSpace(spaceId: string): {
    deleted: boolean;
    spaceId: string;
    stoppedWorkers: number;
    runningConversationIds: string[];
    runConversationIds: string[];
    allConversationIds: string[];
    releasedWorktrees: string[];
    skippedWorktrees: string[];
  } {
    const space = this.getSpace(spaceId);
    if (!space) throw new Error(`Space not found: ${spaceId}`);
    const ts = this.now();
    const runningConversationIds: string[] = [];
    const runConvSet = new Set<string>();
    const allConvSet = new Set<string>();
    if (space.mainConversationId) allConvSet.add(space.mainConversationId);
    const worktreeTargets: Array<{ path: string; landedSha: string; landedHeadSha: string }> = [];

    this.store.atomic(() => {
      const allRuns = this.db
        .prepare("SELECT status, conversation_id FROM runs WHERE space_id = ? AND conversation_id != ''")
        .all(spaceId) as Row[];
      for (const r of allRuns) {
        const cid = String(r.conversation_id || '');
        if (!cid) continue;
        runConvSet.add(cid);
        allConvSet.add(cid);
        if (r.status === 'running' || r.status === 'waiting_approval' || r.status === 'waiting_answer') {
          runningConversationIds.push(cid);
        }
      }
      const taskRows = this.db
        .prepare("SELECT worktree_path, landed_sha, head_sha FROM tasks WHERE space_id = ? AND worktree_path != ''")
        .all(spaceId) as Row[];
      for (const t of taskRows) {
        const p = String(t.worktree_path || '');
        if (p && p !== space.verifiedPrimaryFolder) {
          worktreeTargets.push({
            path: p,
            landedSha: String(t.landed_sha || ''),
            landedHeadSha: String(t.head_sha || ''),
          });
        }
      }

      // Record durable stop-fence tombstones for worker/verifier conversations BEFORE dropping
      // space/run rows so active workers cannot lose hook guardrails while still running.
      // Never revoke space.mainConversationId so a user's bound IDE chat stays usable after deletion.
      this.db.prepare('DELETE FROM revoked_conversations WHERE revoked_at_ms < ?').run(ts - 7 * 86400 * 1000);
      const revokeStmt = this.db.prepare(
        `INSERT OR REPLACE INTO revoked_conversations(conversation_id, reason, revoked_at_ms)
         VALUES (?, ?, ?)`,
      );
      const revokeReason = `Project Space "${space.name}" (${spaceId}) was deleted.`;
      for (const cid of runConvSet) {
        revokeStmt.run(cid, revokeReason, ts);
      }

      try {
        this.db.prepare('DELETE FROM memory_fts WHERE space_id = ?').run(spaceId);
      } catch {
        // FTS virtual table may not exist on read-only/legacy fixtures
      }
      this.db.prepare('DELETE FROM effects WHERE space_id = ?').run(spaceId);
      this.db.prepare('DELETE FROM spaces WHERE id = ?').run(spaceId);
    });

    const releasedWorktrees: string[] = [];
    const skippedWorktrees: string[] = [];
    if (space.verifiedPrimaryFolder) {
      const seenWt = new Set<string>();
      for (const wt of worktreeTargets) {
        if (seenWt.has(wt.path)) continue;
        seenWt.add(wt.path);
        try {
          const res = this.worktrees.release(space.verifiedPrimaryFolder, wt.path, {
            force: false,
            deleteBranch: Boolean(wt.landedSha),
            landedSha: wt.landedSha,
            landedHeadSha: wt.landedHeadSha,
          });
          if (res.ok) releasedWorktrees.push(wt.path);
          else skippedWorktrees.push(wt.path);
        } catch {
          skippedWorktrees.push(wt.path);
        }
      }
    }

    try {
      rmSync(join(this.dataDir, 'spaces', spaceId), { recursive: true, force: true });
    } catch {
      // non-fatal
    }
    return {
      deleted: true,
      spaceId,
      stoppedWorkers: runningConversationIds.length,
      runningConversationIds,
      runConversationIds: [...runConvSet],
      allConversationIds: [...allConvSet],
      releasedWorktrees,
      skippedWorktrees,
    };
  }

  setSpacePaused(
    spaceId: string,
    paused: boolean,
    { stopActiveWorkers = false }: { stopActiveWorkers?: boolean } = {},
  ): { space: Space; expiredOneShots: string[]; stoppedWorkers: number } {
    const space = this.getSpace(spaceId);
    if (!space) throw new Error(`Space not found: ${spaceId}`);
    const wantPaused = Boolean(paused);
    if (wantPaused && space.pausedAtMs && !stopActiveWorkers) {
      return { space, expiredOneShots: [], stoppedWorkers: 0 };
    }
    if (!wantPaused && !space.pausedAtMs) {
      return { space, expiredOneShots: [], stoppedWorkers: 0 };
    }

    const ts = this.now();
    const expiredOneShots: string[] = [];
    let stoppedWorkers = 0;

    this.store.atomic(() => {
      if (wantPaused) {
        if (!space.pausedAtMs) {
          this.db.prepare('UPDATE spaces SET paused_at_ms = ?, updated_at_ms = ? WHERE id = ?').run(ts, ts, spaceId);
        }
        if (stopActiveWorkers) {
          const running = this.db
            .prepare("SELECT * FROM runs WHERE space_id = ? AND status = 'running' AND conversation_id != ''")
            .all(spaceId) as Row[];
          for (const r of running) {
            this.enqueueEffect({
              kind: 'stop_worker',
              dedupeKey: `stop:pause:${r.id}:${ts}`,
              spaceId,
              taskId: r.task_id,
              priority: 95,
              payload: {
                runId: r.id,
                taskId: r.task_id,
                conversationId: r.conversation_id,
                reason: `Space "${space.name}" was paused by the user.`,
              },
            });
            stoppedWorkers++;
          }
        }
      } else {
        expiredOneShots.push(...this.#resumeSpaceRoutinesInTx(spaceId, ts));
        this.db.prepare('UPDATE spaces SET paused_at_ms = NULL, updated_at_ms = ? WHERE id = ?').run(ts, spaceId);
      }
    });

    return { space: this.getSpace(spaceId)!, expiredOneShots, stoppedWorkers };
  }

  #hydrateSpace(row: Row): Space {
    const folderRows = this.db
      .prepare('SELECT * FROM space_folders WHERE space_id = ? ORDER BY is_primary DESC, created_at_ms ASC')
      .all(row.id) as Row[];
    const folders = folderRows.map((f) => ({
      id: String(f.id),
      path: String(f.folder_path),
      isPrimary: Boolean(f.is_primary),
      verified: this.trust.verifyFolder(row.id, f.folder_path, f.mac),
    }));
    return {
      id: String(row.id),
      name: String(row.name),
      description: String(row.description),
      instructions: String(row.instructions),
      projectId: String(row.project_id),
      mainConversationId: String(row.main_conversation_id),
      policyMode: row.policy_mode as PolicyMode,
      modelPreset: row.model_preset as ModelPreset,
      coordinatorModel: String(row.coordinator_model || ''),
      workerModel: String(row.worker_model || ''),
      maxWorkers: Number(row.max_workers),
      mutedKinds: parseJsonSafe<string[]>(row.muted_kinds_json, ['thread_replies', 'member_messages']),
      verdictGateEnabled: Boolean(row.verdict_gate_enabled),
      defaultBaseRef: String(row.default_base_ref || ''),
      worktreeSetupCmd: String(row.worktree_setup_cmd || ''),
      worktreeCopyFiles: parseJsonSafe<string[]>(row.worktree_copy_files_json, []),
      pausedAtMs: row.paused_at_ms ?? null,
      archivedAtMs: row.archived_at_ms ?? null,
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
      folders,
      verifiedPrimaryFolder: folders.find((f) => f.isPrimary && f.verified)?.path || folders.find((f) => f.verified)?.path || '',
    };
  }

  // ---------------------------------------------------------------------------
  // Tasks & Runs
  // ---------------------------------------------------------------------------

  findScopeOverlaps(spaceId: string, candidateScopes: string[] = [], excludeTaskId = ''): ScopeOverlap[] {
    const cleanCandidate = (Array.isArray(candidateScopes) ? candidateScopes : [])
      .map(normalizeScopePattern)
      .filter(Boolean);
    if (cleanCandidate.length === 0) return [];

    const openTasks = this.listTasks(spaceId, { includeEnded: false }).filter((t) => t.id !== excludeTaskId);
    const overlaps: ScopeOverlap[] = [];
    for (const other of openTasks) {
      const otherPaths = [...new Set([...(other.writeScopes || []), ...(other.touchedFiles || [])])];
      const matched: string[] = [];
      for (const a of cleanCandidate) {
        for (const b of otherPaths) {
          if (pathsOverlap(a, b)) matched.push(b);
        }
      }
      if (matched.length > 0) {
        overlaps.push({
          taskId: other.id,
          title: other.title,
          stage: other.stage,
          overlappingPaths: [...new Set(matched)],
        });
      }
    }
    return overlaps;
  }

  checkDependencies(taskId: string) {
    const task = this.getTask(taskId);
    if (!task || !Array.isArray(task.dependsOn) || task.dependsOn.length === 0) {
      return {
        ready: true,
        pending: [] as Array<{ taskId: string; title: string; stage: TaskStage }>,
        failed: [] as Array<{ taskId: string; title?: string; outcome?: TaskOutcome | null; reason?: string }>,
      };
    }
    const pending: Array<{ taskId: string; title: string; stage: TaskStage }> = [];
    const failed: Array<{ taskId: string; title?: string; outcome?: TaskOutcome | null; reason?: string }> = [];
    for (const depId of task.dependsOn) {
      const dep = this.getTask(depId);
      if (!dep) {
        failed.push({ taskId: depId, reason: 'missing' });
      } else if (dep.stage === 'ended' && dep.outcome === 'completed') {
        continue;
      } else if (dep.stage === 'ended') {
        failed.push({ taskId: dep.id, title: dep.title, outcome: dep.outcome });
      } else {
        pending.push({ taskId: dep.id, title: dep.title, stage: dep.stage });
      }
    }
    return { ready: pending.length === 0 && failed.length === 0, pending, failed };
  }

  dispatchTask({
    spaceId,
    title,
    goal,
    scope = '',
    slug: explicitSlug = '',
    track = 'thread',
    modelTier,
    modelId = '',
    priority = 0,
    doneWhen = [],
    requireVerdict,
    useWorktree = true,
    isolationMode,
    baseRef = '',
    writeScopes = [],
    dependsOn = [],
    requestId = null,
    takesOverTaskId = null,
    conversationId = '',
  }: {
    spaceId: string;
    title: string;
    goal: string;
    scope?: string;
    slug?: string;
    track?: TaskTrack;
    modelTier?: ModelTier;
    modelId?: string;
    priority?: number;
    doneWhen?: DoneWhenItem[];
    requireVerdict?: boolean;
    useWorktree?: boolean;
    isolationMode?: IsolationMode;
    baseRef?: string;
    writeScopes?: string[];
    dependsOn?: string[];
    requestId?: string | null;
    takesOverTaskId?: string | null;
    conversationId?: string;
  }) {
    const space = this.getSpace(spaceId);
    if (!space) throw new Error(`Space not found: ${spaceId}`);
    if (space.archivedAtMs) {
      throw new Error(`Cannot dispatch tasks into archived Space "${space.name}" (${spaceId}). Restore the Space first.`);
    }
    const cleanTitle = String(title || '').trim();
    const cleanGoal = String(goal || '').trim();
    if (!cleanTitle || !cleanGoal) throw new Error('Task title and goal are required.');
    if (!['subagent', 'thread'].includes(track)) throw new Error(`Invalid track: ${track}`);
    if (track === 'subagent' && !conversationId) {
      throw new Error(
        'track="subagent" requires an existing conversationId; use track="thread" for Watchdog-launched persistent workers.',
      );
    }

    const normalizedDoneWhen = validateAndNormalizeDoneWhen(doneWhen);

    const preset = MODEL_PRESETS[space.modelPreset] || MODEL_PRESETS.balanced;
    const effectiveModel: ModelTier =
      modelTier && ['flash_lite', 'flash', 'pro'].includes(modelTier) ? modelTier : preset.worker;
    const resolvedModelId = String(modelId || '').trim() || space.workerModel || '';
    const runModel = resolvedModelId || effectiveModel;
    const effectiveVerdict = requireVerdict !== undefined ? Boolean(requireVerdict) : space.verdictGateEnabled;

    const resolvedIsolation: IsolationMode =
      isolationMode && ['worktree', 'shared_serial', 'read_only'].includes(isolationMode)
        ? isolationMode
        : useWorktree && track === 'thread' && space.verifiedPrimaryFolder
          ? 'worktree'
          : !useWorktree && !space.verifiedPrimaryFolder
            ? 'read_only'
            : useWorktree && track === 'thread'
              ? 'worktree'
              : 'shared_serial';

    if (requestId) {
      const dup = this.db
        .prepare('SELECT id FROM tasks WHERE space_id = ? AND request_id = ?')
        .get(spaceId, String(requestId)) as Row | null;
      if (dup) {
        const task = this.getTask(dup.id)!;
        return { task, run: task.latestRun!, deduplicated: true, warnings: [] as string[], scopeConflicts: [] as ScopeOverlap[] };
      }
    }

    const ts = this.now();
    const taskId = newId('tsk');
    const runId = newId('run');
    const uniqueSlug = buildUniqueTaskSlug(cleanTitle, taskId, explicitSlug);

    let worktreePath = '';
    let branchName = '';
    let resolvedBaseRef = '';
    let baseSha = '';
    let targetRef = '';
    let createdWorktree = false;
    const warnings: string[] = [];

    if (resolvedIsolation === 'worktree') {
      if (!space.verifiedPrimaryFolder) {
        throw new Error(
          `Space "${space.name}" has no verified Git folder for isolated worktree execution. Add a trusted Git folder or pass isolationMode="read_only".`,
        );
      }
      const acquired = this.worktrees.acquire(space.verifiedPrimaryFolder, uniqueSlug, {
        baseRef: baseRef || space.defaultBaseRef || '',
        allowReuse: false,
        copyFiles: space.worktreeCopyFiles,
        setupCommand: space.worktreeSetupCmd,
        dataDir: this.dataDir,
      });
      if (!acquired.ok) {
        throw new Error(
          `Worktree isolation failed (${acquired.reason || 'unknown'}). Refusing to silently fall back to editing the main directory. Pass isolationMode="shared_serial" or "read_only" if intended.`,
        );
      }
      worktreePath = acquired.worktreePath;
      branchName = acquired.branchName;
      resolvedBaseRef = acquired.baseRef || '';
      baseSha = acquired.baseSha || '';
      targetRef = acquired.targetRef || resolvedBaseRef;
      createdWorktree = Boolean(acquired.created);
      if (Array.isArray(acquired.warnings)) warnings.push(...acquired.warnings);
    } else if (resolvedIsolation === 'shared_serial') {
      worktreePath = space.verifiedPrimaryFolder || '';
      if (worktreePath) {
        const activeShared = this.db
          .prepare(
            `SELECT id, title FROM tasks
             WHERE worktree_path = ? AND isolation_mode = 'shared_serial' AND stage != 'ended' LIMIT 1`,
          )
          .get(worktreePath) as Row | null;
        if (activeShared) {
          warnings.push(
            `Directory "${worktreePath}" already has an active shared-serial task "${activeShared.title}" (${activeShared.id}); wait for it to finish or switch to an isolated worktree.`,
          );
        }
      }
    } else {
      worktreePath = space.verifiedPrimaryFolder || '';
    }

    const cleanWriteScopes = (Array.isArray(writeScopes) ? writeScopes : [])
      .map(normalizeScopePattern)
      .filter(Boolean);
    const cleanDependsOn = (Array.isArray(dependsOn) ? dependsOn : []).map((d) => String(d || '').trim()).filter(Boolean);
    const scopeConflicts = this.findScopeOverlaps(spaceId, cleanWriteScopes);

    try {
      this.store.atomic(() => {
        if (takesOverTaskId) {
          const old = this.db
            .prepare('SELECT id, stage FROM tasks WHERE id = ? AND space_id = ?')
            .get(takesOverTaskId, spaceId) as Row | null;
          if (old && old.stage !== 'ended') {
            const oldActiveRuns = this.db
              .prepare("SELECT * FROM runs WHERE task_id = ? AND status != 'ended'")
              .all(takesOverTaskId) as Row[];
            this.db
              .prepare(
                `UPDATE tasks SET stage = 'ended', outcome = 'taken_over', successor_task_id = ?,
                 ended_at_ms = ?, updated_at_ms = ?, revision = revision + 1 WHERE id = ?`,
              )
              .run(taskId, ts, ts, takesOverTaskId);
            this.db
              .prepare(
                `UPDATE runs SET status = 'ended', holds_slot = 0, uses_human_slot = 0, ended_at_ms = ?, updated_at_ms = ?
                 WHERE task_id = ? AND status != 'ended'`,
              )
              .run(ts, ts, takesOverTaskId);
            this.#appendTaskEvent(takesOverTaskId, spaceId, 'taken_over', null, { successorTaskId: taskId }, ts);
            for (const r of oldActiveRuns) {
              if (r.conversation_id) {
                this.enqueueEffect({
                  kind: 'stop_worker',
                  dedupeKey: `stop:takeover:${r.id}`,
                  spaceId,
                  taskId: takesOverTaskId,
                  priority: 95,
                  payload: {
                    runId: r.id,
                    taskId: takesOverTaskId,
                    conversationId: r.conversation_id,
                    reason: `Task was taken over by successor task ${taskId}.`,
                  },
                });
              }
            }
          }
        }

        const initialStage: TaskStage = track === 'subagent' && conversationId ? 'working' : 'queued';
        const initialRunStatus: RunStatus = track === 'subagent' && conversationId ? 'running' : 'pending';
        const holdsSlot = track === 'thread' && initialRunStatus === 'running' ? 1 : 0;

        this.db
          .prepare(
            `INSERT INTO tasks(
              id, space_id, slug, title, goal, scope, track, model_tier, model_id, priority, stage,
              done_when_json, require_verdict, isolation_mode, worktree_path, branch_name,
              base_ref, base_sha, head_sha, target_ref, write_scopes_json, depends_on_json,
              request_id, created_at_ms, updated_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            taskId,
            spaceId,
            uniqueSlug,
            cleanTitle,
            cleanGoal,
            String(scope || ''),
            track,
            effectiveModel,
            resolvedModelId,
            Number(priority) || 0,
            initialStage,
            JSON.stringify(normalizedDoneWhen),
            effectiveVerdict ? 1 : 0,
            resolvedIsolation,
            worktreePath,
            branchName,
            resolvedBaseRef,
            baseSha,
            baseSha,
            targetRef,
            JSON.stringify(cleanWriteScopes),
            JSON.stringify(cleanDependsOn),
            requestId ? String(requestId) : null,
            ts,
            ts,
          );

        this.db
          .prepare(
            `INSERT INTO runs(
              id, task_id, space_id, track, role, conversation_id, model_tier,
              worktree_path, branch_name, status, holds_slot, generation,
              last_activity_at_ms, created_at_ms, updated_at_ms
            ) VALUES (?, ?, ?, ?, 'worker', ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
          )
          .run(
            runId,
            taskId,
            spaceId,
            track,
            String(conversationId || ''),
            runModel,
            worktreePath,
            branchName,
            initialRunStatus,
            holdsSlot,
            ts,
            ts,
            ts,
          );

        this.#appendTaskEvent(
          taskId,
          spaceId,
          'dispatched',
          `dispatch:${taskId}`,
          {
            runId,
            track,
            modelTier: effectiveModel,
            isolationMode: resolvedIsolation,
            worktreePath,
            branchName,
            baseRef: resolvedBaseRef,
            baseSha,
            writeScopes: cleanWriteScopes,
            dependsOn: cleanDependsOn,
            scopeConflicts,
            warnings,
          },
          ts,
        );

        if (track === 'thread') {
          this.enqueueEffect({
            kind: 'launch_worker',
            dedupeKey: `launch:${runId}`,
            spaceId,
            taskId,
            priority: Number(priority) || 0,
            payload: { runId, taskId, spaceId },
          });
        }
      });
    } catch (err) {
      if (createdWorktree && space.verifiedPrimaryFolder && worktreePath) {
        try {
          this.worktrees.release(space.verifiedPrimaryFolder, worktreePath, { force: true, deleteBranch: true });
        } catch {
          // best-effort cleanup
        }
      }
      if (requestId && /UNIQUE constraint failed/i.test(String((err as Error)?.message || ''))) {
        const dup = this.db
          .prepare('SELECT id FROM tasks WHERE space_id = ? AND request_id = ?')
          .get(spaceId, String(requestId)) as Row | null;
        if (dup) {
          const task = this.getTask(dup.id)!;
          return { task, run: task.latestRun!, deduplicated: true, warnings: [] as string[], scopeConflicts: [] as ScopeOverlap[] };
        }
      }
      throw err;
    }

    return {
      task: this.getTask(taskId)!,
      run: this.getRun(runId)!,
      deduplicated: false,
      warnings,
      scopeConflicts,
    };
  }

  getTask(taskId: string): Task | null {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as Row | null;
    return row ? this.#hydrateTask(row) : null;
  }

  getRun(runId: string): Run | null {
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(runId) as Row | null;
    return row ? this.#hydrateRun(row) : null;
  }

  getTaskEvents(taskId: string, limit = 50): TaskEvent[] {
    const lim = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const rows = this.db
      .prepare('SELECT * FROM task_events WHERE task_id = ? ORDER BY id DESC LIMIT ?')
      .all(taskId, lim) as Row[];
    return rows.map((e) => ({
      id: Number(e.id),
      taskId: String(e.task_id),
      kind: String(e.kind),
      payload: parseJsonSafe<Record<string, unknown>>(e.payload_json, {}),
      createdAtMs: Number(e.created_at_ms),
    }));
  }

  listTasks(spaceId: string, { includeEnded = false, limit = 200 }: { includeEnded?: boolean; limit?: number } = {}): Task[] {
    const where = spaceId
      ? includeEnded
        ? 'WHERE space_id = ?'
        : "WHERE space_id = ? AND stage != 'ended'"
      : includeEnded
        ? 'WHERE space_id IN (SELECT id FROM spaces WHERE archived_at_ms IS NULL)'
        : "WHERE stage != 'ended' AND space_id IN (SELECT id FROM spaces WHERE archived_at_ms IS NULL)";
    const lim = Math.min(Math.max(Number(limit) || 200, 1), 500);
    const sql = `SELECT * FROM tasks ${where} ORDER BY
      CASE stage
        WHEN 'needs_approval' THEN 1
        WHEN 'needs_answer' THEN 2
        WHEN 'awaiting_review' THEN 3
        WHEN 'blocked_failed' THEN 4
        WHEN 'working' THEN 5
        WHEN 'queued' THEN 6
        WHEN 'idle' THEN 7
        ELSE 8
      END ASC, priority DESC, updated_at_ms DESC LIMIT ?`;
    const rows = (spaceId ? this.db.prepare(sql).all(spaceId, lim) : this.db.prepare(sql).all(lim)) as Row[];
    return rows.map((r) => this.#hydrateTask(r));
  }

  recordTouchedFiles(taskId: string, files: string[] = []): ScopeOverlap[] {
    const task = this.getTask(taskId);
    if (!task || task.stage === 'ended') return [];
    const clean = (Array.isArray(files) ? files : []).map(normalizeScopePattern).filter(Boolean);
    if (clean.length === 0) return [];

    const existing = new Set(task.touchedFiles || []);
    let added = false;
    for (const f of clean) {
      if (!existing.has(f)) {
        existing.add(f);
        added = true;
      }
    }
    if (added) {
      this.db
        .prepare('UPDATE tasks SET touched_files_json = ?, updated_at_ms = ? WHERE id = ?')
        .run(JSON.stringify([...existing]), this.now(), taskId);
    }

    const overlaps = this.findScopeOverlaps(task.spaceId, clean, taskId);
    if (overlaps.length > 0 && added) {
      const ts = this.now();
      this.#appendTaskEvent(
        taskId,
        task.spaceId,
        'file_conflict_warning',
        `conflict:${taskId}:${clean.sort().join(',')}`,
        { files: clean, overlaps },
        ts,
      );
    }
    return overlaps;
  }

  getSlotStats(spaceId: string): SlotStats {
    const space = this.getSpace(spaceId);
    const maxWorkers = space ? space.maxWorkers : 6;
    const normalUsed = Number(
      (
        this.db
          .prepare(
            `SELECT COUNT(*) AS c FROM runs
             WHERE space_id = ? AND status = 'running' AND holds_slot = 1 AND uses_human_slot = 0`,
          )
          .get(spaceId) as Row
      )?.c || 0,
    );
    const humanUsed = Number(
      (
        this.db
          .prepare(
            `SELECT COUNT(*) AS c FROM runs
             WHERE space_id = ? AND status = 'running' AND holds_slot = 1 AND uses_human_slot = 1`,
          )
          .get(spaceId) as Row
      )?.c || 0,
    );
    const waitingCount = Number(
      (
        this.db
          .prepare(
            `SELECT COUNT(*) AS c FROM runs
             WHERE space_id = ? AND status IN ('waiting_approval', 'waiting_answer')`,
          )
          .get(spaceId) as Row
      )?.c || 0,
    );

    return {
      maxWorkers,
      normalUsed,
      normalFree: Math.max(0, maxWorkers - normalUsed),
      humanSlotFree: humanUsed === 0 ? 1 : 0,
      waitingYielded: waitingCount,
    };
  }

  canAcquireSlot(spaceId: string, { humanPriority = false }: { humanPriority?: boolean } = {}) {
    const stats = this.getSlotStats(spaceId);
    if (stats.normalFree > 0) return { ok: true, usesHumanSlot: false, stats };
    if (humanPriority && stats.humanSlotFree > 0) return { ok: true, usesHumanSlot: true, stats };
    return { ok: false, usesHumanSlot: false, stats };
  }

  bindRunConversation(runId: string, conversationId: string): Run | null {
    const ts = this.now();
    this.db
      .prepare("UPDATE runs SET conversation_id = ?, updated_at_ms = ? WHERE id = ? AND status != 'ended'")
      .run(String(conversationId || ''), ts, runId);
    return this.getRun(runId);
  }

  markRunStarted(
    runId: string,
    conversationId: string,
    { usesHumanSlot = false, kickoffSent = true }: { usesHumanSlot?: boolean; kickoffSent?: boolean } = {},
  ): Run {
    const run = this.getRun(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    if (run.status === 'ended') {
      throw new Error(`Cannot start ended run: ${runId}`);
    }
    const ts = this.now();
    this.store.atomic(() => {
      const info = this.db
        .prepare(
          `UPDATE runs SET conversation_id = ?, status = 'running', holds_slot = 1,
           uses_human_slot = ?, kickoff_sent_at_ms = COALESCE(kickoff_sent_at_ms, ?),
           last_activity_at_ms = ?, stall_reason = '', updated_at_ms = ?
           WHERE id = ? AND status != 'ended'`,
        )
        .run(
          String(conversationId || run.conversationId),
          usesHumanSlot ? 1 : 0,
          kickoffSent ? ts : null,
          ts,
          ts,
          runId,
        );
      if (Number(info.changes || 0) === 0) {
        throw new Error(`Run ${runId} ended concurrently before start.`);
      }

      if (run.role === 'worker') {
        this.db
          .prepare(`UPDATE tasks SET stage = 'working', updated_at_ms = ?, revision = revision + 1 WHERE id = ? AND stage != 'ended'`)
          .run(ts, run.taskId);
      }
      this.#appendTaskEvent(run.taskId, run.spaceId, 'run_started', `start:${runId}`, { runId, conversationId }, ts);
    });
    return this.getRun(runId)!;
  }

  markRunWaiting(runId: string, kind: 'waiting_approval' | 'waiting_answer', question: HumanQuestion | null = null): Task {
    const run = this.getRun(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    if (!['waiting_approval', 'waiting_answer'].includes(kind)) {
      throw new Error(`Invalid waiting kind: ${kind}`);
    }
    const task = this.getTask(run.taskId);
    if (!task || task.stage === 'ended') {
      throw new Error(`Task ${run.taskId} has already ended and cannot accept new questions.`);
    }
    const ts = this.now();
    const taskStage: TaskStage = kind === 'waiting_approval' ? 'needs_approval' : 'needs_answer';
    this.store.atomic(() => {
      this.db
        .prepare(
          `UPDATE runs SET status = ?, holds_slot = 0, uses_human_slot = 0,
           last_activity_at_ms = ?, stall_reason = '', updated_at_ms = ? WHERE id = ? AND status != 'ended'`,
        )
        .run(kind, ts, ts, runId);

      this.db
        .prepare(
          `UPDATE tasks SET stage = ?, human_question_json = ?, updated_at_ms = ?, revision = revision + 1
           WHERE id = ? AND stage != 'ended'`,
        )
        .run(taskStage, question ? JSON.stringify(question) : null, ts, run.taskId);

      this.#appendTaskEvent(run.taskId, run.spaceId, taskStage, null, { runId, question }, ts);

      this.enqueueEffect({
        kind: 'relay_to_butler',
        dedupeKey: `ask:${run.taskId}:${ts}:${randomBytes(3).toString('hex')}`,
        spaceId: run.spaceId,
        taskId: run.taskId,
        priority: 90,
        payload: {
          spaceId: run.spaceId,
          taskId: run.taskId,
          event: taskStage,
          question,
        },
      });
    });
    return this.getTask(run.taskId)!;
  }

  answerHumanQuestion(taskId: string, answerText: string): Task {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (task.stage === 'ended') {
      throw new Error(`Cannot answer ended task: ${taskId}`);
    }
    const cleanAnswer = String(answerText || '').trim();
    if (!cleanAnswer) throw new Error('Answer cannot be empty.');
    const ts = this.now();
    let targetRun = task.latestRun;

    this.store.atomic(() => {
      if (targetRun && targetRun.status === 'ended' && targetRun.conversationId) {
        const nextRunId = newId('run');
        const nextGen = (targetRun.generation || 1) + 1;
        this.db
          .prepare(
            `INSERT INTO runs(
              id, task_id, space_id, track, role, conversation_id, model_tier,
              worktree_path, branch_name, status, holds_slot, generation,
              last_activity_at_ms, created_at_ms, updated_at_ms
            ) VALUES (?, ?, ?, ?, 'worker', ?, ?, ?, ?, 'waiting_answer', 0, ?, ?, ?, ?)`,
          )
          .run(
            nextRunId,
            taskId,
            task.spaceId,
            task.track,
            targetRun.conversationId,
            task.modelTier,
            task.worktreePath,
            task.branchName,
            nextGen,
            ts,
            ts,
            ts,
          );
        targetRun = this.getRun(nextRunId);
      }

      this.db
        .prepare(
          `UPDATE tasks SET stage = 'queued', human_question_json = NULL,
           updated_at_ms = ?, revision = revision + 1 WHERE id = ? AND stage != 'ended'`,
        )
        .run(ts, taskId);

      this.#appendTaskEvent(taskId, task.spaceId, 'human_answered', null, { answer: cleanAnswer }, ts);

      if (targetRun && targetRun.conversationId) {
        this.enqueueEffect({
          kind: 'deliver_input',
          dedupeKey: `answer:${taskId}:${ts}:${randomBytes(3).toString('hex')}`,
          spaceId: task.spaceId,
          taskId,
          priority: 100,
          payload: {
            runId: targetRun.id,
            conversationId: targetRun.conversationId,
            humanPriority: true,
            title: `User decision for ${task.title}`,
            message: `[Human Decision]\n${cleanAnswer}`,
          },
        });
      }
    });

    return this.getTask(taskId)!;
  }

  recordWorkerReport({
    taskId,
    runId = '',
    status,
    headline = '',
    summary = '',
    changed = [],
    verified = '',
    decision = '',
    learnings = [],
    artifacts = [],
    humanAction = null,
    prRef = '',
    allowDirty = false,
    baseDirOverride = '',
  }: {
    taskId: string;
    runId?: string;
    status: WorkerReportRecord['status'];
    headline?: string;
    summary?: string;
    changed?: string[];
    verified?: string;
    decision?: string;
    learnings?: string[];
    artifacts?: ArtifactInput[];
    humanAction?: HumanQuestion | null;
    prRef?: string;
    allowDirty?: boolean;
    baseDirOverride?: string;
  }) {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (task.stage === 'ended') {
      throw new Error(`Task ${taskId} has already ended (${task.outcome || 'ended'}) and no longer accepts worker reports.`);
    }
    if (!['progress', 'waiting', 'ready', 'blocked', 'failed', 'dropped'].includes(status)) {
      throw new Error(`Invalid report status: ${status}`);
    }

    const run = runId ? this.getRun(runId) : task.latestRun;
    if (runId && (!run || run.taskId !== taskId)) {
      throw new Error(`TASK_BINDING_MISMATCH: run "${runId}" does not belong to task "${taskId}".`);
    }

    const ts = this.now();
    const baseDir = baseDirOverride || run?.worktreePath || task.worktreePath || '';

    let gitDiff: Extract<WorktreeDiffResult, { ok: true }> | null = null;
    let effectiveBaseSha = task.baseSha || '';
    if (status === 'ready' && task.isolationMode === 'worktree' && baseDir && existsSync(baseDir)) {
      effectiveBaseSha = this.worktrees.resolveEffectiveBaseSha(
        baseDir,
        task.targetRef || task.baseRef || '',
        'HEAD',
        task.baseSha || '',
      );
      const inspected = this.worktrees.inspectDiff(baseDir, effectiveBaseSha);
      if (inspected.ok) {
        gitDiff = inspected;
        if (effectiveBaseSha && effectiveBaseSha !== task.baseSha) {
          this.db.prepare('UPDATE tasks SET base_sha = ?, updated_at_ms = ? WHERE id = ?').run(effectiveBaseSha, ts, taskId);
        }
        if (inspected.dirty && !allowDirty) {
          return {
            completionAccepted: false as const,
            errorCode: 'UNCOMMITTED_CHANGES',
            retryable: true,
            dirtyFiles: inspected.dirtyFiles,
            message: `Worktree has ${inspected.dirtyFiles.length} uncommitted file(s) (${inspected.dirtyFiles.slice(0, 6).join(', ')}). Commit your changes cleanly on branch "${task.branchName}" before calling butler_worker_report(status="ready").`,
            task,
            doneCheckResult: null as DoneWhenEvaluation | null,
            reviewTier: task.reviewTier,
            shouldTriggerVerifier: false,
            nextAction: 'commit_and_report_again',
          };
        }
      }
    }

    const registeredArtifacts: TaskArtifact[] = [];
    let artifactBytes = 0;
    for (const art of Array.isArray(artifacts) ? artifacts : []) {
      if (!art || !art.filePath) continue;
      let size = Number(art.sizeBytes) || 0;
      if (!size && existsSync(art.filePath)) {
        try {
          size = statSync(art.filePath).size;
        } catch {
          size = 0;
        }
      }
      artifactBytes += size;
      registeredArtifacts.push({
        name: art.name || basename(art.filePath),
        filePath: resolve(art.filePath),
        summary: String(art.summary || ''),
        sizeBytes: size,
      });
    }

    let doneCheckResult: DoneWhenEvaluation | null = null;
    if (status === 'ready' && task.doneWhen.length > 0) {
      doneCheckResult = evaluateDoneWhen(task.doneWhen, baseDir, { dataDir: this.dataDir });
    }

    const judgmentCount = doneCheckResult ? doneCheckResult.judgmentCriteria.length : task.doneWhen.length;
    const effectiveFileCount = gitDiff ? Math.max(gitDiff.changedFiles.length, registeredArtifacts.length) : registeredArtifacts.length;
    const effectiveBytes = gitDiff ? Math.max(gitDiff.diffBytes, artifactBytes) : artifactBytes;
    const reviewTier: ReviewTier = classifyReviewTier({
      fileCount: effectiveFileCount,
      totalBytes: effectiveBytes,
      judgmentCount,
    });

    const cleanHeadline = String(headline || '').trim() || String(summary || '').trim().split('\n')[0].slice(0, 72);
    const cleanChanged = (Array.isArray(changed) ? changed : []).map((c) => String(c || '').trim()).filter(Boolean).slice(0, 8);
    const cleanLearnings = (Array.isArray(learnings) ? learnings : []).map((l) => String(l || '').trim()).filter(Boolean).slice(0, 3);

    const reportPayload: WorkerReportRecord = {
      status,
      headline: cleanHeadline,
      summary: String(summary || cleanHeadline),
      changed: cleanChanged,
      verified: String(verified || ''),
      decision: String(decision || ''),
      humanAction,
      artifacts: registeredArtifacts,
      gitSummary: gitDiff
        ? {
            headSha: gitDiff.headSha,
            aheadCommits: gitDiff.aheadCommits,
            changedCount: gitDiff.changedFiles.length,
            insertions: gitDiff.totalInsertions,
            deletions: gitDiff.totalDeletions,
          }
        : null,
      reportedAt: new Date(ts).toISOString(),
    };

    const effectiveRequireVerdict = task.requireVerdict || (status === 'ready' && reviewTier === 'heavy');
    const mergedTouched = [
      ...new Set([...(task.touchedFiles || []), ...(gitDiff ? gitDiff.changedFiles.map((c) => c.path) : [])]),
    ];

    let nextStage: TaskStage = task.stage;
    let nextOutcome: TaskOutcome | null = task.outcome;
    let endedAtMs: number | null = task.endedAtMs;
    let nextRunStatus: RunStatus = run?.status || 'running';
    let holdsSlot = run?.holdsSlot ? 1 : 0;
    let usesHumanSlot = run?.usesHumanSlot ? 1 : 0;
    let nextVerdictStatus: VerdictStatus | null = task.verdictStatus;
    let shouldRelay = false;
    let shouldTriggerVerifier = false;
    let completionAccepted = true;

    if (humanAction && (status === 'waiting' || status === 'blocked')) {
      nextStage = 'needs_answer';
      nextRunStatus = 'waiting_answer';
      holdsSlot = 0;
      usesHumanSlot = 0;
      shouldRelay = true;
    } else if (status === 'progress') {
      nextStage = 'working';
    } else if (status === 'waiting') {
      nextStage = 'idle';
      nextRunStatus = 'ended';
      holdsSlot = 0;
      usesHumanSlot = 0;
    } else if (status === 'blocked' || status === 'failed') {
      nextStage = 'blocked_failed';
      nextRunStatus = 'ended';
      holdsSlot = 0;
      usesHumanSlot = 0;
      shouldRelay = true;
    } else if (status === 'dropped') {
      nextStage = 'ended';
      nextOutcome = 'dropped';
      endedAtMs = ts;
      nextRunStatus = 'ended';
      holdsSlot = 0;
      usesHumanSlot = 0;
      shouldRelay = true;
    } else if (status === 'ready') {
      if (doneCheckResult && !doneCheckResult.allMachinePassed) {
        // Keep the worker run alive so the Stop Fence does not block fixing & re-reporting
        nextStage = 'working';
        nextRunStatus = run?.status && run.status !== 'ended' ? run.status : 'running';
        holdsSlot = run?.holdsSlot ? 1 : 0;
        usesHumanSlot = run?.usesHumanSlot ? 1 : 0;
        completionAccepted = false;
        shouldRelay = false;
      } else {
        nextRunStatus = 'ended';
        holdsSlot = 0;
        usesHumanSlot = 0;
        nextStage = 'awaiting_review';
        if (effectiveRequireVerdict) {
          nextVerdictStatus = 'pending';
          shouldTriggerVerifier = true;
        } else {
          shouldRelay = true;
        }
      }
    }

    this.store.atomic(() => {
      for (const art of registeredArtifacts) {
        this.db
          .prepare(
            `INSERT INTO artifacts(id, space_id, task_id, name, file_path, summary, size_bytes, sha256, created_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(newId('art'), task.spaceId, taskId, art.name, art.filePath, art.summary, art.sizeBytes, '', ts);
      }

      const info = this.db
        .prepare(
          `UPDATE tasks SET
            stage = ?, outcome = ?, done_checks_result_json = ?, review_tier = ?,
            require_verdict = ?, verdict_status = ?, human_question_json = ?, latest_report_json = ?,
            head_sha = CASE WHEN ? != '' THEN ? ELSE head_sha END,
            touched_files_json = ?,
            pr_ref = CASE WHEN ? != '' THEN ? ELSE pr_ref END,
            updated_at_ms = ?, ended_at_ms = ?, revision = revision + 1
           WHERE id = ? AND revision = ? AND stage != 'ended'`,
        )
        .run(
          nextStage,
          nextOutcome,
          doneCheckResult ? JSON.stringify(doneCheckResult) : task.doneChecksResult ? JSON.stringify(task.doneChecksResult) : null,
          reviewTier,
          effectiveRequireVerdict ? 1 : 0,
          nextVerdictStatus,
          humanAction ? JSON.stringify(humanAction) : null,
          JSON.stringify(reportPayload),
          gitDiff?.headSha || '',
          gitDiff?.headSha || '',
          JSON.stringify(mergedTouched),
          String(prRef || ''),
          String(prRef || ''),
          ts,
          endedAtMs,
          taskId,
          task.revision,
        );

      if (Number(info.changes || 0) === 0) {
        throw new Error(`STALE_REVISION: task ${taskId} was modified or ended concurrently.`);
      }

      if (run) {
        this.db
          .prepare(
            `UPDATE runs SET status = ?, holds_slot = ?, uses_human_slot = ?,
             last_activity_at_ms = ?, ended_at_ms = CASE WHEN ? = 'ended' THEN ? ELSE ended_at_ms END,
             updated_at_ms = ? WHERE id = ?`,
          )
          .run(nextRunStatus, holdsSlot, usesHumanSlot, ts, nextRunStatus, ts, ts, run.id);
      }

      this.#appendTaskEvent(
        taskId,
        task.spaceId,
        `report:${status}`,
        null,
        {
          runId: run?.id || '',
          headline: cleanHeadline,
          summary,
          reviewTier,
          doneCheckPassed: doneCheckResult ? doneCheckResult.allMachinePassed : null,
          headSha: gitDiff?.headSha || '',
        },
        ts,
      );

      if (cleanLearnings.length > 0 && status !== 'failed') {
        for (const l of cleanLearnings) {
          this.db
            .prepare(
              `INSERT INTO memory_candidates(id, space_id, task_id, source, content, status, created_at_ms)
               VALUES (?, ?, ?, 'worker', ?, 'pending', ?)`,
            )
            .run(newId('mcd'), task.spaceId, taskId, l, ts);
        }
        this.enqueueEffect({
          kind: 'memory_consolidate',
          dedupeKey: `mem:${task.spaceId}:${taskId}:rev${task.revision + 1}`,
          spaceId: task.spaceId,
          taskId,
          priority: -10,
          payload: { spaceId: task.spaceId },
        });
      }

      if (shouldTriggerVerifier) {
        this.enqueueEffect({
          kind: 'run_verifier',
          dedupeKey: `verify:${taskId}:rev${task.revision + 1}`,
          spaceId: task.spaceId,
          taskId,
          priority: 50,
          payload: { taskId, spaceId: task.spaceId, reviewTier },
        });
      }

      if (shouldRelay) {
        this.enqueueEffect({
          kind: 'relay_to_butler',
          dedupeKey: `relay:${taskId}:${status}:rev${task.revision + 1}`,
          spaceId: task.spaceId,
          taskId,
          priority: 70,
          payload: {
            spaceId: task.spaceId,
            taskId,
            event: `report:${status}`,
            stage: nextStage,
            headline: cleanHeadline,
            summary: String(summary || ''),
            changed: cleanChanged,
            verified: String(verified || ''),
            reviewTier,
            doneChecks: doneCheckResult,
            humanAction,
          },
        });
      }
    });

    return {
      completionAccepted,
      errorCode: completionAccepted ? '' : 'ACCEPTANCE_FAILED',
      nextAction: completionAccepted ? '' : 'fix_and_report_again',
      dirtyFiles: [] as string[],
      message: '',
      task: this.getTask(taskId)!,
      doneCheckResult,
      reviewTier,
      shouldTriggerVerifier,
    };
  }

  recordVerdict({
    taskId,
    verdict,
    summary,
    findings = [],
    verifierRunId = '',
  }: {
    taskId: string;
    verdict: 'passed' | 'rejected';
    summary: string;
    findings?: string[];
    verifierRunId?: string;
  }): Task {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (task.stage === 'ended') {
      throw new Error(`Task ${taskId} has already ended and cannot accept new verdicts.`);
    }
    if (!['passed', 'rejected'].includes(verdict)) {
      throw new Error(`Invalid verdict: ${verdict}`);
    }
    if (verifierRunId) {
      const vRun = this.getRun(verifierRunId);
      if (!vRun || vRun.taskId !== taskId || vRun.role !== 'verifier') {
        throw new Error(`TASK_BINDING_MISMATCH: verifierRunId "${verifierRunId}" does not match task "${taskId}".`);
      }
      if (vRun.status === 'ended' || task.verdictStatus !== 'pending') {
        throw new Error(
          `STALE_VERIFIER_RUN: verifierRunId "${verifierRunId}" is no longer active for task "${taskId}" (task was updated, rebased, or retried).`,
        );
      }
    }

    let pinnedHeadSha = task.headSha || '';
    if (task.isolationMode === 'worktree' && task.worktreePath && existsSync(task.worktreePath)) {
      const safety = this.worktrees.inspectSafety(task.worktreePath);
      if (safety.headSha) pinnedHeadSha = safety.headSha;
    }

    const ts = this.now();
    const record: VerdictRecord = {
      verdict,
      summary: String(summary || ''),
      findings: Array.isArray(findings) ? findings : [],
      verifierRunId,
      headSha: pinnedHeadSha,
      recordedAt: new Date(ts).toISOString(),
    };

    this.store.atomic(() => {
      const info = this.db
        .prepare(
          `UPDATE tasks SET verdict_status = ?, verdict_json = ?, verdict_claimed_at_ms = NULL,
           verdict_head_sha = ?,
           stage = CASE WHEN ? = 'rejected' THEN 'blocked_failed' ELSE 'awaiting_review' END,
           updated_at_ms = ?, revision = revision + 1 WHERE id = ? AND revision = ? AND stage != 'ended'`,
        )
        .run(verdict, JSON.stringify(record), pinnedHeadSha, verdict, ts, taskId, task.revision);

      if (Number(info.changes || 0) === 0) {
        throw new Error(`STALE_REVISION: task ${taskId} changed while recording verdict.`);
      }

      this.db
        .prepare(
          `UPDATE runs SET status = 'ended', holds_slot = 0, uses_human_slot = 0,
           ended_at_ms = COALESCE(ended_at_ms, ?), updated_at_ms = ?
           WHERE task_id = ? AND role = 'verifier' AND status != 'ended'`,
        )
        .run(ts, ts, taskId);

      this.#appendTaskEvent(taskId, task.spaceId, `verdict:${verdict}`, null, record as unknown as Record<string, unknown>, ts);

      this.enqueueEffect({
        kind: 'relay_to_butler',
        dedupeKey: `verdict:${taskId}:${verdict}:rev${task.revision + 1}`,
        spaceId: task.spaceId,
        taskId,
        priority: 80,
        payload: {
          spaceId: task.spaceId,
          taskId,
          event: `verdict:${verdict}`,
          verdict: record,
        },
      });
    });

    return this.getTask(taskId)!;
  }

  claimVerdict(taskId: string): Task {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (!task.verdict) throw new Error(`No verdict recorded yet for task ${taskId}.`);
    const ts = this.now();
    this.store.atomic(() => {
      this.db
        .prepare('UPDATE tasks SET verdict_claimed_at_ms = ?, updated_at_ms = ? WHERE id = ?')
        .run(ts, ts, taskId);
      this.#appendTaskEvent(taskId, task.spaceId, 'verdict_claimed', null, { verdict: task.verdictStatus }, ts);
    });
    return this.getTask(taskId)!;
  }

  closeTask(
    taskId: string,
    { outcome = 'completed', summary = '', forceSkipVerdict = false }: { outcome?: TaskOutcome; summary?: string; forceSkipVerdict?: boolean } = {},
  ): Task {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (!['completed', 'cancelled', 'dropped', 'failed'].includes(outcome)) {
      throw new Error(`Invalid close outcome: ${outcome}`);
    }

    if (outcome === 'completed' && !forceSkipVerdict) {
      if (hasMachineDoneWhenChecks(task.doneWhen) && !task.doneChecksResult) {
        throw new Error(
          `Acceptance Gate blocked closing task ${taskId}: machine done_when checks have not been evaluated yet.`,
        );
      }
      if (task.doneChecksResult && !task.doneChecksResult.allMachinePassed) {
        throw new Error(
          `Acceptance Gate blocked closing task ${taskId}: ${task.doneChecksResult.failedMachine} machine check(s) failed.`,
        );
      }

      if (task.requireVerdict) {
        if (task.verdictStatus !== 'passed') {
          throw new Error(
            `Verdict Gate blocked closing task ${taskId}: verdictStatus is "${task.verdictStatus || 'none'}" (requires "passed").`,
          );
        }
        if (!task.verdictClaimedAtMs) {
          throw new Error(
            `Verdict Gate blocked closing task ${taskId}: Butler must call butler_verdict_claim("${taskId}") first to prove the verdict findings were read.`,
          );
        }
        if (task.verdictHeadSha && task.isolationMode === 'worktree' && task.worktreePath && existsSync(task.worktreePath)) {
          const safety = this.worktrees.inspectSafety(task.worktreePath, { landedSha: task.landedSha });
          if (safety.dirty || (safety.headSha && safety.headSha !== task.verdictHeadSha)) {
            throw new Error(
              `Verdict Gate blocked closing task ${taskId}: worktree changed after verdict (${task.verdictHeadSha.slice(0, 8)} -> ${safety.dirty ? 'dirty' : safety.headSha.slice(0, 8)}). Re-verify before closing.`,
            );
          }
        }
      }
    }

    const ts = this.now();
    this.store.atomic(() => {
      const activeRuns = this.db
        .prepare("SELECT * FROM runs WHERE task_id = ? AND status != 'ended'")
        .all(taskId) as Row[];

      this.db
        .prepare(
          `UPDATE tasks SET stage = 'ended', outcome = ?, ended_at_ms = ?, updated_at_ms = ?,
           revision = revision + 1 WHERE id = ?`,
        )
        .run(outcome, ts, ts, taskId);
      this.db
        .prepare(
          `UPDATE runs SET status = 'ended', holds_slot = 0, uses_human_slot = 0,
           ended_at_ms = COALESCE(ended_at_ms, ?), updated_at_ms = ?
           WHERE task_id = ? AND status != 'ended'`,
        )
        .run(ts, ts, taskId);
      this.#appendTaskEvent(taskId, task.spaceId, `closed:${outcome}`, null, { summary }, ts);

      if (outcome !== 'completed') {
        for (const r of activeRuns) {
          if (r.conversation_id) {
            this.enqueueEffect({
              kind: 'stop_worker',
              dedupeKey: `stop:close:${r.id}`,
              spaceId: task.spaceId,
              taskId,
              priority: 95,
              payload: {
                runId: r.id,
                taskId,
                conversationId: r.conversation_id,
                reason: summary || `Task closed with outcome=${outcome}.`,
              },
            });
          }
        }
      }
    });

    return this.getTask(taskId)!;
  }

  getTaskDiff(taskId: string) {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (!task.worktreePath || !existsSync(task.worktreePath)) {
      return {
        ok: false as const,
        taskId,
        landedSha: task.landedSha,
        error: task.landedSha
          ? `Task already landed on target branch (${task.landedSha.slice(0, 8)}) and its isolated worktree was cleaned up.`
          : 'No active worktree directory is available for this task.',
      };
    }
    const effectiveBaseSha = this.worktrees.resolveEffectiveBaseSha(
      task.worktreePath,
      task.targetRef || task.baseRef || '',
      'HEAD',
      task.baseSha || '',
    );
    const diff = this.worktrees.inspectDiff(task.worktreePath, effectiveBaseSha);
    const overlaps = diff.ok ? this.findScopeOverlaps(task.spaceId, diff.changedFiles.map((f) => f.path), taskId) : [];
    return {
      ...diff,
      taskId: task.id,
      branchName: task.branchName,
      baseRef: task.baseRef,
      targetRef: task.targetRef,
      landedSha: task.landedSha,
      overlaps,
    };
  }

  landTask(
    taskId: string,
    {
      action = 'preview',
      strategy = 'squash',
      targetRef = '',
      commitMessage = '',
      cleanupWorktree = true,
      expectedHeadSha = '',
    }: {
      action?: 'preview' | 'merge';
      strategy?: 'squash' | 'merge';
      targetRef?: string;
      commitMessage?: string;
      cleanupWorktree?: boolean;
      expectedHeadSha?: string;
    } = {},
  ) {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const space = this.getSpace(task.spaceId);
    if (!space?.verifiedPrimaryFolder) {
      throw new Error(`Space ${task.spaceId} has no verified Git repository folder.`);
    }
    if (!task.branchName) {
      throw new Error(`Task ${taskId} does not own an isolated Git branch to land.`);
    }
    const effectiveTarget = targetRef || task.targetRef || task.baseRef || 'main';

    if (action === 'preview') {
      const effectiveBaseSha =
        task.worktreePath && existsSync(task.worktreePath)
          ? this.worktrees.resolveEffectiveBaseSha(task.worktreePath, effectiveTarget, 'HEAD', task.baseSha || '')
          : task.baseSha || '';
      const diff =
        task.worktreePath && existsSync(task.worktreePath)
          ? this.worktrees.inspectDiff(task.worktreePath, effectiveBaseSha)
          : null;
      const mergePreview = this.worktrees.previewMerge(space.verifiedPrimaryFolder, effectiveTarget, task.branchName);
      const overlaps = diff?.ok ? this.findScopeOverlaps(task.spaceId, diff.changedFiles.map((f) => f.path), taskId) : [];
      return {
        ok: Boolean(mergePreview.ok),
        action: 'preview' as const,
        taskId,
        targetRef: effectiveTarget,
        branchName: task.branchName,
        headSha: diff?.ok ? diff.headSha : mergePreview.ok ? mergePreview.branchSha : '',
        dirty: Boolean(diff?.ok && diff.dirty),
        dirtyFiles: diff?.ok ? diff.dirtyFiles : [],
        changedFiles: diff?.ok ? diff.changedFiles : [],
        totalInsertions: diff?.ok ? diff.totalInsertions : 0,
        totalDeletions: diff?.ok ? diff.totalDeletions : 0,
        cleanMerge: Boolean(mergePreview.ok && mergePreview.clean),
        conflictFiles: mergePreview.ok ? mergePreview.conflictFiles : [],
        detail: mergePreview.ok ? mergePreview.detail || '' : mergePreview.error,
        overlaps,
      };
    }

    if (action !== 'merge') {
      throw new Error(`Unsupported land action: ${action} (expected "preview" or "merge").`);
    }
    if (space.archivedAtMs) {
      throw new Error(`Cannot land task ${taskId}: Space "${space.name}" is archived. Restore the Space first.`);
    }

    if (task.stage === 'ended') {
      throw new Error(`Cannot land task ${taskId}: task is already ended (${task.outcome || 'ended'}).`);
    }
    if (task.landedSha) {
      throw new Error(`Cannot land task ${taskId}: branch already landed at ${task.landedSha.slice(0, 8)}.`);
    }
    if (task.stage !== 'awaiting_review') {
      throw new Error(
        `Cannot land task ${taskId}: task stage is "${task.stage}" (must be "awaiting_review" after the worker reports ready).`,
      );
    }
    if (hasMachineDoneWhenChecks(task.doneWhen) && !task.doneChecksResult) {
      throw new Error('Cannot land task before machine done_when checks have been evaluated and passed.');
    }
    if (task.doneChecksResult && !task.doneChecksResult.allMachinePassed) {
      throw new Error('Cannot land task while machine done_when checks are failing.');
    }
    if (task.requireVerdict && task.verdictStatus !== 'passed') {
      throw new Error('Cannot land task before independent Verifier verdict passes.');
    }
    let landedHeadSha = task.headSha || '';
    if (task.worktreePath && existsSync(task.worktreePath)) {
      const safety = this.worktrees.inspectSafety(task.worktreePath);
      if (safety.dirty) {
        throw new Error('Worktree has uncommitted changes; commit cleanly before landing.');
      }
      if (safety.headSha) landedHeadSha = safety.headSha;
      const cleanExpected = String(expectedHeadSha || '').trim();
      if (cleanExpected && safety.headSha && safety.headSha !== cleanExpected) {
        throw new Error(
          `Branch HEAD changed since diff preview (${cleanExpected.slice(0, 8)} -> ${safety.headSha.slice(0, 8)}). Refresh diff before landing.`,
        );
      }
      if (task.requireVerdict && task.verdictHeadSha && safety.headSha && safety.headSha !== task.verdictHeadSha) {
        throw new Error(
          `Verdict Gate blocked landing task ${taskId}: branch HEAD changed after verdict (${task.verdictHeadSha.slice(0, 8)} -> ${safety.headSha.slice(0, 8)}). Re-verify before landing.`,
        );
      }
    }

    const msg = commitMessage || `${task.title} (${task.id})`;
    const landed = this.worktrees.landBranch(space.verifiedPrimaryFolder, {
      targetRef: effectiveTarget,
      branchName: task.branchName,
      commitMessage: msg,
      strategy,
    });
    if (!landed.ok) {
      throw new Error(landed.error || 'Failed to land branch.');
    }

    const ts = this.now();
    this.store.atomic(() => {
      if (task.requireVerdict && task.verdictStatus === 'passed' && !task.verdictClaimedAtMs) {
        this.db.prepare('UPDATE tasks SET verdict_claimed_at_ms = ? WHERE id = ?').run(ts, taskId);
      }
      this.db
        .prepare(
          `UPDATE tasks SET landed_sha = ?, head_sha = CASE WHEN ? != '' THEN ? ELSE head_sha END,
           target_ref = ?, stage = 'ended', outcome = 'completed',
           ended_at_ms = COALESCE(ended_at_ms, ?), updated_at_ms = ?, revision = revision + 1
           WHERE id = ?`,
        )
        .run(landed.landedSha || '', landedHeadSha, landedHeadSha, effectiveTarget, ts, ts, taskId);
      this.db
        .prepare(
          `UPDATE runs SET status = 'ended', holds_slot = 0, uses_human_slot = 0,
           ended_at_ms = COALESCE(ended_at_ms, ?), updated_at_ms = ?
           WHERE task_id = ? AND status != 'ended'`,
        )
        .run(ts, ts, taskId);
      this.#appendTaskEvent(
        taskId,
        task.spaceId,
        'landed',
        `land:${taskId}:${landed.landedSha}`,
        { targetRef: effectiveTarget, landedSha: landed.landedSha, headSha: landedHeadSha, strategy },
        ts,
      );
    });

    let cleanup = null;
    if (cleanupWorktree && task.worktreePath && task.worktreePath !== space.verifiedPrimaryFolder) {
      try {
        cleanup = this.worktrees.release(space.verifiedPrimaryFolder, task.worktreePath, {
          force: false,
          deleteBranch: true,
          landedSha: landed.landedSha || 'landed',
          landedHeadSha,
        });
      } catch (err) {
        cleanup = { ok: false, error: (err as Error)?.message || String(err) };
      }
    }

    const overlaps = this.findScopeOverlaps(task.spaceId, [...(task.writeScopes || []), ...(task.touchedFiles || [])], taskId);
    const invalidatedSiblings: Array<{ taskId: string; title: string; conflictFiles: string[] }> = [];
    for (const ov of overlaps) {
      const ovTask = this.getTask(ov.taskId);
      if (!ovTask || ovTask.stage === 'ended') continue;

      if (ovTask.latestRun?.status === 'running' && ovTask.latestRun.conversationId) {
        this.enqueueEffect({
          kind: 'deliver_input',
          dedupeKey: `rebase-hint:${ov.taskId}:${landed.landedSha}`,
          spaceId: task.spaceId,
          taskId: ov.taskId,
          priority: 60,
          payload: {
            runId: ovTask.latestRun.id,
            conversationId: ovTask.latestRun.conversationId,
            humanPriority: false,
            title: `Target branch ${effectiveTarget} updated`,
            message: `[Butler Integration Notice] Task "${task.title}" just landed onto ${effectiveTarget} (${String(landed.landedSha).slice(0, 8)}) touching overlapping files (${ov.overlappingPaths.join(', ')}). If you need the latest changes before finalizing, run \`git rebase ${effectiveTarget}\` (not \`git merge\`) inside your worktree and re-run tests.`,
          },
        });
      } else if (ovTask.branchName) {
        // Also check already-finished or paused sibling branches immediately via zero-mutation merge-tree
        const sibPreview = this.worktrees.previewMerge(space.verifiedPrimaryFolder, effectiveTarget, ovTask.branchName);
        if (sibPreview.ok && !sibPreview.clean) {
          invalidatedSiblings.push({
            taskId: ovTask.id,
            title: ovTask.title,
            conflictFiles: sibPreview.conflictFiles,
          });
          this.store.atomic(() => {
            this.#appendTaskEvent(
              ovTask.id,
              task.spaceId,
              'base_outdated',
              `base_outdated:${ovTask.id}:${landed.landedSha}`,
              {
                landedByTaskId: task.id,
                landedByTitle: task.title,
                targetRef: effectiveTarget,
                landedSha: landed.landedSha,
                conflictFiles: sibPreview.conflictFiles,
              },
              ts,
            );
            this.enqueueEffect({
              kind: 'relay_to_butler',
              dedupeKey: `base_outdated:${ovTask.id}:${landed.landedSha}`,
              spaceId: task.spaceId,
              taskId: ovTask.id,
              priority: 75,
              payload: {
                spaceId: task.spaceId,
                taskId: ovTask.id,
                event: 'base_outdated',
                summary: `${effectiveTarget} updated by "${task.title}" (${String(landed.landedSha).slice(0, 8)}); conflict on ${sibPreview.conflictFiles.join(', ')}`,
                conflictFiles: sibPreview.conflictFiles,
              },
            });
          });
        }
      }
    }

    return {
      ok: true as const,
      action: 'merge' as const,
      task: this.getTask(taskId)!,
      landedSha: landed.landedSha,
      targetRef: effectiveTarget,
      cleanup,
      notifiedOverlaps: overlaps,
      invalidatedSiblings,
    };
  }

  /**
   * Dispatch a focused rebase-and-reverify follow-up to an isolated worktree task whose
   * branch conflicts with the latest target branch.
   */
  requestTaskRebase(taskId: string, { targetRef = '', conflictFiles = [] }: { targetRef?: string; conflictFiles?: string[] } = {}) {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (task.stage === 'ended') {
      throw new Error(`Cannot rebase ended task ${taskId}.`);
    }
    if (!task.branchName) {
      throw new Error(`Task ${taskId} has no isolated Git branch to rebase.`);
    }
    const space = this.getSpace(task.spaceId);
    const effectiveTarget = targetRef || task.targetRef || task.baseRef || 'main';

    let detectedConflicts = Array.isArray(conflictFiles) ? conflictFiles.filter(Boolean) : [];
    if (detectedConflicts.length === 0 && space?.verifiedPrimaryFolder) {
      const prev = this.worktrees.previewMerge(space.verifiedPrimaryFolder, effectiveTarget, task.branchName);
      if (prev.ok && !prev.clean) detectedConflicts = prev.conflictFiles;
    }

    const conflictNote =
      detectedConflicts.length > 0
        ? `Conflicting files: ${detectedConflicts.join(', ')}.`
        : 'The target branch has advanced since this branch was created.';

    const instruction = [
      `Rebase branch "${task.branchName}" onto the latest "${effectiveTarget}" inside your assigned worktree ("${task.worktreePath}").`,
      conflictNote,
      `Steps: (1) Run \`git rebase ${effectiveTarget}\` and resolve all conflict markers cleanly preserving both changes where appropriate, then continue non-interactively via \`GIT_EDITOR=true git rebase --continue\`; (2) re-run tests and all done_when checks; (3) ensure \`git status\` is clean with your rebased commit(s); (4) call \`butler_worker_report(status="ready")\` with updated headline and verification evidence.`,
    ].join('\n');

    if (task.latestRun?.conversationId) {
      return {
        task: this.sendToTask(taskId, instruction, { reason: 'rebase', humanPriority: true }),
        targetRef: effectiveTarget,
        conflictFiles: detectedConflicts,
      };
    }
    const retried = this.retryTask(taskId, { instruction });
    return {
      task: retried.task,
      targetRef: effectiveTarget,
      conflictFiles: detectedConflicts,
    };
  }

  retryTask(taskId: string, { instruction = '' }: { instruction?: string } = {}) {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const space = this.getSpace(task.spaceId);
    const ts = this.now();
    const runId = newId('run');
    const prevRun = task.latestRun;
    const nextGen = (prevRun?.generation || 0) + 1;

    let worktreePath = task.worktreePath;
    let branchName = task.branchName;
    let nextBaseSha = task.baseSha;
    let nextHeadSha = task.headSha;
    if (task.isolationMode === 'worktree' && (!worktreePath || !existsSync(worktreePath))) {
      if (!space?.verifiedPrimaryFolder) {
        throw new Error(
          `Cannot retry worktree task ${taskId}: Space has no verified repository folder. Add and verify a trusted folder before retrying.`,
        );
      }
      const reacquired = this.worktrees.acquire(space.verifiedPrimaryFolder, task.slug, {
        baseRef: task.baseRef || space.defaultBaseRef || '',
        allowReuse: true,
        copyFiles: space.worktreeCopyFiles,
        setupCommand: space.worktreeSetupCmd,
        dataDir: this.dataDir,
      });
      if (!reacquired.ok) {
        throw new Error(
          `Failed to recreate isolated worktree for retry (${reacquired.reason || 'unknown'}). Ensure base branch "${task.baseRef || space.defaultBaseRef || 'main'}" exists.`,
        );
      }
      worktreePath = reacquired.worktreePath;
      branchName = reacquired.branchName;
      if (reacquired.baseSha) {
        nextBaseSha = reacquired.baseSha;
        nextHeadSha = reacquired.baseSha;
      }
    }

    this.store.atomic(() => {
      const activeVerifiers = this.db
        .prepare("SELECT id, conversation_id FROM runs WHERE task_id = ? AND role = 'verifier' AND status != 'ended'")
        .all(taskId) as Row[];
      for (const vr of activeVerifiers) {
        if (vr.conversation_id) {
          this.enqueueEffect({
            kind: 'stop_worker',
            dedupeKey: `stop:retry-verifier:${vr.id}:${ts}`,
            spaceId: task.spaceId,
            taskId,
            priority: 95,
            payload: {
              runId: vr.id,
              taskId,
              conversationId: vr.conversation_id,
              reason: `Task "${task.title}" was retried; previous verification is superseded.`,
            },
          });
        }
      }
      this.db
        .prepare(
          `UPDATE runs SET status = 'ended', holds_slot = 0, uses_human_slot = 0,
           ended_at_ms = COALESCE(ended_at_ms, ?), updated_at_ms = ?
           WHERE task_id = ? AND status != 'ended'`,
        )
        .run(ts, ts, taskId);

      this.db
        .prepare(
          `UPDATE tasks SET stage = 'queued', outcome = NULL, ended_at_ms = NULL,
           human_question_json = NULL, verdict_status = NULL, verdict_json = NULL,
           verdict_claimed_at_ms = NULL, verdict_head_sha = '', done_checks_result_json = NULL,
           landed_sha = '', base_sha = ?, head_sha = ?,
           worktree_path = ?, branch_name = ?,
           updated_at_ms = ?, revision = revision + 1 WHERE id = ?`,
        )
        .run(nextBaseSha, nextHeadSha, worktreePath, branchName, ts, taskId);

      this.db
        .prepare(
          `INSERT INTO runs(
            id, task_id, space_id, track, role, conversation_id, model_tier,
            worktree_path, branch_name, status, holds_slot, generation,
            last_activity_at_ms, created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, 'worker', ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?)`,
        )
        .run(
          runId,
          taskId,
          task.spaceId,
          task.track,
          prevRun?.conversationId || '',
          task.modelTier,
          worktreePath,
          branchName,
          nextGen,
          ts,
          ts,
          ts,
        );

      this.#appendTaskEvent(taskId, task.spaceId, 'retried', null, { runId, generation: nextGen, instruction }, ts);

      if (prevRun?.conversationId) {
        this.enqueueEffect({
          kind: 'deliver_input',
          dedupeKey: `retry:${runId}`,
          spaceId: task.spaceId,
          taskId,
          priority: 85,
          payload: {
            runId,
            conversationId: prevRun.conversationId,
            humanPriority: true,
            title: `Retry task: ${task.title}`,
            message: instruction
              ? `[Retry Requested]\n${instruction}`
              : '[Retry Requested] Inspect your worktree and git status before continuing from where the previous run stopped.',
          },
        });
      } else {
        this.enqueueEffect({
          kind: 'launch_worker',
          dedupeKey: `launch:${runId}`,
          spaceId: task.spaceId,
          taskId,
          priority: Math.max(task.priority, 20),
          payload: { runId, taskId, spaceId: task.spaceId, retryInstruction: instruction },
        });
      }
    });

    return { task: this.getTask(taskId)!, run: this.getRun(runId)! };
  }

  sendToTask(taskId: string, message: string, { reason = 'supplement', humanPriority = false }: { reason?: string; humanPriority?: boolean } = {}): Task {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (task.stage === 'ended') {
      throw new Error(`Cannot send message to ended task ${taskId}; use retryTask instead.`);
    }
    const prevRun = task.latestRun;
    if (!prevRun?.conversationId) {
      throw new Error(`Task ${taskId} has no bound worker conversation yet.`);
    }
    const ts = this.now();
    let targetRunId = prevRun.id;

    this.store.atomic(() => {
      const activeVerifiers = this.db
        .prepare("SELECT id, conversation_id FROM runs WHERE task_id = ? AND role = 'verifier' AND status != 'ended'")
        .all(taskId) as Row[];
      if (activeVerifiers.length > 0) {
        this.db
          .prepare(
            `UPDATE runs SET status = 'ended', holds_slot = 0, uses_human_slot = 0,
             ended_at_ms = COALESCE(ended_at_ms, ?), updated_at_ms = ?
             WHERE task_id = ? AND role = 'verifier' AND status != 'ended'`,
          )
          .run(ts, ts, taskId);
        for (const vr of activeVerifiers) {
          if (vr.conversation_id) {
            this.enqueueEffect({
              kind: 'stop_worker',
              dedupeKey: `stop:send-verifier:${vr.id}:${ts}`,
              spaceId: task.spaceId,
              taskId,
              priority: 95,
              payload: {
                runId: vr.id,
                taskId,
                conversationId: vr.conversation_id,
                reason: `Task "${task.title}" received new ${reason} instruction; previous verification is superseded.`,
              },
            });
          }
        }
      }
      if (prevRun.status === 'ended') {
        targetRunId = newId('run');
        const nextGen = (prevRun.generation || 1) + 1;
        this.db
          .prepare(
            `INSERT INTO runs(
              id, task_id, space_id, track, role, conversation_id, model_tier,
              worktree_path, branch_name, status, holds_slot, generation,
              last_activity_at_ms, created_at_ms, updated_at_ms
            ) VALUES (?, ?, ?, ?, 'worker', ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?)`,
          )
          .run(
            targetRunId,
            taskId,
            task.spaceId,
            task.track,
            prevRun.conversationId,
            task.modelTier,
            task.worktreePath,
            task.branchName,
            nextGen,
            ts,
            ts,
            ts,
          );
      }

      if (task.stage === 'idle' || task.stage === 'blocked_failed' || task.stage === 'awaiting_review' || prevRun.status === 'ended') {
        this.db
          .prepare(
            `UPDATE tasks SET stage = 'queued', verdict_status = NULL, verdict_json = NULL,
             verdict_claimed_at_ms = NULL, verdict_head_sha = '', done_checks_result_json = NULL,
             landed_sha = '', updated_at_ms = ?, revision = revision + 1 WHERE id = ?`,
          )
          .run(ts, taskId);
      }
      this.#appendTaskEvent(taskId, task.spaceId, `sent:${reason}`, null, { runId: targetRunId, message: String(message).slice(0, 500) }, ts);
      this.enqueueEffect({
        kind: 'deliver_input',
        dedupeKey: `send:${taskId}:${ts}:${randomBytes(3).toString('hex')}`,
        spaceId: task.spaceId,
        taskId,
        priority: humanPriority ? 95 : 75,
        payload: {
          runId: targetRunId,
          conversationId: prevRun.conversationId,
          humanPriority,
          title: `Butler ${reason}: ${task.title}`,
          message: `[Butler ${reason}]\n${message}`,
        },
      });
    });
    return this.getTask(taskId)!;
  }

  appendQueuedInstruction(taskId: string, message: string): Task {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const cleanMsg = String(message || '').trim();
    if (!cleanMsg) throw new Error('Message cannot be empty.');
    const ts = this.now();

    let appended = false;
    this.store.atomic(() => {
      const pendingLaunch = this.db
        .prepare(
          `SELECT id, payload_json FROM effects
           WHERE task_id = ? AND kind = 'launch_worker' AND status = 'pending'
           ORDER BY id DESC LIMIT 1`,
        )
        .get(taskId) as Row | null;
      if (!pendingLaunch) return;

      const payload = parseJsonSafe<Record<string, unknown>>(pendingLaunch.payload_json, {});
      const prevInst = String(payload.retryInstruction || '').trim();
      payload.retryInstruction = prevInst ? `${prevInst}\n\n${cleanMsg}` : cleanMsg;
      this.db
        .prepare('UPDATE effects SET payload_json = ?, updated_at_ms = ? WHERE id = ?')
        .run(JSON.stringify(payload), ts, pendingLaunch.id);
      this.db.prepare('UPDATE tasks SET updated_at_ms = ? WHERE id = ?').run(ts, taskId);
      this.#appendTaskEvent(
        taskId,
        task.spaceId,
        'sent:queued_supplement',
        null,
        { message: cleanMsg.slice(0, 500) },
        ts,
      );
      appended = true;
    });

    if (appended) return this.getTask(taskId)!;
    return this.retryTask(taskId, { instruction: cleanMsg }).task;
  }

  refreshUntouchedWorktreeBase(taskId: string): { updated: boolean; baseSha: string } {
    const task = this.getTask(taskId);
    if (!task || task.isolationMode !== 'worktree' || !task.worktreePath || !task.baseSha) {
      return { updated: false, baseSha: task?.baseSha || '' };
    }
    const targetRef = task.targetRef || task.baseRef || '';
    // Preserve custom explicit baseRef when it differs from targetRef (e.g. branching from release/1.2 while targeting main)
    if (!targetRef || (task.baseRef && task.baseRef !== targetRef)) {
      return { updated: false, baseSha: task.baseSha };
    }
    const ff = this.worktrees.fastForwardUntouchedWorktree(task.worktreePath, task.baseSha, targetRef);
    if (ff.ok && ff.updated && ff.newBaseSha !== task.baseSha) {
      const ts = this.now();
      this.store.atomic(() => {
        this.db
          .prepare('UPDATE tasks SET base_sha = ?, updated_at_ms = ?, revision = revision + 1 WHERE id = ?')
          .run(ff.newBaseSha, ts, taskId);
        this.#appendTaskEvent(
          taskId,
          task.spaceId,
          'base_fast_forwarded',
          `ff:${taskId}:${ff.newBaseSha}`,
          { fromBaseSha: task.baseSha, toBaseSha: ff.newBaseSha, targetRef },
          ts,
        );
      });
      return { updated: true, baseSha: ff.newBaseSha };
    }
    return { updated: false, baseSha: task.baseSha };
  }

  markTaskRead(taskId: string): number {
    const ts = this.now();
    this.db.prepare('UPDATE tasks SET last_read_at_ms = ? WHERE id = ?').run(ts, taskId);
    return ts;
  }

  touchRunActivity(conversationId: string): void {
    if (!conversationId) return;
    const ts = this.now();
    this.db
      .prepare(
        `UPDATE runs SET last_activity_at_ms = ?, stall_reason = '', updated_at_ms = ?
         WHERE conversation_id = ? AND status = 'running'`,
      )
      .run(ts, ts, conversationId);
  }

  resumeWaitingApprovalRun(runId: string): void {
    if (!runId) return;
    const ts = this.now();
    this.store.atomic(() => {
      const run = this.db
        .prepare("SELECT id, task_id FROM runs WHERE id = ? AND status = 'waiting_approval'")
        .get(runId) as Row | null;
      if (!run) return;
      this.db
        .prepare(
          `UPDATE runs SET status = 'running', holds_slot = 1, last_activity_at_ms = ?, stall_reason = '', updated_at_ms = ?
           WHERE id = ? AND status = 'waiting_approval'`,
        )
        .run(ts, ts, run.id);
      this.db
        .prepare(
          `UPDATE tasks SET stage = 'working', human_question_json = NULL, updated_at_ms = ?, revision = revision + 1
           WHERE id = ? AND stage = 'needs_approval'`,
        )
        .run(ts, run.task_id);
    });
  }

  incrementDoneCheckRetry(runId: string): Run | null {
    const ts = this.now();
    this.db
      .prepare('UPDATE runs SET done_check_retries = done_check_retries + 1, updated_at_ms = ? WHERE id = ?')
      .run(ts, runId);
    return this.getRun(runId);
  }

  retriggerVerifier(taskId: string): Task {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (task.stage === 'ended') {
      throw new Error(`Cannot re-verify ended task: ${taskId}`);
    }
    const ts = this.now();
    this.store.atomic(() => {
      this.db
        .prepare(
          `UPDATE runs SET status = 'ended', holds_slot = 0, uses_human_slot = 0,
           ended_at_ms = COALESCE(ended_at_ms, ?), updated_at_ms = ?
           WHERE task_id = ? AND role = 'verifier' AND status != 'ended'`,
        )
        .run(ts, ts, taskId);
      this.db
        .prepare(
          `UPDATE tasks SET stage = 'awaiting_review', verdict_status = 'pending',
           verdict_json = NULL, verdict_claimed_at_ms = NULL, verdict_head_sha = '',
           updated_at_ms = ?, revision = revision + 1 WHERE id = ? AND stage != 'ended'`,
        )
        .run(ts, taskId);
      this.#appendTaskEvent(taskId, task.spaceId, 'verifier_retriggered', null, { reviewTier: task.reviewTier }, ts);
      this.enqueueEffect({
        kind: 'run_verifier',
        dedupeKey: `verify:${taskId}:retry:${ts}`,
        spaceId: task.spaceId,
        taskId,
        priority: 65,
        payload: { taskId, spaceId: task.spaceId, reviewTier: task.reviewTier },
      });
    });
    return this.getTask(taskId)!;
  }

  createVerifierRun(taskId: string): Run {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const space = this.getSpace(task.spaceId);
    const models = resolveSpaceModels(space);
    const ts = this.now();
    const runId = newId('vrf');
    this.db
      .prepare(
        `INSERT INTO runs(
          id, task_id, space_id, track, role, conversation_id, model_tier,
          worktree_path, branch_name, status, holds_slot, generation,
          last_activity_at_ms, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, 'thread', 'verifier', '', ?, ?, ?, 'pending', 0, 1, ?, ?, ?)`,
      )
      .run(runId, task.id, task.spaceId, models.verifier, task.worktreePath, task.branchName, ts, ts, ts);
    return this.getRun(runId)!;
  }

  markRunEnded(runId: string, errorText = '', { markTaskBlockedIfWorking = false }: { markTaskBlockedIfWorking?: boolean } = {}): Run | null {
    const run = this.getRun(runId);
    if (!run) return null;
    const ts = this.now();
    this.store.atomic(() => {
      this.db
        .prepare(
          `UPDATE runs SET status = 'ended', holds_slot = 0, uses_human_slot = 0,
           error_text = CASE WHEN ? != '' THEN ? ELSE error_text END,
           ended_at_ms = COALESCE(ended_at_ms, ?), updated_at_ms = ? WHERE id = ?`,
        )
        .run(String(errorText || ''), String(errorText || ''), ts, ts, runId);
      if (markTaskBlockedIfWorking && run.role === 'worker') {
        this.db
          .prepare(
            `UPDATE tasks SET stage = 'blocked_failed', updated_at_ms = ?, revision = revision + 1
             WHERE id = ? AND stage = 'working'`,
          )
          .run(ts, run.taskId);
      }
    });
    return this.getRun(runId);
  }

  listActiveThreadRuns(): Run[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM runs
         WHERE status = 'running' AND track = 'thread' AND conversation_id != ''
         ORDER BY updated_at_ms ASC`,
      )
      .all() as Row[];
    return rows.map((r) => this.#hydrateRun(r));
  }

  detectStalls(idleThresholdMs = STALL_IDLE_MS): Array<{ runId: string; taskId: string; spaceId: string; reason: string }> {
    const ts = this.now();
    const cutoff = ts - idleThresholdMs;
    const stalled = this.db
      .prepare(
        `SELECT * FROM runs
         WHERE status = 'running' AND last_activity_at_ms <= ? AND stall_reason = ''`,
      )
      .all(cutoff) as Row[];
    const flagged: Array<{ runId: string; taskId: string; spaceId: string; reason: string }> = [];
    if (stalled.length === 0) return flagged;

    this.store.atomic(() => {
      for (const r of stalled) {
        const mins = Math.round((ts - r.last_activity_at_ms) / 60000);
        const reason = `No progress for over ${mins} minute(s)`;
        const nextCount = (Number(r.stall_count) || 0) + 1;
        this.db
          .prepare('UPDATE runs SET stall_reason = ?, stall_count = ?, updated_at_ms = ? WHERE id = ?')
          .run(reason, nextCount, ts, r.id);
        this.#appendTaskEvent(r.task_id, r.space_id, 'stalled', `stall:${r.id}:${nextCount}`, { reason }, ts);
        this.enqueueEffect({
          kind: 'relay_to_butler',
          dedupeKey: `stall:${r.id}:${nextCount}`,
          spaceId: r.space_id,
          taskId: r.task_id,
          priority: 85,
          payload: { spaceId: r.space_id, taskId: r.task_id, event: 'stalled', reason },
        });
        flagged.push({ runId: String(r.id), taskId: String(r.task_id), spaceId: String(r.space_id), reason });
      }
    });
    return flagged;
  }

  #hydrateRun(r: Row): Run {
    return {
      id: String(r.id),
      taskId: String(r.task_id),
      spaceId: String(r.space_id),
      track: r.track as TaskTrack,
      role: r.role as RunRole,
      conversationId: String(r.conversation_id),
      modelTier: String(r.model_tier),
      worktreePath: String(r.worktree_path),
      branchName: String(r.branch_name),
      status: r.status as RunStatus,
      holdsSlot: Boolean(r.holds_slot),
      usesHumanSlot: Boolean(r.uses_human_slot),
      doneCheckRetries: Number(r.done_check_retries),
      kickoffSentAtMs: r.kickoff_sent_at_ms ?? null,
      generation: Number(r.generation) || 1,
      stallCount: Number(r.stall_count) || 0,
      lastActivityAtMs: Number(r.last_activity_at_ms),
      stallReason: String(r.stall_reason),
      errorText: String(r.error_text),
      createdAtMs: Number(r.created_at_ms),
      updatedAtMs: Number(r.updated_at_ms),
      endedAtMs: r.ended_at_ms ?? null,
    };
  }

  #hydrateTask(row: Row): Task {
    const runRow = this.db
      .prepare("SELECT * FROM runs WHERE task_id = ? AND role = 'worker' ORDER BY generation DESC, created_at_ms DESC, rowid DESC LIMIT 1")
      .get(row.id) as Row | null;
    const verifierRow = this.db
      .prepare("SELECT * FROM runs WHERE task_id = ? AND role = 'verifier' ORDER BY generation DESC, created_at_ms DESC, rowid DESC LIMIT 1")
      .get(row.id) as Row | null;
    const artifactRows = this.db
      .prepare('SELECT * FROM artifacts WHERE task_id = ? ORDER BY created_at_ms DESC LIMIT 20')
      .all(row.id) as Row[];
    return {
      id: String(row.id),
      spaceId: String(row.space_id),
      slug: String(row.slug),
      title: String(row.title),
      goal: String(row.goal),
      scope: String(row.scope),
      track: row.track as TaskTrack,
      modelTier: row.model_tier as ModelTier,
      modelId: String(row.model_id || ''),
      priority: Number(row.priority),
      stage: row.stage as TaskStage,
      outcome: (row.outcome ?? null) as TaskOutcome | null,
      doneWhen: parseJsonSafe<DoneWhenItem[]>(row.done_when_json, []),
      doneChecksResult: parseJsonSafe<DoneWhenEvaluation | null>(row.done_checks_result_json, null),
      reviewTier: row.review_tier as ReviewTier,
      requireVerdict: Boolean(row.require_verdict),
      verdictStatus: (row.verdict_status ?? null) as VerdictStatus | null,
      verdict: parseJsonSafe<VerdictRecord | null>(row.verdict_json, null),
      verdictClaimedAtMs: row.verdict_claimed_at_ms ?? null,
      verdictHeadSha: String(row.verdict_head_sha || ''),
      humanQuestion: parseJsonSafe<HumanQuestion | null>(row.human_question_json, null),
      latestReport: parseJsonSafe<WorkerReportRecord | null>(row.latest_report_json, null),
      isolationMode: (row.isolation_mode || 'worktree') as IsolationMode,
      worktreePath: String(row.worktree_path),
      branchName: String(row.branch_name),
      baseRef: String(row.base_ref || ''),
      baseSha: String(row.base_sha || ''),
      headSha: String(row.head_sha || ''),
      landedSha: String(row.landed_sha || ''),
      targetRef: String(row.target_ref || ''),
      writeScopes: parseJsonSafe<string[]>(row.write_scopes_json, []),
      dependsOn: parseJsonSafe<string[]>(row.depends_on_json, []),
      touchedFiles: parseJsonSafe<string[]>(row.touched_files_json, []),
      prRef: String(row.pr_ref),
      requestId: row.request_id ?? null,
      successorTaskId: row.successor_task_id ?? null,
      revision: Number(row.revision),
      lastReadAtMs: Number(row.last_read_at_ms),
      unread: Number(row.updated_at_ms) > Number(row.last_read_at_ms) && row.stage !== 'ended',
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
      endedAtMs: row.ended_at_ms ?? null,
      latestRun: runRow ? this.#hydrateRun(runRow) : null,
      latestVerifierRun: verifierRow ? this.#hydrateRun(verifierRow) : null,
      artifacts: artifactRows.map((a) => ({
        id: String(a.id),
        name: String(a.name),
        filePath: String(a.file_path),
        summary: String(a.summary),
        sizeBytes: Number(a.size_bytes),
        createdAtMs: Number(a.created_at_ms),
      })),
    };
  }

  #appendTaskEvent(
    taskId: string,
    spaceId: string,
    kind: string,
    dedupeKey: string | null,
    payload: Record<string, unknown>,
    ts: number,
  ): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO task_events(task_id, space_id, kind, dedupe_key, payload_json, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(taskId, spaceId, kind, dedupeKey || null, JSON.stringify(payload || {}), ts);
  }

  // ---------------------------------------------------------------------------
  // Working-State Ledger & Memory Consolidation
  // ---------------------------------------------------------------------------

  addLedgerEntry({
    spaceId,
    kind,
    content,
    supersedesId = null,
    source = 'user',
    operationId = null,
    ttlMs = null,
  }: {
    spaceId: string;
    kind: LedgerKind;
    content: string;
    supersedesId?: string | null;
    source?: string;
    operationId?: string | null;
    ttlMs?: number | null;
  }): LedgerEntry {
    if (!['correction', 'constraint', 'open_question', 'context_gap'].includes(kind)) {
      throw new Error(`Invalid ledger kind: ${kind}`);
    }
    const clean = String(content || '').trim();
    if (!clean) throw new Error('Ledger content cannot be empty.');
    if (operationId) {
      const dup = this.db.prepare('SELECT * FROM working_state_entries WHERE operation_id = ?').get(operationId) as Row | null;
      if (dup) return this.#hydrateLedger(dup);
    }

    const ts = this.now();
    const id = newId('led');
    const expiresAtMs = ttlMs && Number(ttlMs) > 0 ? ts + Number(ttlMs) : null;

    this.store.atomic(() => {
      if (supersedesId) {
        this.db
          .prepare("UPDATE working_state_entries SET status = 'superseded', closed_at_ms = ?, updated_at_ms = ? WHERE id = ? AND space_id = ?")
          .run(ts, ts, supersedesId, spaceId);
      }
      this.db
        .prepare(
          `INSERT INTO working_state_entries(
            id, space_id, kind, content, status, supersedes_id, source, operation_id,
            expires_at_ms, created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, spaceId, kind, clean, supersedesId || null, source, operationId || null, expiresAtMs, ts, ts);
    });

    return this.#hydrateLedger(this.db.prepare('SELECT * FROM working_state_entries WHERE id = ?').get(id) as Row);
  }

  resolveLedgerEntry(entryId: string, status: LedgerStatus = 'done'): LedgerEntry {
    if (!['done', 'superseded', 'active'].includes(status)) {
      throw new Error(`Invalid ledger status: ${status}`);
    }
    const existing = this.db.prepare('SELECT id FROM working_state_entries WHERE id = ?').get(entryId) as Row | null;
    if (!existing) {
      throw new Error(`Ledger entry not found: ${entryId}`);
    }
    const ts = this.now();
    this.db
      .prepare('UPDATE working_state_entries SET status = ?, closed_at_ms = ?, updated_at_ms = ? WHERE id = ?')
      .run(status, status === 'active' ? null : ts, ts, entryId);
    const row = this.db.prepare('SELECT * FROM working_state_entries WHERE id = ?').get(entryId) as Row;
    return this.#hydrateLedger(row);
  }

  listLedger(spaceId: string, { includeRecentlyClosed = true }: { includeRecentlyClosed?: boolean } = {}): LedgerEntry[] {
    const ts = this.now();
    this.db
      .prepare(
        `UPDATE working_state_entries SET status = 'done', closed_at_ms = ?, updated_at_ms = ?
         WHERE space_id = ? AND status = 'active' AND expires_at_ms IS NOT NULL AND expires_at_ms <= ?`,
      )
      .run(ts, ts, spaceId, ts);

    const rows = (
      includeRecentlyClosed
        ? this.db
            .prepare(
              `SELECT * FROM working_state_entries
               WHERE space_id = ? AND (status = 'active' OR (closed_at_ms IS NOT NULL AND closed_at_ms >= ?))
               ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, updated_at_ms DESC LIMIT 50`,
            )
            .all(spaceId, ts - LEDGER_CLOSED_GRACE_MS)
        : this.db
            .prepare(
              `SELECT * FROM working_state_entries WHERE space_id = ? AND status = 'active' ORDER BY updated_at_ms DESC LIMIT 30`,
            )
            .all(spaceId)
    ) as Row[];
    return rows.map((r) => this.#hydrateLedger(r));
  }

  #hydrateLedger(r: Row): LedgerEntry {
    return {
      id: String(r.id),
      spaceId: String(r.space_id),
      kind: r.kind as LedgerKind,
      content: String(r.content),
      status: r.status as LedgerStatus,
      supersedesId: r.supersedes_id ?? null,
      source: String(r.source),
      expiresAtMs: r.expires_at_ms ?? null,
      closedAtMs: r.closed_at_ms ?? null,
      createdAtMs: Number(r.created_at_ms),
      updatedAtMs: Number(r.updated_at_ms),
    };
  }

  consolidateMemory(spaceId: string): { consolidated: number; skipped: number; conflicts: number } {
    const pending = this.db
      .prepare("SELECT * FROM memory_candidates WHERE space_id = ? AND status = 'pending' ORDER BY created_at_ms ASC LIMIT 30")
      .all(spaceId) as Row[];
    if (pending.length === 0) return { consolidated: 0, skipped: 0, conflicts: 0 };

    const ts = this.now();
    const existingRead = this.memory.read(spaceId, 'learnings.md');
    const rawBody = existingRead.ok && 'content' in existingRead ? existingRead.content : '# Verified Task Learnings\n\n';
    const body = rawBody.endsWith('\n') ? rawBody : `${rawBody}\n`;
    const existingLower = body.toLowerCase();
    const seenBatch = new Set<string>();

    let consolidated = 0;
    let skipped = 0;
    let conflicts = 0;
    const accepted: Array<{ id: string; bullet: string }> = [];

    for (const cand of pending) {
      const line = String(cand.content || '').replace(/[\r\n]+/g, ' ').trim();
      const norm = line.toLowerCase();
      if (!line || existingLower.includes(norm) || seenBatch.has(norm)) {
        this.db
          .prepare("UPDATE memory_candidates SET status = 'skipped', processed_at_ms = ? WHERE id = ?")
          .run(ts, cand.id);
        skipped++;
        continue;
      }
      const dateStr = new Date(Number(cand.created_at_ms)).toISOString().slice(0, 10);
      const bullet = `- [${dateStr}${cand.task_id ? ` · ${cand.task_id}` : ''}] ${line}\n`;
      if (this.memory.findForgottenConflict(spaceId, bullet)) {
        this.db
          .prepare("UPDATE memory_candidates SET status = 'conflict', processed_at_ms = ? WHERE id = ?")
          .run(ts, cand.id);
        conflicts++;
        continue;
      }
      seenBatch.add(norm);
      accepted.push({ id: String(cand.id), bullet });
    }

    if (accepted.length > 0) {
      const nextContent = `${body}${accepted.map((a) => a.bullet).join('')}`;
      const writeRes = this.memory.write(spaceId, 'learnings.md', nextContent);
      if (writeRes.ok) {
        this.store.atomic(() => {
          for (const item of accepted) {
            this.db
              .prepare("UPDATE memory_candidates SET status = 'consolidated', processed_at_ms = ? WHERE id = ?")
              .run(ts, item.id);
          }
        });
        consolidated = accepted.length;
      } else {
        this.store.atomic(() => {
          for (const item of accepted) {
            this.db
              .prepare("UPDATE memory_candidates SET status = 'skipped', processed_at_ms = ? WHERE id = ?")
              .run(ts, item.id);
          }
        });
        skipped += accepted.length;
      }
    }

    if (consolidated > 0) {
      const idxRead = this.memory.read(spaceId, 'MEMORY.md');
      if (!idxRead.ok) {
        this.memory.write(spaceId, 'MEMORY.md', '# Space Memory Index\n\n- `learnings.md`: Auto-consolidated verified task learnings\n');
      } else if ('content' in idxRead && !idxRead.content.includes('learnings.md')) {
        this.memory.write(spaceId, 'MEMORY.md', '\n- `learnings.md`: Auto-consolidated verified task learnings\n', { append: true });
      }
    }

    return { consolidated, skipped, conflicts };
  }

  // ---------------------------------------------------------------------------
  // Delta State Block Injection
  // ---------------------------------------------------------------------------

  buildButlerStateBlock(conversationId: string, { forceFull = false, commitBaseline = true }: { forceFull?: boolean; commitBaseline?: boolean } = {}): string | null {
    const binding = this.findSpaceByConversation(conversationId);
    if (!binding || binding.role !== 'main_chat') return null;
    const { space } = binding;
    const tasks = this.listTasks(space.id, { includeEnded: false, limit: 40 });
    const ledger = this.listLedger(space.id, { includeRecentlyClosed: false });
    const slots = this.getSlotStats(space.id);
    const memMeta = this.memory.list(space.id);

    const snapshot = {
      spaceId: space.id,
      name: space.name,
      paused: Boolean(space.pausedAtMs),
      instructionsHash: sha256Short(space.instructions),
      memoryIndexHash: memMeta.indexHash,
      slots: `${slots.normalUsed}/${slots.maxWorkers}`,
      tasks: Object.fromEntries(
        tasks.map((t) => [
          t.id,
          {
            title: t.title,
            stage: t.stage,
            rev: t.revision,
            verdict: t.verdictStatus,
            stall: t.latestRun?.stallReason || '',
            question: t.humanQuestion?.question || '',
            summary: t.latestReport?.headline || t.latestReport?.summary?.slice(0, 140) || '',
          },
        ]),
      ),
      ledger: Object.fromEntries(ledger.map((e) => [e.id, { kind: e.kind, content: e.content }])),
    };

    const snapJson = JSON.stringify(snapshot);
    const snapHash = sha256Short(snapJson);
    const prev = this.db.prepare('SELECT * FROM delivery_baselines WHERE conversation_id = ?').get(conversationId) as Row | null;
    const ts = this.now();

    if (!forceFull && prev && prev.snapshot_hash === snapHash) {
      return null;
    }

    const mode = forceFull || !prev ? 'full' : 'delta';
    const lines = [
      `<butler-state mode="${mode}" space="${space.id}" name="${space.name}" slots="${snapshot.slots}" paused="${snapshot.paused}">`,
    ];

    if (mode === 'full') {
      if (space.folders.length > 0) {
        lines.push(`folders: ${space.folders.map((f) => `${f.path}${f.isPrimary ? ' (primary)' : ''}`).join(', ')}`);
      }
      if (space.instructions) {
        lines.push(`instructions: ${space.instructions}`);
      }
      lines.push(
        'coordinator_quickref (MCP server="agy-butler_core", spaceId auto-injected):',
        '- Delegate code edits via butler_task_dispatch({ title, goal, scope?, writeScopes?, dependsOn?, doneWhen?, requireVerdict?, isolationMode? }); standard test commands (bun test, tsc --noEmit, pytest, cargo test, go test) in doneWhen execute without pausing, and dependsOn tasks auto-fast-forward their untouched worktree to the latest targetRef before launch.',
        '- Record durable rules/decisions/risks via butler_ledger_manage({ action:"add"|"resolve"|"list", kind:"constraint"|"correction"|"open_question"|"context_gap", content }); store long-term project docs via butler_memory_write({ file, content }) / butler_memory_search({ query }).',
        '- Handle live events: butler_overview({}), butler_task_answer({ taskId, answer }), butler_task_send({ taskId, message }), butler_task_diff({ taskId }), butler_verdict_claim({ taskId }), butler_task_land({ taskId, action:"preview"|"merge"|"rebase" }), butler_space_rotate({}).',
        '- Never edit repo files directly and never sleep/poll; summarize concisely in plain language and end your turn so Watchdog wakes you automatically.',
      );
      if (tasks.length === 0) {
        lines.push('tasks: (none active)');
      } else {
        lines.push('tasks:');
        for (const t of tasks) {
          const extras = [
            t.branchName ? `branch=${t.branchName}` : '',
            t.verdictStatus ? `verdict=${t.verdictStatus}` : '',
            t.latestRun?.stallReason ? `STALLED(${t.latestRun.stallReason})` : '',
          ]
            .filter(Boolean)
            .join(' ');
          lines.push(`- [${t.stage}] ${t.id} "${t.title}" ${extras}`);
          if (t.humanQuestion?.question) lines.push(`  question: ${t.humanQuestion.question}`);
          if (t.latestReport?.headline || t.latestReport?.summary) {
            lines.push(`  latest: ${(t.latestReport.headline || t.latestReport.summary).slice(0, 180)}`);
          }
        }
      }
      if (ledger.length > 0) {
        lines.push('working_state_ledger:');
        for (const e of ledger) {
          lines.push(`- (${e.kind}) ${e.id}: ${e.content}`);
        }
      }
      const memIndex = this.memory.formatPromptIndex(space.id, 2000);
      if (memIndex) {
        lines.push('project_memory_index:');
        lines.push(memIndex);
      }
    } else {
      const prevSnap = parseJsonSafe<typeof snapshot>(prev?.snapshot_json, {
        spaceId: '',
        name: '',
        paused: false,
        instructionsHash: '',
        memoryIndexHash: '',
        slots: '',
        tasks: {},
        ledger: {},
      });
      const changedTasks: Array<{ id: string } & (typeof snapshot.tasks)[string]> = [];
      for (const [id, cur] of Object.entries(snapshot.tasks)) {
        if (JSON.stringify(prevSnap.tasks?.[id]) !== JSON.stringify(cur)) {
          changedTasks.push({ id, ...cur });
        }
      }
      const closedTaskIds = Object.keys(prevSnap.tasks || {}).filter((id) => !(id in snapshot.tasks));
      const changedLedger: Array<{ id: string } & (typeof snapshot.ledger)[string]> = [];
      for (const [id, cur] of Object.entries(snapshot.ledger)) {
        if (JSON.stringify(prevSnap.ledger?.[id]) !== JSON.stringify(cur)) {
          changedLedger.push({ id, ...cur });
        }
      }
      const resolvedLedgerIds = Object.keys(prevSnap.ledger || {}).filter((id) => !(id in snapshot.ledger));

      if (prevSnap.paused !== snapshot.paused) {
        lines.push(`space_paused_changed: ${snapshot.paused}`);
      }
      if (prevSnap.instructionsHash !== snapshot.instructionsHash) {
        lines.push(`instructions_updated: ${space.instructions || '(cleared)'}`);
      }
      if (prevSnap.memoryIndexHash !== snapshot.memoryIndexHash) {
        lines.push('memory_index_updated: call butler_memory_read or butler_memory_search to inspect updated notes.');
      }
      if (changedTasks.length > 0) {
        lines.push('changed_tasks:');
        for (const t of changedTasks) {
          lines.push(
            `- [${t.stage}] ${t.id} "${t.title}"${t.verdict ? ` verdict=${t.verdict}` : ''}${t.stall ? ` STALLED(${t.stall})` : ''}${t.question ? ` question="${t.question}"` : ''}${t.summary ? ` latest="${t.summary}"` : ''}`,
          );
        }
      }
      if (closedTaskIds.length > 0) {
        lines.push(`ended_tasks: ${closedTaskIds.join(', ')}`);
      }
      if (changedLedger.length > 0) {
        lines.push('changed_ledger:');
        for (const e of changedLedger) {
          lines.push(`- (${e.kind}) ${e.id}: ${e.content}`);
        }
      }
      if (resolvedLedgerIds.length > 0) {
        lines.push(`resolved_ledger: ${resolvedLedgerIds.join(', ')}`);
      }
    }

    lines.push('</butler-state>');

    if (commitBaseline) {
      this.db
        .prepare(
          `INSERT INTO delivery_baselines(conversation_id, space_id, snapshot_hash, snapshot_json, turn_count, updated_at_ms)
           VALUES (?, ?, ?, ?, 1, ?)
           ON CONFLICT(conversation_id) DO UPDATE SET
             snapshot_hash = excluded.snapshot_hash,
             snapshot_json = excluded.snapshot_json,
             turn_count = delivery_baselines.turn_count + 1,
             updated_at_ms = excluded.updated_at_ms`,
        )
        .run(conversationId, space.id, snapHash, snapJson, ts);
    }

    return lines.join('\n');
  }

  // ---------------------------------------------------------------------------
  // Routines
  // ---------------------------------------------------------------------------

  createRoutine({
    spaceId,
    name,
    description = '',
    prompt,
    cronExpr = '',
    timezone = 'UTC',
    runOnceAtMs = null,
    modelTier = 'flash',
  }: {
    spaceId: string;
    name: string;
    description?: string;
    prompt: string;
    cronExpr?: string;
    timezone?: string;
    runOnceAtMs?: number | null;
    modelTier?: string;
  }): Routine {
    const space = this.getSpace(spaceId);
    if (!space) throw new Error(`Space not found: ${spaceId}`);
    if (!name || !prompt) throw new Error('Routine name and prompt are required.');
    const hasCron = Boolean(String(cronExpr || '').trim());
    const hasOnce = runOnceAtMs !== null && runOnceAtMs !== undefined;
    if (!hasCron && !hasOnce) throw new Error('Provide either cronExpr or runOnceAtMs.');
    if (hasCron && hasOnce) throw new Error('Provide either cronExpr or runOnceAtMs, not both.');

    const tz = validateTimezone(timezone);
    const ts = this.now();
    const id = newId('rtn');
    const nextRunAtMs = hasOnce ? Number(runOnceAtMs) : computeNextCronMs(cronExpr, tz, ts);
    if (!nextRunAtMs) {
      throw new Error(`No valid upcoming fire time found for cron "${cronExpr}" in timezone "${tz}".`);
    }

    this.db
      .prepare(
        `INSERT INTO routines(
          id, space_id, name, description, prompt, cron_expr, timezone, run_once_at_ms,
          model_tier, enabled, next_run_at_ms, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      )
      .run(
        id,
        spaceId,
        name.trim(),
        description,
        prompt,
        String(cronExpr || '').trim(),
        tz,
        hasOnce ? Number(runOnceAtMs) : null,
        modelTier,
        nextRunAtMs,
        ts,
        ts,
      );

    return this.#hydrateRoutine(this.db.prepare('SELECT * FROM routines WHERE id = ?').get(id) as Row);
  }

  getRoutine(routineId: string): Routine | null {
    const row = this.db.prepare('SELECT * FROM routines WHERE id = ?').get(routineId) as Row | null;
    return row ? this.#hydrateRoutine(row) : null;
  }

  listRoutines(spaceId: string): Routine[] {
    const rows = (
      spaceId
        ? this.db.prepare('SELECT * FROM routines WHERE space_id = ? ORDER BY created_at_ms DESC').all(spaceId)
        : this.db.prepare('SELECT * FROM routines ORDER BY created_at_ms DESC').all()
    ) as Row[];
    return rows.map((r) => this.#hydrateRoutine(r));
  }

  toggleRoutine(routineId: string, enabled: boolean): Routine {
    const row = this.db.prepare('SELECT * FROM routines WHERE id = ?').get(routineId) as Row | null;
    if (!row) throw new Error(`Routine not found: ${routineId}`);
    const ts = this.now();
    if (enabled && !row.cron_expr && (row.run_once_at_ms === null || Number(row.run_once_at_ms) <= ts)) {
      throw new Error(`Cannot re-enable expired one-shot routine ${routineId}; create a new routine with a future runOnceAtMs.`);
    }
    const nextMs =
      enabled && row.cron_expr
        ? computeNextCronMs(row.cron_expr, row.timezone || 'UTC', ts)
        : enabled
          ? row.run_once_at_ms
          : row.next_run_at_ms;
    this.db
      .prepare('UPDATE routines SET enabled = ?, next_run_at_ms = ?, ended_reason = ?, updated_at_ms = ? WHERE id = ?')
      .run(enabled ? 1 : 0, nextMs, enabled ? '' : 'disabled_by_user', ts, routineId);
    return this.#hydrateRoutine(this.db.prepare('SELECT * FROM routines WHERE id = ?').get(routineId) as Row);
  }

  deleteRoutine(routineId: string): { ok: true; deleted: string } {
    this.db.prepare('DELETE FROM routines WHERE id = ?').run(routineId);
    return { ok: true, deleted: routineId };
  }

  collectDueRoutines(): Routine[] {
    const ts = this.now();
    const fired: Routine[] = [];
    this.store.atomic(() => {
      const due = this.db
        .prepare(
          `SELECT r.* FROM routines r JOIN spaces s ON s.id = r.space_id
           WHERE r.enabled = 1 AND s.paused_at_ms IS NULL AND s.archived_at_ms IS NULL
             AND r.next_run_at_ms IS NOT NULL AND r.next_run_at_ms <= ?`,
        )
        .all(ts) as Row[];

      for (const r of due) {
        if (r.run_once_at_ms !== null) {
          this.db
            .prepare(
              `UPDATE routines SET enabled = 0, ended_reason = 'run_once_fired',
               last_run_at_ms = ?, next_run_at_ms = NULL, updated_at_ms = ? WHERE id = ? AND enabled = 1`,
            )
            .run(ts, ts, r.id);
        } else {
          const nextMs = computeNextCronMs(r.cron_expr, r.timezone || 'UTC', ts);
          this.db
            .prepare('UPDATE routines SET last_run_at_ms = ?, next_run_at_ms = ?, updated_at_ms = ? WHERE id = ? AND enabled = 1')
            .run(ts, nextMs, ts, r.id);
        }
        this.enqueueEffect({
          kind: 'routine_fire',
          dedupeKey: `routine:${r.id}:${r.next_run_at_ms}`,
          spaceId: r.space_id,
          taskId: '',
          priority: 10,
          payload: {
            routineId: r.id,
            spaceId: r.space_id,
            name: r.name,
            prompt: r.prompt,
            modelTier: r.model_tier,
            isOneShot: r.run_once_at_ms !== null,
          },
        });
        fired.push(this.#hydrateRoutine(this.db.prepare('SELECT * FROM routines WHERE id = ?').get(r.id) as Row));
      }
    });
    return fired;
  }

  #hydrateRoutine(r: Row): Routine {
    return {
      id: String(r.id),
      spaceId: String(r.space_id),
      name: String(r.name),
      description: String(r.description),
      prompt: String(r.prompt),
      cronExpr: String(r.cron_expr),
      timezone: String(r.timezone),
      runOnceAtMs: r.run_once_at_ms ?? null,
      modelTier: String(r.model_tier),
      enabled: Boolean(r.enabled),
      endedReason: String(r.ended_reason),
      passedInPauseAtMs: r.passed_in_pause_at_ms ?? null,
      nextRunAtMs: r.next_run_at_ms ?? null,
      lastRunAtMs: r.last_run_at_ms ?? null,
    };
  }

  // ---------------------------------------------------------------------------
  // Seamless Main-Chat Rotation
  // ---------------------------------------------------------------------------

  buildRotationCheckpoint(spaceId: string, customSummary = ''): string {
    const space = this.getSpace(spaceId);
    if (!space) throw new Error(`Space not found: ${spaceId}`);
    const openTasks = this.listTasks(spaceId, { includeEnded: false, limit: 40 });
    const recentEndedRows = this.db
      .prepare("SELECT * FROM tasks WHERE space_id = ? AND stage = 'ended' ORDER BY ended_at_ms DESC LIMIT 8")
      .all(spaceId) as Row[];
    const recentEnded = recentEndedRows.map((r) => this.#hydrateTask(r));
    const ledger = this.listLedger(spaceId, { includeRecentlyClosed: false });
    const mem = this.memory.list(spaceId);

    const sections = [
      `# Butler Main-Chat Rotation Checkpoint — ${space.name}`,
      '',
      '## 1. Goal',
      space.description || `Coordinate engineering work for Space "${space.name}" (${space.id}).`,
      '',
      '## 2. Constraints & Preferences',
      space.instructions || '(No custom space instructions recorded)',
      ...ledger.filter((e) => e.kind === 'constraint' || e.kind === 'correction').map((e) => `- [${e.kind}] ${e.content}`),
      '',
      '## 3. Completed Work',
      ...(recentEnded.length
        ? recentEnded.map(
            (t) =>
              `- ${t.id} "${t.title}" (${t.outcome}${t.landedSha ? ` landed=${t.landedSha.slice(0, 8)}` : ''})${t.latestReport?.headline ? `: ${t.latestReport.headline}` : ''}`,
          )
        : ['- (None recently completed)']),
      '',
      '## 4. Current State',
      ...(openTasks.length
        ? openTasks.map(
            (t) =>
              `- [${t.stage}] ${t.id} "${t.title}" branch=${t.branchName || 'none'} base=${t.baseSha?.slice(0, 8) || 'none'} conv=${t.latestRun?.conversationId || 'pending'}`,
          )
        : ['- No active tasks']),
      '',
      '## 5. Blockers & Context Gaps',
      ...(openTasks.filter((t) => t.stage === 'blocked_failed' || t.latestRun?.stallReason).length
        ? openTasks
            .filter((t) => t.stage === 'blocked_failed' || t.latestRun?.stallReason)
            .map((t) => `- ${t.id} "${t.title}": ${t.latestRun?.stallReason || t.latestReport?.summary || 'blocked'}`)
        : []),
      ...ledger.filter((e) => e.kind === 'context_gap').map((e) => `- [context_gap] ${e.content}`),
      '',
      '## 6. Key Decisions',
      customSummary ||
        (space.mainConversationId
          ? `- Previous Main Chat: conversation://${space.mainConversationId}\n- See Space Memory files and active Working-State Ledger entries.`
          : '- See Space Memory files and active Working-State Ledger entries.'),
      '',
      '## 7. Pending User Asks',
      ...(openTasks.filter((t) => t.stage === 'needs_approval' || t.stage === 'needs_answer').length
        ? openTasks
            .filter((t) => t.stage === 'needs_approval' || t.stage === 'needs_answer')
            .map((t) => `- ${t.id} "${t.title}": ${t.humanQuestion?.question || t.stage}`)
        : []),
      ...ledger.filter((e) => e.kind === 'open_question').map((e) => `- [open_question] ${e.content}`),
      '',
      '## 8. Critical Context & Relevant Files',
      ...space.folders.map((f) => `- Folder: ${f.path} (verified=${f.verified})`),
      `- Memory files (${mem.files.length}): ${mem.files.map((f) => f.file).join(', ') || 'none'}`,
    ];

    return sections.join('\n');
  }

  recordMainChatRotation(
    spaceId: string,
    {
      oldConversationId,
      newConversationId,
      checkpointMarkdown,
      tokenEstimate = 0,
    }: { oldConversationId: string; newConversationId: string; checkpointMarkdown: string; tokenEstimate?: number },
  ) {
    if (newConversationId) {
      this.#assertMainConversationAvailable(newConversationId, spaceId);
    }
    const ts = this.now();
    const id = newId('rot');
    this.store.atomic(() => {
      this.db
        .prepare(
          `INSERT INTO rotation_checkpoints(id, space_id, old_conversation_id, new_conversation_id, checkpoint_markdown, token_estimate, created_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, spaceId, oldConversationId || '', newConversationId || '', checkpointMarkdown, tokenEstimate, ts);
      if (newConversationId) {
        this.db
          .prepare('UPDATE spaces SET main_conversation_id = ?, updated_at_ms = ? WHERE id = ?')
          .run(newConversationId, ts, spaceId);
        this.db.prepare('DELETE FROM delivery_baselines WHERE conversation_id = ?').run(newConversationId);
      }
    });
    return { id, spaceId, oldConversationId, newConversationId };
  }

  // ---------------------------------------------------------------------------
  // Effects Transactional Outbox
  // ---------------------------------------------------------------------------

  enqueueEffect({
    kind,
    dedupeKey,
    spaceId = '',
    taskId = '',
    payload = {},
    priority = 0,
    delayMs = 0,
    maxAttempts = 6,
  }: {
    kind: EffectKind;
    dedupeKey: string;
    spaceId?: string;
    taskId?: string;
    payload?: Record<string, unknown>;
    priority?: number;
    delayMs?: number;
    maxAttempts?: number;
  }): void {
    const ts = this.now();
    const nextRunAtMs = ts + Math.max(0, Number(delayMs) || 0);
    this.db
      .prepare(
        `INSERT INTO effects(kind, dedupe_key, space_id, task_id, payload_json, priority, status, attempts, max_attempts, next_run_at_ms, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?)
         ON CONFLICT(kind, dedupe_key) DO UPDATE SET
           payload_json = excluded.payload_json,
           priority = MAX(effects.priority, excluded.priority),
           next_run_at_ms = excluded.next_run_at_ms,
           updated_at_ms = excluded.updated_at_ms
         WHERE effects.status = 'pending'`,
      )
      .run(kind, dedupeKey, spaceId, taskId, JSON.stringify(payload), Number(priority) || 0, maxAttempts, nextRunAtMs, ts, ts);
  }

  claimDueEffects(leaseOwner: string, { limit = 8, leaseMs = 60000 }: { limit?: number; leaseMs?: number } = {}): EffectRecord[] {
    const ts = this.now();
    return this.store.atomic(() => {
      this.db
        .prepare(
          `UPDATE effects SET status = 'pending', lease_owner = '', lease_expires_at_ms = 0, updated_at_ms = ?
           WHERE status = 'running' AND lease_expires_at_ms <= ?`,
        )
        .run(ts, ts);

      const rows = this.db
        .prepare(
          `SELECT * FROM effects
           WHERE status = 'pending' AND next_run_at_ms <= ?
           ORDER BY priority DESC, next_run_at_ms ASC, id ASC LIMIT ?`,
        )
        .all(ts, limit) as Row[];

      const claimed: EffectRecord[] = [];
      for (const r of rows) {
        this.db
          .prepare(
            `UPDATE effects SET status = 'running', lease_owner = ?, lease_expires_at_ms = ?, updated_at_ms = ?
             WHERE id = ?`,
          )
          .run(leaseOwner, ts + leaseMs, ts, r.id);
        claimed.push({
          id: Number(r.id),
          kind: r.kind as EffectKind,
          dedupeKey: String(r.dedupe_key),
          spaceId: String(r.space_id),
          taskId: String(r.task_id),
          priority: Number(r.priority) || 0,
          payload: parseJsonSafe<Record<string, unknown>>(r.payload_json, {}),
          attempts: Number(r.attempts),
          maxAttempts: Number(r.max_attempts),
        });
      }
      return claimed;
    });
  }

  completeEffect(effectId: number, leaseOwner = ''): void {
    const ts = this.now();
    const row = this.db.prepare('SELECT kind FROM effects WHERE id = ?').get(effectId) as Row | null;
    this.store.atomic(() => {
      if (leaseOwner) {
        this.db
          .prepare("UPDATE effects SET status = 'done', lease_owner = '', lease_expires_at_ms = 0, updated_at_ms = ? WHERE id = ? AND lease_owner = ?")
          .run(ts, effectId, leaseOwner);
      } else {
        this.db
          .prepare("UPDATE effects SET status = 'done', lease_owner = '', lease_expires_at_ms = 0, updated_at_ms = ? WHERE id = ?")
          .run(ts, effectId);
      }
      if (row) this.setHealth(`effect:${row.kind}`, 'ok', '', 0);
    });
  }

  deferEffect(effectId: number, delayMs = 2000, leaseOwner = ''): void {
    const ts = this.now();
    if (leaseOwner) {
      this.db
        .prepare(
          `UPDATE effects SET status = 'pending', lease_owner = '', lease_expires_at_ms = 0,
           next_run_at_ms = ?, updated_at_ms = ? WHERE id = ? AND lease_owner = ?`,
        )
        .run(ts + Math.max(500, delayMs), ts, effectId, leaseOwner);
    } else {
      this.db
        .prepare(
          `UPDATE effects SET status = 'pending', lease_owner = '', lease_expires_at_ms = 0,
           next_run_at_ms = ?, updated_at_ms = ? WHERE id = ?`,
        )
        .run(ts + Math.max(500, delayMs), ts, effectId);
    }
  }

  failEffect(effectId: number, errorMessage: string, leaseOwner = ''): void {
    const ts = this.now();
    const row = this.db.prepare('SELECT * FROM effects WHERE id = ?').get(effectId) as Row | null;
    if (!row || (leaseOwner && row.lease_owner !== leaseOwner)) return;
    const attempts = Number(row.attempts) + 1;
    const isDead = attempts >= Number(row.max_attempts);
    const backoffMs = Math.min(2000 * 2 ** (attempts - 1), 60000);
    const cleanErr = String(errorMessage || '').slice(0, 500);

    this.store.atomic(() => {
      this.db
        .prepare(
          `UPDATE effects SET status = ?, attempts = ?, lease_owner = '', lease_expires_at_ms = 0,
           next_run_at_ms = ?, last_error = ?, updated_at_ms = ? WHERE id = ?`,
        )
        .run(isDead ? 'dead' : 'pending', attempts, ts + backoffMs, cleanErr, ts, effectId);

      if (attempts >= 3) {
        this.setHealth(`effect:${row.kind}`, isDead ? 'error' : 'warn', `${row.kind} failed ${attempts} consecutive times: ${cleanErr.slice(0, 180)}`, attempts);
      }

      if (isDead && row.task_id && row.kind !== 'relay_to_butler') {
        this.db
          .prepare(
            `UPDATE tasks SET stage = 'blocked_failed', updated_at_ms = ?, revision = revision + 1
             WHERE id = ? AND stage != 'ended'`,
          )
          .run(ts, row.task_id);
        this.#appendTaskEvent(
          row.task_id,
          row.space_id,
          `effect_dead:${row.kind}`,
          null,
          { error: cleanErr, attempts },
          ts,
        );
      }
    });
  }

  recoverStartup(): { releasedEffects: number } {
    const ts = this.now();
    let releasedEffects = 0;
    this.store.atomic(() => {
      const info = this.db
        .prepare(
          `UPDATE effects SET status = 'pending', lease_owner = '', lease_expires_at_ms = 0, updated_at_ms = ?
           WHERE status = 'running' AND lease_expires_at_ms <= ?`,
        )
        .run(ts, ts);
      releasedEffects = Number(info.changes || 0);
      this.setHealth('watchdog', 'ok', 'Watchdog healthy', 0);
    });
    return { releasedEffects };
  }

  setHealth(key: string, status: HealthStatus, message = '', consecutiveFailures = 0): void {
    const ts = this.now();
    this.db
      .prepare(
        `INSERT INTO health_entries(key, status, message, consecutive_failures, updated_at_ms)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           status = excluded.status,
           message = excluded.message,
           consecutive_failures = excluded.consecutive_failures,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(key, status, message, consecutiveFailures, ts);
  }

  listHealth(): HealthEntry[] {
    const rows = this.db.prepare('SELECT * FROM health_entries ORDER BY key ASC').all() as Row[];
    return rows.map((h) => ({
      key: String(h.key),
      status: h.status as HealthStatus,
      message: String(h.message),
      consecutiveFailures: Number(h.consecutive_failures),
      updatedAtMs: Number(h.updated_at_ms),
    }));
  }

  // ---------------------------------------------------------------------------
  // Hook Turn State helpers
  // ---------------------------------------------------------------------------

  getHookTurnState(conversationId: string): HookTurnState {
    const row = this.db.prepare('SELECT * FROM hook_turn_state WHERE conversation_id = ?').get(conversationId) as Row | null;
    if (!row) {
      return {
        conversationId,
        role: 'unknown',
        turnKey: '',
        countedToolRounds: 0,
        firstLookupIntercepted: false,
        ring: [],
        lastNudgeAtMs: 0,
        pendingNudge: '',
        contractInjected: false,
        contractRunId: '',
        lastToolInvocationNum: -1,
        lastCheckpointStep: -1,
      };
    }
    return {
      conversationId: String(row.conversation_id),
      role: String(row.role),
      turnKey: String(row.turn_key),
      countedToolRounds: Number(row.counted_tool_rounds),
      firstLookupIntercepted: Boolean(row.first_lookup_intercepted),
      ring: parseJsonSafe(row.ring_json, []),
      lastNudgeAtMs: Number(row.last_nudge_at_ms),
      pendingNudge: String(row.pending_nudge || ''),
      contractInjected: Boolean(row.contract_injected),
      contractRunId: String(row.contract_run_id || ''),
      lastToolInvocationNum: Number(row.last_tool_invocation_num ?? -1),
      lastCheckpointStep: Number(row.last_checkpoint_step ?? -1),
    };
  }

  saveHookTurnState(state: HookTurnState): void {
    const ts = this.now();
    this.db
      .prepare(
        `INSERT INTO hook_turn_state(
          conversation_id, role, turn_key, counted_tool_rounds,
          first_lookup_intercepted, ring_json, last_nudge_at_ms,
          pending_nudge, contract_injected, contract_run_id,
          last_tool_invocation_num, last_checkpoint_step, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(conversation_id) DO UPDATE SET
          role = excluded.role,
          turn_key = excluded.turn_key,
          counted_tool_rounds = excluded.counted_tool_rounds,
          first_lookup_intercepted = excluded.first_lookup_intercepted,
          ring_json = excluded.ring_json,
          last_nudge_at_ms = excluded.last_nudge_at_ms,
          pending_nudge = excluded.pending_nudge,
          contract_injected = excluded.contract_injected,
          contract_run_id = excluded.contract_run_id,
          last_tool_invocation_num = excluded.last_tool_invocation_num,
          last_checkpoint_step = excluded.last_checkpoint_step,
          updated_at_ms = excluded.updated_at_ms`,
      )
      .run(
        state.conversationId,
        state.role || 'unknown',
        state.turnKey || '',
        Number(state.countedToolRounds) || 0,
        state.firstLookupIntercepted ? 1 : 0,
        JSON.stringify(state.ring || []),
        Number(state.lastNudgeAtMs) || 0,
        String(state.pendingNudge || ''),
        state.contractInjected ? 1 : 0,
        String(state.contractRunId || ''),
        Number(state.lastToolInvocationNum ?? -1),
        Number(state.lastCheckpointStep ?? -1),
        ts,
      );
  }

  // ---------------------------------------------------------------------------
  // Attention-First Overview
  // ---------------------------------------------------------------------------

  getOverview({ spaceId = '', compact = false }: { spaceId?: string; compact?: boolean } = {}) {
    const spaces = this.listSpaces({ includeArchived: false });
    const filteredSpaces = spaceId ? spaces.filter((s) => s.id === spaceId) : spaces;
    const allOpenTasks = spaceId
      ? this.listTasks(spaceId, { includeEnded: false, limit: 80 })
      : this.listTasks('', { includeEnded: false, limit: 120 });

    const needsMe = allOpenTasks.filter(taskNeedsHumanAttention);
    const activeThreads = allOpenTasks.filter((t) => !taskNeedsHumanAttention(t));

    const lease = this.getWatchdogLease();
    const health = this.listHealth();
    const deadEffectsRow = this.db.prepare("SELECT COUNT(*) AS c FROM effects WHERE status = 'dead'").get() as Row | null;
    const deadEffectsCount = Number(deadEffectsRow?.c || 0);
    const problems: HealthEntry[] = health.filter((h) => h.status !== 'ok');
    if (lease && !lease.alive) {
      problems.push({
        key: 'watchdog_lease',
        status: 'error',
        message: `Watchdog heartbeat stale for ${Math.round(lease.ageMs / 1000)}s`,
        consecutiveFailures: 1,
        updatedAtMs: lease.heartbeatAtMs,
      });
    }
    if (deadEffectsCount > 0) {
      problems.push({
        key: 'dead_effects',
        status: 'error',
        message: `${deadEffectsCount} background effect(s) exhausted retries; check blocked tasks`,
        consecutiveFailures: deadEffectsCount,
        updatedAtMs: this.now(),
      });
    }

    const spaceDetails = filteredSpaces.map((s) => {
      const openForSpace = this.listTasks(s.id, { includeEnded: false, limit: 50 });
      const recentEndedRows = this.db
        .prepare("SELECT * FROM tasks WHERE space_id = ? AND stage = 'ended' ORDER BY ended_at_ms DESC LIMIT 20")
        .all(s.id) as Row[];
      const recentEnded = recentEndedRows.map((r) => this.#hydrateTask(r));
      const memList = this.memory.list(s.id);
      return {
        ...s,
        slots: this.getSlotStats(s.id),
        counts: {
          needsMe: openForSpace.filter(taskNeedsHumanAttention).length,
          active: openForSpace.filter((t) => !taskNeedsHumanAttention(t)).length,
          ended: recentEnded.length,
        },
        tasks: compact
          ? openForSpace.map((t) => ({
              id: t.id,
              title: t.title,
              stage: t.stage,
              verdictStatus: t.verdictStatus,
              branchName: t.branchName,
              headline: t.latestReport?.headline || '',
              question: t.humanQuestion?.question || '',
              stallReason: t.latestRun?.stallReason || '',
            }))
          : [...openForSpace, ...recentEnded],
        ledger: this.listLedger(s.id, { includeRecentlyClosed: !compact }),
        memory: { files: memList.files, indexHash: memList.indexHash },
        routines: this.listRoutines(s.id),
      };
    });

    const pendingEffects = this.db
      .prepare("SELECT kind, COUNT(*) AS c FROM effects WHERE status IN ('pending', 'running') GROUP BY kind")
      .all() as Array<{ kind: string; c: number }>;

    return {
      generatedAt: new Date(this.now()).toISOString(),
      watchdogLease: lease,
      watchdogAlive: Boolean(lease?.alive),
      counts: {
        spaces: spaces.length,
        needsMe: needsMe.length,
        activeThreads: activeThreads.length,
        problems: problems.length,
      },
      needsMe: compact
        ? needsMe.map((t) => ({
            id: t.id,
            spaceId: t.spaceId,
            title: t.title,
            stage: t.stage,
            headline: t.latestReport?.headline || '',
            question: t.humanQuestion?.question || '',
            stallReason: t.latestRun?.stallReason || '',
          }))
        : needsMe,
      activeThreads: compact
        ? activeThreads.map((t) => ({
            id: t.id,
            spaceId: t.spaceId,
            title: t.title,
            stage: t.stage,
            verdictStatus: t.verdictStatus,
            branchName: t.branchName,
          }))
        : activeThreads,
      problems,
      health,
      pendingEffects,
      spaces: spaceDetails,
    };
  }
}
