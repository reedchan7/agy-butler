import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ensureDataLayout } from './paths.ts';
import type { DataLayout } from './types.ts';

const SCHEMA_VERSION = 5;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS spaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  instructions TEXT NOT NULL DEFAULT '',
  project_id TEXT NOT NULL DEFAULT '',
  main_conversation_id TEXT NOT NULL DEFAULT '',
  policy_mode TEXT NOT NULL DEFAULT 'manual' CHECK (policy_mode IN ('manual', 'observe', 'auto')),
  model_preset TEXT NOT NULL DEFAULT 'balanced' CHECK (model_preset IN ('fast', 'balanced', 'ultimate')),
  coordinator_model TEXT NOT NULL DEFAULT '',
  worker_model TEXT NOT NULL DEFAULT '',
  max_workers INTEGER NOT NULL DEFAULT 6 CHECK (max_workers >= 1 AND max_workers <= 20),
  muted_kinds_json TEXT NOT NULL DEFAULT '["thread_replies","member_messages"]',
  verdict_gate_enabled INTEGER NOT NULL DEFAULT 0,
  default_base_ref TEXT NOT NULL DEFAULT '',
  worktree_setup_cmd TEXT NOT NULL DEFAULT '',
  worktree_copy_files_json TEXT NOT NULL DEFAULT '[]',
  paused_at_ms INTEGER,
  archived_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS space_folders (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  folder_path TEXT NOT NULL,
  mac TEXT NOT NULL,
  is_primary INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL,
  UNIQUE(space_id, folder_path)
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT '',
  track TEXT NOT NULL DEFAULT 'thread' CHECK (track IN ('subagent', 'thread')),
  model_tier TEXT NOT NULL DEFAULT 'flash' CHECK (model_tier IN ('flash_lite', 'flash', 'pro')),
  model_id TEXT NOT NULL DEFAULT '',
  priority INTEGER NOT NULL DEFAULT 0,
  stage TEXT NOT NULL DEFAULT 'queued' CHECK (stage IN (
    'needs_approval',
    'needs_answer',
    'awaiting_review',
    'blocked_failed',
    'queued',
    'working',
    'idle',
    'ended'
  )),
  outcome TEXT CHECK (outcome IS NULL OR outcome IN ('completed', 'cancelled', 'taken_over', 'dropped', 'failed')),
  done_when_json TEXT NOT NULL DEFAULT '[]',
  done_checks_result_json TEXT,
  review_tier TEXT NOT NULL DEFAULT 'standard' CHECK (review_tier IN ('light', 'standard', 'heavy')),
  require_verdict INTEGER NOT NULL DEFAULT 0,
  verdict_status TEXT CHECK (verdict_status IS NULL OR verdict_status IN ('pending', 'passed', 'rejected')),
  verdict_json TEXT,
  verdict_claimed_at_ms INTEGER,
  verdict_head_sha TEXT NOT NULL DEFAULT '',
  human_question_json TEXT,
  latest_report_json TEXT,
  isolation_mode TEXT NOT NULL DEFAULT 'worktree' CHECK (isolation_mode IN ('worktree', 'shared_serial', 'read_only')),
  worktree_path TEXT NOT NULL DEFAULT '',
  branch_name TEXT NOT NULL DEFAULT '',
  base_ref TEXT NOT NULL DEFAULT '',
  base_sha TEXT NOT NULL DEFAULT '',
  head_sha TEXT NOT NULL DEFAULT '',
  landed_sha TEXT NOT NULL DEFAULT '',
  target_ref TEXT NOT NULL DEFAULT '',
  write_scopes_json TEXT NOT NULL DEFAULT '[]',
  depends_on_json TEXT NOT NULL DEFAULT '[]',
  touched_files_json TEXT NOT NULL DEFAULT '[]',
  pr_ref TEXT NOT NULL DEFAULT '',
  request_id TEXT,
  successor_task_id TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  last_read_at_ms INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  ended_at_ms INTEGER,
  UNIQUE(space_id, request_id)
);

CREATE INDEX IF NOT EXISTS idx_tasks_space_stage ON tasks(space_id, stage, updated_at_ms DESC);

CREATE TABLE IF NOT EXISTS task_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  dedupe_key TEXT UNIQUE,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_task_events_task ON task_events(task_id, id DESC);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  track TEXT NOT NULL CHECK (track IN ('subagent', 'thread')),
  role TEXT NOT NULL DEFAULT 'worker' CHECK (role IN ('worker', 'explorer', 'verifier')),
  conversation_id TEXT NOT NULL DEFAULT '',
  model_tier TEXT NOT NULL DEFAULT 'flash',
  worktree_path TEXT NOT NULL DEFAULT '',
  branch_name TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN (
    'pending',
    'running',
    'waiting_approval',
    'waiting_answer',
    'ended'
  )),
  holds_slot INTEGER NOT NULL DEFAULT 0,
  uses_human_slot INTEGER NOT NULL DEFAULT 0,
  done_check_retries INTEGER NOT NULL DEFAULT 0,
  kickoff_sent_at_ms INTEGER,
  generation INTEGER NOT NULL DEFAULT 1,
  stall_count INTEGER NOT NULL DEFAULT 0,
  last_activity_at_ms INTEGER NOT NULL,
  stall_reason TEXT NOT NULL DEFAULT '',
  error_text TEXT NOT NULL DEFAULT '',
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  ended_at_ms INTEGER
);

CREATE INDEX IF NOT EXISTS idx_runs_conv ON runs(conversation_id);
CREATE INDEX IF NOT EXISTS idx_runs_task ON runs(task_id, created_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_runs_active ON runs(status, holds_slot);

CREATE TABLE IF NOT EXISTS working_state_entries (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('correction', 'constraint', 'open_question', 'context_gap')),
  content TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'done')),
  supersedes_id TEXT,
  source TEXT NOT NULL DEFAULT 'user',
  operation_id TEXT UNIQUE,
  expires_at_ms INTEGER,
  closed_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ledger_space_status ON working_state_entries(space_id, status, updated_at_ms DESC);

CREATE TABLE IF NOT EXISTS delivery_baselines (
  conversation_id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  snapshot_hash TEXT NOT NULL DEFAULT '',
  snapshot_json TEXT NOT NULL DEFAULT '{}',
  owed_sections_json TEXT NOT NULL DEFAULT '[]',
  turn_count INTEGER NOT NULL DEFAULT 0,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS hook_turn_state (
  conversation_id TEXT PRIMARY KEY,
  role TEXT NOT NULL DEFAULT 'unknown',
  turn_key TEXT NOT NULL DEFAULT '',
  counted_tool_rounds INTEGER NOT NULL DEFAULT 0,
  first_lookup_intercepted INTEGER NOT NULL DEFAULT 0,
  ring_json TEXT NOT NULL DEFAULT '[]',
  last_nudge_at_ms INTEGER NOT NULL DEFAULT 0,
  pending_nudge TEXT NOT NULL DEFAULT '',
  contract_injected INTEGER NOT NULL DEFAULT 0,
  contract_run_id TEXT NOT NULL DEFAULT '',
  last_tool_invocation_num INTEGER NOT NULL DEFAULT -1,
  last_checkpoint_step INTEGER NOT NULL DEFAULT -1,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS routines (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  prompt TEXT NOT NULL,
  cron_expr TEXT NOT NULL DEFAULT '',
  timezone TEXT NOT NULL DEFAULT 'UTC',
  run_once_at_ms INTEGER,
  model_tier TEXT NOT NULL DEFAULT 'flash',
  enabled INTEGER NOT NULL DEFAULT 1,
  ended_reason TEXT NOT NULL DEFAULT '',
  passed_in_pause_at_ms INTEGER,
  next_run_at_ms INTEGER,
  last_run_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_routines_due ON routines(enabled, next_run_at_ms);

CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  file_path TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  size_bytes INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT NOT NULL DEFAULT '',
  created_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_artifacts_space ON artifacts(space_id, created_at_ms DESC);

CREATE TABLE IF NOT EXISTS effects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN (
    'launch_worker',
    'deliver_input',
    'stop_worker',
    'relay_to_butler',
    'run_verifier',
    'routine_fire',
    'memory_consolidate'
  )),
  dedupe_key TEXT NOT NULL,
  space_id TEXT NOT NULL DEFAULT '',
  task_id TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL DEFAULT '{}',
  priority INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'done', 'dead')),
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 6,
  next_run_at_ms INTEGER NOT NULL,
  lease_owner TEXT NOT NULL DEFAULT '',
  lease_expires_at_ms INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NOT NULL DEFAULT '',
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  UNIQUE(kind, dedupe_key)
);

CREATE INDEX IF NOT EXISTS idx_effects_due ON effects(status, next_run_at_ms, priority DESC, id ASC);

CREATE TABLE IF NOT EXISTS health_entries (
  key TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('ok', 'warn', 'error')),
  message TEXT NOT NULL DEFAULT '',
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rotation_checkpoints (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  old_conversation_id TEXT NOT NULL,
  new_conversation_id TEXT NOT NULL DEFAULT '',
  checkpoint_markdown TEXT NOT NULL,
  token_estimate INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS watchdog_lease (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  owner_id TEXT NOT NULL,
  pid INTEGER NOT NULL,
  heartbeat_at_ms INTEGER NOT NULL,
  lease_expires_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS memory_candidates (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'worker',
  content TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'consolidated', 'skipped', 'conflict')),
  created_at_ms INTEGER NOT NULL,
  processed_at_ms INTEGER
);

CREATE INDEX IF NOT EXISTS idx_mem_cand_space ON memory_candidates(space_id, status, created_at_ms ASC);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  space_id UNINDEXED,
  file UNINDEXED,
  title,
  body,
  tokenize='unicode61'
);

CREATE TABLE IF NOT EXISTS revoked_conversations (
  conversation_id TEXT PRIMARY KEY,
  reason TEXT NOT NULL DEFAULT '',
  revoked_at_ms INTEGER NOT NULL
);
`;

export class ButlerStore {
  readonly readOnly: boolean;
  readonly layout: DataLayout;
  readonly dbPath: string;
  #db: Database;
  #inTx = false;

  constructor(dataDir: string, { readOnly = false }: { readOnly?: boolean } = {}) {
    this.readOnly = Boolean(readOnly);
    this.layout = readOnly
      ? {
          root: dataDir,
          dbPath: join(dataDir, 'butler.sqlite'),
          trustKeyPath: join(dataDir, 'space-trust.key'),
          watchdogLockPath: join(dataDir, 'watchdog.lock'),
          spacesDir: join(dataDir, 'spaces'),
          backupsDir: join(dataDir, 'backups'),
          quarantineDir: join(dataDir, 'quarantine'),
          logsDir: join(dataDir, 'logs'),
        }
      : ensureDataLayout(dataDir);
    this.dbPath = this.layout.dbPath;
    this.#db = readOnly ? new Database(this.dbPath, { readonly: true }) : new Database(this.dbPath, { create: true });

    this.#db.exec('PRAGMA busy_timeout = 5000;');
    this.#db.exec('PRAGMA foreign_keys = ON;');
    if (readOnly) return;

    this.#db.exec('PRAGMA temp_store = MEMORY;');

    let currentVersion = 0;
    try {
      const row = this.#db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get() as { value?: string } | null;
      currentVersion = Number(row?.value || 0);
    } catch {
      currentVersion = 0;
    }

    if (currentVersion !== SCHEMA_VERSION) {
      this.#db.exec('PRAGMA journal_mode = WAL;');
      this.#db.exec('PRAGMA synchronous = NORMAL;');
      this.#db.exec('PRAGMA journal_size_limit = 4194304;');
      this.#db.exec('PRAGMA wal_autocheckpoint = 200;');
      this.#db.exec(SCHEMA_SQL);
      this.#migrateSchema();
      this.#db
        .prepare('INSERT OR REPLACE INTO schema_meta(key, value) VALUES (?, ?)')
        .run('schema_version', String(SCHEMA_VERSION));
    } else {
      this.#db.exec('PRAGMA synchronous = NORMAL;');
      this.#db.exec('PRAGMA journal_size_limit = 4194304;');
      this.#db.exec('PRAGMA wal_autocheckpoint = 200;');
    }
  }

  #addColumnIfMissing(table: string, col: string, ddl: string): void {
    const rows = this.#db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    const cols = new Set(rows.map((c) => c.name));
    if (!cols.has(col)) {
      this.#db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl};`);
    }
  }

  #migrateSchema(): void {
    this.#addColumnIfMissing('spaces', 'coordinator_model', "coordinator_model TEXT NOT NULL DEFAULT ''");
    this.#addColumnIfMissing('spaces', 'worker_model', "worker_model TEXT NOT NULL DEFAULT ''");
    this.#addColumnIfMissing('spaces', 'default_base_ref', "default_base_ref TEXT NOT NULL DEFAULT ''");
    this.#addColumnIfMissing('spaces', 'worktree_setup_cmd', "worktree_setup_cmd TEXT NOT NULL DEFAULT ''");
    this.#addColumnIfMissing('spaces', 'worktree_copy_files_json', "worktree_copy_files_json TEXT NOT NULL DEFAULT '[]'");

    this.#addColumnIfMissing('tasks', 'model_id', "model_id TEXT NOT NULL DEFAULT ''");
    this.#addColumnIfMissing('tasks', 'verdict_head_sha', "verdict_head_sha TEXT NOT NULL DEFAULT ''");
    this.#addColumnIfMissing('tasks', 'isolation_mode', "isolation_mode TEXT NOT NULL DEFAULT 'worktree'");
    this.#addColumnIfMissing('tasks', 'base_ref', "base_ref TEXT NOT NULL DEFAULT ''");
    this.#addColumnIfMissing('tasks', 'base_sha', "base_sha TEXT NOT NULL DEFAULT ''");
    this.#addColumnIfMissing('tasks', 'head_sha', "head_sha TEXT NOT NULL DEFAULT ''");
    this.#addColumnIfMissing('tasks', 'landed_sha', "landed_sha TEXT NOT NULL DEFAULT ''");
    this.#addColumnIfMissing('tasks', 'target_ref', "target_ref TEXT NOT NULL DEFAULT ''");
    this.#addColumnIfMissing('tasks', 'write_scopes_json', "write_scopes_json TEXT NOT NULL DEFAULT '[]'");
    this.#addColumnIfMissing('tasks', 'depends_on_json', "depends_on_json TEXT NOT NULL DEFAULT '[]'");
    this.#addColumnIfMissing('tasks', 'touched_files_json', "touched_files_json TEXT NOT NULL DEFAULT '[]'");

    this.#addColumnIfMissing('runs', 'kickoff_sent_at_ms', 'kickoff_sent_at_ms INTEGER');
    this.#addColumnIfMissing('runs', 'generation', 'generation INTEGER NOT NULL DEFAULT 1');
    this.#addColumnIfMissing('runs', 'stall_count', 'stall_count INTEGER NOT NULL DEFAULT 0');

    this.#addColumnIfMissing('hook_turn_state', 'pending_nudge', "pending_nudge TEXT NOT NULL DEFAULT ''");
    this.#addColumnIfMissing('hook_turn_state', 'contract_injected', 'contract_injected INTEGER NOT NULL DEFAULT 0');
    this.#addColumnIfMissing('hook_turn_state', 'contract_run_id', "contract_run_id TEXT NOT NULL DEFAULT ''");
    this.#addColumnIfMissing('hook_turn_state', 'last_tool_invocation_num', 'last_tool_invocation_num INTEGER NOT NULL DEFAULT -1');
    this.#addColumnIfMissing('hook_turn_state', 'last_checkpoint_step', 'last_checkpoint_step INTEGER NOT NULL DEFAULT -1');

    const effSqlRow = this.#db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'effects'")
      .get() as { sql?: string } | null;
    const effSql = String(effSqlRow?.sql || '');
    if (effSql && (!effSql.includes('stop_worker') || !effSql.includes('priority'))) {
      this.#db.exec(`
        CREATE TABLE effects_v3 (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          kind TEXT NOT NULL CHECK (kind IN (
            'launch_worker', 'deliver_input', 'stop_worker',
            'relay_to_butler', 'run_verifier', 'routine_fire', 'memory_consolidate'
          )),
          dedupe_key TEXT NOT NULL,
          space_id TEXT NOT NULL DEFAULT '',
          task_id TEXT NOT NULL DEFAULT '',
          payload_json TEXT NOT NULL DEFAULT '{}',
          priority INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'done', 'dead')),
          attempts INTEGER NOT NULL DEFAULT 0,
          max_attempts INTEGER NOT NULL DEFAULT 6,
          next_run_at_ms INTEGER NOT NULL,
          lease_owner TEXT NOT NULL DEFAULT '',
          lease_expires_at_ms INTEGER NOT NULL DEFAULT 0,
          last_error TEXT NOT NULL DEFAULT '',
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          UNIQUE(kind, dedupe_key)
        );
        INSERT INTO effects_v3(
          id, kind, dedupe_key, space_id, task_id, payload_json, priority, status, attempts, max_attempts,
          next_run_at_ms, lease_owner, lease_expires_at_ms, last_error, created_at_ms, updated_at_ms
        )
        SELECT id, kind, dedupe_key, space_id, task_id, payload_json, 0, status, attempts, max_attempts,
          next_run_at_ms, lease_owner, lease_expires_at_ms, last_error, created_at_ms, updated_at_ms
        FROM effects;
        DROP TABLE effects;
        ALTER TABLE effects_v3 RENAME TO effects;
        CREATE INDEX IF NOT EXISTS idx_effects_due ON effects(status, next_run_at_ms, priority DESC, id ASC);
      `);
    }
  }

  get db(): Database {
    return this.#db;
  }

  close(): void {
    this.#db.close();
  }

  checkpointWal(mode: 'PASSIVE' | 'TRUNCATE' = 'PASSIVE'): void {
    if (this.readOnly) return;
    try {
      this.#db.exec(`PRAGMA wal_checkpoint(${mode});`);
    } catch {
      // non-fatal if another reader holds a lock
    }
  }

  atomic<T>(work: () => T): T {
    if (this.#inTx) {
      return work();
    }
    let began = false;
    try {
      this.#db.exec('BEGIN IMMEDIATE;');
      began = true;
      this.#inTx = true;
      const result = work();
      this.#db.exec('COMMIT;');
      began = false;
      return result;
    } catch (err) {
      if (began) {
        try {
          this.#db.exec('ROLLBACK;');
        } catch {
          // already rolled back
        }
      }
      throw err;
    } finally {
      this.#inTx = false;
    }
  }

  createBackup(label = 'manual'): { path: string; bytes: number } {
    const safeLabel = String(label).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'snap';
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const target = join(this.layout.backupsDir, `butler-${stamp}-${safeLabel}.sqlite`);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    const escaped = target.replace(/'/g, "''");
    this.#db.exec(`VACUUM INTO '${escaped}';`);
    const bytes = existsSync(target) ? statSync(target).size : 0;
    return { path: target, bytes };
  }
}

export function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}
