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

  it('invalidates finished conflicting siblings on land, dispatches one-click rebase, and supports archive/restore Space', () => {
    const dataDir = makeTmpDir();
    const repoDir = makeTmpDir();
    initGitRepo(repoDir);
    const engine = new ButlerEngine(dataDir);
    try {
      const space = engine.createSpace({ name: '并行协作空间', folders: [repoDir], mainConversationId: 'conv-main-p' });
      const tA = engine.dispatchTask({ spaceId: space.id, title: '任务 A', goal: 'Edit shared', writeScopes: ['shared.txt'] });
      const tB = engine.dispatchTask({ spaceId: space.id, title: '任务 B', goal: 'Also edit shared', writeScopes: ['shared.txt'] });
      assert.ok(tA.run && tB.run);
      engine.markRunStarted(tA.run.id, 'conv-a');
      engine.markRunStarted(tB.run.id, 'conv-b');

      // Both commit conflicting changes and finish into awaiting_review
      writeFileSync(join(tA.task.worktreePath, 'shared.txt'), 'change-from-A\nline-2\n');
      execFileSync('git', ['add', 'shared.txt'], { cwd: tA.task.worktreePath, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'A edit'], { cwd: tA.task.worktreePath, stdio: 'pipe' });
      engine.recordWorkerReport({ taskId: tA.task.id, runId: tA.run.id, status: 'ready', summary: 'A ready' });

      writeFileSync(join(tB.task.worktreePath, 'shared.txt'), 'change-from-B\nline-2\n');
      execFileSync('git', ['add', 'shared.txt'], { cwd: tB.task.worktreePath, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'B edit'], { cwd: tB.task.worktreePath, stdio: 'pipe' });
      engine.recordWorkerReport({ taskId: tB.task.id, runId: tB.run.id, status: 'ready', summary: 'B ready' });

      // Land A -> immediately detects B (which is awaiting_review!) now conflicts!
      const landedA = engine.landTask(tA.task.id, { action: 'merge', targetRef: 'main' });
      assert.equal(landedA.ok, true);
      assert.equal(landedA.action, 'merge');
      assert.equal(landedA.invalidatedSiblings.length, 1);
      assert.equal(landedA.invalidatedSiblings[0].taskId, tB.task.id);
      assert.ok(landedA.invalidatedSiblings[0].conflictFiles.includes('shared.txt'));
      assert.ok(engine.getTaskEvents(tB.task.id).some((e) => e.kind === 'base_outdated'));

      // One-click requestTaskRebase wakes B with gen-2 run and clear rebase instructions
      const rebased = engine.requestTaskRebase(tB.task.id);
      assert.equal(rebased.task.stage, 'queued');
      assert.equal(rebased.task.latestRun?.generation, 2);
      assert.ok(rebased.conflictFiles.includes('shared.txt'));

      // Archive Space pauses, hides from default listSpaces AND global overview counts, blocks dispatch/merge, and restores cleanly (unpaused!)
      const archived = engine.archiveSpace(space.id);
      assert.ok(archived.space.archivedAtMs);
      assert.ok(archived.space.pausedAtMs);
      assert.equal(engine.listSpaces({ includeArchived: false }).length, 0);
      assert.equal(engine.listSpaces({ includeArchived: true }).length, 1);
      assert.equal(engine.getOverview().counts.needsMe, 0);
      assert.equal(engine.getOverview().counts.activeThreads, 0);
      assert.throws(() => engine.dispatchTask({ spaceId: space.id, title: 'Blocked', goal: 'Should fail' }), /archived Space/i);
      assert.throws(() => engine.landTask(tB.task.id, { action: 'merge' }), /archived/i);

      const restored = engine.restoreSpace(space.id);
      assert.equal(restored.archivedAtMs, null);
      assert.equal(restored.pausedAtMs, null);
      assert.equal(engine.listSpaces({ includeArchived: false }).length, 1);
    } finally {
      engine.close();
    }
  });

  it('computes post-rebase diff via merge-base, fast-forwards dependency-gated worktrees, and rejects stale verifier verdicts', () => {
    const dataDir = makeTmpDir();
    const repoDir = makeTmpDir();
    initGitRepo(repoDir);
    const engine = new ButlerEngine(dataDir);
    try {
      const space = engine.createSpace({ name: '变基与依赖空间', folders: [repoDir], mainConversationId: 'conv-main-dep' });
      const tA = engine.dispatchTask({ spaceId: space.id, title: '上游 A', goal: 'Add a.txt', writeScopes: ['a.txt'] });
      const tB = engine.dispatchTask({ spaceId: space.id, title: '并行 B', goal: 'Add b.txt', writeScopes: ['b.txt'] });
      const tC = engine.dispatchTask({
        spaceId: space.id,
        title: '下游 C',
        goal: 'Depend on A',
        dependsOn: [tA.task.id],
        requireVerdict: true,
      });
      assert.ok(tA.run && tB.run && tC.run);
      engine.markRunStarted(tA.run.id, 'conv-dep-a');
      engine.markRunStarted(tB.run.id, 'conv-dep-b');

      // A commits a.txt and lands onto main
      writeFileSync(join(tA.task.worktreePath, 'a.txt'), 'from-A\n');
      execFileSync('git', ['add', 'a.txt'], { cwd: tA.task.worktreePath, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'Add a.txt'], { cwd: tA.task.worktreePath, stdio: 'pipe' });
      engine.recordWorkerReport({ taskId: tA.task.id, runId: tA.run.id, status: 'ready', summary: 'A done' });
      const landA = engine.landTask(tA.task.id, { action: 'merge', targetRef: 'main' });
      assert.equal(landA.ok, true);

      // B commits b.txt and rebases onto updated main (which now contains a.txt)
      writeFileSync(join(tB.task.worktreePath, 'b.txt'), 'from-B\n');
      execFileSync('git', ['add', 'b.txt'], { cwd: tB.task.worktreePath, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'Add b.txt'], { cwd: tB.task.worktreePath, stdio: 'pipe' });
      execFileSync('git', ['rebase', 'main'], { cwd: tB.task.worktreePath, stdio: 'pipe' });

      // Post-rebase diff & worker report must ONLY attribute b.txt to B (NOT A's a.txt!)
      const diffB = engine.getTaskDiff(tB.task.id);
      assert.equal(diffB.ok, true);
      if (diffB.ok) {
        assert.deepEqual(
          diffB.changedFiles.map((f) => f.path),
          ['b.txt'],
        );
      }
      const repB = engine.recordWorkerReport({ taskId: tB.task.id, runId: tB.run.id, status: 'ready', summary: 'B rebased' });
      assert.equal(repB.completionAccepted, true);
      assert.deepEqual(repB.task.touchedFiles, ['b.txt']);

      // Dependency-gated C fast-forwards its untouched worktree to main before launch and sees a.txt!
      const ff = engine.refreshUntouchedWorktreeBase(tC.task.id);
      assert.equal(ff.updated, true);
      assert.equal(existsSync(join(tC.task.worktreePath, 'a.txt')), true);

      // Custom explicit baseRef (release/1.2) MUST NOT be overwritten to main by refreshUntouchedWorktreeBase!
      execFileSync('git', ['branch', 'release/1.2', 'HEAD~1'], { cwd: repoDir, stdio: 'pipe' });
      const tRel = engine.dispatchTask({
        spaceId: space.id,
        title: '发布分支任务',
        goal: 'Hotfix on release/1.2',
        baseRef: 'release/1.2',
      });
      const relHeadBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tRel.task.worktreePath, encoding: 'utf8' }).trim();
      const ffRel = engine.refreshUntouchedWorktreeBase(tRel.task.id);
      assert.equal(ffRel.updated, false);
      const relHeadAfter = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tRel.task.worktreePath, encoding: 'utf8' }).trim();
      assert.equal(relHeadAfter, relHeadBefore);

      // Stale Verifier verdict rejected after sendToTask supersedes the active verifier run
      engine.markRunStarted(tC.run.id, 'conv-dep-c');
      writeFileSync(join(tC.task.worktreePath, 'c.txt'), 'uses-A\n');
      execFileSync('git', ['add', 'c.txt'], { cwd: tC.task.worktreePath, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'Add c.txt'], { cwd: tC.task.worktreePath, stdio: 'pipe' });
      engine.recordWorkerReport({ taskId: tC.task.id, runId: tC.run.id, status: 'ready', summary: 'C ready' });
      const vRun = engine.createVerifierRun(tC.task.id);
      engine.markRunStarted(vRun.id, 'conv-ver-c');
      engine.sendToTask(tC.task.id, 'Please tweak c.txt', { reason: 'rebase', humanPriority: true });
      assert.equal(engine.getRun(vRun.id)?.status, 'ended');
      assert.throws(
        () => engine.recordVerdict({ taskId: tC.task.id, verdict: 'passed', summary: 'Late stale verdict', verifierRunId: vRun.id }),
        /STALE_VERIFIER_RUN/,
      );
    } finally {
      engine.close();
    }
  });

  it('guards landTask stage/expectedHeadSha, clears landed_sha on retry, protects unlanded branch commits, and prevents restoreSpace routine bursts', () => {
    const dataDir = makeTmpDir();
    const repoDir = makeTmpDir();
    initGitRepo(repoDir);
    let now = Date.UTC(2026, 2, 1, 9, 0, 0);
    const engine = new ButlerEngine(dataDir, { now: () => now });
    try {
      const space = engine.createSpace({ name: 'Round2Guards', folders: [repoDir] });
      const d = engine.dispatchTask({ spaceId: space.id, title: 'Feature X', goal: 'Implement X' });
      assert.ok(d.run);
      // Queued task cannot merge before worker reports ready
      assert.throws(() => engine.landTask(d.task.id, { action: 'merge' }), /awaiting_review/);

      // Working task cannot merge either
      engine.markRunStarted(d.run.id, 'conv-x1');
      writeFileSync(join(d.task.worktreePath, 'x.txt'), 'v1\n');
      execFileSync('git', ['add', 'x.txt'], { cwd: d.task.worktreePath, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'v1'], { cwd: d.task.worktreePath, stdio: 'pipe' });
      assert.throws(() => engine.landTask(d.task.id, { action: 'merge' }), /awaiting_review/);

      // Report ready -> preview exposes headSha -> stale expectedHeadSha is rejected!
      engine.recordWorkerReport({ taskId: d.task.id, runId: d.run.id, status: 'ready', summary: 'v1 ready' });
      const prev1 = engine.landTask(d.task.id, { action: 'preview' });
      assert.equal(prev1.ok, true);
      assert.ok(prev1.headSha && prev1.headSha.length >= 7);
      assert.throws(
        () => engine.landTask(d.task.id, { action: 'merge', expectedHeadSha: 'deadbeef00000000000000000000000000000000' }),
        /Branch HEAD changed since diff preview/,
      );

      // Landing with matching expectedHeadSha succeeds (keep worktree once to test real Git landed check)
      const land1 = engine.landTask(d.task.id, {
        action: 'merge',
        expectedHeadSha: prev1.headSha,
        cleanupWorktree: false,
      });
      assert.equal(land1.ok, true);
      const wtPath = d.task.worktreePath;

      // Adding a new unlanded commit after landing makes inspectSafety refuse unsafe release even if landedSha is passed!
      writeFileSync(join(wtPath, 'x2.txt'), 'v2-unlanded\n');
      execFileSync('git', ['add', 'x2.txt'], { cwd: wtPath, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'v2 unlanded'], { cwd: wtPath, stdio: 'pipe' });
      const unsafeRelease = engine.worktrees.release(repoDir, wtPath, {
        force: false,
        deleteBranch: true,
        landedSha: land1.landedSha || '',
        landedHeadSha: prev1.headSha || '',
      });
      assert.equal(unsafeRelease.ok, false);
      assert.equal(unsafeRelease.refused, true);

      // Retrying an already-landed task clears landed_sha so the second round can cleanly land!
      const retried = engine.retryTask(d.task.id, { instruction: 'Land v2 fix' });
      assert.equal(retried.task.landedSha, '');
      engine.markRunStarted(retried.run.id, 'conv-x1');
      engine.recordWorkerReport({ taskId: d.task.id, runId: retried.run.id, status: 'ready', summary: 'v2 ready' });
      const prev2 = engine.landTask(d.task.id, { action: 'preview' });
      const land2 = engine.landTask(d.task.id, {
        action: 'merge',
        expectedHeadSha: prev2.headSha,
        cleanupWorktree: true,
      });
      assert.equal(land2.ok, true);
      assert.match(readFileSync(join(repoDir, 'x2.txt'), 'utf8'), /v2-unlanded/);

      // resolveLedgerEntry throws loudly on unknown ID
      assert.throws(() => engine.resolveLedgerEntry('led_missing_id'), /Ledger entry not found/);

      // restoreSpace recalculates routines just like unpause (no retroactive burst-fire!)
      const oneShot = engine.createRoutine({
        spaceId: space.id,
        name: 'ArchiveExpiredOneShot',
        prompt: 'Should not burst',
        runOnceAtMs: now + 60_000,
      });
      const rec = engine.createRoutine({
        spaceId: space.id,
        name: 'ArchiveHourly',
        prompt: 'Hourly',
        cronExpr: '0 * * * *',
        timezone: 'UTC',
      });
      engine.archiveSpace(space.id);
      now += 3 * 60 * 60 * 1000;
      engine.restoreSpace(space.id);
      assert.equal(engine.collectDueRoutines().length, 0);
      const afterRoutines = engine.listRoutines(space.id);
      assert.equal(afterRoutines.find((r) => r.id === oneShot.id)?.enabled, false);
      assert.equal(afterRoutines.find((r) => r.id === oneShot.id)?.endedReason, 'auto_disabled_paused_expired');
      assert.ok((afterRoutines.find((r) => r.id === rec.id)?.nextRunAtMs || 0) > now);

      // P1-2: >1.2 MiB diff must NOT overflow git maxBuffer or downgrade to light — must escalate to heavy & trigger Verifier!
      const dBig = engine.dispatchTask({ spaceId: space.id, title: 'Large Diff', goal: 'Generate >1.2MiB fixture' });
      assert.ok(dBig.run);
      engine.markRunStarted(dBig.run.id, 'conv-big-diff');
      writeFileSync(join(dBig.task.worktreePath, 'big.txt'), 'A'.repeat(1_300_000) + '\n');
      execFileSync('git', ['add', 'big.txt'], { cwd: dBig.task.worktreePath, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'add 1.3MB fixture'], { cwd: dBig.task.worktreePath, stdio: 'pipe' });
      const bigRep = engine.recordWorkerReport({ taskId: dBig.task.id, runId: dBig.run.id, status: 'ready', summary: 'Added large fixture' });
      assert.equal(bigRep.completionAccepted, true);
      assert.equal(bigRep.reviewTier, 'heavy');
      assert.equal(bigRep.shouldTriggerVerifier, true);
      assert.equal(bigRep.task.verdictStatus, 'pending');

      // P2-8 + Astra P2: retryTask fails loudly if missing worktree cannot be recreated (deleted baseRef OR removed last trusted folder)
      execFileSync('git', ['branch', 'temp-gone', 'main'], { cwd: repoDir, stdio: 'pipe' });
      const dGone = engine.dispatchTask({ spaceId: space.id, title: 'GoneBase', goal: 'Test', baseRef: 'temp-gone' });
      engine.worktrees.release(repoDir, dGone.task.worktreePath, { force: true, deleteBranch: true });
      execFileSync('git', ['branch', '-D', 'temp-gone'], { cwd: repoDir, stdio: 'pipe' });
      assert.throws(() => engine.retryTask(dGone.task.id, { instruction: 'Retry' }), /Failed to recreate isolated worktree/);

      // Opus P1: Ended verifier while verdictStatus=pending surfaces in needsMe and can be retriggered cleanly
      const vRunStopped = engine.createVerifierRun(dBig.task.id);
      engine.markRunStarted(vRunStopped.id, 'conv-v-stopped');
      engine.markRunEnded(vRunStopped.id, 'stopped:CANCELLED');
      const ovStopped = engine.getOverview({ spaceId: space.id });
      assert.ok(ovStopped.needsMe.some((t) => t.id === dBig.task.id), 'Task with ended verifier must appear in needsMe');
      engine.retriggerVerifier(dBig.task.id);
      const vEffects = engine.db
        .prepare("SELECT COUNT(*) AS c FROM effects WHERE task_id = ? AND kind = 'run_verifier' AND status = 'pending'")
        .get(dBig.task.id) as { c: number };
      assert.ok(vEffects.c >= 1);

      // Astra P2: Removing the last verified folder then retrying a cleaned-up worktree task fails loudly
      engine.removeSpaceFolder(space.id, repoDir);
      assert.throws(() => engine.retryTask(dGone.task.id, { instruction: 'Retry without folder' }), /no verified repository folder/);
    } finally {
      engine.close();
    }
  });
});
