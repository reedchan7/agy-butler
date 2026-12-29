import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { afterEach, describe, it } from 'bun:test';
import { ButlerEngine, LEDGER_CLOSED_GRACE_MS, STALL_IDLE_MS } from '../lib/engine.ts';

function initGitRepo(repoDir: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'pipe' });
  writeFileSync(join(repoDir, 'shared.txt'), 'line-1\nline-2\n');
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'pipe' });
}

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'butler-engine-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('ButlerEngine core invariants', () => {
  it('signs Space folders with HMAC-SHA256 and detects SQLite tampering', () => {
    const dir = makeTmpDir();
    const repoDir = makeTmpDir();
    const engine = new ButlerEngine(dir);
    try {
      const space = engine.createSpace({
        name: 'Payments',
        folders: [repoDir],
        mainConversationId: 'conv-main-1',
      });
      assert.equal(space.folders.length, 1);
      assert.equal(space.folders[0]!.verified, true);
      assert.equal(space.verifiedPrimaryFolder, space.folders[0]!.path);

      // Tamper folder_path directly in SQLite without valid MAC
      engine.db.prepare('UPDATE space_folders SET folder_path = ? WHERE space_id = ?').run('/etc', space.id);
      const reloaded = engine.getSpace(space.id);
      assert.ok(reloaded);
      assert.equal(reloaded.folders[0]!.verified, false);
      assert.equal(reloaded.verifiedPrimaryFolder, '');
    } finally {
      engine.close();
    }
  });

  it('enforces idempotency, successor takeover, waiting slot yield, and +1 human emergency slot', () => {
    const dir = makeTmpDir();
    let now = 1_700_000_000_000;
    const engine = new ButlerEngine(dir, { now: () => now });
    try {
      const space = engine.createSpace({ name: 'Core', maxWorkers: 1 });
      const d1 = engine.dispatchTask({
        spaceId: space.id,
        title: 'Task A',
        goal: 'Build A',
        requestId: 'req-a',
        useWorktree: false,
      });
      assert.equal(d1.deduplicated, false);
      assert.ok(d1.run);

      // Duplicate requestId returns existing task
      const d1Dup = engine.dispatchTask({
        spaceId: space.id,
        title: 'Task A dup',
        goal: 'Build A',
        requestId: 'req-a',
        useWorktree: false,
      });
      assert.equal(d1Dup.deduplicated, true);
      assert.equal(d1Dup.task.id, d1.task.id);

      // Start Task A -> consumes the single normal slot
      engine.markRunStarted(d1.run.id, 'conv-a');
      assert.equal(engine.canAcquireSlot(space.id).ok, false);
      assert.equal(engine.canAcquireSlot(space.id, { humanPriority: true }).ok, true);

      // Task A asks human -> yields slot immediately!
      engine.markRunWaiting(d1.run.id, 'waiting_answer', { question: 'Use v1 or v2?' });
      assert.equal(engine.getTask(d1.task.id)?.stage, 'needs_answer');
      assert.equal(engine.getSlotStats(space.id).normalUsed, 0);
      assert.equal(engine.getSlotStats(space.id).waitingYielded, 1);

      // Task B takes the freed normal slot
      const d2 = engine.dispatchTask({ spaceId: space.id, title: 'Task B', goal: 'Build B', useWorktree: false });
      assert.ok(d2.run);
      engine.markRunStarted(d2.run.id, 'conv-b');
      assert.equal(engine.canAcquireSlot(space.id).ok, false);

      // Human answers Task A -> queues deliver_input while Task B holds the normal slot
      now += 1000;
      const answered = engine.answerHumanQuestion(d1.task.id, 'Use v2');
      assert.equal(answered.stage, 'queued');
      assert.equal(engine.canAcquireSlot(space.id, { humanPriority: true }).usesHumanSlot, true);

      // Successor takeover closes Task B
      const d3 = engine.dispatchTask({
        spaceId: space.id,
        title: 'Task B v2',
        goal: 'Supersede B',
        takesOverTaskId: d2.task.id,
        useWorktree: false,
      });
      const oldB = engine.getTask(d2.task.id);
      assert.ok(oldB);
      assert.equal(oldB.stage, 'ended');
      assert.equal(oldB.outcome, 'taken_over');
      assert.equal(oldB.successorTaskId, d3.task.id);
    } finally {
      engine.close();
    }
  });

  it('enforces the two-step Verdict Gate before closing completed tasks', () => {
    const dir = makeTmpDir();
    const workDir = makeTmpDir();
    writeFileSync(join(workDir, 'out.txt'), 'ok-marker\n');
    const engine = new ButlerEngine(dir);
    try {
      const space = engine.createSpace({ name: 'Strict', folders: [workDir], verdictGateEnabled: true });
      const { task, run } = engine.dispatchTask({
        spaceId: space.id,
        title: 'Verified change',
        goal: 'Produce out.txt',
        doneWhen: [{ kind: 'contains', file: 'out.txt', text: 'ok-marker' }],
        useWorktree: false,
      });
      assert.ok(run);
      engine.markRunStarted(run.id, 'conv-v1');

      const rep = engine.recordWorkerReport({
        taskId: task.id,
        runId: run.id,
        status: 'ready',
        summary: 'Created out.txt',
        artifacts: [{ name: 'out.txt', filePath: join(workDir, 'out.txt') }],
      });
      assert.equal(rep.doneCheckResult?.allMachinePassed, true);
      assert.equal(rep.shouldTriggerVerifier, true);
      assert.equal(rep.task.verdictStatus, 'pending');

      // Blocked before verdict exists
      assert.throws(() => engine.closeTask(task.id, { outcome: 'completed' }), /Verdict Gate blocked/);

      // Verifier passes, still blocked until Butler explicitly claims verdict
      engine.recordVerdict({ taskId: task.id, verdict: 'passed', summary: 'All checks verified', findings: ['out.txt OK'] });
      assert.throws(() => engine.closeTask(task.id, { outcome: 'completed' }), /butler_verdict_claim/);

      // After claiming verdict, retryTask clears stale verdict & keeps latestRun pinned to worker (not verifier)
      engine.claimVerdict(task.id);
      const vRun = engine.createVerifierRun(task.id);
      engine.markRunStarted(vRun.id, 'conv-verifier-only');
      assert.equal(engine.getTask(task.id)?.latestRun?.conversationId, 'conv-v1');
      assert.equal(engine.getTask(task.id)?.latestVerifierRun?.conversationId, 'conv-verifier-only');

      // Re-record verdict and close cleanly
      engine.recordVerdict({ taskId: task.id, verdict: 'passed', summary: 'All checks verified', findings: ['out.txt OK'] });
      engine.claimVerdict(task.id);
      const closed = engine.closeTask(task.id, { outcome: 'completed' });
      assert.equal(closed.stage, 'ended');
      assert.equal(closed.outcome, 'completed');

      // Reopening via retryTask clears stale done_when & verdict so task cannot close without re-verification
      const retried = engine.retryTask(task.id, { instruction: 'Re-check edge case' });
      assert.equal(engine.getTask(task.id)?.verdictStatus, null);
      assert.throws(() => engine.closeTask(task.id, { outcome: 'completed' }), /Acceptance Gate blocked/);
      engine.markRunStarted(retried.run.id, 'conv-v2');
      engine.recordWorkerReport({ taskId: task.id, runId: retried.run.id, status: 'ready', summary: 'Re-checked' });
      assert.throws(() => engine.closeTask(task.id, { outcome: 'completed' }), /Verdict Gate blocked/);
    } finally {
      engine.close();
    }
  });

  it('tracks Working-State Ledger supersede, TTL expiry, and 7-day grace window', () => {
    const dir = makeTmpDir();
    let now = 1_700_000_000_000;
    const engine = new ButlerEngine(dir, { now: () => now });
    try {
      const space = engine.createSpace({ name: 'LedgerSpace' });
      const e1 = engine.addLedgerEntry({ spaceId: space.id, kind: 'constraint', content: 'No schema change' });
      const e2 = engine.addLedgerEntry({
        spaceId: space.id,
        kind: 'constraint',
        content: 'Schema migration allowed Friday',
        supersedesId: e1.id,
      });
      const e3 = engine.addLedgerEntry({ spaceId: space.id, kind: 'correction', content: 'Temp freeze', ttlMs: 5000 });

      let list = engine.listLedger(space.id);
      assert.equal(list.find((e) => e.id === e1.id)?.status, 'superseded');
      assert.equal(list.find((e) => e.id === e2.id)?.status, 'active');
      assert.equal(list.find((e) => e.id === e3.id)?.status, 'active');

      // Advance past TTL -> e3 auto-closes, still shown in 7-day grace
      now += 6000;
      list = engine.listLedger(space.id);
      assert.equal(list.find((e) => e.id === e3.id)?.status, 'done');

      // Advance beyond 7-day grace -> closed entries drop off
      now += LEDGER_CLOSED_GRACE_MS + 10_000;
      list = engine.listLedger(space.id);
      assert.equal(list.length, 1);
      assert.equal(list[0]!.id, e2.id);
    } finally {
      engine.close();
    }
  });

  it('injects full then zero-on-unchanged then minimal delta state blocks', () => {
    const dir = makeTmpDir();
    const engine = new ButlerEngine(dir);
    try {
      const space = engine.createSpace({ name: 'DeltaSpace', mainConversationId: 'conv-main-delta' });
      const first = engine.buildButlerStateBlock('conv-main-delta');
      assert.ok(first);
      assert.match(first, /<butler-state mode="full"/);

      // Unchanged -> returns null (zero KV cache pollution)
      assert.equal(engine.buildButlerStateBlock('conv-main-delta'), null);

      // Dispatch task -> returns delta with only the changed task
      const { task } = engine.dispatchTask({ spaceId: space.id, title: 'Fix auth', goal: 'Fix', useWorktree: false });
      const delta = engine.buildButlerStateBlock('conv-main-delta');
      assert.ok(delta);
      assert.match(delta, /<butler-state mode="delta"/);
      assert.match(delta, new RegExp(task.id));

      // Next unchanged call returns null again
      assert.equal(engine.buildButlerStateBlock('conv-main-delta'), null);

      // Add then resolve ledger entry -> delta emits resolved_ledger
      const e = engine.addLedgerEntry({ spaceId: space.id, kind: 'constraint', content: 'Temp rule' });
      const changedBlock = engine.buildButlerStateBlock('conv-main-delta');
      assert.ok(changedBlock);
      assert.match(changedBlock, /changed_ledger/);
      engine.resolveLedgerEntry(e.id, 'done');
      const resolvedBlock = engine.buildButlerStateBlock('conv-main-delta');
      assert.ok(resolvedBlock);
      assert.match(resolvedBlock, new RegExp(`resolved_ledger: ${e.id}`));
    } finally {
      engine.close();
    }
  });

  it('enforces passedInPause auto-disable for one-shot routines and stall detection', () => {
    const dir = makeTmpDir();
    let now = Date.UTC(2026, 0, 1, 9, 0, 0);
    const engine = new ButlerEngine(dir, { now: () => now });
    try {
      const space = engine.createSpace({ name: 'PauseSpace' });
      const oneShot = engine.createRoutine({
        spaceId: space.id,
        name: 'OneShot',
        prompt: 'Check release',
        runOnceAtMs: now + 60_000,
      });
      const recurring = engine.createRoutine({
        spaceId: space.id,
        name: 'Hourly',
        prompt: 'Hourly check',
        cronExpr: '0 * * * *',
        timezone: 'UTC',
      });

      // Pause Space, advance 2 hours
      engine.setSpacePaused(space.id, true);
      now += 2 * 60 * 60 * 1000;
      assert.equal(engine.collectDueRoutines().length, 0);

      // Resume Space: oneShot is auto-disabled, recurring advances to next future hour
      const resumed = engine.setSpacePaused(space.id, false);
      assert.deepEqual(resumed.expiredOneShots, [oneShot.id]);
      const routines = engine.listRoutines(space.id);
      const rOne = routines.find((r) => r.id === oneShot.id);
      const rRec = routines.find((r) => r.id === recurring.id);
      assert.ok(rOne && rRec);
      assert.equal(rOne.enabled, false);
      assert.equal(rOne.endedReason, 'auto_disabled_paused_expired');
      assert.ok(rRec.nextRunAtMs && rRec.nextRunAtMs > now);

      // Idempotent resume on unpaused Space is a no-op (never kills newly-due one-shot)
      const noopResume = engine.setSpacePaused(space.id, false);
      assert.deepEqual(noopResume.expiredOneShots, []);

      // Re-enabling expired one-shot is rejected
      assert.throws(() => engine.toggleRoutine(oneShot.id, true), /Cannot re-enable expired one-shot/);

      // Stall detection skips waiting runs and flags idle running workers after 10m
      const { run } = engine.dispatchTask({ spaceId: space.id, title: 'Slow worker', goal: 'Run', useWorktree: false });
      assert.ok(run);
      engine.markRunStarted(run.id, 'conv-slow');
      now += STALL_IDLE_MS + 1000;
      const stalls = engine.detectStalls();
      assert.equal(stalls.length, 1);
      assert.equal(stalls[0]!.runId, run.id);
    } finally {
      engine.close();
    }
  });

  it('supports rotation checkpoints, effects backoff/dead-letter, and online VACUUM INTO backup', () => {
    const dir = makeTmpDir();
    let now = 1_700_000_000_000;
    const engine = new ButlerEngine(dir, { now: () => now });
    try {
      const space = engine.createSpace({ name: 'RotateSpace', mainConversationId: 'conv-old' });
      const md = engine.buildRotationCheckpoint(space.id, '- Decided on SQLite WAL');
      assert.match(md, /## 1\. Goal/);
      assert.match(md, /## 8\. Critical Context & Relevant Files/);
      engine.recordMainChatRotation(space.id, {
        oldConversationId: 'conv-old',
        newConversationId: 'conv-new',
        checkpointMarkdown: md,
      });
      assert.equal(engine.getSpace(space.id)?.mainConversationId, 'conv-new');

      // Effects backoff & health alert on 3rd failure
      engine.enqueueEffect({ kind: 'launch_worker', dedupeKey: 'k1', spaceId: space.id, maxAttempts: 3 });
      for (let i = 0; i < 3; i++) {
        const claimed = engine.claimDueEffects('w1');
        assert.equal(claimed.length, 1);
        engine.failEffect(claimed[0]!.id, 'simulated failure');
        now += 120_000;
      }
      assert.equal(engine.claimDueEffects('w1').length, 0); // dead-lettered
      const health = engine.listHealth().find((h) => h.key === 'effect:launch_worker');
      assert.equal(health?.status, 'error');

      // Online backup produces valid SQLite DB
      const bak = engine.store.createBackup('test');
      assert.equal(existsSync(bak.path), true);
      const bakDb = new Database(bak.path, { readonly: true });
      const countRow = bakDb.query('SELECT COUNT(*) AS c FROM spaces').get() as { c: number };
      bakDb.close();
      assert.equal(countRow.c, 1);
    } finally {
      engine.close();
    }
  });

  it('guarantees unique worktrees for identical/Chinese titles and refuses silent fallback on non-Git dirs', () => {
    const dataDir = makeTmpDir();
    const repoDir = makeTmpDir();
    const plainDir = makeTmpDir();
    initGitRepo(repoDir);
    const engine = new ButlerEngine(dataDir);
    try {
      const gitSpace = engine.createSpace({ name: 'GitRepo', folders: [repoDir] });
      const titles = [
        '重构支付核心模块并补齐幂等测试一',
        '重构支付核心模块并补齐幂等测试二',
        'Very long identical English title prefix that exceeds thirty six chars A',
        'Very long identical English title prefix that exceeds thirty six chars B',
        '修复登录态',
        '修复登录态',
      ];
      const worktrees = new Set<string>();
      const branches = new Set<string>();
      for (const title of titles) {
        const res = engine.dispatchTask({ spaceId: gitSpace.id, title, goal: `Goal for ${title}` });
        assert.equal(res.task.isolationMode, 'worktree');
        assert.ok(res.task.worktreePath && existsSync(res.task.worktreePath));
        assert.ok(res.task.baseSha.length >= 7);
        worktrees.add(res.task.worktreePath);
        branches.add(res.task.branchName);
      }
      assert.equal(worktrees.size, 6);
      assert.equal(branches.size, 6);

      // Non-Git directory MUST fail loudly in worktree mode (no silent downgrade)
      const nonGitSpace = engine.createSpace({ name: 'PlainDir', folders: [plainDir] });
      assert.throws(
        () => engine.dispatchTask({ spaceId: nonGitSpace.id, title: 'Need isolation', goal: 'Edit', isolationMode: 'worktree' }),
        /Worktree isolation failed/,
      );
      // Explicit read_only succeeds cleanly on non-Git dir
      const ro = engine.dispatchTask({ spaceId: nonGitSpace.id, title: 'Read only', goal: 'Audit', isolationMode: 'read_only' });
      assert.equal(ro.task.isolationMode, 'read_only');
    } finally {
      engine.close();
    }
  });

  it('enforces clean commits, real Git diff, merge conflict preview, landing cleanup, and verdict SHA pinning', () => {
    const dataDir = makeTmpDir();
    const repoDir = makeTmpDir();
    initGitRepo(repoDir);
    const engine = new ButlerEngine(dataDir);
    try {
      const space = engine.createSpace({ name: 'Delivery', folders: [repoDir], verdictGateEnabled: true });
      const d1 = engine.dispatchTask({
        spaceId: space.id,
        title: 'Task One',
        goal: 'Update shared.txt line 1',
        writeScopes: ['shared.txt'],
      });
      const d2 = engine.dispatchTask({
        spaceId: space.id,
        title: 'Task Two',
        goal: 'Also touch shared.txt',
        writeScopes: ['shared.txt'],
      });
      assert.ok(d1.run && d2.run);
      // Overlapping writeScopes detected upfront!
      assert.equal(d2.scopeConflicts.length, 1);
      assert.equal(d2.scopeConflicts[0]!.taskId, d1.task.id);

      engine.markRunStarted(d1.run.id, 'conv-d1');
      engine.markRunStarted(d2.run.id, 'conv-d2');

      // Dirty worktree rejected on ready
      writeFileSync(join(d1.task.worktreePath, 'shared.txt'), 'task-one-line-1\nline-2\n');
      const dirtyRep = engine.recordWorkerReport({ taskId: d1.task.id, runId: d1.run.id, status: 'ready', summary: 'Forgot commit' });
      assert.equal(dirtyRep.completionAccepted, false);
      assert.equal(dirtyRep.errorCode, 'UNCOMMITTED_CHANGES');
      assert.ok(dirtyRep.dirtyFiles?.includes('shared.txt'));

      // Clean commit accepted -> real Git diff & Verdict pending excluded from needsMe
      execFileSync('git', ['add', 'shared.txt'], { cwd: d1.task.worktreePath, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'task one edit'], { cwd: d1.task.worktreePath, stdio: 'pipe' });
      const cleanRep = engine.recordWorkerReport({
        taskId: d1.task.id,
        runId: d1.run.id,
        status: 'ready',
        headline: '已更新 shared.txt 第一行',
        changed: ['将 line-1 更新为 task-one-line-1'],
        verified: 'git diff 已核对',
        learnings: ['shared.txt 由主流程消费，修改需同步核对'],
      });
      assert.equal(cleanRep.completionAccepted, true);
      assert.equal(cleanRep.task.verdictStatus, 'pending');
      assert.equal(engine.getOverview({ spaceId: space.id }).counts.needsMe, 0);

      // getTaskDiff returns real insertions/deletions & patch
      const diff1 = engine.getTaskDiff(d1.task.id);
      assert.equal(diff1.ok, true);
      assert.equal(diff1.changedFiles.length, 1);
      assert.equal(diff1.aheadCommits, 1);
      assert.match(diff1.patch, /task-one-line-1/);

      // Verdict passed pins verdictHeadSha; post-verdict commit invalidates close!
      engine.recordVerdict({ taskId: d1.task.id, verdict: 'passed', summary: 'Looks good' });
      engine.claimVerdict(d1.task.id);
      writeFileSync(join(d1.task.worktreePath, 'sneaky.txt'), 'post-verdict\n');
      assert.throws(() => engine.closeTask(d1.task.id, { outcome: 'completed' }), /worktree changed after verdict/);
      rmSync(join(d1.task.worktreePath, 'sneaky.txt'));

      // Merge preview clean -> landTask('merge') lands onto main & removes worktree + branch
      const prev1 = engine.landTask(d1.task.id, { action: 'preview' });
      assert.equal(prev1.cleanMerge, true);
      const wt1Path = d1.task.worktreePath;
      const land1 = engine.landTask(d1.task.id, { action: 'merge', strategy: 'squash', cleanupWorktree: true });
      assert.equal(land1.ok, true);
      assert.ok(land1.landedSha && land1.landedSha.length >= 7);
      assert.equal(existsSync(wt1Path), false);
      assert.match(readFileSync(join(repoDir, 'shared.txt'), 'utf8'), /task-one-line-1/);
      assert.equal(land1.notifiedOverlaps?.length, 1); // notified d2!

      // Conflicting commit on d2 -> landTask('preview') detects exact conflict without touching main
      writeFileSync(join(d2.task.worktreePath, 'shared.txt'), 'task-two-conflict\nline-2\n');
      execFileSync('git', ['add', 'shared.txt'], { cwd: d2.task.worktreePath, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'task two edit'], { cwd: d2.task.worktreePath, stdio: 'pipe' });
      const prev2 = engine.landTask(d2.task.id, { action: 'preview' });
      assert.equal(prev2.cleanMerge, false);
      assert.ok(prev2.conflictFiles?.includes('shared.txt'));

      // Consolidate learnings from d1 into learnings.md, search via FTS5/CJK, then forget & scrub!
      const cons = engine.consolidateMemory(space.id);
      assert.equal(cons.consolidated, 1);
      const searchHit = engine.memory.search(space.id, '主流程');
      assert.ok(searchHit.hits.some((h) => h.file === 'learnings.md'));
      const forgetRes = engine.memory.forget(space.id, '主流程', '已废弃');
      assert.equal(forgetRes.ok, true);
      assert.ok((forgetRes.scrubbedLines ?? 0) >= 1);
      assert.equal(engine.memory.search(space.id, '主流程').hits.length, 0);
    } finally {
      engine.close();
    }
  });

  it('supports follow-ups on ended runs, true stop cancellation, late report rejection, dependencies, and DB lease', () => {
    const dataDir = makeTmpDir();
    let now = 1_700_000_000_000;
    const engine = new ButlerEngine(dataDir, { now: () => now });
    try {
      // DB watchdog lease acquire & expiry takeover
      const l1 = engine.acquireOrRenewWatchdogLease('owner-1', 1001, 10_000);
      assert.equal(l1.acquired, true);
      const l2 = engine.acquireOrRenewWatchdogLease('owner-2', 1002, 10_000);
      assert.equal(l2.acquired, false);
      now += 12_000;
      const l2Takeover = engine.acquireOrRenewWatchdogLease('owner-2', 1002, 10_000);
      assert.equal(l2Takeover.acquired, true);

      const space = engine.createSpace({ name: 'Lifecycle' });
      const parent = engine.dispatchTask({ spaceId: space.id, title: 'Parent', goal: 'First', useWorktree: false });
      const child = engine.dispatchTask({
        spaceId: space.id,
        title: 'Child',
        goal: 'After parent',
        dependsOn: [parent.task.id],
        useWorktree: false,
      });
      assert.ok(parent.run && child.run);
      assert.equal(engine.checkDependencies(child.task.id).ready, false);

      // Parent finishes -> sendToTask on ended run opens fresh Run (gen 2) on same conversation!
      engine.markRunStarted(parent.run.id, 'conv-parent');
      engine.recordWorkerReport({ taskId: parent.task.id, runId: parent.run.id, status: 'ready', summary: 'Done v1' });
      assert.equal(engine.getTask(parent.task.id)?.latestRun?.status, 'ended');

      const sent = engine.sendToTask(parent.task.id, 'Please add edge test');
      assert.equal(sent.stage, 'queued');
      assert.equal(sent.latestRun?.status, 'pending');
      assert.equal(sent.latestRun?.generation, 2);
      assert.equal(sent.latestRun?.conversationId, 'conv-parent');

      // Cancelling child enqueues stop_worker & blocks late reports
      engine.markRunStarted(child.run.id, 'conv-child');
      engine.closeTask(child.task.id, { outcome: 'cancelled', summary: 'No longer needed' });
      const stopEffects = engine.db.prepare("SELECT * FROM effects WHERE kind = 'stop_worker' AND task_id = ?").all(child.task.id);
      assert.equal(stopEffects.length, 1);
      assert.throws(
        () => engine.recordWorkerReport({ taskId: child.task.id, status: 'ready', summary: 'Late ghost report' }),
        /already ended/,
      );
    } finally {
      engine.close();
    }
  });

  it('keeps run alive on retryable acceptance failure and enforces verdictHeadSha & local branch on landTask', () => {
    const dataDir = makeTmpDir();
    const repoDir = makeTmpDir();
    initGitRepo(repoDir);
    const engine = new ButlerEngine(dataDir);
    try {
      const space = engine.createSpace({ name: 'Hardening', folders: [repoDir], verdictGateEnabled: true });
      const d = engine.dispatchTask({
        spaceId: space.id,
        title: 'Gate test',
        goal: 'Create marker.txt',
        doneWhen: [{ kind: 'file_exists', file: 'marker.txt' }],
      });
      assert.ok(d.run);
      engine.markRunStarted(d.run.id, 'conv-gate');

      // Missing marker.txt -> ACCEPTANCE_FAILED must NOT end the run (worker stays unlocked to fix & re-report)
      const failRep = engine.recordWorkerReport({ taskId: d.task.id, runId: d.run.id, status: 'ready', summary: 'Forgot marker' });
      assert.equal(failRep.completionAccepted, false);
      assert.equal(engine.getTask(d.task.id)?.stage, 'working');
      assert.equal(engine.getTask(d.task.id)?.latestRun?.status, 'running');

      // Fix, commit, re-report ready -> passes machine checks and awaits verdict
      writeFileSync(join(d.task.worktreePath, 'marker.txt'), 'ok\n');
      execFileSync('git', ['add', 'marker.txt'], { cwd: d.task.worktreePath, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'add marker'], { cwd: d.task.worktreePath, stdio: 'pipe' });
      const okRep = engine.recordWorkerReport({ taskId: d.task.id, runId: d.run.id, status: 'ready', summary: 'Fixed marker' });
      assert.equal(okRep.completionAccepted, true);

      // Verifier passes, then a post-verdict clean commit is added -> landTask(merge) MUST block it!
      engine.recordVerdict({ taskId: d.task.id, verdict: 'passed', summary: 'Verified' });
      writeFileSync(join(d.task.worktreePath, 'extra.txt'), 'unverified\n');
      execFileSync('git', ['add', 'extra.txt'], { cwd: d.task.worktreePath, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'post-verdict commit'], { cwd: d.task.worktreePath, stdio: 'pipe' });
      assert.throws(() => engine.landTask(d.task.id, { action: 'merge' }), /branch HEAD changed after verdict/);

      // Re-verify new HEAD, reject non-local targetRef, then land onto local main
      engine.recordVerdict({ taskId: d.task.id, verdict: 'passed', summary: 'Re-verified' });
      assert.throws(() => engine.landTask(d.task.id, { action: 'merge', targetRef: 'HEAD' }), /not a local branch/);
      const landed = engine.landTask(d.task.id, { action: 'merge', targetRef: 'main' });
      assert.equal(landed.ok, true);
      // Re-landing already ended task is blocked
      assert.throws(() => engine.landTask(d.task.id, { action: 'merge', targetRef: 'main' }), /already ended/);
    } finally {
      engine.close();
    }
  });
});
