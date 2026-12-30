#!/usr/bin/env bun
/**
 * agy-butler unified Sidecar Daemon + Native Dual-View Command Center (Bun + TypeScript).
 *
 * - Runs in Antigravity Sidecar mode when `ANTIGRAVITY_SIDECAR_WEB_PORT` is set
 *   (mounts `/` as AUX_PANE and `/full` as SIDEBAR via Antigravity `sidecar_sdk`).
 * - Runs in standalone HTTP mode via `--standalone-port=<port>` (or `STANDALONE_PORT`)
 *   for automated testing and local visual verification (`?theme=light|dark`).
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readConversationMessages } from '../../lib/chat-stream.ts';
import { ButlerEngine, resolveSpaceModels } from '../../lib/engine.ts';
import { AntigravityHostClient } from '../../lib/host-client.ts';
import { resolveAppDataDir, resolveDataDir } from '../../lib/paths.ts';
import { peekConversationActivity } from '../../lib/transcript-peek.ts';
import type { HostClientLike, LiveActivitySnapshot } from '../../lib/types.ts';
import { ButlerWatchdog } from '../../lib/watchdog.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WATCHED_BACKEND_FILES = [
  join(__dirname, 'main.ts'),
  join(__dirname, '..', '..', 'lib', 'engine.ts'),
  join(__dirname, '..', '..', 'lib', 'watchdog.ts'),
  join(__dirname, '..', '..', 'lib', 'store.ts'),
  join(__dirname, '..', '..', 'lib', 'worktree-pool.ts'),
  join(__dirname, '..', '..', 'lib', 'memory.ts'),
  join(__dirname, '..', '..', 'lib', 'runaway-guard.ts'),
  join(__dirname, '..', '..', 'lib', 'done-checks.ts'),
  join(__dirname, '..', '..', 'lib', 'transcript-peek.ts'),
  join(__dirname, '..', '..', 'lib', 'chat-stream.ts'),
];

const STATIC_FILES: Record<string, [string, string]> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/full': ['index.html', 'text/html; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
  '/favicon.svg': ['../../assets/logo.svg', 'image/svg+xml'],
  '/favicon.ico': ['../../assets/logo.svg', 'image/svg+xml'],
};

function readAsset(filename: string): string {
  return readFileSync(join(__dirname, filename), 'utf8');
}

function sanitizeLocaleAttr(raw: string): string {
  return String(raw || '')
    .trim()
    .replace(/\..*$/, '')
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 24);
}

function detectServerLocales(acceptLanguage?: string): { ideLocale: string; hostLocale: string } {
  let ideLocale =
    String(process.env.AGY_BUTLER_LOCALE || '').trim() ||
    String(process.env.ANTIGRAVITY_LOCALE || '').trim();
  if (!ideLocale && process.env.VSCODE_NLS_CONFIG) {
    try {
      const parsed = JSON.parse(process.env.VSCODE_NLS_CONFIG) as { locale?: string };
      if (parsed?.locale) ideLocale = String(parsed.locale).trim();
    } catch {
      // ignore malformed VSCODE_NLS_CONFIG
    }
  }
  const acceptFirst = String(acceptLanguage || '')
    .split(',')[0]
    ?.split(';')[0]
    ?.trim();
  const envLang = String(process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || '').trim();
  const hostLocale = ideLocale || acceptFirst || (envLang && envLang !== 'C' && envLang !== 'POSIX' ? envLang : '');
  return {
    ideLocale: sanitizeLocaleAttr(ideLocale),
    hostLocale: sanitizeLocaleAttr(hostLocale),
  };
}

function renderIndexHtml(viewMode: 'full' | 'aux', acceptLanguage?: string): string {
  const html = readAsset('index.html');
  const { ideLocale, hostLocale } = detectServerLocales(acceptLanguage);
  const attrs = [`data-view="${viewMode === 'full' ? 'full' : 'aux'}"`];
  if (ideLocale) attrs.push(`data-ide-locale="${ideLocale}"`);
  if (hostLocale) attrs.push(`data-host-locale="${hostLocale}"`);
  return html.replace(/<html\b([^>]*)>/i, `<html$1 ${attrs.join(' ')}>`);
}

function mtimeOf(filePath: string): number {
  try {
    return Math.round(statSync(filePath).mtimeMs);
  } catch {
    return 0;
  }
}

function watchBackendForRestart(onBeforeRestart?: () => void): void {
  const initial = WATCHED_BACKEND_FILES.map((f) => mtimeOf(f));
  const timer = setInterval(() => {
    for (let i = 0; i < WATCHED_BACKEND_FILES.length; i++) {
      if (mtimeOf(WATCHED_BACKEND_FILES[i]) !== initial[i]) {
        console.log('[agy-butler] backend updated on disk, exiting for supervisor restart');
        try {
          onBeforeRestart?.();
        } catch {
          // best-effort lease release before supervisor restart
        }
        process.exit(0);
      }
    }
  }, 3000);
  timer.unref();
}

function buildLandedByPathMap(engine: ButlerEngine): Map<string, { landedSha: string; landedHeadSha: string }> {
  const map = new Map<string, { landedSha: string; landedHeadSha: string }>();
  const ended = engine.listTasks('', { includeEnded: true, limit: 500 });
  for (const t of ended) {
    if (t.worktreePath && t.landedSha) {
      map.set(t.worktreePath, { landedSha: t.landedSha, landedHeadSha: t.headSha || '' });
    }
  }
  return map;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
export type ApiHandler = (data: Record<string, any>) => Promise<unknown>;

export function createButlerApiHandlers(
  engine: ButlerEngine,
  hostClient: HostClientLike,
  {
    configProvider = () => ({}),
    isSidecar = false,
  }: { configProvider?: () => { projectId?: string; conversationId?: string }; isSidecar?: boolean } = {},
): Record<string, ApiHandler> {
  const mainChatInitLocks = new Map<string, Promise<{ conversationId: string; spawned: boolean }>>();

  return {
    'GET /api/models': async () => {
      const models = hostClient?.listModels ? await hostClient.listModels() : [];
      const fallback = [
        { id: 'pro', label: 'Pro (Default)' },
        { id: 'flash', label: 'Flash (Default)' },
        { id: 'flash_lite', label: 'Flash Lite' },
      ];
      return { ok: true, models: models.length > 0 ? models : fallback };
    },

    'GET /api/overview': async (data) => {
      const cfg = configProvider() || {};
      const convId = String(data.conversationId || cfg.conversationId || '');
      const binding = convId ? engine.findSpaceByConversation(convId) : null;
      const ov = engine.getOverview({ spaceId: String(data.spaceId || ''), compact: false });
      const appData = resolveAppDataDir();
      const liveByTask: Record<string, LiveActivitySnapshot> = {};
      for (const s of ov.spaces) {
        for (const t of s.tasks) {
          if (t.stage === 'ended' || !('latestRun' in t)) continue;
          const activeConv =
            t.verdictStatus === 'pending' && t.latestVerifierRun?.conversationId
              ? t.latestVerifierRun.conversationId
              : t.stage === 'working' && t.latestRun?.conversationId
                ? t.latestRun.conversationId
                : '';
          if (activeConv) {
            const snap = peekConversationActivity(appData, activeConv, { maxActions: 3 });
            if (snap) liveByTask[t.id] = snap;
          }
        }
      }
      const archivedSpaces =
        data.includeArchived === '1' || data.includeArchived === 'true'
          ? engine.listSpaces({ includeArchived: true }).filter((s) => Boolean(s.archivedAtMs))
          : [];
      const payload = {
        ...ov,
        archivedSpaces,
        liveByTask,
        hostConnected: Boolean(hostClient?.isConfigured()),
        currentConversationId: convId,
        boundSpaceId: binding?.space?.id || '',
        boundRole: binding?.role || '',
      };
      // Keep structural signature independent from volatile live transcript telemetry and run heartbeat timestamps
      // so active workers ticking activity never trigger unnecessary full DOM rebuilds.
      const stripRunHeartbeats = (t: any) =>
        t && typeof t === 'object'
          ? {
              ...t,
              latestRun: t.latestRun ? { ...t.latestRun, lastActivityAtMs: 0, updatedAtMs: 0 } : t.latestRun,
              latestVerifierRun: t.latestVerifierRun
                ? { ...t.latestVerifierRun, lastActivityAtMs: 0, updatedAtMs: 0 }
                : t.latestVerifierRun,
            }
          : t;
      const stablePayload = {
        ...payload,
        liveByTask: undefined,
        generatedAt: '',
        watchdogLease: ov.watchdogLease ? { alive: ov.watchdogLease.alive } : null,
        needsMe: Array.isArray(ov.needsMe) ? ov.needsMe.map(stripRunHeartbeats) : ov.needsMe,
        activeThreads: Array.isArray(ov.activeThreads) ? ov.activeThreads.map(stripRunHeartbeats) : ov.activeThreads,
        spaces: ov.spaces.map((s) => ({
          ...s,
          tasks: Array.isArray(s.tasks) ? s.tasks.map(stripRunHeartbeats) : s.tasks,
        })),
      };
      const signature = createHash('sha1').update(JSON.stringify(stablePayload)).digest('hex').slice(0, 12);
      const liveSignature = createHash('sha1').update(JSON.stringify(liveByTask)).digest('hex').slice(0, 12);
      return { ...payload, signature, liveSignature };
    },

    'GET /api/task/live': async (data) => {
      if (!data.taskId) throw new Error('taskId is required.');
      const task = engine.getTask(String(data.taskId));
      if (!task) throw new Error(`Task not found: ${data.taskId}`);
      const appData = resolveAppDataDir();
      const workerLive = task.latestRun?.conversationId
        ? peekConversationActivity(appData, task.latestRun.conversationId, { maxActions: 6 })
        : null;
      const verifierLive = task.latestVerifierRun?.conversationId
        ? peekConversationActivity(appData, task.latestVerifierRun.conversationId, { maxActions: 6 })
        : null;
      return { ok: true, taskId: task.id, workerLive, verifierLive };
    },

    'GET /api/chat/messages': async (data) => {
      const appData = resolveAppDataDir();
      let convId = String(data.conversationId || '');
      let roleHint: 'main_chat' | 'worker' | 'verifier' = 'main_chat';
      if (!convId && data.taskId) {
        const t = engine.getTask(String(data.taskId));
        if (!t) throw new Error(`Task not found: ${data.taskId}`);
        if (data.view === 'verifier' && t.latestVerifierRun?.conversationId) {
          convId = t.latestVerifierRun.conversationId;
          roleHint = 'verifier';
        } else {
          convId = t.latestRun?.conversationId || '';
          roleHint = 'worker';
        }
      } else if (!convId && data.spaceId) {
        const sp = engine.getSpace(String(data.spaceId));
        if (!sp) throw new Error(`Space not found: ${data.spaceId}`);
        convId = sp.mainConversationId || '';
        roleHint = 'main_chat';
      }

      const snap = readConversationMessages(appData, convId, { roleHint });
      let runState = '';
      if (convId && hostClient?.isConfigured()) {
        try {
          const conv = (await hostClient.getConversation(convId)) as Record<string, any>;
          runState = String(conv?.state?.runState || conv?.conversation?.state?.runState || '');
        } catch {
          // ignore transient host lookup error
        }
      }
      return {
        ok: true,
        ...snap,
        runState,
        isRunning: runState === 'RUN_STATE_RUNNING',
      };
    },

    'POST /api/chat/send': async (data) => {
      const spaceId = String(data.spaceId || '');
      const message = String(data.message || '').trim();
      if (!spaceId) throw new Error('spaceId is required.');
      if (!message) throw new Error('message is required.');
      const space = engine.getSpace(spaceId);
      if (!space) throw new Error(`Space not found: ${spaceId}`);
      if (!hostClient?.isConfigured()) {
        throw new Error('Antigravity host connection is unavailable in standalone mode.');
      }

      const models = resolveSpaceModels(space);
      const chosenModel = String(data.model || models.coordinator || 'pro');
      let mainConvId = space.mainConversationId || '';
      let spawned = false;

      if (!mainConvId) {
        let inflight = mainChatInitLocks.get(space.id);
        if (!inflight) {
          inflight = (async () => {
            const latest = engine.getSpace(space.id);
            if (!latest) throw new Error(`Space not found: ${space.id}`);
            if (latest.mainConversationId) {
              return { conversationId: latest.mainConversationId, spawned: false };
            }
            const created = await hostClient.createConversation({
              projectId: latest.projectId || process.env.ANTIGRAVITY_PROJECT_ID || undefined,
              title: `${latest.name} · Butler`,
              model: chosenModel,
              tags: ['butler', 'butler:main', `butler:space:${latest.id}`],
            });
            const cid = created.conversationId || created.id || '';
            if (!cid) throw new Error('Failed to spawn Main Chat conversation.');
            const after = engine.getSpace(latest.id);
            if (after?.mainConversationId) {
              try {
                await hostClient.updateConversation(cid, { archived: true });
              } catch {
                // best-effort cleanup of duplicate
              }
              return { conversationId: after.mainConversationId, spawned: false };
            }
            engine.updateSpace(latest.id, { mainConversationId: cid });
            return { conversationId: cid, spawned: true };
          })().finally(() => {
            mainChatInitLocks.delete(space.id);
          });
          mainChatInitLocks.set(space.id, inflight);
        }
        const resolved = await inflight;
        mainConvId = resolved.conversationId;
        spawned = resolved.spawned;
      }

      await hostClient.sendMessage(mainConvId, message, {
        title: `User Message: ${space.name}`,
        asUser: isSidecar,
        model: isSidecar ? chosenModel : undefined,
        projectId: space.projectId || undefined,
      });

      return { ok: true, conversationId: mainConvId, spawned };
    },

    'POST /api/thread/reply': async (data) => {
      const taskId = String(data.taskId || '');
      const message = String(data.message || '').trim();
      if (!taskId) throw new Error('taskId is required.');
      if (!message) throw new Error('message is required.');
      const task = engine.getTask(taskId);
      if (!task) throw new Error(`Task not found: ${taskId}`);

      if (task.stage === 'needs_answer' || task.stage === 'needs_approval') {
        const updated = engine.answerHumanQuestion(taskId, message);
        return { ok: true, mode: 'answer', task: updated };
      }
      if (task.stage === 'ended') {
        const retried = engine.retryTask(taskId, { instruction: message });
        return { ok: true, mode: 'retry', task: retried.task };
      }
      if (task.latestRun?.conversationId) {
        const updated = engine.sendToTask(taskId, message, { reason: 'user_reply', humanPriority: true });
        return { ok: true, mode: 'send', task: updated };
      }
      if (task.stage === 'queued') {
        const updated = engine.appendQueuedInstruction(taskId, message);
        return { ok: true, mode: 'queued_append', task: updated };
      }
      const retried = engine.retryTask(taskId, { instruction: message });
      return { ok: true, mode: 'retry', task: retried.task };
    },

    'GET /api/task/diff': async (data) => {
      if (!data.taskId) throw new Error('taskId is required.');
      return engine.getTaskDiff(String(data.taskId));
    },

    'GET /api/task/events': async (data) => {
      if (!data.taskId) throw new Error('taskId is required.');
      return { events: engine.getTaskEvents(String(data.taskId), Number(data.limit) || 40) };
    },

    'GET /api/memory': async (data) => {
      if (!data.spaceId) throw new Error('spaceId is required.');
      return engine.memory.read(String(data.spaceId), String(data.file || ''));
    },

    'GET /api/memory/search': async (data) => {
      if (!data.spaceId) throw new Error('spaceId is required.');
      return engine.memory.search(String(data.spaceId), String(data.q || data.query || ''), { limit: Number(data.limit) || 8 });
    },

    'POST /api/space/create': async (data) => {
      const cfg = configProvider() || {};
      const folders: string[] = Array.isArray(data.folders)
        ? data.folders
        : typeof data.folder === 'string' && data.folder.trim()
          ? [data.folder.trim()]
          : [];
      const currentConvId = String(data.currentConversationId || cfg.conversationId || '');
      let mainConversationId = String(data.mainConversationId || '');
      if (!mainConversationId && data.mainChatMode === 'bind_current' && currentConvId) {
        mainConversationId = currentConvId;
      }

      const space = engine.createSpace({
        name: data.name,
        description: data.description || '',
        instructions: data.instructions || '',
        projectId: data.projectId || cfg.projectId || process.env.ANTIGRAVITY_PROJECT_ID || '',
        mainConversationId,
        folders,
        policyMode: data.policyMode || 'manual',
        modelPreset: data.modelPreset || 'balanced',
        coordinatorModel: data.coordinatorModel || '',
        workerModel: data.workerModel || '',
        maxWorkers: data.maxWorkers ?? 6,
        verdictGateEnabled: Boolean(data.verdictGateEnabled),
        defaultBaseRef: data.defaultBaseRef || '',
        worktreeSetupCmd: data.worktreeSetupCmd || '',
        worktreeCopyFiles: Array.isArray(data.worktreeCopyFiles) ? data.worktreeCopyFiles : [],
      });

      const wantSpawn =
        !mainConversationId &&
        (data.mainChatMode === 'spawn' || (data.mainChatMode === undefined && data.spawnMainChat)) &&
        hostClient?.isConfigured();

      if (wantSpawn) {
        const models = resolveSpaceModels(space);
        const created = await hostClient.createConversation({
          projectId: space.projectId || undefined,
          title: `${space.name} · Butler`,
          model: models.coordinator,
          tags: ['butler', 'butler:main', `butler:space:${space.id}`],
        });
        mainConversationId = created.conversationId || created.id || '';
        if (mainConversationId) {
          try {
            // Bind BEFORE kickoff so Turn 1 BeforeAgent immediately receives <butler-space-context>
            const bound = engine.updateSpace(space.id, { mainConversationId });
            await hostClient.sendMessage(
              mainConversationId,
              `Initialized Butler Main Chat for Space "${space.name}" (${space.id}). Acknowledge briefly and stand ready for tasks.`,
              {
                title: `Space Init: ${space.name}`,
                asUser: isSidecar,
                model: isSidecar ? models.coordinator : undefined,
                projectId: space.projectId || undefined,
              },
            );
            return { space: bound };
          } catch (err) {
            try {
              engine.updateSpace(space.id, { mainConversationId: '' });
            } catch {
              // ignore rollback errors
            }
            try {
              await hostClient.updateConversation(mainConversationId, { archived: true });
            } catch {
              // best-effort cleanup
            }
            throw err;
          }
        }
      }
      return { space };
    },

    'POST /api/space/bind-current': async (data) => {
      const cfg = configProvider() || {};
      const convId = String(data.conversationId || cfg.conversationId || '');
      if (!data.spaceId) throw new Error('spaceId is required.');
      if (!convId) throw new Error('No active conversation detected to bind.');
      const space = engine.updateSpace(String(data.spaceId), { mainConversationId: convId });
      return { space };
    },

    'POST /api/space/update': async (data) => {
      let space = engine.updateSpace(String(data.spaceId), data);
      if (data.addFolder) {
        space = engine.addSpaceFolder(String(data.spaceId), String(data.addFolder), { isPrimary: Boolean(data.addFolderPrimary) });
      }
      if (data.removeFolder) {
        space = engine.removeSpaceFolder(String(data.spaceId), String(data.removeFolder));
      }
      return { space };
    },

    'POST /api/space/pause': async (data) => {
      return engine.setSpacePaused(String(data.spaceId), Boolean(data.paused), {
        stopActiveWorkers: Boolean(data.stopActiveWorkers),
      });
    },

    'POST /api/space/archive': async (data) => {
      if (!data.spaceId) throw new Error('spaceId is required.');
      if (data.restore) {
        return { space: engine.restoreSpace(String(data.spaceId)), stoppedWorkers: 0 };
      }
      return engine.archiveSpace(String(data.spaceId), {
        stopActiveWorkers: data.stopActiveWorkers !== false,
      });
    },

    'POST /api/space/delete': async (data) => {
      if (!data.spaceId) throw new Error('spaceId is required.');
      const res = engine.deleteSpace(String(data.spaceId));
      if (hostClient?.isConfigured()) {
        // Best-effort notify running workers to stop and archive orphaned worker/verifier conversations.
        // Never archive space.mainConversationId so a user's bound IDE chat stays untouched.
        await Promise.allSettled([
          ...res.runningConversationIds.map((cid) =>
            hostClient.sendMessage(cid, '[Butler STOP]\nProject Space was deleted. Stop work immediately and end your turn.', {
              title: 'Butler STOP',
              asUser: false,
            }),
          ),
          ...res.runConversationIds.map((cid) => hostClient.updateConversation(cid, { archived: true })),
        ]);
      }
      return { ok: true, ...res };
    },

    'POST /api/space/rotate': async (data) => {
      const space = engine.getSpace(String(data.spaceId));
      if (!space) throw new Error(`Space not found: ${data.spaceId}`);
      const checkpointMarkdown = engine.buildRotationCheckpoint(String(data.spaceId), String(data.customSummary || ''));
      const oldConversationId = space.mainConversationId || '';
      let newConversationId = String(data.newConversationId || '');
      let spawned = false;

      if (!newConversationId && hostClient?.isConfigured()) {
        const models = resolveSpaceModels(space);
        const created = await hostClient.createConversation({
          projectId: space.projectId || undefined,
          title: `${space.name} · Butler`,
          model: models.coordinator,
          tags: ['butler', 'butler:main', `butler:space:${space.id}`],
        });
        newConversationId = created.conversationId || created.id || '';
        spawned = Boolean(newConversationId);

        if (newConversationId) {
          try {
            await hostClient.sendMessage(
              newConversationId,
              `Main Chat rotated cleanly for Space "${space.name}" (${space.id}). Acknowledge this checkpoint briefly.\n\n${checkpointMarkdown}`,
              {
                title: `Space Rotation: ${space.name}`,
                asUser: isSidecar,
                model: isSidecar ? models.coordinator : undefined,
                projectId: space.projectId || undefined,
              },
            );
          } catch (err) {
            try {
              await hostClient.updateConversation(newConversationId, { archived: true });
            } catch {
              // best-effort cleanup
            }
            throw new Error(`Failed to deliver checkpoint to the new Main Chat; original Main Chat remains unchanged: ${(err as Error)?.message || err}`);
          }
        }
      }

      const rec = engine.recordMainChatRotation(String(data.spaceId), {
        oldConversationId,
        newConversationId,
        checkpointMarkdown,
      });

      if (spawned && newConversationId && oldConversationId && oldConversationId !== newConversationId) {
        try {
          await hostClient.updateConversation(oldConversationId, { archived: true });
        } catch {
          // ignore archive error
        }
      }
      return { ...rec, spawned, checkpointMarkdown };
    },

    'POST /api/task/dispatch': async (data) => {
      return engine.dispatchTask({
        spaceId: data.spaceId,
        title: data.title,
        goal: data.goal,
        scope: data.scope || '',
        slug: data.slug || '',
        track: data.track || 'thread',
        modelTier: data.modelTier || undefined,
        modelId: data.modelId || data.model || '',
        priority: Number(data.priority) || 0,
        isolationMode: data.isolationMode || undefined,
        baseRef: data.baseRef || '',
        writeScopes: Array.isArray(data.writeScopes) ? data.writeScopes : [],
        dependsOn: Array.isArray(data.dependsOn) ? data.dependsOn : [],
        doneWhen: Array.isArray(data.doneWhen) ? data.doneWhen : [],
        requireVerdict: data.requireVerdict !== undefined ? Boolean(data.requireVerdict) : undefined,
        useWorktree: data.useWorktree !== false,
        requestId: data.requestId || null,
        takesOverTaskId: data.takesOverTaskId || null,
      });
    },

    'POST /api/task/land': async (data) => {
      return engine.landTask(String(data.taskId), {
        action: data.action || 'preview',
        strategy: data.strategy || 'squash',
        targetRef: data.targetRef || '',
        commitMessage: data.commitMessage || '',
        cleanupWorktree: data.cleanupWorktree !== false,
        expectedHeadSha: String(data.expectedHeadSha || ''),
      });
    },

    'POST /api/task/rebase': async (data) => {
      if (!data.taskId) throw new Error('taskId is required.');
      return engine.requestTaskRebase(String(data.taskId), {
        targetRef: String(data.targetRef || ''),
        conflictFiles: Array.isArray(data.conflictFiles) ? data.conflictFiles : [],
      });
    },

    'POST /api/task/answer': async (data) => {
      return { task: engine.answerHumanQuestion(String(data.taskId), String(data.answer)) };
    },

    'POST /api/task/send': async (data) => {
      return {
        task: engine.sendToTask(String(data.taskId), String(data.message), {
          reason: data.reason || 'supplement',
          humanPriority: Boolean(data.humanPriority ?? true),
        }),
      };
    },

    'POST /api/task/retry': async (data) => {
      return engine.retryTask(String(data.taskId), { instruction: data.instruction || '' });
    },

    'POST /api/task/reverify': async (data) => {
      if (!data.taskId) throw new Error('taskId is required.');
      return { task: engine.retriggerVerifier(String(data.taskId)) };
    },

    'POST /api/task/claim-verdict': async (data) => {
      return { task: engine.claimVerdict(String(data.taskId)) };
    },

    'POST /api/task/close': async (data) => {
      if (data.claimVerdictFirst) {
        const cur = engine.getTask(String(data.taskId));
        if (cur?.verdictStatus === 'passed' && !cur.verdictClaimedAtMs) {
          engine.claimVerdict(String(data.taskId));
        }
      }
      const task = engine.closeTask(String(data.taskId), {
        outcome: data.outcome || 'completed',
        summary: data.summary || '',
        forceSkipVerdict: Boolean(data.forceSkipVerdict),
      });
      let worktreeRelease = null;
      if (data.releaseWorktree && task.worktreePath) {
        const space = engine.getSpace(task.spaceId);
        if (space?.verifiedPrimaryFolder && task.worktreePath !== space.verifiedPrimaryFolder) {
          worktreeRelease = engine.worktrees.release(space.verifiedPrimaryFolder, task.worktreePath, {
            force: Boolean(data.forceReleaseWorktree),
            deleteBranch: Boolean(task.landedSha || data.forceReleaseWorktree),
            landedSha: task.landedSha || '',
            landedHeadSha: task.headSha || '',
          });
        }
      }
      return { task, worktreeRelease };
    },

    'POST /api/task/read': async (data) => {
      return { lastReadAtMs: engine.markTaskRead(String(data.taskId)) };
    },

    'POST /api/ledger/add': async (data) => {
      return {
        entry: engine.addLedgerEntry({
          spaceId: data.spaceId,
          kind: data.kind,
          content: data.content,
          supersedesId: data.supersedesId || null,
          source: 'user',
          ttlMs: data.ttlMs ?? null,
        }),
      };
    },

    'POST /api/ledger/resolve': async (data) => {
      const entryId = String(data.entryId || '').trim();
      if (!entryId) throw new Error('entryId is required.');
      return { entry: engine.resolveLedgerEntry(entryId, data.status || 'done') };
    },

    'POST /api/memory/write': async (data) => {
      if (data.delete) return engine.memory.delete(String(data.spaceId), String(data.file));
      return engine.memory.write(String(data.spaceId), String(data.file), String(data.content), {
        baseHash: data.baseHash || '',
        append: Boolean(data.append),
      });
    },

    'POST /api/memory/forget': async (data) => {
      return engine.memory.forget(String(data.spaceId), String(data.pattern), String(data.reason || ''));
    },

    'POST /api/memory/consolidate': async (data) => {
      if (!data.spaceId) throw new Error('spaceId is required.');
      return engine.consolidateMemory(String(data.spaceId));
    },

    'POST /api/routine/create': async (data) => {
      return {
        routine: engine.createRoutine({
          spaceId: data.spaceId,
          name: data.name,
          description: data.description || '',
          prompt: data.prompt,
          cronExpr: data.cronExpr || '',
          timezone: data.timezone || 'UTC',
          runOnceAtMs: data.runOnceAtMs ?? null,
          modelTier: data.modelTier || 'flash',
        }),
      };
    },

    'POST /api/routine/toggle': async (data) => {
      const routineId = String(data.routineId || '').trim();
      if (!routineId) throw new Error('routineId is required.');
      return { routine: engine.toggleRoutine(routineId, Boolean(data.enabled)) };
    },

    'POST /api/routine/delete': async (data) => {
      const routineId = String(data.routineId || '').trim();
      if (!routineId) throw new Error('routineId is required.');
      return engine.deleteRoutine(routineId);
    },

    'POST /api/backup': async (data) => {
      return engine.store.createBackup(data.label || 'ui');
    },

    'POST /api/worktrees/sweep': async (data) => {
      const space = engine.getSpace(String(data.spaceId));
      if (!space || !space.verifiedPrimaryFolder) {
        throw new Error('Space has no verified primary folder.');
      }
      const activePaths = engine
        .listTasks('', { includeEnded: false, limit: 500 })
        .map((t) => t.worktreePath)
        .filter(Boolean);
      return engine.worktrees.sweepOrphans(space.verifiedPrimaryFolder, activePaths, {
        force: Boolean(data.force),
        landedByPath: buildLandedByPathMap(engine),
      });
    },
  };
}

function buildStandalonePreloadStub(token: string): string {
  const safeToken = JSON.stringify(String(token || ''));
  return `
    (function(){
      const q = new URLSearchParams(window.location.search);
      const isLight = q.get('theme') === 'light' || (q.get('theme') !== 'dark' && window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches);
      const token = ${safeToken};
      const root = document.documentElement.style;
      const vars = isLight ? {
        '--background': '#ffffff',
        '--card': '#f7f8fa',
        '--secondary': '#eef0f3',
        '--muted': '#f3f4f6',
        '--foreground': '#111827',
        '--secondary-foreground': '#374151',
        '--muted-foreground': '#6b7280',
        '--placeholder': '#9ca3af',
        '--border': 'rgba(15, 23, 42, 0.09)',
        '--card-border': 'rgba(15, 23, 42, 0.12)',
        '--primary': '#2563eb',
        '--primary-foreground': '#ffffff',
        '--error': '#dc2626'
      } : {
        '--background': '#1a1d22',
        '--card': '#1f2329',
        '--secondary': '#272c34',
        '--muted': '#23272e',
        '--foreground': '#eceef2',
        '--secondary-foreground': '#c1c7d0',
        '--muted-foreground': '#8b93a1',
        '--placeholder': '#6d7584',
        '--border': 'rgba(255, 255, 255, 0.09)',
        '--card-border': 'rgba(255, 255, 255, 0.13)',
        '--primary': '#2563eb',
        '--primary-foreground': '#ffffff',
        '--error': '#e06c75'
      };
      for (const [k, v] of Object.entries(vars)) root.setProperty(k, v);
      document.documentElement.dataset.theme = isLight ? 'light' : 'dark';
      window.addEventListener('message', (ev) => {
        if (ev.data && ev.data.type === 'theme-change' && ev.data.payload && ev.data.payload.cssVariables) {
          for (const [k, v] of Object.entries(ev.data.payload.cssVariables)) {
            root.setProperty(k, String(v));
          }
        }
      });
      window.sidecar = {
        conversationId: q.get('conversationId') || '',
        fetch: (u, o = {}) => {
          const headers = new Headers(o.headers || {});
          if (token) headers.set('X-Sidecar-Token', token);
          return fetch(u, { ...o, headers });
        },
        getWorkspaceUris: async () => [],
        onWorkspaceChange: () => () => {},
        ui: {
          toggleAuxPane: () => {},
          toggleConversation: (id) => { window.__lastToggledConversation = id; },
          closeConversation: () => {},
          setTabTitle: (t) => { document.title = t || 'Butler'; },
          openExternal: (u) => window.open(u, '_blank', 'noopener,noreferrer')
        }
      };
    })();
  `;
}

const MAX_BODY_BYTES = 1024 * 1024;

function isLoopbackHostHeader(host?: string): boolean {
  return /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(String(host || '').trim());
}

function isAllowedOrigin(origin: string | undefined, expectedPort: number): boolean {
  if (!origin) return true;
  try {
    const u = new URL(origin);
    if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(u.hostname)) return false;
    const originPort = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
    return originPort === expectedPort;
  } catch {
    return false;
  }
}

function extractRequestToken(req: { headers: Record<string, string | string[] | undefined> }, url: URL): string {
  const hdr = req.headers['x-sidecar-token'];
  if (typeof hdr === 'string' && hdr.trim()) return hdr.trim();
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && /^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
  return url.searchParams.get('token') || '';
}

function isAllowedPreloadRequest(req: { headers: Record<string, string | string[] | undefined> }, url: URL, token: string): boolean {
  if (extractRequestToken(req, url) === token) return true;
  const sfs = req.headers['sec-fetch-site'];
  const val = String(Array.isArray(sfs) ? sfs[0] : sfs || '').trim().toLowerCase();
  return val === 'same-origin';
}

export interface StandaloneServerHandle {
  port: number;
  token: string;
  url: string;
  server: Server;
  engine: ButlerEngine;
  watchdog: ButlerWatchdog;
  close: () => Promise<void>;
}

export async function startStandaloneServer({
  port = 4789,
  dataDir = resolveDataDir(),
  hostClient = new AntigravityHostClient(),
  enableWatchdog = true,
  tickMs = 2000,
}: {
  port?: number;
  dataDir?: string;
  hostClient?: HostClientLike;
  enableWatchdog?: boolean;
  tickMs?: number;
} = {}): Promise<StandaloneServerHandle> {
  const engine = new ButlerEngine(dataDir);
  const watchdog = new ButlerWatchdog(engine, hostClient, { tickMs, useAsUser: false });
  if (enableWatchdog) watchdog.start();

  const token = randomBytes(16).toString('hex');
  const handlers = createButlerApiHandlers(engine, hostClient);
  const preloadStub = buildStandalonePreloadStub(token);

  let boundPort = port;
  const server = createServer((req, res) => {
    if (!isLoopbackHostHeader(req.headers.host) || !isAllowedOrigin(req.headers.origin, boundPort)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'forbidden host or origin' }));
      return;
    }

    const url = new URL(req.url || '/', `http://127.0.0.1:${boundPort}`);
    if (req.method === 'GET' && url.pathname === '/preload.js') {
      if (!isAllowedPreloadRequest(req, url, token)) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'forbidden preload request' }));
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
        'Cross-Origin-Resource-Policy': 'same-origin',
      });
      res.end(preloadStub);
      return;
    }
    if (req.method === 'GET' && STATIC_FILES[url.pathname]) {
      const [file, contentType] = STATIC_FILES[url.pathname];
      const acceptLang = typeof req.headers['accept-language'] === 'string' ? req.headers['accept-language'] : '';
      const bodyOut =
        url.pathname === '/full'
          ? renderIndexHtml('full', acceptLang)
          : url.pathname === '/'
            ? renderIndexHtml('aux', acceptLang)
            : readAsset(file);
      res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-store' });
      res.end(bodyOut);
      return;
    }

    if (url.pathname.startsWith('/api/')) {
      if (extractRequestToken(req, url) !== token) {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
    }

    const key = `${(req.method || 'GET').toUpperCase()} ${url.pathname}`;
    const handler = handlers[key];
    if (!handler) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Not found' }));
      return;
    }

    const chunks: Buffer[] = [];
    let bodyBytes = 0;
    let aborted = false;
    req.on('data', (chunk: Buffer | string) => {
      if (aborted) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bodyBytes += buf.length;
      if (bodyBytes > MAX_BODY_BYTES) {
        aborted = true;
        res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'payload too large' }));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', async () => {
      if (aborted) return;
      try {
        const body = chunks.length > 0 ? Buffer.concat(chunks).toString('utf8') : '';
        const data: Record<string, any> = Object.fromEntries(url.searchParams.entries());
        if (body) Object.assign(data, JSON.parse(body));
        const result = await handler(data);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: (err as Error)?.message || String(err) }));
      }
    });
  });

  await new Promise<void>((resolveListen) => server.listen(port, '127.0.0.1', resolveListen));
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  boundPort = actualPort;
  return {
    port: actualPort,
    token,
    url: `http://127.0.0.1:${actualPort}`,
    server,
    engine,
    watchdog,
    close: async () => {
      watchdog.stop();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      engine.close();
    },
  };
}

interface SidecarSdkModule {
  SidecarApp: new () => {
    config: { projectId?: string; conversationId?: string };
    page(path: string, handler: () => unknown): void;
    api(path: string, handler: ApiHandler, method?: string): void;
    run(): Promise<unknown>;
  };
  Response: new (body: string | Buffer, opts?: { contentType?: string; status?: number; headers?: Record<string, string> }) => unknown;
}

/**
 * Load Antigravity's centralized `sidecar_sdk` cleanly under Bun without
 * triggering Bun's npm auto-install when `NODE_PATH` is unset.
 */
async function loadSidecarSdk(): Promise<SidecarSdkModule> {
  const candidates: string[] = [];
  if (process.env.NODE_PATH) {
    for (const dir of process.env.NODE_PATH.split(delimiter)) {
      if (dir) candidates.push(join(dir, 'sidecar_sdk', 'index.mjs'));
    }
  }
  const appData = resolveAppDataDir();
  candidates.push(
    join(appData, 'lib', 'node_modules', 'sidecar_sdk', 'index.mjs'),
    join(homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'index.mjs'),
    join(homedir(), '.gemini', 'config', 'node_modules', 'sidecar_sdk', 'index.mjs'),
  );

  for (const filePath of candidates) {
    if (existsSync(filePath)) {
      return (await import(pathToFileURL(filePath).href)) as SidecarSdkModule;
    }
  }
  const bareSpecifier = 'sidecar_sdk';
  return (await import(bareSpecifier)) as SidecarSdkModule;
}

async function startSidecarMode(): Promise<void> {
  const { SidecarApp, Response } = await loadSidecarSdk();
  const app = new SidecarApp();
  const dataDir = resolveDataDir();
  const engine = new ButlerEngine(dataDir);
  const hostClient = new AntigravityHostClient();
  const watchdog = new ButlerWatchdog(engine, hostClient, { tickMs: 2000, useAsUser: true });

  for (const [route, [file, contentType]] of Object.entries(STATIC_FILES)) {
    app.page(
      route,
      () =>
        new Response(
          route === '/full' ? renderIndexHtml('full') : route === '/' ? renderIndexHtml('aux') : readAsset(file),
          {
            contentType,
            headers: { 'Cache-Control': 'no-store' },
          },
        ),
    );
  }

  const handlers = createButlerApiHandlers(engine, hostClient, {
    configProvider: () => app.config,
    isSidecar: true,
  });

  for (const [routeKey, handler] of Object.entries(handlers)) {
    const [method, path] = routeKey.split(' ');
    app.api(path, handler, method);
  }

  watchdog.start();
  watchBackendForRestart(() => {
    watchdog.stop();
    engine.close();
  });

  process.on('SIGTERM', () => {
    watchdog.stop();
    engine.close();
    process.exit(0);
  });

  await app.run();
}

function parseCliFlag(argv: string[], name: string): string {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith(`--${name}=`)) return a.slice(name.length + 3);
    if (a === `--${name}` && argv[i + 1]) return argv[i + 1];
  }
  return '';
}

const isMain = Boolean(process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]);
if (isMain) {
  const standalonePortFlag = parseCliFlag(process.argv.slice(2), 'standalone-port');
  const dataDirFlag = parseCliFlag(process.argv.slice(2), 'data-dir');
  if (dataDirFlag) process.env.BUTLER_DATA_DIR = dataDirFlag;

  if (process.env.ANTIGRAVITY_SIDECAR_WEB_PORT && !standalonePortFlag) {
    await startSidecarMode();
  } else {
    const port = Number(standalonePortFlag || process.env.STANDALONE_PORT || 4789);
    const srv = await startStandaloneServer({ port });
    console.log(`[agy-butler] standalone Command Center (Bun + TS) at ${srv.url}/full (aux: ${srv.url}/)`);
  }
}
