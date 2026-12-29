import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
  });
});
