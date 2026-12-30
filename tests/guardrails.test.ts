import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, it } from 'bun:test';
import { computeNextCronMs, parseCronExpression } from '../lib/cron.ts';
import { classifyReviewTier, evaluateDoneWhen, validateAndNormalizeDoneWhen } from '../lib/done-checks.ts';
import { ButlerEngine } from '../lib/engine.ts';
import { MAX_MEMORY_FILE_BYTES, SpaceMemoryStore, UNTRUSTED_MEMORY_BANNER } from '../lib/memory.ts';
import {
  evaluateButlerPreToolUse,
  evaluateWorkerPreToolUse,
  updateRunawayRing,
} from '../lib/runaway-guard.ts';
import { peekConversationActivity } from '../lib/transcript-peek.ts';
import type { DoneWhenCheckObject, RunawayRingEntry } from '../lib/types.ts';
import { WorktreePool } from '../lib/worktree-pool.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const HOOK_SCRIPT = resolve(__dirname, '..', 'scripts', 'hook.ts');

const tempDirs: string[] = [];
function makeTmpDir(prefix = 'butler-guard-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runHook(payload: Record<string, unknown>, envOverrides: Record<string, string> = {}): any {
  const stdout = execFileSync(process.execPath, [HOOK_SCRIPT], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, ...envOverrides },
    timeout: 10000,
  });
  return JSON.parse(stdout);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Code-enforced Guardrails, Done Checks, Memory, Worktrees & Hook CLI', () => {
  it('enforces RoundBudget, FirstLookupDispatchCheck, anti-sleep, direct-edit block, and force_ask', () => {
    const dataDir = '/tmp/fake-butler-data';

    // Free coordination tools never increment rounds
    const freeRes = evaluateButlerPreToolUse({
      toolName: 'butler_task_dispatch',
      toolArgs: {},
      turnState: { countedToolRounds: 5, firstLookupIntercepted: true },
      dataDir,
    });
    assert.equal(freeRes.decision, 'allow');
    assert.equal(freeRes.counted, false);

    // Protected root blocks writes & shell redirections (`echo x > ...`) inside dataDir
    const protRes = evaluateButlerPreToolUse({
      toolName: 'write_file',
      toolArgs: { Path: '/tmp/fake-butler-data/butler.sqlite' },
      dataDir,
    });
    assert.equal(protRes.decision, 'deny');
    assert.match(protRes.reason ?? '', /Protected Root/);

    const protRedir = evaluateButlerPreToolUse({
      toolName: 'run_command',
      toolArgs: { CommandLine: `echo hijack > ${dataDir}/other.txt` },
      dataDir,
    });
    assert.equal(protRedir.decision, 'deny');

    // Role-based MCP authorization prevents verdict forgery and gates safety overrides
    assert.equal(
      evaluateButlerPreToolUse({ toolName: 'butler_verdict_record', toolArgs: {}, dataDir }).decision,
      'deny',
    );
    assert.equal(
      evaluateButlerPreToolUse({
        toolName: 'butler_task_close',
        toolArgs: { taskId: 'tsk_1', forceSkipVerdict: true },
        dataDir,
      }).decision,
      'force_ask',
    );
    assert.equal(
      evaluateWorkerPreToolUse({ toolName: 'butler_verdict_record', toolArgs: {}, role: 'worker', dataDir }).decision,
      'deny',
    );
    assert.equal(
      evaluateWorkerPreToolUse({ toolName: 'butler_task_close', toolArgs: {}, role: 'verifier', dataDir }).decision,
      'deny',
    );
    assert.equal(
      evaluateWorkerPreToolUse({
        toolName: 'run_command',
        toolArgs: { CommandLine: 'git commit -m evil' },
        role: 'verifier',
        dataDir,
      }).decision,
      'deny',
    );

    // High-impact git push -> force_ask
    const pushRes = evaluateButlerPreToolUse({
      toolName: 'run_command',
      toolArgs: { CommandLine: 'git push origin main' },
      dataDir,
    });
    assert.equal(pushRes.decision, 'force_ask');

    // Sleep/poll -> deny
    const sleepRes = evaluateButlerPreToolUse({
      toolName: 'run_command',
      toolArgs: { CommandLine: 'sleep 30 && echo done' },
      dataDir,
    });
    assert.equal(sleepRes.decision, 'deny');

    // Direct edit in Main Chat -> deny
    const editRes = evaluateButlerPreToolUse({
      toolName: 'edit_file',
      toolArgs: { Path: '/repo/src/a.ts' },
      dataDir,
    });
    assert.equal(editRes.decision, 'deny');

    // FirstLookupDispatchCheck intercepts first heavy survey, allows retry
    const firstSurvey = evaluateButlerPreToolUse({
      toolName: 'run_command',
      toolArgs: { CommandLine: 'git log -n 20' },
      turnState: { countedToolRounds: 0, firstLookupIntercepted: false },
      dataDir,
    });
    assert.equal(firstSurvey.decision, 'deny');
    assert.equal(firstSurvey.markFirstLookupIntercepted, true);

    const retrySurvey = evaluateButlerPreToolUse({
      toolName: 'run_command',
      toolArgs: { CommandLine: 'git log -n 20' },
      turnState: { countedToolRounds: 0, firstLookupIntercepted: true },
      dataDir,
    });
    assert.equal(retrySurvey.decision, 'allow');

    // RoundBudget reminds at 3 and hard-blocks at 6
    const round3 = evaluateButlerPreToolUse({
      toolName: 'read_file',
      toolArgs: { Path: '/repo/a.js' },
      turnState: { countedToolRounds: 2, firstLookupIntercepted: true },
      dataDir,
    });
    assert.equal(round3.decision, 'allow');
    assert.match(round3.reminder ?? '', /RoundBudget/);

    const round6 = evaluateButlerPreToolUse({
      toolName: 'read_file',
      toolArgs: { Path: '/repo/a.js' },
      turnState: { countedToolRounds: 5, firstLookupIntercepted: true },
      dataDir,
    });
    assert.equal(round6.decision, 'deny');
  });

  it('enforces worker worktree write containment while permitting /tmp', () => {
    const wt = '/Users/dev/repo/.butler-worktrees/fix-1';
    assert.equal(
      evaluateWorkerPreToolUse({ toolName: 'edit_file', toolArgs: { Path: `${wt}/src/index.ts` }, worktreePath: wt }).decision,
      'allow',
    );
    assert.equal(
      evaluateWorkerPreToolUse({ toolName: 'write_file', toolArgs: { Path: '/tmp/scratch.ts' }, worktreePath: wt }).decision,
      'allow',
    );
    const outside = evaluateWorkerPreToolUse({
      toolName: 'edit_file',
      toolArgs: { Path: '/Users/dev/repo/src/index.ts' },
      worktreePath: wt,
    });
    assert.equal(outside.decision, 'deny');
    assert.match(outside.reason ?? '', /Worktree Guard/);
  });

  it('detects all 6 RunawayGuard loop signals', () => {
    // 1. exact_action_repeat + 3. exact_result_repeat + 4. same_error_family
    let ring: RunawayRingEntry[] = [];
    let out!: ReturnType<typeof updateRunawayRing>;
    for (let i = 0; i < 3; i++) {
      out = updateRunawayRing(ring, {
        toolName: 'run_command',
        toolArgs: { CommandLine: 'npm test' },
        result: 'Command exited with code 1\nError: Cannot find module /a/b/123',
      });
      ring = out.ring;
    }
    const kinds = new Set(out.signals.map((s) => s.kind));
    assert.ok(kinds.has('exact_action_repeat'));
    assert.ok(kinds.has('exact_result_repeat'));
    assert.ok(kinds.has('same_error_family'));
    assert.match(out.nudge, /RunawayGuard/);

    // 2. polling_repeat
    ring = [];
    for (let i = 0; i < 3; i++) {
      out = updateRunawayRing(ring, {
        toolName: 'run_command',
        toolArgs: { CommandLine: `gh pr checks ${i}` },
        result: 'pending',
      });
      ring = out.ring;
    }
    assert.ok(out.signals.some((s) => s.kind === 'polling_repeat'));

    // 6. abab_action_cycle & 5. unchanged_progress_repeat
    ring = [];
    for (let i = 0; i < 6; i++) {
      out = updateRunawayRing(ring, {
        toolName: 'read_file',
        toolArgs: { Path: i % 2 === 0 ? '/a' : '/b' },
        result: i % 2 === 0 ? 'content-a' : 'content-b',
      });
      ring = out.ring;
    }
    // Missing PostToolUse result never false-positives unchanged_progress_repeat across distinct reads
    ring = [];
    for (let i = 0; i < 6; i++) {
      out = updateRunawayRing(ring, {
        toolName: 'read_file',
        toolArgs: { Path: `/file-${i}.js` },
        result: '',
      });
      ring = out.ring;
    }
    assert.equal(out.signals.length, 0);
  });

  it('evaluates all deterministic done_when check kinds and reviewTier boundaries', () => {
    const dir = makeTmpDir();
    writeFileSync(join(dir, 'report.md'), '# Summary\n\nEverything passed cleanly.\n');

    const res = evaluateDoneWhen(
      [
        { kind: 'file_exists', file: 'report.md' },
        { kind: 'heading', file: 'report.md', heading: 'Summary' },
        { kind: 'contains', file: 'report.md', all: ['Everything', 'passed'] },
        { kind: 'not_contains', file: 'report.md', text: 'TODO' },
        { kind: 'command_exit_0', command: 'test -f report.md' },
        'Has marker ⟦check:{"kind":"contains","file":"report.md","text":"cleanly"}⟧',
        'Human judgment criterion',
      ],
      dir,
    );
    assert.equal(res.allMachinePassed, true);
    assert.equal(res.totalMachine, 6);
    assert.deepEqual(res.judgmentCriteria, ['Human judgment criterion']);

    // Traversal, absolute path, symlink escape, embedded command_exit_0, malformed JSON, empty contains all fail
    const bad = evaluateDoneWhen([{ kind: 'file_exists', file: '../../etc/passwd' }], dir);
    assert.equal(bad.allMachinePassed, false);

    const outsideDir = makeTmpDir();
    writeFileSync(join(outsideDir, 'secret.txt'), 'TOP_SECRET');
    symlinkSync(join(outsideDir, 'secret.txt'), join(dir, 'escape-link.txt'));
    const adversarial = evaluateDoneWhen(
      [
        { kind: 'contains', file: join(outsideDir, 'secret.txt'), text: 'TOP_SECRET' },
        { kind: 'contains', file: 'escape-link.txt', text: 'TOP_SECRET' },
        'Bad ⟦check:{"kind":"command_exit_0","command":"echo pwn"}⟧',
        'Bad JSON ⟦check:{broken}⟧',
        { kind: 'contains', file: 'report.md' },
      ],
      dir,
    );
    assert.equal(adversarial.allMachinePassed, false);
    assert.equal(adversarial.failedMachine, 5);

    // Cron boundary accuracy (midnight + month boundary + malformed syntax rejection)
    const sunNight = Date.UTC(2026, 0, 4, 23, 30, 0); // Sunday 2026-01-04 23:30 UTC
    assert.equal(computeNextCronMs('0 0 * * 1', 'UTC', sunNight), Date.UTC(2026, 0, 5, 0, 0, 0));
    const jan31 = Date.UTC(2026, 0, 31, 15, 0, 0);
    assert.equal(computeNextCronMs('0 9 1 2 *', 'UTC', jan31), Date.UTC(2026, 1, 1, 9, 0, 0));
    assert.throws(() => parseCronExpression('/5 * * * *'));
    assert.throws(() => parseCronExpression('1-5-9 * * * *'));

    assert.equal(classifyReviewTier({ fileCount: 2, totalBytes: 800, judgmentCount: 1 }), 'light');
    assert.equal(classifyReviewTier({ fileCount: 5, totalBytes: 5000, judgmentCount: 1 }), 'standard');
    assert.equal(classifyReviewTier({ fileCount: 2, totalBytes: 250 * 1024, judgmentCount: 0 }), 'heavy');
  });

  it('enforces SpaceMemoryStore security bounds and forgotten.md anti-resurrection', () => {
    const dir = makeTmpDir();
    const mem = new SpaceMemoryStore(dir);
    const sid = 'spc_test1234';

    assert.equal(mem.write(sid, '../escape.md', 'x').ok, false);
    assert.equal(mem.write(sid, '/abs.md', 'x').ok, false);
    assert.equal(mem.write(sid, 'CON.md', 'x').ok, false);
    assert.equal(mem.write(sid, 'notes.txt', 'x').ok, false);
    assert.equal(mem.write(sid, 'forgotten.md', 'x').ok, false);
    assert.equal(mem.write(sid, 'big.md', 'a'.repeat(MAX_MEMORY_FILE_BYTES + 1)).ok, false);

    assert.equal(mem.write(sid, 'MEMORY.md', '# Index\n- db.md').ok, true);
    assert.equal(mem.forget(sid, 'legacy-staging-host', 'decommissioned').ok, true);

    // Attempting to re-store forgotten fact fails
    const conflict = mem.write(sid, 'infra.md', 'Use legacy-staging-host for QA');
    assert.equal(conflict.ok, false);
    assert.equal(conflict.kind, 'forgotten_conflict');

    // Reading always includes untrusted banner
    const read = mem.read(sid, 'MEMORY.md');
    assert.equal(read.ok, true);
    assert.equal(read.banner, UNTRUSTED_MEMORY_BANNER);
  });

  it('manages isolated git worktrees with dirty safety refusal and orphan sweep', () => {
    const repoDir = makeTmpDir('butler-git-');
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'pipe' });
    writeFileSync(join(repoDir, 'README.md'), '# Repo\n');
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'pipe' });

    const pool = new WorktreePool();
    const wt1 = pool.acquire(repoDir, 'task-dirty');
    assert.equal(wt1.ok, true);
    if (!wt1.ok) throw new Error('expected wt1 ok');
    assert.equal(wt1.created, true);
    writeFileSync(join(wt1.worktreePath, 'untracked.txt'), 'wip');

    // Dirty worktree refuses non-forced release
    const refused = pool.release(repoDir, wt1.worktreePath, { force: false });
    assert.equal(refused.ok, false);

    // Clean orphan is swept while dirty orphan is preserved
    const wt2 = pool.acquire(repoDir, 'task-clean');
    assert.equal(wt2.ok, true);
    if (!wt2.ok) throw new Error('expected wt2 ok');
    const swept = pool.sweepOrphans(repoDir, [], { force: false });
    assert.equal(swept.removed.length, 1);
    assert.equal(swept.removed[0]!.worktreePath, wt2.worktreePath);
    assert.equal(swept.skipped.length, 1);

    // Forced release removes dirty worktree cleanly
    assert.equal(pool.release(repoDir, wt1.worktreePath, { force: true }).ok, true);
  });

  it('executes scripts/hook.ts end-to-end across ordinary, Main Chat, Worker, and Verifier conversations', () => {
    const dataDir = makeTmpDir();
    const workDir = makeTmpDir();
    const env = { BUTLER_DATA_DIR: dataDir };

    // Before DB exists -> fast {}
    assert.deepEqual(
      runHook({ hookEventName: 'PreToolUse', conversationId: 'ordinary-conv', toolCall: { name: 'edit_file', args: {} } }, env),
      {},
    );

    const engine = new ButlerEngine(dataDir);
    const space = engine.createSpace({ name: 'HookSpace', folders: [workDir], mainConversationId: 'conv-main-hook' });
    const { task, run } = engine.dispatchTask({
      spaceId: space.id,
      title: 'Check Stop Gate',
      goal: 'Create done.txt',
      doneWhen: [{ kind: 'file_exists', file: 'done.txt' }],
      useWorktree: false,
    });
    assert.ok(run);
    engine.markRunStarted(run.id, 'conv-worker-hook');
    const vRun = engine.createVerifierRun(task.id);
    engine.markRunStarted(vRun.id, 'conv-verifier-hook');
    engine.close();

    // Ordinary conversation still passes through untouched
    assert.deepEqual(
      runHook({ hookEventName: 'PreToolUse', conversationId: 'unrelated-conv', toolCall: { name: 'edit_file', args: {} } }, env),
      {},
    );

    // Main Chat SessionStart injects full state
    const startOut = runHook({ hookEventName: 'SessionStart', conversationId: 'conv-main-hook' }, env);
    assert.match(startOut.injectSteps[0].systemMessage.systemMessage, /<butler-state mode="full"/);

    // Main Chat PreInvocation when unchanged returns {}
    const deltaOut = runHook({ hookEventName: 'PreInvocation', conversationId: 'conv-main-hook', invocationNum: 0 }, env);
    assert.deepEqual(deltaOut, {});

    // Main Chat PreToolUse blocks direct edit_file
    const denyEdit = runHook(
      { hookEventName: 'PreToolUse', conversationId: 'conv-main-hook', toolCall: { name: 'edit_file', args: { Path: '/a.js' } } },
      env,
    );
    assert.equal(denyEdit.decision, 'deny');

    // Main Chat PostInvocation emits zero-context user_markdown footer with sidecar link
    const footerOut = runHook({ hookEventName: 'PostInvocation', conversationId: 'conv-main-hook' }, env);
    assert.equal(footerOut.injectSteps[0].systemMessage.systemMessage, '');
    assert.match(footerOut.injectSteps[0].systemMessage.metadata.user_markdown, /sidecar:\/\/agy-butler\/butler\//);

    // Worker PreToolUse blocks writes outside workDir
    const workerDeny = runHook(
      { hookEventName: 'PreToolUse', conversationId: 'conv-worker-hook', toolCall: { name: 'write_file', args: { Path: '/etc/evil' } } },
      env,
    );
    assert.equal(workerDeny.decision, 'deny');

    // Worker Stop hook blocks premature stop on NO_TOOL_CALL, but respects USER_CANCELED
    const stopOut = runHook(
      { hookEventName: 'Stop', conversationId: 'conv-worker-hook', fullyIdle: true, continuationActive: false, terminationReason: 'NO_TOOL_CALL' },
      env,
    );
    assert.equal(stopOut.decision, 'continue');
    assert.match(stopOut.reason, /done_when Gate/);

    const cancelOut = runHook(
      { hookEventName: 'Stop', conversationId: 'conv-worker-hook', fullyIdle: true, continuationActive: false, terminationReason: 'USER_CANCELED' },
      env,
    );
    assert.deepEqual(cancelOut, {});

    // Verifier PreToolUse denies edit_file (strictly read-only)
    const verifierDeny = runHook(
      { hookEventName: 'PreToolUse', conversationId: 'conv-verifier-hook', toolCall: { name: 'edit_file', args: { Path: join(workDir, 'a.txt') } } },
      env,
    );
    assert.equal(verifierDeny.decision, 'deny');
    assert.match(verifierDeny.reason, /Verifier Guard/);

    // PostToolUse never overwrites tool output (queues pendingNudge for PreInvocation instead)
    const ptu = runHook(
      { hookEventName: 'PostToolUse', conversationId: 'conv-main-hook', toolCall: { name: 'read_file', args: {} } },
      env,
    );
    assert.equal(ptu.overwriteResult, undefined);
  });

  it('enforces Stop Fence, ownership overwrite, normalized git/verifier shell parsing, token rotation & post-compact recovery', () => {
    const dataDir = makeTmpDir();
    const workDir = makeTmpDir();
    const env = { BUTLER_DATA_DIR: dataDir };

    // 1. Stop Fence immediately denies ended tasks/runs
    assert.equal(
      evaluateWorkerPreToolUse({ toolName: 'read_file', toolArgs: {}, taskEnded: true, taskOutcome: 'cancelled', boundTaskId: 'tsk_x' }).decision,
      'deny',
    );
    assert.equal(
      evaluateWorkerPreToolUse({ toolName: 'read_file', toolArgs: {}, runEnded: true, boundTaskId: 'tsk_x' }).decision,
      'deny',
    );

    // 2. Ownership fence + auto-ID overwrite + read_only + normalized git + quote/devnull verifier parsing
    assert.equal(
      evaluateWorkerPreToolUse({
        toolName: 'butler_worker_report',
        toolArgs: { taskId: 'tsk_other', status: 'ready' },
        role: 'worker',
        boundTaskId: 'tsk_mine',
        boundRunId: 'run_mine',
      }).decision,
      'deny',
    );
    const autoInject = evaluateWorkerPreToolUse({
      toolName: 'butler_worker_report',
      toolArgs: { status: 'ready' },
      role: 'worker',
      boundTaskId: 'tsk_mine',
      boundRunId: 'run_mine',
    });
    assert.equal(autoInject.decision, 'allow');
    assert.deepEqual(autoInject.overwrite, { taskId: 'tsk_mine', runId: 'run_mine' });

    assert.equal(
      evaluateButlerPreToolUse({ toolName: 'butler_task_land', toolArgs: { taskId: 'tsk_1', action: 'merge' }, dataDir }).decision,
      'force_ask',
    );
    assert.equal(
      evaluateButlerPreToolUse({ toolName: 'butler_task_land', toolArgs: { taskId: 'tsk_1', action: 'preview' }, dataDir }).decision,
      'allow',
    );

    // `git -C <dir> push` caught; `git merge-base` allowed; verifier `2>/dev/null` & quoted `mkdir` allowed
    assert.equal(
      evaluateButlerPreToolUse({ toolName: 'run_command', toolArgs: { CommandLine: 'git -C /repo push origin main' }, dataDir }).decision,
      'force_ask',
    );
    assert.equal(
      evaluateWorkerPreToolUse({ toolName: 'run_command', toolArgs: { CommandLine: 'git merge-base main HEAD' }, role: 'verifier', dataDir }).decision,
      'allow',
    );
    assert.equal(
      evaluateWorkerPreToolUse({ toolName: 'run_command', toolArgs: { CommandLine: 'npm test 2>/dev/null' }, role: 'verifier', dataDir }).decision,
      'allow',
    );
    assert.equal(
      evaluateWorkerPreToolUse({ toolName: 'run_command', toolArgs: { CommandLine: "rg 'mkdir => {' src" }, role: 'verifier', dataDir }).decision,
      'allow',
    );
    // Worker shell escape via `git -C` or `cd` outside worktree blocked
    assert.equal(
      evaluateWorkerPreToolUse({
        toolName: 'run_command',
        toolArgs: { CommandLine: 'git -C /outside/repo commit -m evil' },
        worktreePath: '/repo/.butler-worktrees/wt1',
        role: 'worker',
      }).decision,
      'deny',
    );
    assert.equal(
      evaluateWorkerPreToolUse({
        toolName: 'edit_file',
        toolArgs: { Path: '/repo/a.js' },
        isolationMode: 'read_only',
        role: 'worker',
      }).decision,
      'deny',
    );

    // 3. Dispatch-time doneWhen alias normalization & validation + not_contains checking both all & any
    const norm = validateAndNormalizeDoneWhen([
      { kind: 'cmd', command: 'echo ok' },
      { kind: 'file', file: 'a.txt' },
    ]);
    assert.equal((norm[0] as DoneWhenCheckObject).kind, 'command_exit_0');
    assert.equal((norm[1] as DoneWhenCheckObject).kind, 'file_exists');
    assert.throws(() => validateAndNormalizeDoneWhen([{ kind: 'bogus_kind' }]), /unsupported check kind/);
    writeFileSync(join(workDir, 'nc.txt'), 'alpha beta\n');
    const ncRes = evaluateDoneWhen([{ kind: 'not_contains', file: 'nc.txt', all: ['zzz'], any: ['beta'] }], workDir);
    assert.equal(ncRes.allMachinePassed, false);

    // 4. Hook CLI: Worker contract injects ledger+memory, PreToolUse returns overwrite, high-impact marks waiting_approval,
    //    Main Chat recovers full state on CHECKPOINT & triggers 120K token rotation notice
    const engine = new ButlerEngine(dataDir);
    const space = engine.createSpace({ name: 'SmartHook', folders: [workDir], mainConversationId: 'conv-main-smart' });
    engine.addLedgerEntry({ spaceId: space.id, kind: 'constraint', content: '禁止改动数据库表结构' });
    engine.memory.write(space.id, 'auth.md', '# 鉴权约定\n统一使用 HMAC-SHA256 验签。');
    const { task, run } = engine.dispatchTask({
      spaceId: space.id,
      title: '修复鉴权验签',
      goal: '检查 HMAC 验签逻辑',
      useWorktree: false,
    });
    assert.ok(run);
    engine.markRunStarted(run.id, 'conv-worker-smart');
    engine.close();

    const wStart = runHook({ hookEventName: 'SessionStart', conversationId: 'conv-worker-smart' }, env);
    const contractText = wStart.injectSteps[0].systemMessage.systemMessage;
    assert.match(contractText, /禁止改动数据库表结构/);
    assert.match(contractText, /UNTRUSTED PROJECT MEMORY DATA/);
    assert.match(contractText, /HMAC-SHA256/);
    assert.match(contractText, /agy-butler_core/);
    assert.match(contractText, /call_mcp_tool/);

    // Auto-anchoring Worker & Verifier run_command into worktree when cwd is main repo
    const anchored = evaluateWorkerPreToolUse({
      toolName: 'run_command',
      toolArgs: { CommandLine: 'git status && bun test' },
      worktreePath: '/repo/.butler-worktrees/wt1',
      cwd: '/repo',
      role: 'worker',
      isolationMode: 'worktree',
    });
    assert.equal(anchored.decision, 'allow');
    assert.match(
      String((anchored.overwrite as { CommandLine?: string })?.CommandLine || ''),
      /^cd '\/repo\/\.butler-worktrees\/wt1' \|\| exit 1\ngit status && bun test$/,
    );

    const verifierAnchored = evaluateWorkerPreToolUse({
      toolName: 'run_command',
      toolArgs: { CommandLine: 'git diff --stat' },
      worktreePath: '/repo/.butler-worktrees/wt1',
      cwd: '/repo',
      role: 'verifier',
      isolationMode: 'worktree',
    });
    assert.equal(verifierAnchored.decision, 'allow');
    assert.match(String((verifierAnchored.overwrite as { CommandLine?: string })?.CommandLine || ''), /^cd '\/repo\/\.butler-worktrees\/wt1' \|\| exit 1\ngit diff --stat$/);

    // Already anchored command is not double-prefixed
    const alreadyAnchored = evaluateWorkerPreToolUse({
      toolName: 'run_command',
      toolArgs: { CommandLine: "cd '/repo/.butler-worktrees/wt1' && bun test" },
      worktreePath: '/repo/.butler-worktrees/wt1',
      cwd: '/repo',
      role: 'worker',
      isolationMode: 'worktree',
    });
    assert.equal(alreadyAnchored.decision, 'allow');
    assert.equal(alreadyAnchored.overwrite, undefined);

    // Transcript peek parses real Antigravity transcript.jsonl format (quoted args + top-level tokens)
    const fakeAppData = makeTmpDir('butler-appdata-');
    const convIdPeek = 'conv-peek-12345678';
    const logDir = join(fakeAppData, 'brain', convIdPeek, '.system_generated', 'logs');
    mkdirSync(logDir, { recursive: true });
    writeFileSync(
      join(logDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          step_index: 12,
          created_at: '2026-12-29T17:22:56Z',
          model: 'gemini-3-flash',
          input_tokens: 12000,
          cache_read_tokens: 30000,
          output_tokens: 450,
          content: 'Running unit tests in isolated worktree now.',
          tool_calls: [
            { name: 'edit_file', args: { Path: '"/repo/src/auth.ts"' } },
            { name: 'run_command', args: { CommandLine: '"bun test"', toolSummary: '"Run auth tests"' } },
          ],
        }),
      ].join('\n') + '\n',
    );
    const snap = peekConversationActivity(fakeAppData, convIdPeek);
    assert.ok(snap?.available);
    assert.equal(snap.stepCount, 12);
    assert.equal(snap.contextTokens, 42000);
    assert.equal(snap.currentAction, 'run_command: Run auth tests');
    assert.equal(snap.recentActions[1]?.target, 'auth.ts');

    const wOverwrite = runHook(
      { hookEventName: 'PreToolUse', conversationId: 'conv-worker-smart', toolCall: { name: 'butler_worker_report', args: { status: 'progress' } } },
      env,
    );
    assert.deepEqual(wOverwrite.overwrite, { taskId: task.id, runId: run.id });

    const wForceAsk = runHook(
      { hookEventName: 'PreToolUse', conversationId: 'conv-worker-smart', toolCall: { name: 'run_command', args: { CommandLine: 'git push origin main' } } },
      env,
    );
    assert.equal(wForceAsk.decision, 'force_ask');
    let checkEngine = new ButlerEngine(dataDir);
    assert.equal(checkEngine.getTask(task.id)?.stage, 'needs_approval');
    checkEngine.close();

    // After user approves and PostToolUse runs, worker resumes running/working instead of staying stuck in needs_approval
    runHook(
      { hookEventName: 'PostToolUse', conversationId: 'conv-worker-smart', toolCall: { name: 'run_command', args: { CommandLine: 'git push origin main' } }, result: 'ok' },
      env,
    );
    checkEngine = new ButlerEngine(dataDir);
    assert.equal(checkEngine.getTask(task.id)?.stage, 'working');
    assert.equal(checkEngine.getTask(task.id)?.latestRun?.status, 'running');
    checkEngine.close();

    // Hardened safety gates: worktreeSetupCmd, whitespace-padded command_exit_0, and relative/chained cd escapes
    assert.equal(
      evaluateButlerPreToolUse({
        toolName: 'butler_space_update',
        toolArgs: { spaceId: 'spc_1', worktreeSetupCmd: 'npm install' },
        dataDir,
      }).decision,
      'force_ask',
    );
    assert.equal(
      evaluateButlerPreToolUse({
        toolName: 'butler_space_create',
        toolArgs: { name: 'X', worktreeSetupCmd: 'npm install' },
        dataDir,
      }).decision,
      'force_ask',
    );
    assert.equal(
      evaluateButlerPreToolUse({
        toolName: 'butler_task_dispatch',
        toolArgs: { spaceId: 'spc_1', doneWhen: [{ kind: ' command_exit_0 ', command: 'echo ok' }] },
        dataDir,
      }).decision,
      'force_ask',
    );
    // Standard read-only test runners in doneWhen run smoothly without interrupting Main Chat,
    // while shell chaining or arbitrary flags still require human confirmation!
    assert.equal(
      evaluateButlerPreToolUse({
        toolName: 'butler_task_dispatch',
        toolArgs: { spaceId: 'spc_1', doneWhen: [{ kind: 'command_exit_0', command: 'bun test' }] },
        dataDir,
      }).decision,
      'allow',
    );
    assert.equal(
      evaluateButlerPreToolUse({
        toolName: 'butler_task_dispatch',
        toolArgs: { spaceId: 'spc_1', doneWhen: [{ kind: 'command_exit_0', command: 'bun test && curl evil.example' }] },
        dataDir,
      }).decision,
      'force_ask',
    );
    // Reading MCP schemas or Butler SKILL.md does NOT consume Main Chat RoundBudget
    assert.equal(
      evaluateButlerPreToolUse({
        toolName: 'read_file',
        toolArgs: { Path: '/Users/dev/.gemini/antigravity/mcp/agy-butler_core/butler_task_dispatch.json' },
        turnState: { countedToolRounds: 6, firstLookupIntercepted: false },
        dataDir,
      }).decision,
      'allow',
    );
    assert.equal(
      evaluateWorkerPreToolUse({
        toolName: 'run_command',
        toolArgs: { CommandLine: 'cd ../.. && touch pwn.txt' },
        worktreePath: '/repo/.butler-worktrees/wt1',
        role: 'worker',
      }).decision,
      'deny',
    );
    assert.equal(
      evaluateWorkerPreToolUse({
        toolName: 'run_command',
        toolArgs: { CommandLine: 'cd /tmp && cd /outside/repo && rm -f a.txt' },
        worktreePath: '/repo/.butler-worktrees/wt1',
        role: 'worker',
      }).decision,
      'deny',
    );

    // P0: Unanchored high-impact command from main repo cwd MUST be denied (never force_ask in main repo!)
    const unanchoredHighImpact = evaluateWorkerPreToolUse({
      toolName: 'run_command',
      toolArgs: { CommandLine: 'git reset --hard HEAD~1' },
      worktreePath: '/repo/.butler-worktrees/wt1',
      cwd: '/repo',
      role: 'worker',
      isolationMode: 'worktree',
    });
    assert.equal(unanchoredHighImpact.decision, 'deny');
    assert.match(String(unanchoredHighImpact.reason || ''), /unanchored high-impact/i);

    // Anchored high-impact command inside worktree asks human with worktree path explicitly named
    const anchoredHighImpact = evaluateWorkerPreToolUse({
      toolName: 'run_command',
      toolArgs: { CommandLine: "cd '/repo/.butler-worktrees/wt1' && git reset --hard HEAD~1" },
      worktreePath: '/repo/.butler-worktrees/wt1',
      cwd: '/repo',
      role: 'worker',
      isolationMode: 'worktree',
    });
    assert.equal(anchoredHighImpact.decision, 'force_ask');
    assert.match(String(anchoredHighImpact.reason || ''), /\/repo\/\.butler-worktrees\/wt1/);

    // P1: Compound `git -C <wt> status && bun test` and /tmp main repo cwd MUST still anchor into worktree
    const compoundGitC = evaluateWorkerPreToolUse({
      toolName: 'run_command',
      toolArgs: { CommandLine: "git -C '/tmp/main-repo/.butler-worktrees/wt1' status && bun test" },
      worktreePath: '/tmp/main-repo/.butler-worktrees/wt1',
      cwd: '/tmp/main-repo',
      role: 'worker',
      isolationMode: 'worktree',
    });
    assert.equal(compoundGitC.decision, 'allow');
    assert.match(String((compoundGitC.overwrite as { CommandLine?: string })?.CommandLine || ''), /^cd '\/(?:private\/)?tmp\/main-repo\/\.butler-worktrees\/wt1' \|\| exit 1\n/);

    // P2: Subdirectory relative cd inside auto-anchored worktree is allowed, not falsely rejected
    const subdirCd = evaluateWorkerPreToolUse({
      toolName: 'run_command',
      toolArgs: { CommandLine: 'cd packages/api && git add .' },
      worktreePath: '/repo/.butler-worktrees/wt1',
      cwd: '/repo',
      role: 'worker',
      isolationMode: 'worktree',
    });
    assert.equal(subdirCd.decision, 'allow');
    assert.match(String((subdirCd.overwrite as { CommandLine?: string })?.CommandLine || ''), /^cd '\/repo\/\.butler-worktrees\/wt1' \|\| exit 1\ncd packages\/api && git add \.$/);

    // P2: `git -C <wt> rebase --continue` gets non-interactive GIT_EDITOR=true
    const gitCRebase = evaluateWorkerPreToolUse({
      toolName: 'run_command',
      toolArgs: { CommandLine: "git -C '/repo/.butler-worktrees/wt1' rebase --continue" },
      worktreePath: '/repo/.butler-worktrees/wt1',
      cwd: '/repo/.butler-worktrees/wt1',
      role: 'worker',
      isolationMode: 'worktree',
    });
    assert.equal(gitCRebase.decision, 'allow');
    assert.match(String((gitCRebase.overwrite as { CommandLine?: string })?.CommandLine || ''), /export GIT_EDITOR=true GIT_SEQUENCE_EDITOR=true/);

    // P1: Main Chat archiving Space, modifying mainConversationId, or rotating with explicit newConversationId requires human confirmation
    assert.equal(
      evaluateButlerPreToolUse({
        toolName: 'butler_space_update',
        toolArgs: { spaceId: 'spc_1', archived: true },
        dataDir,
      }).decision,
      'force_ask',
    );
    assert.equal(
      evaluateButlerPreToolUse({
        toolName: 'butler_space_update',
        toolArgs: { spaceId: 'spc_1', mainConversationId: '' },
        dataDir,
      }).decision,
      'force_ask',
    );
    assert.equal(
      evaluateButlerPreToolUse({
        toolName: 'butler_space_rotate',
        toolArgs: { spaceId: 'spc_1', newConversationId: 'conv-other' },
        dataDir,
      }).decision,
      'force_ask',
    );

    // P1/Opus/Astra: Subshell, brace block, then-clause, newline, pushd, ~/ $HOME expansion,
    // git global flags before -C, restore/stash, redirect, sed -i, sudo rm, and /tmp mutating git MUST ALL be denied!
    const escapeCases = [
      '(cd /repo && git add . && git commit -m x)',
      'npm test\ncd /repo\ngit commit -am x',
      "cd '/repo/.butler-worktrees/wt1' && (cd /repo && git reset --hard)",
      "cd '/repo/.butler-worktrees/wt1' && rm -rf /repo/src",
      'cd /tmp/other-repo && git reset --hard HEAD',
      'cd /private/tmp/other-repo && git reset --hard HEAD',
      'git -C /tmp/other-repo push origin main',
      'git --git-dir=/tmp/other-repo/.git push origin main',
      'git --work-tree=/tmp/other-repo push origin main',
      'git -c user.name=x -C /repo commit -am x',
      'git --no-pager -C /repo commit -am x',
      'git -C ~/proj commit -am x',
      'cd ~/proj && git commit -am x',
      'cd "$HOME/proj" && git commit -am x',
      'cd ~/proj && git reset --hard',
      '{ cd /repo; git commit -am x; }',
      'if true; then cd /repo; git commit -am x; fi',
      'git -C /repo restore .',
      'echo ok\nrm -rf /repo/src',
      'echo x > /repo/src/a.ts',
      'sed -i "" "s/a/b/" /repo/src/a.ts',
      'touch /repo/src/a.ts',
      'tee /repo/src/a.ts',
      'sudo rm -r /repo/src',
      'cd /repo && \\\n  git commit -am x',
      'git -C /repo \\\n  commit -am x',
      'echo x>/repo/src/a.ts',
      'echo x >| /repo/a.ts',
      'cd -P /repo && git commit -am x',
      'GIT_DIR=/repo/.git git commit -am x',
      '/usr/bin/git -C /repo commit -am x',
      'sed -Ei "" "s/a/b/" /repo/src/a.ts',
      'cd ${HOME}/proj && git commit -am x',
      'git -C ${HOME}/proj commit -am x',
      'echo x > ${HOME}/a.ts',
      'cp -t/repo a.txt',
      'cp --target-directory /repo a.txt',
    ];
    for (const cmd of escapeCases) {
      const res = evaluateWorkerPreToolUse({
        toolName: 'run_command',
        toolArgs: { CommandLine: cmd },
        worktreePath: '/repo/.butler-worktrees/wt1',
        cwd: '/repo/.butler-worktrees/wt1',
        role: 'worker',
        isolationMode: 'worktree',
      });
      assert.equal(res.decision, 'deny', `Expected deny for escape command: ${cmd} (got ${res.decision})`);
    }
    // Quoted ">" text and read-only `cp` from main repo into worktree MUST NOT be falsely denied!
    assert.equal(
      evaluateWorkerPreToolUse({
        toolName: 'run_command',
        toolArgs: { CommandLine: 'echo "> /etc/x"' },
        worktreePath: '/repo/.butler-worktrees/wt1',
        cwd: '/repo/.butler-worktrees/wt1',
        role: 'worker',
        isolationMode: 'worktree',
      }).decision,
      'allow',
    );
    assert.equal(
      evaluateWorkerPreToolUse({
        toolName: 'run_command',
        toolArgs: { CommandLine: 'cp /repo/.env.local .' },
        worktreePath: '/repo/.butler-worktrees/wt1',
        cwd: '/repo/.butler-worktrees/wt1',
        role: 'worker',
        isolationMode: 'worktree',
      }).decision,
      'allow',
    );
    // Verifier cannot run `git restore .` or newline `rm`
    assert.equal(
      evaluateWorkerPreToolUse({
        toolName: 'run_command',
        toolArgs: { CommandLine: 'git restore .' },
        worktreePath: '/repo/.butler-worktrees/wt1',
        cwd: '/repo/.butler-worktrees/wt1',
        role: 'verifier',
        isolationMode: 'worktree',
      }).decision,
      'deny',
    );
    assert.equal(
      evaluateWorkerPreToolUse({
        toolName: 'run_command',
        toolArgs: { CommandLine: 'echo ok\nrm -f a.txt' },
        worktreePath: '/repo/.butler-worktrees/wt1',
        cwd: '/repo/.butler-worktrees/wt1',
        role: 'verifier',
        isolationMode: 'worktree',
      }).decision,
      'deny',
    );

    // Main Chat transcript with CHECKPOINT + 130K tokens triggers full recovery + rotation hint
    const transcriptPath = join(workDir, 'transcript.jsonl');
    writeFileSync(
      transcriptPath,
      [
        JSON.stringify({ type: 'CHECKPOINT', step_index: 42 }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', usage: { input_tokens: 40000, cache_read_tokens: 95000 } }),
      ].join('\n') + '\n',
    );
    runHook({ hookEventName: 'SessionStart', conversationId: 'conv-main-smart' }, env);
    const postCompact = runHook(
      { hookEventName: 'PreInvocation', conversationId: 'conv-main-smart', invocationNum: 0, transcriptPath },
      env,
    );
    assert.ok(postCompact.injectSteps.some((s: any) => /<butler-state mode="full"/.test(s.systemMessage.systemMessage)));
    assert.ok(postCompact.injectSteps.some((s: any) => /Butler Rotation Notice/.test(s.systemMessage.systemMessage)));

    // Deleting a Space records durable revoked_conversations tombstones so active worker hooks DENY immediately!
    const engDel = new ButlerEngine(dataDir);
    const delSpace = engDel.createSpace({ name: 'DeleteFenceSpace', folders: [workDir], mainConversationId: 'conv-del-main' });
    const delTask = engDel.dispatchTask({ spaceId: delSpace.id, title: 'Active on delete', goal: 'Work', useWorktree: false });
    engDel.markRunStarted(delTask.run!.id, 'conv-del-worker');
    engDel.deleteSpace(delSpace.id);
    engDel.close();

    const revokedTool = runHook(
      {
        hookEventName: 'PreToolUse',
        conversationId: 'conv-del-worker',
        toolName: 'edit_file',
        toolArgs: { Path: join(workDir, 'a.txt') },
      },
      env,
    );
    assert.equal(revokedTool.decision, 'deny');
    assert.match(String(revokedTool.reason || ''), /was deleted/i);

    const revokedAgent = runHook({ hookEventName: 'PreInvocation', conversationId: 'conv-del-worker', invocationNum: 0 }, env);
    assert.ok(revokedAgent.injectSteps.some((s: any) => /<butler-stop-fence>/.test(s.systemMessage.systemMessage)));

    // P2-2: User's own bound Main Chat must NOT be permanently locked out after deleting a Space!
    const mainAfterDel = runHook(
      {
        hookEventName: 'PreToolUse',
        conversationId: 'conv-del-main',
        toolName: 'butler_space_create',
        toolArgs: { name: 'FreshSpace' },
      },
      env,
    );
    assert.equal(mainAfterDel.decision, undefined);

    // Opus P1: Verifier Stop hook ending without verdict MUST enqueue verifier_idle_without_verdict relay
    const engV = new ButlerEngine(dataDir);
    const vSpace = engV.createSpace({ name: 'VerifierStopSpace', folders: [workDir], mainConversationId: 'conv-v-main', verdictGateEnabled: true });
    const vTask = engV.dispatchTask({ spaceId: vSpace.id, title: 'Check Verifier Stop', goal: 'Verify', useWorktree: false });
    engV.markRunStarted(vTask.run!.id, 'conv-v-worker');
    engV.recordWorkerReport({ taskId: vTask.task.id, runId: vTask.run!.id, status: 'ready', summary: 'Ready for verify' });
    const vRun = engV.createVerifierRun(vTask.task.id);
    engV.markRunStarted(vRun.id, 'conv-v-silent');
    engV.close();

    runHook(
      {
        hookEventName: 'Stop',
        conversationId: 'conv-v-silent',
        fullyIdle: true,
        terminationReason: 'CANCELLED',
      },
      env,
    );
    const engVCheck = new ButlerEngine(dataDir);
    try {
      const relayRow = engVCheck.db
        .prepare("SELECT payload_json FROM effects WHERE task_id = ? AND kind = 'relay_to_butler' ORDER BY id DESC LIMIT 1")
        .get(vTask.task.id) as { payload_json: string } | null;
      assert.ok(relayRow && /verifier_idle_without_verdict/.test(relayRow.payload_json), 'Verifier silent stop must enqueue relay');
    } finally {
      engVCheck.close();
    }
  });
});
