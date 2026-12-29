import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DataLayout } from './types.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = resolve(__dirname, '..');
export const PLUGIN_NAME = 'agy-butler';

export interface ResolvePathOptions {
  env?: Record<string, string | undefined>;
  transcriptPath?: string;
}

/**
 * Resolve the single authoritative persistent data directory shared by:
 * - MCP server (`PLUGIN_DATA` or `BUTLER_DATA_DIR`)
 * - Sidecar daemon (`BUTLER_DATA_DIR` or derived `<appData>/plugin_data/agy-butler`)
 * - Lifecycle hooks (`BUTLER_DATA_DIR` or derived from `transcriptPath` / default `~/.gemini/antigravity`)
 */
export function resolveDataDir({ env = process.env, transcriptPath = '' }: ResolvePathOptions = {}): string {
  if (env.BUTLER_DATA_DIR && env.BUTLER_DATA_DIR.trim()) {
    return resolve(env.BUTLER_DATA_DIR.trim());
  }
  if (env.PLUGIN_DATA && env.PLUGIN_DATA.trim()) {
    return resolve(env.PLUGIN_DATA.trim());
  }
  const appData = resolveAppDataDir({ env, transcriptPath });
  return join(appData, 'plugin_data', PLUGIN_NAME);
}

export function resolveAppDataDir({ env = process.env, transcriptPath = '' }: ResolvePathOptions = {}): string {
  if (env.ANTIGRAVITY_APP_DATA_DIR && env.ANTIGRAVITY_APP_DATA_DIR.trim()) {
    return resolve(env.ANTIGRAVITY_APP_DATA_DIR.trim());
  }
  if (env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR && env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR.trim()) {
    return resolve(env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR.trim());
  }
  if (env.ANTIGRAVITY_EXECUTABLE_DATA_DIR) {
    for (let d = resolve(env.ANTIGRAVITY_EXECUTABLE_DATA_DIR); d !== dirname(d); d = dirname(d)) {
      if (basename(d) === 'sidecar_data') {
        return dirname(d);
      }
    }
  }
  if (transcriptPath) {
    for (let d = resolve(transcriptPath); d !== dirname(d); d = dirname(d)) {
      if (basename(d) === 'brain') {
        return dirname(d);
      }
    }
  }
  return join(homedir(), '.gemini', 'antigravity');
}

export function ensureDataLayout(dataDir: string): DataLayout {
  const dirs = [
    dataDir,
    join(dataDir, 'spaces'),
    join(dataDir, 'backups'),
    join(dataDir, 'quarantine'),
    join(dataDir, 'logs'),
  ];
  for (const dir of dirs) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return {
    root: dataDir,
    dbPath: join(dataDir, 'butler.sqlite'),
    trustKeyPath: join(dataDir, 'space-trust.key'),
    watchdogLockPath: join(dataDir, 'watchdog.lock'),
    spacesDir: join(dataDir, 'spaces'),
    backupsDir: join(dataDir, 'backups'),
    quarantineDir: join(dataDir, 'quarantine'),
    logsDir: join(dataDir, 'logs'),
  };
}

export function spaceMemoryDir(dataDir: string, spaceId: string): string {
  if (!/^[a-zA-Z0-9_-]{4,64}$/.test(String(spaceId || ''))) {
    throw new Error(`Invalid spaceId: ${spaceId}`);
  }
  return join(dataDir, 'spaces', spaceId, 'memory');
}

export function transcriptPathFor(appDataDir: string, conversationId: string): string | null {
  if (!/^[a-zA-Z0-9_-]{8,128}$/.test(String(conversationId || ''))) {
    return null;
  }
  return join(appDataDir, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');
}
