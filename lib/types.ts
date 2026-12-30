export type PolicyMode = 'manual' | 'observe' | 'auto';
export type ModelPreset = 'fast' | 'balanced' | 'ultimate';
export type ModelTier = 'flash_lite' | 'flash' | 'pro';
export type TaskTrack = 'subagent' | 'thread';
export type IsolationMode = 'worktree' | 'shared_serial' | 'read_only';
export type ReviewTier = 'light' | 'standard' | 'heavy';
export type TaskStage =
  | 'needs_approval'
  | 'needs_answer'
  | 'awaiting_review'
  | 'blocked_failed'
  | 'queued'
  | 'working'
  | 'idle'
  | 'ended';
export type TaskOutcome = 'completed' | 'cancelled' | 'taken_over' | 'dropped' | 'failed';
export type RunRole = 'worker' | 'explorer' | 'verifier';
export type RunStatus = 'pending' | 'running' | 'waiting_approval' | 'waiting_answer' | 'ended';
export type VerdictStatus = 'pending' | 'passed' | 'rejected';
export type LedgerKind = 'correction' | 'constraint' | 'open_question' | 'context_gap';
export type LedgerStatus = 'active' | 'superseded' | 'done';
export type EffectKind =
  | 'launch_worker'
  | 'deliver_input'
  | 'stop_worker'
  | 'relay_to_butler'
  | 'run_verifier'
  | 'routine_fire'
  | 'memory_consolidate';
export type HealthStatus = 'ok' | 'warn' | 'error';

export interface DataLayout {
  root: string;
  dbPath: string;
  trustKeyPath: string;
  watchdogLockPath: string;
  spacesDir: string;
  backupsDir: string;
  quarantineDir: string;
  logsDir: string;
}

export interface WatchdogLease {
  ownerId: string;
  pid: number;
  heartbeatAtMs: number;
  leaseExpiresAtMs: number;
  alive: boolean;
  ageMs: number;
}

export interface SpaceFolder {
  id: string;
  path: string;
  isPrimary: boolean;
  verified: boolean;
}

export interface Space {
  id: string;
  name: string;
  description: string;
  instructions: string;
  projectId: string;
  mainConversationId: string;
  policyMode: PolicyMode;
  modelPreset: ModelPreset;
  coordinatorModel: string;
  workerModel: string;
  maxWorkers: number;
  mutedKinds: string[];
  verdictGateEnabled: boolean;
  defaultBaseRef: string;
  worktreeSetupCmd: string;
  worktreeCopyFiles: string[];
  pausedAtMs: number | null;
  archivedAtMs: number | null;
  createdAtMs: number;
  updatedAtMs: number;
  folders: SpaceFolder[];
  verifiedPrimaryFolder: string;
}

export interface AvailableModel {
  id: string;
  label: string;
  tag?: string;
  remainingFraction?: number;
}

export interface SlotStats {
  maxWorkers: number;
  normalUsed: number;
  normalFree: number;
  humanSlotFree: number;
  waitingYielded: number;
}

export interface HumanQuestion {
  question: string;
  options?: string[];
  context?: string;
}

export interface ArtifactInput {
  name?: string;
  filePath: string;
  summary?: string;
  sizeBytes?: number;
}

export interface TaskArtifact {
  id?: string;
  name: string;
  filePath: string;
  summary: string;
  sizeBytes: number;
  createdAtMs?: number;
}

export interface DoneWhenCheckObject {
  kind: 'file_exists' | 'contains' | 'not_contains' | 'heading' | 'command_exit_0' | string;
  file?: string;
  text?: string;
  all?: string[];
  any?: string[];
  heading?: string;
  command?: string;
  timeoutMs?: number;
  label?: string;
  detail?: string;
}

export type DoneWhenItem = string | DoneWhenCheckObject;

export interface MachineCheckResult {
  label: string;
  passed: boolean;
  kind: string;
  file?: string;
  command?: string;
  skippedInHook?: boolean;
  detail: string;
}

export interface DoneWhenEvaluation {
  allMachinePassed: boolean;
  totalMachine: number;
  failedMachine: number;
  machineResults: MachineCheckResult[];
  judgmentCriteria: string[];
  checkedAt: string;
}

export interface WorkerReportRecord {
  status: 'progress' | 'waiting' | 'ready' | 'blocked' | 'failed' | 'dropped';
  headline: string;
  summary: string;
  changed: string[];
  verified: string;
  decision: string;
  humanAction: HumanQuestion | null;
  artifacts: TaskArtifact[];
  gitSummary: {
    headSha: string;
    aheadCommits: number;
    changedCount: number;
    insertions: number;
    deletions: number;
  } | null;
  reportedAt: string;
}

export interface VerdictRecord {
  verdict: 'passed' | 'rejected';
  summary: string;
  findings: string[];
  verifierRunId: string;
  headSha: string;
  recordedAt: string;
}

export interface Run {
  id: string;
  taskId: string;
  spaceId: string;
  track: TaskTrack;
  role: RunRole;
  conversationId: string;
  modelTier: string;
  worktreePath: string;
  branchName: string;
  status: RunStatus;
  holdsSlot: boolean;
  usesHumanSlot: boolean;
  doneCheckRetries: number;
  kickoffSentAtMs: number | null;
  generation: number;
  stallCount: number;
  lastActivityAtMs: number;
  stallReason: string;
  errorText: string;
  createdAtMs: number;
  updatedAtMs: number;
  endedAtMs: number | null;
}

export interface Task {
  id: string;
  spaceId: string;
  slug: string;
  title: string;
  goal: string;
  scope: string;
  track: TaskTrack;
  modelTier: ModelTier;
  modelId: string;
  priority: number;
  stage: TaskStage;
  outcome: TaskOutcome | null;
  doneWhen: DoneWhenItem[];
  doneChecksResult: DoneWhenEvaluation | null;
  reviewTier: ReviewTier;
  requireVerdict: boolean;
  verdictStatus: VerdictStatus | null;
  verdict: VerdictRecord | null;
  verdictClaimedAtMs: number | null;
  verdictHeadSha: string;
  humanQuestion: HumanQuestion | null;
  latestReport: WorkerReportRecord | null;
  isolationMode: IsolationMode;
  worktreePath: string;
  branchName: string;
  baseRef: string;
  baseSha: string;
  headSha: string;
  landedSha: string;
  targetRef: string;
  writeScopes: string[];
  dependsOn: string[];
  touchedFiles: string[];
  prRef: string;
  requestId: string | null;
  successorTaskId: string | null;
  revision: number;
  lastReadAtMs: number;
  unread: boolean;
  createdAtMs: number;
  updatedAtMs: number;
  endedAtMs: number | null;
  latestRun: Run | null;
  latestVerifierRun: Run | null;
  artifacts: TaskArtifact[];
}

export interface TaskEvent {
  id: number;
  taskId: string;
  kind: string;
  payload: Record<string, unknown>;
  createdAtMs: number;
}

export interface ScopeOverlap {
  taskId: string;
  title: string;
  stage: TaskStage;
  overlappingPaths: string[];
}

export interface LedgerEntry {
  id: string;
  spaceId: string;
  kind: LedgerKind;
  content: string;
  status: LedgerStatus;
  supersedesId: string | null;
  source: string;
  expiresAtMs: number | null;
  closedAtMs: number | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface Routine {
  id: string;
  spaceId: string;
  name: string;
  description: string;
  prompt: string;
  cronExpr: string;
  timezone: string;
  runOnceAtMs: number | null;
  modelTier: string;
  enabled: boolean;
  endedReason: string;
  passedInPauseAtMs: number | null;
  nextRunAtMs: number | null;
  lastRunAtMs: number | null;
}

export interface EffectRecord {
  id: number;
  kind: EffectKind;
  dedupeKey: string;
  spaceId: string;
  taskId: string;
  priority: number;
  payload: Record<string, unknown>;
  attempts: number;
  maxAttempts: number;
}

export interface HealthEntry {
  key: string;
  status: HealthStatus;
  message: string;
  consecutiveFailures: number;
  updatedAtMs: number;
}

export interface RunawayRingEntry {
  toolName: string;
  actionKey: string;
  hasResult: boolean;
  resultHash: string;
  errFamily: string;
  isPoll: boolean;
  mutated: boolean;
  ts: number;
}

export interface HookTurnState {
  conversationId: string;
  role: string;
  turnKey: string;
  countedToolRounds: number;
  firstLookupIntercepted: boolean;
  ring: RunawayRingEntry[];
  lastNudgeAtMs: number;
  pendingNudge: string;
  contractInjected: boolean;
  contractRunId: string;
  lastToolInvocationNum: number;
  lastCheckpointStep: number;
}

export interface ConversationBinding {
  role: 'main_chat' | RunRole;
  space: Space;
  run: Run | null;
  task: Task | null;
}

export interface MemoryFileMeta {
  file: string;
  bytes: number;
  updatedAt: string;
}

export interface MemorySearchHit {
  file: string;
  title: string;
  excerpt: string;
  match: 'fts' | 'scan';
}

export interface LiveActivityAction {
  step: number;
  tool: string;
  target: string;
  createdAt: string;
}

export interface LiveActivitySnapshot {
  available: boolean;
  conversationId: string;
  model: string;
  stepCount: number;
  lastEventAtMs: number;
  contextTokens: number;
  outputTokens: number;
  currentAction: string;
  recentActions: LiveActivityAction[];
  lastAssistantSnippet: string;
}

export interface HostClientLike {
  isConfigured(): boolean;
  createConversation(opts: {
    projectId?: string;
    environmentId?: string;
    title?: string;
    model?: string;
    tags?: string[];
    promptText?: string;
  }): Promise<{ conversationId?: string; id?: string }>;
  getConversation(conversationId: string): Promise<Record<string, unknown>>;
  sendMessage(
    conversationId: string,
    content: string,
    opts?: { title?: string; asUser?: boolean; model?: string; projectId?: string },
  ): Promise<unknown>;
  updateConversation(conversationId: string, annotations: Record<string, unknown>): Promise<unknown>;
  deleteConversation?(conversationId: string): Promise<unknown>;
  listModels?(): Promise<AvailableModel[]>;
}
