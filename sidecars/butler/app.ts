import type {
  HealthEntry,
  LedgerEntry,
  MemoryFileMeta,
  MemorySearchHit,
  Routine,
  SlotStats,
  Space,
  Task,
  TaskEvent,
  WorkerReportRecord,
} from '../../lib/types.ts';

interface SidecarUiApi {
  toggleAuxPane?: (opts?: { tabType: string; uri: string }) => void;
  toggleConversation?: (id: string) => void;
  closeConversation?: () => void;
  setTabTitle?: (title: string) => void;
  openExternal?: (url: string) => void;
}

interface SidecarBridge {
  conversationId?: string;
  fetch?: (url: string, opts?: RequestInit) => Promise<Response>;
  getWorkspaceUris?: () => Promise<string[]>;
  onWorkspaceChange?: (cb: (uris: string[]) => void) => () => void;
  ui?: SidecarUiApi;
}

declare global {
  interface Window {
    sidecar?: SidecarBridge;
    __lastToggledConversation?: string;
  }
}

interface SpaceOverviewItem extends Space {
  slots: SlotStats;
  counts: { needsMe: number; active: number; ended: number };
  tasks: Task[];
  ledger: LedgerEntry[];
  memory: { files: MemoryFileMeta[]; indexHash: string };
  routines: Routine[];
}

interface OverviewResponse {
  generatedAt: string;
  watchdogAlive: boolean;
  hostConnected: boolean;
  currentConversationId: string;
  boundSpaceId: string;
  boundRole: string;
  signature: string;
  counts: { spaces: number; needsMe: number; activeThreads: number; problems: number };
  problems: HealthEntry[];
  spaces: SpaceOverviewItem[];
}

interface TaskDiffResponse {
  ok: boolean;
  error?: string;
  changedFiles: Array<{ path: string; status: string; insertions: number; deletions: number }>;
  totalInsertions: number;
  totalDeletions: number;
  aheadCommits?: number;
  dirty?: boolean;
  dirtyFiles: string[];
  patch?: string;
  overlaps?: Array<{ taskId: string; title: string; overlappingPaths: string[] }>;
}

interface MergePreviewResponse {
  ok: boolean;
  cleanMerge: boolean;
  branchName: string;
  targetRef: string;
  conflictFiles?: string[];
  detail?: string;
}

(function () {
  const POLL_MS = 2000;
  const STAGE_META: Record<string, { label: string; tone: string; dot: string }> = {
    needs_approval: { label: 'Needs Approval', tone: 'warn', dot: 'dot-warn' },
    needs_answer: { label: 'Needs Answer', tone: 'warn', dot: 'dot-warn' },
    awaiting_review: { label: 'Awaiting Review', tone: 'warn', dot: 'dot-warn' },
    blocked_failed: { label: 'Blocked', tone: 'err', dot: 'dot-err' },
    working: { label: 'Working', tone: 'run', dot: 'dot-run' },
    queued: { label: 'Queued', tone: 'muted', dot: 'dot-muted' },
    idle: { label: 'Paused', tone: 'muted', dot: 'dot-muted' },
    ended: { label: 'Ended', tone: 'ok', dot: 'dot-ok' },
  };

  const OUTCOME_LABELS: Record<string, string> = {
    completed: 'Completed',
    cancelled: 'Cancelled',
    dropped: 'Dropped',
    failed: 'Failed',
    taken_over: 'Taken Over',
  };

  const ISOLATION_LABELS: Record<string, string> = {
    worktree: 'Isolated Worktree',
    shared_serial: 'Shared Serial Dir',
    read_only: 'Read-Only',
  };

  const EVENT_LABELS: Record<string, string> = {
    dispatched: 'Task dispatched',
    run_started: 'Run started',
    needs_approval: 'Requested approval',
    needs_answer: 'Asked for input',
    human_answered: 'Human decision recorded',
    'report:progress': 'Progress reported',
    'report:waiting': 'Waiting for input',
    'report:ready': 'Ready report submitted',
    'report:blocked': 'Reported blocked',
    'report:failed': 'Reported failed',
    'report:dropped': 'Task dropped',
    'verdict:passed': 'Verification passed',
    'verdict:rejected': 'Verification rejected',
    verdict_claimed: 'Verdict acknowledged',
    stalled: 'Stall detected',
    retried: 'Retry queued',
    landed: 'Landed on target branch',
    taken_over: 'Superseded by successor task',
    file_conflict_warning: 'Parallel file overlap detected',
    'closed:completed': 'Closed as completed',
    'closed:cancelled': 'Cancelled by user',
    'closed:dropped': 'Closed as dropped',
    'closed:failed': 'Closed as failed',
  };

  const state: {
    data: OverviewResponse | null;
    latestFetchedSignature: string;
    lastRenderedSignature: string;
    selectedSpaceId: string;
    activeTab: string;
    selectedMemoryFile: string;
    memoryDetail: { spaceId: string; file: string; content: string; hash: string } | null;
    memoryLoadError: string;
    memorySearchQuery: string;
    memorySearchResults: { hits: MemorySearchHit[] } | null;
    workspaceUris: string[];
    drafts: Map<string, string>;
    openSendBoxTaskId: string;
    drawerTaskId: string;
    drawerDiff: TaskDiffResponse | null;
    drawerEvents: TaskEvent[];
    drawerMergePreview: MergePreviewResponse | null;
    drawerLoading: boolean;
    modalOpen: boolean;
    lastIsAux: boolean | null;
    pollTimer: ReturnType<typeof setInterval> | null;
  } = {
    data: null,
    latestFetchedSignature: '',
    lastRenderedSignature: '',
    selectedSpaceId: '',
    activeTab: 'overview',
    selectedMemoryFile: 'MEMORY.md',
    memoryDetail: null,
    memoryLoadError: '',
    memorySearchQuery: '',
    memorySearchResults: null,
    workspaceUris: [],
    drafts: new Map(),
    openSendBoxTaskId: '',
    drawerTaskId: '',
    drawerDiff: null,
    drawerEvents: [],
    drawerMergePreview: null,
    drawerLoading: false,
    modalOpen: false,
    lastIsAux: null,
    pollTimer: null,
  };

  function detectMode(): boolean {
    const viewAttr = document.documentElement.dataset.view || '';
    const wantsFull = viewAttr ? viewAttr === 'full' : window.location.pathname.startsWith('/full');
    const isFull = wantsFull && window.innerWidth >= 720;
    const isAux = !isFull;
    document.body.classList.toggle('mode-full', isFull);
    document.body.classList.toggle('mode-aux', isAux);
    const changed = state.lastIsAux !== null && state.lastIsAux !== isAux;
    state.lastIsAux = isAux;
    return changed;
  }

  function parseCssColorRgb(raw: string): [number, number, number] | null {
    if (!raw) return null;
    const s = raw.trim();
    const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s);
    if (hex) {
      let h = hex[1];
      if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
      return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
    }
    const rgb = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(s);
    if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
    return null;
  }

  function syncThemeScheme(): void {
    const bg =
      getComputedStyle(document.documentElement).getPropertyValue('--background') ||
      getComputedStyle(document.body).backgroundColor;
    const rgb = parseCssColorRgb(bg);
    if (rgb) {
      const lum = (0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]) / 255;
      document.documentElement.dataset.theme = lum < 0.5 ? 'dark' : 'light';
    }
  }

  window.addEventListener('message', (ev) => {
    if (ev.data?.type === 'theme-change') {
      requestAnimationFrame(syncThemeScheme);
    }
  });

  window.addEventListener('resize', () => {
    if (detectMode() && state.data) {
      renderAll();
    }
  });

  /* eslint-disable @typescript-eslint/no-explicit-any */
  async function apiFetch<T = any>(path: string, { method = 'GET', body }: { method?: string; body?: unknown } = {}): Promise<T> {
    const fetcher = window.sidecar?.fetch || fetch;
    const opts: RequestInit = { method };
    if (body !== undefined) {
      opts.headers = { 'Content-Type': 'application/json' };
      opts.body = JSON.stringify(body);
    }
    const res = await fetcher(path, opts);
    const json = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok || json.error) {
      throw new Error(json.error || `HTTP ${res.status}`);
    }
    return json as T;
  }

  function esc(str: unknown): string {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function relTime(ms?: number | null): string {
    if (!ms) return '—';
    const diff = Math.max(0, Date.now() - ms);
    const sec = Math.floor(diff / 1000);
    if (sec < 60) return `${sec}s ago`;
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m ago`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr}h ago`;
    return `${Math.floor(hr / 24)}d ago`;
  }

  function fmtDateTime(ms?: number | null): string {
    if (!ms) return '—';
    const d = new Date(ms);
    const p = (n: number) => String(n).padStart(2, '0');
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function fileUriToPath(uri: string): string {
    if (!uri) return '';
    try {
      if (uri.startsWith('file://')) return decodeURIComponent(new URL(uri).pathname);
    } catch {
      // ignore
    }
    return uri;
  }

  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  function showToast(msg: string, { actionLabel = '', onAction = null, durationMs = 2800 }: { actionLabel?: string; onAction?: (() => void) | null; durationMs?: number } = {}): void {
    const el = document.getElementById('toast');
    if (!el) return;
    el.innerHTML = `<span>${esc(msg)}</span>${actionLabel ? `<button class="toast-action" id="toast-action-btn">${esc(actionLabel)}</button>` : ''}`;
    el.classList.remove('hidden');
    if (actionLabel && onAction) {
      document.getElementById('toast-action-btn')?.addEventListener('click', () => {
        el.classList.add('hidden');
        onAction();
      });
    }
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), actionLabel ? 6500 : durationMs);
  }

  function openConversation(convId: string): void {
    if (!convId) return;
    window.sidecar?.ui?.toggleConversation?.(convId);
  }

  function openArtifactFile(filePath: string): void {
    if (!filePath) return;
    const uri = filePath.startsWith('file://') ? filePath : `file://${filePath}`;
    window.sidecar?.ui?.toggleAuxPane?.({ tabType: 'fileView', uri });
  }

  function taskNeedsAttention(t: Task): boolean {
    if (t.stage === 'ended') return false;
    if (t.latestRun?.stallReason) return true;
    if (['needs_approval', 'needs_answer', 'blocked_failed'].includes(t.stage)) return true;
    if (t.stage === 'awaiting_review' && t.verdictStatus !== 'pending') return true;
    return false;
  }

  function countSpaceNeeds(space: SpaceOverviewItem): number {
    return (space.tasks || []).filter(taskNeedsAttention).length;
  }

  function findTaskById(taskId: string): { task: Task; space: SpaceOverviewItem } | null {
    for (const s of state.data?.spaces || []) {
      const found = (s.tasks || []).find((t) => t.id === taskId);
      if (found) return { task: found, space: s };
    }
    return null;
  }

  function getActiveSpace(): SpaceOverviewItem | null {
    const spaces = state.data?.spaces || [];
    if (spaces.length === 0) return null;
    if (state.selectedSpaceId) {
      const found = spaces.find((s) => s.id === state.selectedSpaceId);
      if (found) return found;
    }
    if (state.data?.boundSpaceId) {
      const bound = spaces.find((s) => s.id === state.data!.boundSpaceId);
      if (bound) {
        state.selectedSpaceId = bound.id;
        return bound;
      }
    }
    const ranked = [...spaces].sort((a, b) => {
      const diffNeeds = countSpaceNeeds(b) - countSpaceNeeds(a);
      if (diffNeeds !== 0) return diffNeeds;
      const diffPaused = Number(Boolean(a.pausedAtMs)) - Number(Boolean(b.pausedAtMs));
      if (diffPaused !== 0) return diffPaused;
      return (b.slots?.normalUsed || 0) - (a.slots?.normalUsed || 0);
    });
    state.selectedSpaceId = ranked[0].id;
    return ranked[0];
  }

  function switchSpace(nextSpaceId: string): void {
    state.selectedSpaceId = nextSpaceId;
    state.selectedMemoryFile = 'MEMORY.md';
    state.memoryDetail = null;
    state.memoryLoadError = '';
    state.memorySearchQuery = '';
    state.memorySearchResults = null;
    if (state.activeTab === 'memory') {
      void loadMemoryFile(nextSpaceId, 'MEMORY.md');
    } else {
      renderAll();
    }
  }

  const ICONS = {
    chat: '<svg viewBox="0 0 24 24" class="icon sm"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path></svg>',
    plus: '<svg viewBox="0 0 24 24" class="icon sm"><path d="M12 5v14M5 12h14"></path></svg>',
    pause: '<svg viewBox="0 0 24 24" class="icon sm"><rect x="6" y="4" width="4" height="16" rx="1"></rect><rect x="14" y="4" width="4" height="16" rx="1"></rect></svg>',
    play: '<svg viewBox="0 0 24 24" class="icon sm"><polygon points="6 4 20 12 6 20 6 4"></polygon></svg>',
    rotate: '<svg viewBox="0 0 24 24" class="icon sm"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"></path><path d="M3 3v5h5"></path></svg>',
    branch: '<svg viewBox="0 0 24 24" class="icon sm"><circle cx="6" cy="6" r="2.5"></circle><circle cx="18" cy="18" r="2.5"></circle><circle cx="6" cy="18" r="2.5"></circle><path d="M6 8.5v7M8.5 6H14a4 4 0 0 1 4 4v5.5"></path></svg>',
    shield: '<svg viewBox="0 0 24 24" class="icon sm"><path d="M12 3l7 3v5c0 4.5-3 8.5-7 10-4-1.5-7-5.5-7-10V6l7-3z"></path></svg>',
    folder: '<svg viewBox="0 0 24 24" class="icon sm"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"></path></svg>',
    send: '<svg viewBox="0 0 24 24" class="icon sm"><path d="M22 2 11 13M22 2l-7 20-4-9-9-4 20-7z"></path></svg>',
    close: '<svg viewBox="0 0 24 24" class="icon sm"><path d="M18 6 6 18M6 6l12 12"></path></svg>',
    link: '<svg viewBox="0 0 24 24" class="icon sm"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"></path><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"></path></svg>',
  };

  function isUserEditingInMain(): boolean {
    const active = document.activeElement;
    if (!active) return false;
    const tag = active.tagName;
    if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') return false;
    return Boolean(active.closest('#content'));
  }

  function renderRail(): void {
    const list = document.getElementById('rail-spaces');
    const pill = document.getElementById('watchdog-pill');
    if (!list || !pill) return;

    const spaces = state.data?.spaces || [];
    const active = getActiveSpace();

    if (spaces.length === 0) {
      list.innerHTML = '<div class="empty-inline">No spaces yet</div>';
    } else {
      list.innerHTML = spaces
        .map((s) => {
          const needs = countSpaceNeeds(s);
          const isSel = active && active.id === s.id;
          const dotClass = s.pausedAtMs ? 'dot-muted' : needs > 0 ? 'dot-warn' : s.slots.normalUsed > 0 ? 'dot-run' : 'dot-ok';
          return `
            <button class="rail-item ${isSel ? 'active' : ''}" data-select-space="${esc(s.id)}">
              <span class="dot ${dotClass}"></span>
              <span class="rail-item-body">
                <span class="rail-item-title trunc">${esc(s.name)}</span>
                <span class="rail-item-meta num">
                  <span>Slots ${s.slots.normalUsed}/${s.slots.maxWorkers}</span>
                  ${s.pausedAtMs ? '<span>· Paused</span>' : ''}
                </span>
              </span>
              ${needs > 0 ? `<span class="badge-count num">${needs}</span>` : ''}
            </button>
          `;
        })
        .join('');
    }

    const problems = state.data?.problems || [];
    const alive = Boolean(state.data?.watchdogAlive);
    const hostConnected = Boolean(state.data?.hostConnected);
    if (!alive) {
      pill.innerHTML = '<span class="dot dot-err"></span><span class="health-text">Watchdog offline</span>';
    } else if (problems.length > 0) {
      pill.innerHTML = `<span class="dot dot-warn"></span><span class="health-text">${problems.length} alert(s)</span>`;
    } else if (!hostConnected) {
      pill.innerHTML = '<span class="dot dot-warn"></span><span class="health-text">Watchdog · Standalone</span>';
    } else {
      pill.innerHTML = '<span class="dot dot-ok"></span><span class="health-text">Watchdog healthy</span>';
    }
  }

  function renderTopbar(space: SpaceOverviewItem | null): void {
    const topbar = document.getElementById('topbar');
    if (!topbar) return;
    const spaces = state.data?.spaces || [];
    const isAux = document.body.classList.contains('mode-aux');

    if (!space) {
      topbar.innerHTML = `
        <div class="topbar-left">
          <div class="space-heading">
            <h1 class="space-title">Butler Command Center</h1>
            <div class="space-sub">Persistent Spaces &amp; isolated parallel task orchestration</div>
          </div>
        </div>
        <div class="topbar-actions">
          <button class="btn-primary" data-action="open-new-space">${ICONS.plus}<span>New Space</span></button>
        </div>
      `;
      return;
    }

    const spaceSelector = isAux
      ? `<select class="space-select" id="aux-space-select" aria-label="Switch Space">
          ${spaces.map((s) => `<option value="${esc(s.id)}" ${s.id === space.id ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}
        </select>`
      : `<h1 class="space-title trunc">${esc(space.name)}</h1>`;

    const primaryFolder = space.verifiedPrimaryFolder || space.folders?.[0]?.path || '';
    const pausedBadge = space.pausedAtMs ? '<span class="pill pill-warn">Paused</span>' : '';
    const presetBadge = `<span class="pill">${esc(space.modelPreset)}</span>`;
    const canBindCurrent = !space.mainConversationId && Boolean(state.data?.currentConversationId);

    topbar.innerHTML = `
      <div class="topbar-left">
        <div class="space-heading">
          <div class="space-title-row">
            ${spaceSelector}
            ${pausedBadge}
            ${isAux ? '' : presetBadge}
            ${!isAux && space.verdictGateEnabled ? `<span class="pill">${ICONS.shield}<span>Verdict Gate</span></span>` : ''}
          </div>
          ${
            !isAux
              ? `<div class="space-sub">
                  ${primaryFolder ? `<span class="mono trunc" title="${esc(primaryFolder)}">${esc(primaryFolder)}</span>` : '<span>No folder bound</span>'}
                  <span class="num">Slots ${space.slots.normalUsed}/${space.slots.maxWorkers}</span>
                </div>`
              : ''
          }
        </div>
      </div>
      <div class="topbar-actions">
        ${
          space.mainConversationId
            ? `<button class="btn" data-open-conv="${esc(space.mainConversationId)}" title="Open Main Chat">${ICONS.chat}${isAux ? '' : '<span>Main Chat</span>'}</button>`
            : canBindCurrent
              ? `<button class="btn" data-action="bind-current-chat" title="Bind current conversation as Main Chat">${ICONS.link}<span>${isAux ? 'Bind' : 'Bind Current Chat'}</span></button>`
              : ''
        }
        <button class="btn" data-action="toggle-pause" title="${space.pausedAtMs ? 'Resume Space' : 'Pause Space'}">
          ${space.pausedAtMs ? ICONS.play : ICONS.pause}
          ${isAux ? '' : `<span>${space.pausedAtMs ? 'Resume' : 'Pause'}</span>`}
        </button>
        ${
          !isAux
            ? `<button class="btn" data-action="open-rotate-confirm" title="Rotate Main Chat cleanly to a new conversation">${ICONS.rotate}<span>Rotate</span></button>`
            : ''
        }
        <button class="btn-primary" data-action="open-dispatch" title="Dispatch a new isolated task">${ICONS.plus}<span>${isAux ? 'Dispatch' : 'Dispatch Task'}</span></button>
      </div>
    `;
  }

  function renderSubnav(space: SpaceOverviewItem | null): void {
    const nav = document.getElementById('subnav');
    if (!nav) return;
    if (!space) {
      nav.classList.add('hidden');
      return;
    }
    nav.classList.remove('hidden');
    const isAux = document.body.classList.contains('mode-aux');
    const openCount = space.tasks.filter((t) => t.stage !== 'ended').length;
    const activeLedger = space.ledger.filter((e) => e.status === 'active').length;
    const memCount = space.memory?.files?.length || 0;
    const rtnCount = space.routines.filter((r) => r.enabled).length;

    const fullTabs: Array<{ id: string; label: string; count?: number }> = [
      { id: 'overview', label: 'Overview' },
      { id: 'tasks', label: 'Tasks', count: openCount },
      { id: 'ledger', label: 'Ledger', count: activeLedger },
      { id: 'memory', label: 'Memory', count: memCount },
      { id: 'routines', label: 'Routines', count: rtnCount },
      { id: 'settings', label: 'Settings' },
    ];
    const auxTabs: Array<{ id: string; label: string; count?: number }> = [
      { id: 'overview', label: 'Focus' },
      { id: 'tasks', label: 'Tasks', count: openCount },
      { id: 'ledger', label: 'Ledger', count: activeLedger },
      { id: 'memory', label: 'Memory', count: memCount },
    ];
    const tabs = isAux ? auxTabs : fullTabs;
    if (!tabs.some((t) => t.id === state.activeTab)) {
      state.activeTab = 'overview';
    }

    nav.innerHTML = tabs
      .map(
        (t) => `
          <button class="tab-btn ${state.activeTab === t.id ? 'active' : ''}" role="tab" aria-selected="${state.activeTab === t.id}" data-tab="${t.id}">
            <span>${t.label}</span>
            ${t.count !== undefined ? `<span class="tab-count num">${t.count}</span>` : ''}
          </button>
        `,
      )
      .join('');
  }

  function renderPlainReport(report: WorkerReportRecord | null): string {
    if (!report) return '';
    const headline = report.headline || '';
    const changed = Array.isArray(report.changed) ? report.changed : [];
    const verified = report.verified || '';
    const fallbackSummary = report.summary || '';

    if (!headline && changed.length === 0 && !fallbackSummary) return '';

    const bullets = changed.length
      ? `<ul class="report-bullets">${changed.map((c) => `<li>${esc(c)}</li>`).join('')}</ul>`
      : '';
    const bodyText =
      !changed.length && fallbackSummary && fallbackSummary !== headline
        ? `<div class="row-box-pre" style="margin-top:4px;">${esc(fallbackSummary)}</div>`
        : '';
    const verifiedHtml = verified ? `<div class="report-verified">Verified: ${esc(verified)}</div>` : '';

    return `<div class="row-box">${headline ? `<div class="report-headline">${esc(headline)}</div>` : ''}${bullets}${bodyText}${verifiedHtml}</div>`;
  }

  function renderTaskRow(task: Task, { showInlineActions = true }: { showInlineActions?: boolean } = {}): string {
    const isAux = document.body.classList.contains('mode-aux');
    const isVerifying = task.stage === 'awaiting_review' && task.verdictStatus === 'pending';
    const isStalled = Boolean(task.latestRun?.stallReason);
    const meta = isVerifying
      ? { label: 'Verifying', tone: 'run', dot: 'dot-run' }
      : task.stage === 'ended' && task.outcome
        ? {
            label: OUTCOME_LABELS[task.outcome] || 'Ended',
            tone: task.outcome === 'completed' ? 'ok' : 'muted',
            dot: task.outcome === 'completed' ? 'dot-ok' : 'dot-muted',
          }
        : STAGE_META[task.stage] || { label: task.stage, tone: 'muted', dot: 'dot-muted' };

    const convId = task.latestRun?.conversationId || '';
    const doneSummary =
      task.doneChecksResult && task.doneChecksResult.totalMachine > 0
        ? `Checks ${task.doneChecksResult.totalMachine - task.doneChecksResult.failedMachine}/${task.doneChecksResult.totalMachine}`
        : task.doneWhen.length > 0
          ? `${task.doneWhen.length} check(s)`
          : '';

    const answerDraft = state.drafts.get(`answer:${task.id}`) || '';
    const sendDraft = state.drafts.get(`send:${task.id}`) || '';
    const showSendBox = state.openSendBoxTaskId === task.id;

    let bodyBlocks = '';
    if (task.humanQuestion?.question) {
      const explicitOpts = Array.isArray(task.humanQuestion.options) ? task.humanQuestion.options : [];
      const approvalButtons =
        task.stage === 'needs_approval' && explicitOpts.length === 0
          ? `<button class="btn-primary btn-xs" data-quick-answer="${esc(task.id)}" data-answer-val="Approve">Approve</button><button class="btn-danger btn-xs" data-quick-answer="${esc(task.id)}" data-answer-val="Deny and stop">Deny</button>`
          : explicitOpts
              .map((opt, idx) => {
                const cls = task.stage === 'needs_approval' && idx === 0 ? 'btn-primary btn-xs' : 'btn btn-xs';
                return `<button class="${cls}" data-quick-answer="${esc(task.id)}" data-answer-val="${esc(opt)}">${esc(opt)}</button>`;
              })
              .join('');

      bodyBlocks += `<div class="row-box"><strong>Decision needed: </strong>${esc(task.humanQuestion.question)}${approvalButtons ? `<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px;">${approvalButtons}</div>` : ''}</div>${
        showInlineActions
          ? `<form class="inline-form" data-answer-form="${esc(task.id)}"><input type="text" placeholder="Type a reply to wake this worker with priority…" value="${esc(answerDraft)}" data-draft-key="answer:${esc(task.id)}" /><button type="submit" class="btn-primary btn-xs">Reply &amp; Resume</button></form>`
          : ''
      }`;
    }

    if (task.verdict) {
      const findings = (task.verdict.findings || []).map((f) => `<li>${esc(f)}</li>`).join('');
      const boxCls = task.verdict.verdict === 'passed' ? 'row-box' : 'row-box row-box-err';
      bodyBlocks += `<div class="${boxCls}"><strong>Verification ${task.verdict.verdict === 'passed' ? 'passed' : 'rejected'}: </strong>${esc(task.verdict.summary)}${findings ? `<ul class="findings-list">${findings}</ul>` : ''}</div>`;
    } else {
      bodyBlocks += renderPlainReport(task.latestReport);
    }

    if (task.artifacts?.length > 0) {
      const links = task.artifacts
        .slice(0, 4)
        .map(
          (a) =>
            `<button class="artifact-link mono" data-open-file="${esc(a.filePath)}" title="${esc(a.filePath)}">${esc(a.name)}</button>`,
        )
        .join(' · ');
      bodyBlocks += `<div class="row-meta"><span>Artifacts: </span>${links}</div>`;
    }

    if (showSendBox) {
      bodyBlocks += `
        <form class="inline-form" data-send-form="${esc(task.id)}">
          <input type="text" placeholder="Send follow-up instruction or course correction…" value="${esc(sendDraft)}" data-draft-key="send:${esc(task.id)}" />
          <button type="submit" class="btn-primary btn-xs">${ICONS.send}<span>Send</span></button>
          <button type="button" class="btn-ghost btn-xs" data-toggle-send="">Cancel</button>
        </form>
      `;
    }

    const actions: string[] = [];
    actions.push(`<button class="btn btn-xs" data-open-drawer="${esc(task.id)}">Details</button>`);
    if (convId) {
      actions.push(`<button class="btn btn-xs" data-open-conv="${esc(convId)}" title="Open worker conversation">${ICONS.chat}<span>Chat</span></button>`);
    }
    if (task.stage === 'awaiting_review' && !isVerifying) {
      if (task.branchName && !task.landedSha) {
        actions.push(`<button class="btn-primary btn-xs" data-open-drawer-land="${esc(task.id)}">Preview &amp; Land</button>`);
      } else if (task.requireVerdict && task.verdictStatus === 'passed') {
        actions.push(`<button class="btn-primary btn-xs" data-claim-close="${esc(task.id)}">Accept &amp; Close</button>`);
      } else if (!task.requireVerdict) {
        actions.push(`<button class="btn-primary btn-xs" data-close-task="${esc(task.id)}">Complete</button>`);
      }
    }
    if (task.stage === 'blocked_failed' || isStalled) {
      actions.push(`<button class="btn btn-xs" data-retry-task="${esc(task.id)}">Retry</button>`);
    }
    if (task.stage !== 'ended' && convId) {
      actions.push(`<button class="btn-ghost btn-xs" data-toggle-send="${esc(task.id)}">Follow up</button>`);
    }
    if (task.stage !== 'ended' && task.stage !== 'awaiting_review') {
      actions.push(`<button class="btn-ghost btn-xs" data-confirm-cancel="${esc(task.id)}">Stop</button>`);
    }

    const metaBits: string[] = [];
    if (!isAux) metaBits.push(`<span>${esc(task.modelTier)}</span>`);
    if (task.branchName) metaBits.push(`<span class="mono">${ICONS.branch} ${esc(task.branchName)}</span>`);
    if (task.landedSha) metaBits.push(`<span class="pill pill-ok">Landed ${esc(task.landedSha.slice(0, 7))}</span>`);
    if (doneSummary) metaBits.push(`<span>${esc(doneSummary)}</span>`);
    if (task.dependsOn?.length > 0 && task.stage === 'queued') {
      metaBits.push(`<span>Waiting on ${task.dependsOn.length} dependency</span>`);
    }
    if (isStalled) metaBits.push(`<span style="color:var(--b-red)">${esc(task.latestRun?.stallReason)}</span>`);
    metaBits.push(`<span>${relTime(task.updatedAtMs)}</span>`);

    return `
      <div class="row">
        <div class="row-top">
          <div class="row-main">
            <div class="row-title-line">
              <span class="dot ${isStalled ? 'dot-err' : meta.dot}"></span>
              <button class="row-title-btn trunc" data-open-drawer="${esc(task.id)}">${esc(task.title)}</button>
              <span class="pill pill-${isStalled ? 'err' : meta.tone}">${esc(isStalled ? 'Stalled' : meta.label)}</span>
            </div>
            <div class="row-meta num">${metaBits.join('')}</div>
          </div>
          <div class="row-actions">${actions.join('')}</div>
        </div>
        ${bodyBlocks}
      </div>
    `;
  }

  function renderOverview(space: SpaceOverviewItem): string {
    const openTasks = space.tasks.filter((t) => t.stage !== 'ended');
    const needsMe = openTasks.filter(taskNeedsAttention);
    const activeThreads = openTasks.filter((t) => !taskNeedsAttention(t));
    const problems = state.data?.problems || [];
    const activeLedger = space.ledger.filter((e) => e.status === 'active');

    return `
      <div class="container">
        <div class="kpi-strip num">
          <div class="kpi">
            <span class="kpi-label">Needs Me</span>
            <span class="kpi-value ${needsMe.length > 0 ? 'warn' : ''}">${needsMe.length}</span>
            <span class="kpi-foot">${needsMe.length > 0 ? 'Approvals, answers, or review' : 'Nothing waiting on you'}</span>
          </div>
          <div class="kpi">
            <span class="kpi-label">Active</span>
            <span class="kpi-value">${activeThreads.length}</span>
            <span class="kpi-foot">${space.slots.waitingYielded > 0 ? `${space.slots.waitingYielded} waiting & yielded slot` : 'Monitored automatically'}</span>
          </div>
          <div class="kpi">
            <span class="kpi-label">Slots</span>
            <span class="kpi-value">${space.slots.normalUsed}/${space.slots.maxWorkers}</span>
            <span class="kpi-foot">+1 human priority reserved</span>
          </div>
          <div class="kpi">
            <span class="kpi-label">Alerts</span>
            <span class="kpi-value ${problems.length > 0 ? 'err' : ''}">${problems.length}</span>
            <span class="kpi-foot">${activeLedger.length} active constraint(s)</span>
          </div>
        </div>

        <section class="section">
          <div class="section-head">
            <h2 class="section-title"><span class="dot ${needsMe.length > 0 ? 'dot-warn' : 'dot-ok'}"></span>Needs Me (${needsMe.length})</h2>
          </div>
          <div class="list-card">
            ${
              needsMe.length > 0
                ? needsMe.map((t) => renderTaskRow(t)).join('')
                : '<div class="empty-inline">No tasks waiting for approval, answer, review, or recovery.</div>'
            }
          </div>
        </section>

        <section class="section">
          <div class="section-head">
            <h2 class="section-title"><span class="dot dot-run"></span>Active Threads (${activeThreads.length})</h2>
            <button class="btn-ghost btn-xs" data-action="open-dispatch">${ICONS.plus}<span>Dispatch Task</span></button>
          </div>
          <div class="list-card">
            ${
              activeThreads.length > 0
                ? activeThreads.map((t) => renderTaskRow(t)).join('')
                : '<div class="empty-inline">No background tasks running right now.</div>'
            }
          </div>
        </section>

        ${
          problems.length > 0
            ? `<section class="section">
                <div class="section-head">
                  <h2 class="section-title"><span class="dot dot-err"></span>System Alerts (${problems.length})</h2>
                </div>
                <div class="list-card">
                  ${problems
                    .map(
                      (p) => `
                        <div class="row">
                          <div class="row-top">
                            <div class="row-main">
                              <div class="row-title-line">
                                <span class="dot dot-err"></span>
                                <span class="row-title">${esc(p.message)}</span>
                                <span class="pill pill-err">${esc(p.status)}</span>
                              </div>
                              <div class="row-meta"><span class="mono">${esc(p.key)}</span> · updated ${relTime(p.updatedAtMs)}</div>
                            </div>
                          </div>
                        </div>
                      `,
                    )
                    .join('')}
                </div>
              </section>`
            : ''
        }
      </div>
    `;
  }

  function renderTasksTab(space: SpaceOverviewItem): string {
    const open = space.tasks.filter((t) => t.stage !== 'ended');
    const ended = space.tasks.filter((t) => t.stage === 'ended');
    return `
      <div class="container">
        <section class="section">
          <div class="section-head">
            <h2 class="section-title">Open &amp; Pending (${open.length})</h2>
            <button class="btn-primary btn-xs" data-action="open-dispatch">${ICONS.plus}<span>Dispatch Task</span></button>
          </div>
          <div class="list-card">
            ${open.length ? open.map((t) => renderTaskRow(t)).join('') : '<div class="empty-inline">No open tasks</div>'}
          </div>
        </section>
        <section class="section">
          <div class="section-head">
            <h2 class="section-title">Recently Ended (${ended.length})</h2>
          </div>
          <div class="list-card">
            ${ended.length ? ended.map((t) => renderTaskRow(t, { showInlineActions: false })).join('') : '<div class="empty-inline">No ended tasks yet</div>'}
          </div>
        </section>
      </div>
    `;
  }

  function renderLedgerTab(space: SpaceOverviewItem): string {
    const kindLabels: Record<string, string> = {
      correction: 'Correction',
      constraint: 'Constraint',
      open_question: 'Open Question',
      context_gap: 'Context Gap',
    };
    const draft = state.drafts.get('ledger:new') || '';
    return `
      <div class="container">
        <section class="section">
          <div class="section-head">
            <h2 class="section-title">Record Short-Term Constraints or Corrections (Inherited by All Workers)</h2>
          </div>
          <form class="list-card" id="ledger-add-form" style="padding:12px 14px;display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
            <select name="kind" style="height:30px;padding:0 8px;border-radius:6px;border:1px solid var(--b-line-strong);background:var(--b-bg);">
              <option value="constraint">Constraint</option>
              <option value="correction">Correction</option>
              <option value="open_question">Open Question</option>
              <option value="context_gap">Context Gap</option>
            </select>
            <input name="content" type="text" placeholder="e.g., Freeze DB schema changes until Thursday release…" value="${esc(draft)}" data-draft-key="ledger:new" style="flex:1;min-width:200px;height:30px;padding:0 10px;border-radius:6px;border:1px solid var(--b-line-strong);background:var(--b-bg);" />
            <button type="submit" class="btn-primary btn-xs">Record</button>
          </form>
        </section>

        <section class="section">
          <div class="section-head">
            <h2 class="section-title">Active &amp; Recently Closed Entries (${space.ledger.length})</h2>
          </div>
          <div class="list-card">
            ${
              space.ledger.length > 0
                ? space.ledger
                    .map(
                      (e) => `
                        <div class="row">
                          <div class="row-top">
                            <div class="row-main">
                              <div class="row-title-line">
                                <span class="dot ${e.status === 'active' ? 'dot-run' : 'dot-muted'}"></span>
                                <span class="pill">${kindLabels[e.kind] || esc(e.kind)}</span>
                                <span class="row-title">${esc(e.content)}</span>
                              </div>
                              <div class="row-meta num">
                                <span>${e.status === 'active' ? 'Active' : 'Closed'}</span>
                                <span>Updated ${relTime(e.updatedAtMs)}</span>
                              </div>
                            </div>
                            <div class="row-actions">
                              ${
                                e.status === 'active'
                                  ? `<button class="btn btn-xs" data-resolve-ledger="${esc(e.id)}" data-status="done">Resolve</button>`
                                  : `<button class="btn-ghost btn-xs" data-resolve-ledger="${esc(e.id)}" data-status="active">Reopen</button>`
                              }
                            </div>
                          </div>
                        </div>
                      `,
                    )
                    .join('')
                : '<div class="empty-inline">Working-State Ledger is empty.</div>'
            }
          </div>
        </section>
      </div>
    `;
  }

  function renderMemoryTab(space: SpaceOverviewItem): string {
    const files = space.memory?.files || [];
    const curFile = state.selectedMemoryFile || 'MEMORY.md';
    const curContent =
      state.memoryDetail && state.memoryDetail.spaceId === space.id && state.memoryDetail.file === curFile
        ? state.memoryDetail.content
        : '';
    const isReadOnly = curFile.toLowerCase() === 'forgotten.md';

    const searchBlock = state.memorySearchResults
      ? `<div class="search-hits">
          <div class="section-head">
            <span class="section-title">Search Results (${state.memorySearchResults.hits.length})</span>
            <button class="btn-ghost btn-xs" data-action="clear-memory-search">Clear</button>
          </div>
          ${
            state.memorySearchResults.hits.length > 0
              ? state.memorySearchResults.hits
                  .map(
                    (h) => `
                      <button class="search-hit" data-select-memory="${esc(h.file)}">
                        <span class="mono" style="font-weight:600;">${esc(h.file)}</span>
                        <span style="font-size:12px;color:var(--b-fg-2);">${esc(h.excerpt)}</span>
                      </button>
                    `,
                  )
                  .join('')
              : '<div class="empty-inline">No matching memory notes.</div>'
          }
        </div>`
      : '';

    return `
      <div class="container">
        <div class="memory-banner">
          Project memory is stored as flat Markdown notes and automatically injected into matching worker tasks as untrusted historical reference data. Adding a rule to <span class="mono">forgotten.md</span> immediately scrubs existing matching lines and blocks future re-storage.
        </div>

        <form class="inline-form" id="memory-search-form">
          <input name="q" type="text" placeholder="Search project memory (FTS5 + substring)…" value="${esc(state.memorySearchQuery)}" />
          <button type="submit" class="btn btn-xs">Search</button>
          <button type="button" class="btn-ghost btn-xs" data-action="consolidate-memory" title="Consolidate recent worker learnings into learnings.md">Consolidate</button>
        </form>

        ${searchBlock}

        <div class="memory-grid">
          <div class="list-card" style="padding:8px;display:flex;flex-direction:column;gap:4px;">
            <div style="display:flex;justify-content:space-between;align-items:center;padding:4px 6px;">
              <span style="font-size:11.5px;font-weight:600;color:var(--b-fg-muted);">Memory Files (${files.length})</span>
              <button class="btn-ghost btn-xs" data-action="open-new-memory" title="New Memory File">${ICONS.plus}</button>
            </div>
            ${
              files.length > 0
                ? files
                    .map(
                      (f) => `
                        <button class="rail-item ${curFile === f.file ? 'active' : ''}" data-select-memory="${esc(f.file)}">
                          <span class="mono trunc" style="flex:1;">${esc(f.file)}</span>
                          <span class="num" style="font-size:11px;color:var(--b-fg-muted);">${Math.max(1, Math.round(f.bytes / 1024))}K</span>
                        </button>
                      `,
                    )
                    .join('')
                : `<button class="rail-item active" data-select-memory="MEMORY.md"><span class="mono">MEMORY.md</span></button>`
            }
            <div style="border-top:1px solid var(--b-line);margin-top:6px;padding-top:6px;">
              <button class="btn btn-xs" style="width:100%;" data-action="open-forget-modal">Add Forget Rule &amp; Scrub</button>
            </div>
          </div>

          <form class="list-card" id="memory-edit-form" style="padding:14px;display:flex;flex-direction:column;gap:10px;">
            <div class="section-head">
              <span class="mono" style="font-weight:600;">${esc(curFile)}</span>
              <div class="row-actions">
                ${
                  state.memoryLoadError
                    ? `<span class="pill pill-err">Load failed</span>`
                    : !isReadOnly
                      ? `<button type="submit" class="btn-primary btn-xs">Save</button>`
                      : '<span class="pill">Read-only forget list</span>'
                }
                ${
                  !isReadOnly && !state.memoryLoadError && curFile !== 'MEMORY.md' && files.some((f) => f.file === curFile)
                    ? `<button type="button" class="btn-danger btn-xs" data-delete-memory="${esc(curFile)}">Delete</button>`
                    : ''
                }
              </div>
            </div>
            ${state.memoryLoadError ? `<div class="row-box row-box-err">${esc(state.memoryLoadError)}</div>` : ''}
            <textarea name="content" ${isReadOnly || state.memoryLoadError ? 'readonly' : ''} placeholder="Record durable conventions, architecture notes, or verified gotchas…" style="min-height:240px;font-family:var(--b-mono);font-size:12px;padding:10px;border-radius:6px;border:1px solid var(--b-line-strong);background:var(--b-bg);">${esc(curContent)}</textarea>
          </form>
        </div>
      </div>
    `;
  }

  function renderRoutinesTab(space: SpaceOverviewItem): string {
    return `
      <div class="container">
        <section class="section">
          <div class="section-head">
            <h2 class="section-title">Scheduled Routines (${space.routines.length})</h2>
            <button class="btn-primary btn-xs" data-action="open-new-routine">${ICONS.plus}<span>New Routine</span></button>
          </div>
          <div class="list-card">
            ${
              space.routines.length > 0
                ? space.routines
                    .map(
                      (r) => `
                        <div class="row">
                          <div class="row-top">
                            <div class="row-main">
                              <div class="row-title-line">
                                <span class="dot ${r.enabled ? 'dot-ok' : 'dot-muted'}"></span>
                                <span class="row-title">${esc(r.name)}</span>
                                <span class="pill mono">${r.cronExpr ? `${esc(r.cronExpr)} · ${esc(r.timezone)}` : `One-shot · ${fmtDateTime(r.runOnceAtMs)}`}</span>
                                ${r.endedReason ? `<span class="pill pill-warn">${esc(r.endedReason)}</span>` : ''}
                              </div>
                              <div class="row-meta num">
                                <span>Model: ${esc(r.modelTier)}</span>
                                <span>Next: ${fmtDateTime(r.nextRunAtMs)}</span>
                                <span>Last: ${fmtDateTime(r.lastRunAtMs)}</span>
                              </div>
                              <div class="row-box" style="margin-top:4px;">${esc(r.prompt)}</div>
                            </div>
                            <div class="row-actions">
                              <button class="btn btn-xs" data-toggle-routine="${esc(r.id)}" data-enabled="${!r.enabled}">${r.enabled ? 'Disable' : 'Enable'}</button>
                              <button class="btn-ghost btn-xs" data-delete-routine="${esc(r.id)}">Delete</button>
                            </div>
                          </div>
                        </div>
                      `,
                    )
                    .join('')
                : '<div class="empty-inline">No routines configured yet. Supports 5-field cron with IANA timezones; one-shot routines that expire while paused are auto-disabled on resume.</div>'
            }
          </div>
        </section>
      </div>
    `;
  }

  function renderSettingsTab(space: SpaceOverviewItem): string {
    const copyFilesText = (space.worktreeCopyFiles || []).join(', ');
    return `
      <div class="container">
        <form class="list-card form-stack" id="space-settings-form" style="padding:16px;">
          <div class="field-grid">
            <div class="field">
              <label>Space Name</label>
              <input name="name" value="${esc(space.name)}" required />
            </div>
            <div class="field">
              <label>Max Parallel Workers</label>
              <input name="maxWorkers" type="number" min="1" max="20" value="${space.maxWorkers}" />
            </div>
          </div>
          <div class="field-grid">
            <div class="field">
              <label>Model Preset</label>
              <select name="modelPreset">
                <option value="fast" ${space.modelPreset === 'fast' ? 'selected' : ''}>fast (low latency)</option>
                <option value="balanced" ${space.modelPreset === 'balanced' ? 'selected' : ''}>balanced (recommended)</option>
                <option value="ultimate" ${space.modelPreset === 'ultimate' ? 'selected' : ''}>ultimate (Pro everywhere)</option>
              </select>
            </div>
            <div class="field">
              <label>Default Base Ref (branch origin for new worktrees)</label>
              <input name="defaultBaseRef" class="mono" value="${esc(space.defaultBaseRef || '')}" placeholder="Leave empty to follow current branch, e.g. main" />
            </div>
          </div>
          <div class="field-grid">
            <div class="field">
              <label>Local Files Copied Into New Worktrees (comma-separated)</label>
              <input name="worktreeCopyFiles" class="mono" value="${esc(copyFilesText)}" placeholder="e.g. .env.local, config/local.json" />
            </div>
            <div class="field">
              <label>Worktree Setup Command (optional)</label>
              <input name="worktreeSetupCmd" class="mono" value="${esc(space.worktreeSetupCmd || '')}" placeholder="e.g. bun install" />
            </div>
          </div>
          <div class="field">
            <label>Standing Space Instructions (injected into Main Chat &amp; all workers)</label>
            <textarea name="instructions">${esc(space.instructions)}</textarea>
          </div>
          <label class="checkbox-row">
            <input type="checkbox" name="verdictGateEnabled" ${space.verdictGateEnabled ? 'checked' : ''} />
            <span>Enable independent read-only Verdict Gate by default</span>
          </label>
          <div style="display:flex;justify-content:flex-end;gap:8px;">
            <button type="submit" class="btn-primary">Save Settings</button>
          </div>
        </form>

        <section class="section">
          <div class="section-head">
            <h2 class="section-title">Trusted Workspace Folders (HMAC-SHA256 Verified)</h2>
          </div>
          <div class="list-card">
            ${
              space.folders.length > 0
                ? space.folders
                    .map(
                      (f) => `
                        <div class="row">
                          <div class="row-top">
                            <div class="row-main">
                              <div class="row-title-line">
                                ${ICONS.folder}
                                <span class="mono trunc">${esc(f.path)}</span>
                                ${f.isPrimary ? '<span class="pill">Primary</span>' : ''}
                                <span class="pill ${f.verified ? 'pill-ok' : 'pill-err'}">${f.verified ? 'Verified' : 'Signature invalid'}</span>
                              </div>
                            </div>
                          </div>
                        </div>
                      `,
                    )
                    .join('')
                : '<div class="empty-inline">No folders bound</div>'
            }
          </div>
        </section>

        <section class="section">
          <div class="section-head">
            <h2 class="section-title">Maintenance &amp; Backup</h2>
          </div>
          <div class="list-card" style="padding:14px;display:flex;gap:8px;flex-wrap:wrap;align-items:center;justify-content:space-between;">
            <span style="font-size:12.5px;color:var(--b-fg-2);">Create an online consistent SQLite backup or sweep clean orphan worktrees.</span>
            <div class="row-actions">
              <button class="btn" data-action="sweep-worktrees">Sweep Orphan Worktrees</button>
              <button class="btn" data-action="create-backup">Create Online Backup</button>
            </div>
          </div>
        </section>
      </div>
    `;
  }

  function renderDrawer(): void {
    const backdrop = document.getElementById('drawer-backdrop');
    const panel = document.getElementById('drawer-panel');
    if (!backdrop || !panel) return;
    if (!state.drawerTaskId) {
      backdrop.classList.add('hidden');
      panel.innerHTML = '';
      return;
    }

    const found = findTaskById(state.drawerTaskId);
    if (!found) {
      backdrop.classList.add('hidden');
      return;
    }

    const { task } = found;
    backdrop.classList.remove('hidden');

    const isVerifying = task.stage === 'awaiting_review' && task.verdictStatus === 'pending';
    const meta = isVerifying
      ? { label: 'Verifying', tone: 'run' }
      : task.stage === 'ended' && task.outcome
        ? { label: OUTCOME_LABELS[task.outcome] || 'Ended', tone: task.outcome === 'completed' ? 'ok' : 'muted' }
        : STAGE_META[task.stage] || { label: task.stage, tone: 'muted' };

    const workerConvId = task.latestRun?.conversationId || '';
    const verifierConvId = task.latestVerifierRun?.conversationId || '';

    let doneHtml = '';
    if (task.doneChecksResult?.machineResults?.length) {
      doneHtml = task.doneChecksResult.machineResults
        .map(
          (r) =>
            `<div class="timeline-item"><span><span class="dot ${r.passed ? 'dot-ok' : 'dot-err'}" style="margin-right:6px;"></span>${esc(r.label)}</span><span class="mono" style="color:var(--b-fg-muted);">${esc(r.detail || (r.passed ? 'Passed' : 'Failed'))}</span></div>`,
        )
        .join('');
    } else if (task.doneWhen?.length) {
      doneHtml = task.doneWhen
        .map((d) => `<div class="timeline-item"><span>${esc(typeof d === 'string' ? d : `${d.kind}: ${d.file || d.command || ''}`)}</span><span style="color:var(--b-fg-muted);">Pending</span></div>`)
        .join('');
    }

    let diffSection = '';
    if (task.isolationMode === 'worktree' || task.branchName) {
      const diff = state.drawerDiff;
      const preview = state.drawerMergePreview;

      const diffBody = state.drawerLoading
        ? '<div class="empty-inline">Loading worktree diff…</div>'
        : !diff
          ? '<div class="empty-inline">No diff available</div>'
          : !diff.ok
            ? `<div class="row-box">${esc(diff.error || 'Worktree unavailable')}</div>`
            : `
              <div class="row-meta num">
                <span>${diff.changedFiles.length} file(s) changed</span>
                <span class="diff-add">+${diff.totalInsertions}</span>
                <span class="diff-del">-${diff.totalDeletions}</span>
                <span>${diff.aheadCommits || 0} commit(s)</span>
                ${diff.dirty ? `<span class="pill pill-warn">${diff.dirtyFiles.length} uncommitted file(s)</span>` : '<span class="pill pill-ok">Clean tree</span>'}
              </div>
              ${
                diff.overlaps?.length
                  ? `<div class="row-box row-box-warn">Overlaps with active task(s): ${diff.overlaps.map((o) => `"${esc(o.title)}" (${esc(o.overlappingPaths.join(', '))})`).join('; ')}</div>`
                  : ''
              }
              ${
                diff.changedFiles.length > 0
                  ? `<div style="display:flex;flex-direction:column;gap:4px;">${diff.changedFiles
                      .slice(0, 15)
                      .map(
                        (f) =>
                          `<div class="diff-stat-row mono"><span class="trunc">${esc(f.path)}</span><span class="num"><span class="diff-add">+${f.insertions}</span> <span class="diff-del">-${f.deletions}</span></span></div>`,
                      )
                      .join('')}</div>`
                  : '<div class="empty-inline">No commits ahead of base yet.</div>'
              }
              ${diff.patch ? `<pre class="diff-view">${esc(diff.patch)}</pre>` : ''}
            `;

      let previewBox = '';
      if (preview) {
        if (preview.cleanMerge) {
          previewBox = `<div class="row-box row-box-ok"><strong>Preview clean: </strong>Branch <span class="mono">${esc(preview.branchName)}</span> merges cleanly into <span class="mono">${esc(preview.targetRef)}</span>.</div>`;
        } else {
          const conflicts = (preview.conflictFiles || []).map((c) => `<li><span class="mono">${esc(c)}</span></li>`).join('');
          previewBox = `<div class="row-box row-box-err"><strong>Merge conflicts detected: </strong>Conflicts with <span class="mono">${esc(preview.targetRef)}</span>.${conflicts ? `<ul class="findings-list">${conflicts}</ul>` : `<div>${esc(preview.detail || '')}</div>`}</div>`;
        }
      }

      const canLand = Boolean(task.branchName) && !task.landedSha && task.stage !== 'ended';
      diffSection = `
        <section class="section">
          <div class="section-head">
            <h3 class="section-title">Code Changes &amp; Landing</h3>
            ${
              canLand
                ? `<div class="row-actions">
                    <button class="btn btn-xs" data-preview-land="${esc(task.id)}">Preview Merge</button>
                    <button class="btn-primary btn-xs" data-open-land-confirm="${esc(task.id)}">Land Branch</button>
                  </div>`
                : task.landedSha
                  ? `<span class="pill pill-ok">Landed on ${esc(task.targetRef || 'main')} · ${esc(task.landedSha.slice(0, 8))}</span>`
                  : ''
            }
          </div>
          ${previewBox}
          ${diffBody}
        </section>
      `;
    }

    const timelineHtml =
      state.drawerEvents.length > 0
        ? state.drawerEvents
            .slice(0, 20)
            .map(
              (ev) => `
                <div class="timeline-item">
                  <span>${esc(EVENT_LABELS[ev.kind] || ev.kind)}</span>
                  <span class="num" style="color:var(--b-fg-muted);">${fmtDateTime(ev.createdAtMs)}</span>
                </div>
              `,
            )
            .join('')
        : '<div class="empty-inline">No events yet</div>';

    panel.innerHTML = `
      <div class="drawer-head">
        <div style="min-width:0;flex:1;">
          <div class="row-title-line">
            <h3 class="space-title trunc" style="margin:0;">${esc(task.title)}</h3>
            <span class="pill pill-${meta.tone}">${esc(meta.label)}</span>
          </div>
          <div class="row-meta num" style="margin-top:4px;">
            <span class="mono">${esc(task.id)}</span>
            <span>${esc(ISOLATION_LABELS[task.isolationMode] || task.isolationMode)}</span>
            ${task.branchName ? `<span class="mono">${esc(task.branchName)}</span>` : ''}
            ${task.baseRef ? `<span>Base ${esc(task.baseRef)}</span>` : ''}
          </div>
        </div>
        <div class="row-actions">
          ${workerConvId ? `<button class="btn btn-xs" data-open-conv="${esc(workerConvId)}">${ICONS.chat}<span>Worker</span></button>` : ''}
          ${verifierConvId ? `<button class="btn btn-xs" data-open-conv="${esc(verifierConvId)}">${ICONS.shield}<span>Verifier</span></button>` : ''}
          <button class="btn-icon" data-close-drawer aria-label="Close details">${ICONS.close}</button>
        </div>
      </div>

      <div class="drawer-body">
        ${renderPlainReport(task.latestReport)}

        <section class="section">
          <h3 class="section-title">Goal &amp; Scope</h3>
          <div class="row-box row-box-pre">${esc(task.goal)}${task.scope ? `\n\nScope: ${esc(task.scope)}` : ''}${task.writeScopes?.length ? `\nWrite scopes: ${esc(task.writeScopes.join(', '))}` : ''}${task.worktreePath ? `\nWorktree: ${esc(task.worktreePath)}` : ''}</div>
        </section>

        ${
          doneHtml
            ? `<section class="section"><h3 class="section-title">Acceptance Checks</h3><div class="timeline">${doneHtml}</div></section>`
            : ''
        }

        ${
          task.verdict
            ? `<section class="section">
                <h3 class="section-title">Independent Verdict</h3>
                <div class="row-box ${task.verdict.verdict === 'passed' ? 'row-box-ok' : 'row-box-err'}">
                  <strong>${task.verdict.verdict === 'passed' ? 'Passed' : 'Rejected'}: </strong>${esc(task.verdict.summary)}
                  ${task.verdict.findings?.length ? `<ul class="findings-list">${task.verdict.findings.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>` : ''}
                </div>
              </section>`
            : ''
        }

        ${diffSection}

        ${
          task.artifacts?.length
            ? `<section class="section">
                <h3 class="section-title">Artifacts (${task.artifacts.length})</h3>
                <div class="timeline">
                  ${task.artifacts
                    .map(
                      (a) =>
                        `<div class="timeline-item"><button class="artifact-link mono" data-open-file="${esc(a.filePath)}">${esc(a.name)}</button><span class="num" style="color:var(--b-fg-muted);">${Math.max(1, Math.round((a.sizeBytes || 0) / 1024))}K</span></div>`,
                    )
                    .join('')}
                </div>
              </section>`
            : ''
        }

        <section class="section">
          <h3 class="section-title">Event Timeline</h3>
          <div class="timeline">${timelineHtml}</div>
        </section>
      </div>
    `;
  }

  async function openTaskDrawer(taskId: string, { autoPreviewMerge = false }: { autoPreviewMerge?: boolean } = {}): Promise<void> {
    state.drawerTaskId = taskId;
    state.drawerDiff = null;
    state.drawerEvents = [];
    state.drawerMergePreview = null;
    state.drawerLoading = true;
    renderDrawer();

    try {
      const [diffRes, evRes] = await Promise.all([
        apiFetch<TaskDiffResponse>(`/api/task/diff?taskId=${encodeURIComponent(taskId)}`).catch(
          (err: Error) => ({ ok: false, error: err.message, changedFiles: [], totalInsertions: 0, totalDeletions: 0, dirtyFiles: [] }),
        ),
        apiFetch<{ events: TaskEvent[] }>(`/api/task/events?taskId=${encodeURIComponent(taskId)}&limit=30`).catch(() => ({ events: [] })),
      ]);
      if (state.drawerTaskId !== taskId) return;
      state.drawerDiff = diffRes;
      state.drawerEvents = evRes.events || [];
      if (autoPreviewMerge) {
        const preview = await apiFetch<MergePreviewResponse>('/api/task/land', {
          method: 'POST',
          body: { taskId, action: 'preview' },
        }).catch(() => null);
        if (state.drawerTaskId === taskId) state.drawerMergePreview = preview;
      }
    } finally {
      if (state.drawerTaskId === taskId) {
        state.drawerLoading = false;
        renderDrawer();
      }
    }
  }

  function closeTaskDrawer(): void {
    state.drawerTaskId = '';
    state.drawerDiff = null;
    state.drawerEvents = [];
    state.drawerMergePreview = null;
    renderDrawer();
  }

  function renderAll(): void {
    detectMode();
    state.lastRenderedSignature = state.latestFetchedSignature;
    renderRail();
    const space = getActiveSpace();
    renderTopbar(space);
    renderSubnav(space);

    const content = document.getElementById('content');
    if (!content) return;
    if (!space) {
      content.innerHTML = `
        <div class="empty-panel">
          <span class="brand-mark" style="width:36px;height:36px;">${ICONS.branch}</span>
          <h2>Get Started with Butler Spaces</h2>
          <p>Create a persistent Space for your repository to orchestrate parallel isolated worktrees, acceptance gates, working-state constraints, and project memory in one place.</p>
          <button class="btn-primary" data-action="open-new-space">${ICONS.plus}<span>Create First Space</span></button>
        </div>
      `;
    } else if (state.activeTab === 'overview') {
      content.innerHTML = renderOverview(space);
    } else if (state.activeTab === 'tasks') {
      content.innerHTML = renderTasksTab(space);
    } else if (state.activeTab === 'ledger') {
      content.innerHTML = renderLedgerTab(space);
    } else if (state.activeTab === 'memory') {
      content.innerHTML = renderMemoryTab(space);
    } else if (state.activeTab === 'routines') {
      content.innerHTML = renderRoutinesTab(space);
    } else if (state.activeTab === 'settings') {
      content.innerHTML = renderSettingsTab(space);
    }

    if (state.drawerTaskId) renderDrawer();

    const totalNeeds = state.data?.counts?.needsMe || 0;
    window.sidecar?.ui?.setTabTitle?.(totalNeeds > 0 ? `Butler (${totalNeeds})` : 'Butler');
  }

  function closeModal(): void {
    state.modalOpen = false;
    document.getElementById('modal-backdrop')?.classList.add('hidden');
    const card = document.getElementById('modal-card');
    if (card) card.innerHTML = '';
  }

  function openModal(html: string): void {
    state.modalOpen = true;
    const card = document.getElementById('modal-card');
    if (!card) return;
    card.innerHTML = html;
    document.getElementById('modal-backdrop')?.classList.remove('hidden');
    const firstInput = card.querySelector<HTMLElement>('input, textarea, select');
    firstInput?.focus();
  }

  function openNewSpaceModal(): void {
    const defaultFolder = fileUriToPath(state.workspaceUris[0] || '');
    const defaultName = defaultFolder ? defaultFolder.split('/').filter(Boolean).pop() || '' : '';
    const hasCurrentConv = Boolean(state.data?.currentConversationId);
    openModal(`
      <div class="modal-head">
        <h3>New Space</h3>
        <button class="btn-icon" data-close-modal aria-label="Close">${ICONS.close}</button>
      </div>
      <form id="modal-new-space-form" class="form-stack">
        <div class="field">
          <label>Space Name</label>
          <input name="name" value="${esc(defaultName)}" placeholder="e.g. Core API / agy-butler" required />
        </div>
        <div class="field">
          <label>Repository Folder (HMAC-SHA256 trust signed automatically)</label>
          <input name="folder" class="mono" value="${esc(defaultFolder)}" placeholder="/absolute/path/to/repo" />
        </div>
        <div class="field-grid">
          <div class="field">
            <label>Model Preset</label>
            <select name="modelPreset">
              <option value="balanced" selected>balanced (recommended)</option>
              <option value="fast">fast (low latency)</option>
              <option value="ultimate">ultimate (Pro everywhere)</option>
            </select>
          </div>
          <div class="field">
            <label>Max Parallel Workers</label>
            <input name="maxWorkers" type="number" min="1" max="20" value="6" />
          </div>
        </div>
        <div class="field">
          <label>Main Chat Binding</label>
          <select name="mainChatMode">
            ${hasCurrentConv ? '<option value="bind_current" selected>Bind current conversation as Main Chat</option>' : ''}
            <option value="spawn" ${hasCurrentConv ? '' : 'selected'}>Create a dedicated new Main Chat</option>
            <option value="none">Do not bind yet</option>
          </select>
        </div>
        <div class="field">
          <label>Standing Instructions (optional)</label>
          <textarea name="instructions" placeholder="e.g. Run full test suite before reporting ready; never git push automatically."></textarea>
        </div>
        <label class="checkbox-row">
          <input type="checkbox" name="verdictGateEnabled" />
          <span>Enable independent read-only Verdict Gate by default</span>
        </label>
        <div class="modal-foot">
          <button type="button" class="btn" data-close-modal>Cancel</button>
          <button type="submit" class="btn-primary">Create Space</button>
        </div>
      </form>
    `);
  }

  function openDispatchModal(space: SpaceOverviewItem): void {
    const openTasks = (space.tasks || []).filter((t) => t.stage !== 'ended');
    openModal(`
      <div class="modal-head">
        <h3>Dispatch Task · ${esc(space.name)}</h3>
        <button class="btn-icon" data-close-modal aria-label="Close">${ICONS.close}</button>
      </div>
      <form id="modal-dispatch-form" class="form-stack">
        <div class="field">
          <label>Task Title</label>
          <input name="title" placeholder="e.g. Fix payment retry idempotency bug" required />
        </div>
        <div class="field">
          <label>Goal &amp; Expected Deliverables</label>
          <textarea name="goal" placeholder="Describe expected behavior, boundaries, and verification steps…" required></textarea>
        </div>
        <div class="field-grid">
          <div class="field">
            <label>Write Scopes (comma-separated, for early conflict detection)</label>
            <input name="writeScopes" class="mono" placeholder="e.g. src/billing, tests/billing.test.ts" />
          </div>
          <div class="field">
            <label>Isolation Mode</label>
            <select name="isolationMode">
              <option value="worktree" selected>Isolated Git Worktree (recommended)</option>
              <option value="shared_serial">Shared Serial Directory</option>
              <option value="read_only">Read-Only Recon</option>
            </select>
          </div>
        </div>
        ${
          openTasks.length > 0
            ? `<div class="field">
                <label>Upstream Dependency (optional, waits until completed)</label>
                <select name="dependsOn">
                  <option value="">None, queue immediately</option>
                  ${openTasks.map((t) => `<option value="${esc(t.id)}">${esc(t.title)}</option>`).join('')}
                </select>
              </div>`
            : ''
        }
        <div class="field">
          <label>Acceptance Criteria (one per line; prefix with cmd: or file: for automated checks)</label>
          <textarea name="doneWhenText" placeholder="cmd: bun test&#10;file: dist/bundle.js&#10;Edge cases covered"></textarea>
        </div>
        <div class="field-grid">
          <div class="field">
            <label>Model Tier</label>
            <select name="modelTier">
              <option value="">Follow Space preset</option>
              <option value="flash_lite">flash_lite</option>
              <option value="flash">flash</option>
              <option value="pro">pro</option>
            </select>
          </div>
          <div class="field">
            <label>Priority</label>
            <input name="priority" type="number" value="0" />
          </div>
        </div>
        <label class="checkbox-row">
          <input type="checkbox" name="requireVerdict" ${space.verdictGateEnabled ? 'checked' : ''} />
          <span>Require independent read-only Verdict Gate on completion</span>
        </label>
        <div class="modal-foot">
          <button type="button" class="btn" data-close-modal>Cancel</button>
          <button type="submit" class="btn-primary">Dispatch</button>
        </div>
      </form>
    `);
  }

  function openConfirmCancelModal(task: Task): void {
    openModal(`
      <div class="modal-head">
        <h3>Confirm Stop Task</h3>
        <button class="btn-icon" data-close-modal aria-label="Close">${ICONS.close}</button>
      </div>
      <div class="row-box">Stopping "<strong>${esc(task.title)}</strong>" immediately blocks further tool calls and sends a stop signal to the worker thread. Its worktree is preserved for inspection or cleanup.</div>
      <div class="modal-foot">
        <button type="button" class="btn" data-close-modal>Cancel</button>
        <button type="button" class="btn-danger" data-exec-cancel="${esc(task.id)}">Stop Task</button>
      </div>
    `);
  }

  function openRotateConfirmModal(space: SpaceOverviewItem): void {
    openModal(`
      <div class="modal-head">
        <h3>Rotate Main Chat · ${esc(space.name)}</h3>
        <button class="btn-icon" data-close-modal aria-label="Close">${ICONS.close}</button>
      </div>
      <form id="modal-rotate-form" class="form-stack">
        <div class="row-box">Generates an 8-section handoff checkpoint (goal, constraints, tasks, open decisions), delivers it to a fresh Main Chat, then switches the binding and archives the old conversation.</div>
        <div class="field">
          <label>Handoff Notes (optional)</label>
          <textarea name="customSummary" placeholder="Highlight any key decisions you want carried into the new Main Chat…"></textarea>
        </div>
        <label class="checkbox-row">
          <input type="checkbox" name="openAfter" checked />
          <span>Open the new Main Chat immediately after rotation</span>
        </label>
        <div class="modal-foot">
          <button type="button" class="btn" data-close-modal>Cancel</button>
          <button type="submit" class="btn-primary">Rotate Now</button>
        </div>
      </form>
    `);
  }

  function openLandConfirmModal(task: Task): void {
    const targetRef = task.targetRef || task.baseRef || 'main';
    openModal(`
      <div class="modal-head">
        <h3>Land Branch to Target</h3>
        <button class="btn-icon" data-close-modal aria-label="Close">${ICONS.close}</button>
      </div>
      <form id="modal-land-form" data-task-id="${esc(task.id)}" class="form-stack">
        <div class="row-box">Merges <span class="mono">${esc(task.branchName)}</span> into <span class="mono">${esc(targetRef)}</span>, closes the task as completed, and optionally cleans up the temporary worktree and branch.</div>
        <div class="field-grid">
          <div class="field">
            <label>Target Branch</label>
            <input name="targetRef" class="mono" value="${esc(targetRef)}" required />
          </div>
          <div class="field">
            <label>Merge Strategy</label>
            <select name="strategy">
              <option value="squash" selected>Squash into single commit (squash)</option>
              <option value="merge">Preserve branch history (merge)</option>
            </select>
          </div>
        </div>
        <div class="field">
          <label>Commit Message</label>
          <input name="commitMessage" value="${esc(task.title)}" required />
        </div>
        <label class="checkbox-row">
          <input type="checkbox" name="cleanupWorktree" checked />
          <span>Remove isolated worktree and temporary branch after landing</span>
        </label>
        <div class="modal-foot">
          <button type="button" class="btn" data-close-modal>Cancel</button>
          <button type="submit" class="btn-primary">Confirm Land</button>
        </div>
      </form>
    `);
  }

  function openNewRoutineModal(space: SpaceOverviewItem): void {
    const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    openModal(`
      <div class="modal-head">
        <h3>New Routine · ${esc(space.name)}</h3>
        <button class="btn-icon" data-close-modal aria-label="Close">${ICONS.close}</button>
      </div>
      <form id="modal-routine-form" class="form-stack">
        <div class="field">
          <label>Routine Name</label>
          <input name="name" placeholder="e.g. Daily morning test & dependency audit" required />
        </div>
        <div class="field-grid">
          <div class="field">
            <label>5-Field Cron Expression</label>
            <input name="cronExpr" class="mono" value="0 9 * * 1-5" required />
          </div>
          <div class="field">
            <label>IANA Timezone</label>
            <input name="timezone" class="mono" value="${esc(localTz)}" required />
          </div>
        </div>
        <div class="field">
          <label>Prompt</label>
          <textarea name="prompt" placeholder="Describe what the scheduled background worker should check or perform…" required></textarea>
        </div>
        <div class="modal-foot">
          <button type="button" class="btn" data-close-modal>Cancel</button>
          <button type="submit" class="btn-primary">Create Routine</button>
        </div>
      </form>
    `);
  }

  function openNewMemoryModal(space: SpaceOverviewItem): void {
    openModal(`
      <div class="modal-head">
        <h3>New Memory File · ${esc(space.name)}</h3>
        <button class="btn-icon" data-close-modal aria-label="Close">${ICONS.close}</button>
      </div>
      <form id="modal-new-memory-form" class="form-stack">
        <div class="field">
          <label>Filename (flat *.md only)</label>
          <input name="file" class="mono" placeholder="architecture-notes.md" required />
        </div>
        <div class="field">
          <label>Content</label>
          <textarea name="content" placeholder="# Topic Title&#10;&#10;Record reusable project facts and conventions…" required></textarea>
        </div>
        <div class="modal-foot">
          <button type="button" class="btn" data-close-modal>Cancel</button>
          <button type="submit" class="btn-primary">Write File</button>
        </div>
      </form>
    `);
  }

  function openForgetModal(space: SpaceOverviewItem): void {
    openModal(`
      <div class="modal-head">
        <h3>Add Forget Rule &amp; Scrub · ${esc(space.name)}</h3>
        <button class="btn-icon" data-close-modal aria-label="Close">${ICONS.close}</button>
      </div>
      <form id="modal-forget-form" class="form-stack">
        <div class="field">
          <label>Phrase to forget and scrub (at least 2 characters)</label>
          <input name="pattern" placeholder="e.g. legacy-staging-host" required />
        </div>
        <div class="field">
          <label>Reason (optional)</label>
          <input name="reason" placeholder="e.g. Decommissioned and replaced" />
        </div>
        <div class="modal-foot">
          <button type="button" class="btn" data-close-modal>Cancel</button>
          <button type="submit" class="btn-primary">Forget &amp; Scrub</button>
        </div>
      </form>
    `);
  }

  async function loadMemoryFile(spaceId: string, file: string): Promise<void> {
    state.selectedMemoryFile = file;
    state.memoryLoadError = '';
    try {
      const res = await apiFetch<{ ok: boolean; kind?: string; content?: string; hash?: string; error?: string }>(
        `/api/memory?spaceId=${encodeURIComponent(spaceId)}&file=${encodeURIComponent(file)}`,
      );
      if (res.ok) {
        state.memoryDetail = { spaceId, file, content: res.content || '', hash: res.hash || '' };
      } else if (res.kind === 'not_found') {
        state.memoryDetail = { spaceId, file, content: '', hash: '' };
      } else {
        state.memoryLoadError = res.error || 'Failed to read memory file';
        showToast(`Memory read failed: ${state.memoryLoadError}`);
      }
    } catch (err) {
      state.memoryLoadError = (err as Error)?.message || 'Error loading memory file';
      showToast(`Memory read failed: ${state.memoryLoadError}`);
    }
    renderAll();
  }

  async function fetchOverview({ forceRender = false }: { forceRender?: boolean } = {}): Promise<void> {
    try {
      const convId = window.sidecar?.conversationId || '';
      const q = convId ? `?conversationId=${encodeURIComponent(convId)}` : '';
      const res = await apiFetch<OverviewResponse>(`/api/overview${q}`);
      const changed = res.signature !== state.latestFetchedSignature;
      state.data = res;
      state.latestFetchedSignature = res.signature;
      if (forceRender || (changed && !isUserEditingInMain())) {
        renderAll();
      }
    } catch (err) {
      console.error('[butler-ui] poll failed:', err);
    }
  }

  function parseDoneWhenLines(raw: FormDataEntryValue | null) {
    return String(raw || '')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((line) => {
        if (/^cmd:\s*/i.test(line)) {
          return { kind: 'command_exit_0', command: line.replace(/^cmd:\s*/i, '').trim() };
        }
        if (/^file:\s*/i.test(line)) {
          return { kind: 'file_exists', file: line.replace(/^file:\s*/i, '').trim() };
        }
        return line;
      });
  }

  document.getElementById('content')?.addEventListener('focusout', () => {
    requestAnimationFrame(() => {
      if (!isUserEditingInMain() && state.latestFetchedSignature !== state.lastRenderedSignature) {
        renderAll();
      }
    });
  });

  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      if (state.modalOpen) closeModal();
      else if (state.drawerTaskId) closeTaskDrawer();
    }
  });

  document.addEventListener('input', (ev) => {
    const el = ev.target as HTMLInputElement | HTMLTextAreaElement | null;
    const key = el?.dataset?.draftKey;
    if (key) state.drafts.set(key, el.value);
  });

  document.addEventListener('change', (ev) => {
    const el = ev.target as HTMLSelectElement | null;
    if (el?.id === 'aux-space-select') {
      switchSpace(el.value);
    }
  });

  document.addEventListener('click', async (ev) => {
    const rawTarget = ev.target as HTMLElement | null;
    const target = rawTarget?.closest('button');
    if (!target) {
      if (rawTarget?.id === 'modal-backdrop') closeModal();
      if (rawTarget?.id === 'drawer-backdrop') closeTaskDrawer();
      return;
    }

    if (target.hasAttribute('data-close-modal')) {
      closeModal();
      return;
    }
    if (target.hasAttribute('data-close-drawer')) {
      closeTaskDrawer();
      return;
    }
    if (target.id === 'btn-new-space-rail' || target.dataset.action === 'open-new-space') {
      openNewSpaceModal();
      return;
    }
    if (target.id === 'btn-backup-rail' || target.dataset.action === 'create-backup') {
      try {
        const res = await apiFetch<{ bytes?: number }>('/api/backup', { method: 'POST', body: { label: 'ui' } });
        showToast(`Online backup created (${Math.round((res.bytes || 0) / 1024)} KiB)`);
      } catch (err) {
        showToast(`Backup failed: ${(err as Error).message}`);
      }
      return;
    }
    if (target.dataset.selectSpace) {
      switchSpace(target.dataset.selectSpace);
      return;
    }
    if (target.dataset.tab) {
      state.activeTab = target.dataset.tab;
      const space = getActiveSpace();
      if (state.activeTab === 'memory' && space) {
        await loadMemoryFile(space.id, state.selectedMemoryFile || 'MEMORY.md');
      } else {
        renderAll();
      }
      return;
    }
    if (target.dataset.openConv) {
      openConversation(target.dataset.openConv);
      return;
    }
    if (target.dataset.openFile) {
      openArtifactFile(target.dataset.openFile);
      return;
    }
    if (target.dataset.openDrawer) {
      await openTaskDrawer(target.dataset.openDrawer);
      return;
    }
    if (target.dataset.openDrawerLand) {
      await openTaskDrawer(target.dataset.openDrawerLand, { autoPreviewMerge: true });
      return;
    }
    if (target.dataset.previewLand) {
      try {
        const preview = await apiFetch<MergePreviewResponse>('/api/task/land', {
          method: 'POST',
          body: { taskId: target.dataset.previewLand, action: 'preview' },
        });
        state.drawerMergePreview = preview;
        renderDrawer();
        showToast(preview.cleanMerge ? 'Merge preview clean' : `Detected ${preview.conflictFiles?.length || 1} merge conflict(s)`);
      } catch (err) {
        showToast(`Preview failed: ${(err as Error).message}`);
      }
      return;
    }
    if (target.dataset.openLandConfirm) {
      const found = findTaskById(target.dataset.openLandConfirm);
      if (found) openLandConfirmModal(found.task);
      return;
    }
    if (target.dataset.confirmCancel) {
      const found = findTaskById(target.dataset.confirmCancel);
      if (found) openConfirmCancelModal(found.task);
      return;
    }
    if (target.dataset.execCancel) {
      try {
        await apiFetch('/api/task/close', {
          method: 'POST',
          body: { taskId: target.dataset.execCancel, outcome: 'cancelled' },
        });
        closeModal();
        showToast('Task stopped; stop signal sent to worker');
        await fetchOverview({ forceRender: true });
      } catch (err) {
        showToast(`Stop failed: ${(err as Error).message}`);
      }
      return;
    }

    const space = getActiveSpace();
    if (!space) return;

    try {
      if (target.dataset.action === 'open-dispatch') {
        openDispatchModal(space);
      } else if (target.dataset.action === 'open-rotate-confirm') {
        openRotateConfirmModal(space);
      } else if (target.dataset.action === 'bind-current-chat') {
        await apiFetch('/api/space/bind-current', {
          method: 'POST',
          body: { spaceId: space.id, conversationId: state.data?.currentConversationId || '' },
        });
        showToast('Bound current conversation as Main Chat');
        await fetchOverview({ forceRender: true });
      } else if (target.dataset.action === 'open-new-routine') {
        openNewRoutineModal(space);
      } else if (target.dataset.action === 'open-new-memory') {
        openNewMemoryModal(space);
      } else if (target.dataset.action === 'open-forget-modal') {
        openForgetModal(space);
      } else if (target.dataset.action === 'clear-memory-search') {
        state.memorySearchQuery = '';
        state.memorySearchResults = null;
        renderAll();
      } else if (target.dataset.action === 'consolidate-memory') {
        const res = await apiFetch<{ consolidated: number }>('/api/memory/consolidate', { method: 'POST', body: { spaceId: space.id } });
        showToast(res.consolidated > 0 ? `Consolidated ${res.consolidated} learning(s) into learnings.md` : 'No new learnings to consolidate');
        await fetchOverview({ forceRender: true });
      } else if (target.dataset.action === 'toggle-pause') {
        const nextPaused = !space.pausedAtMs;
        const res = await apiFetch<{ expiredOneShots?: string[] }>('/api/space/pause', {
          method: 'POST',
          body: { spaceId: space.id, paused: nextPaused },
        });
        const exp = res.expiredOneShots?.length || 0;
        showToast(nextPaused ? 'Space paused' : exp > 0 ? `Space resumed; auto-disabled ${exp} expired one-shot routine(s)` : 'Space resumed');
        await fetchOverview({ forceRender: true });
      } else if (target.dataset.action === 'sweep-worktrees') {
        const res = await apiFetch<{ removed?: unknown[]; skipped?: unknown[] }>('/api/worktrees/sweep', {
          method: 'POST',
          body: { spaceId: space.id },
        });
        showToast(`Sweep finished: removed ${res.removed?.length || 0}, skipped ${res.skipped?.length || 0}`);
      } else if (target.dataset.quickAnswer) {
        const taskId = target.dataset.quickAnswer;
        await apiFetch('/api/task/answer', { method: 'POST', body: { taskId, answer: target.dataset.answerVal } });
        showToast('Decision recorded; waking worker with priority');
        await fetchOverview({ forceRender: true });
      } else if (target.dataset.claimClose) {
        await apiFetch('/api/task/close', {
          method: 'POST',
          body: { taskId: target.dataset.claimClose, outcome: 'completed', claimVerdictFirst: true },
        });
        showToast('Verdict acknowledged and task completed');
        await fetchOverview({ forceRender: true });
      } else if (target.dataset.closeTask) {
        await apiFetch('/api/task/close', {
          method: 'POST',
          body: { taskId: target.dataset.closeTask, outcome: 'completed' },
        });
        showToast('Task marked completed');
        await fetchOverview({ forceRender: true });
      } else if (target.dataset.retryTask) {
        await apiFetch('/api/task/retry', { method: 'POST', body: { taskId: target.dataset.retryTask } });
        showToast('Task queued for retry');
        await fetchOverview({ forceRender: true });
      } else if (target.dataset.toggleSend !== undefined) {
        state.openSendBoxTaskId = target.dataset.toggleSend;
        renderAll();
      } else if (target.dataset.resolveLedger) {
        await apiFetch('/api/ledger/resolve', {
          method: 'POST',
          body: { entryId: target.dataset.resolveLedger, status: target.dataset.status || 'done' },
        });
        showToast('Ledger entry updated');
        await fetchOverview({ forceRender: true });
      } else if (target.dataset.selectMemory) {
        await loadMemoryFile(space.id, target.dataset.selectMemory);
      } else if (target.dataset.deleteMemory) {
        await apiFetch('/api/memory/write', {
          method: 'POST',
          body: { spaceId: space.id, file: target.dataset.deleteMemory, delete: true },
        });
        state.selectedMemoryFile = 'MEMORY.md';
        state.memoryDetail = null;
        showToast('Memory file deleted');
        await fetchOverview({ forceRender: true });
      } else if (target.dataset.toggleRoutine) {
        await apiFetch('/api/routine/toggle', {
          method: 'POST',
          body: { routineId: target.dataset.toggleRoutine, enabled: target.dataset.enabled === 'true' },
        });
        showToast('Routine updated');
        await fetchOverview({ forceRender: true });
      } else if (target.dataset.deleteRoutine) {
        await apiFetch('/api/routine/delete', { method: 'POST', body: { routineId: target.dataset.deleteRoutine } });
        showToast('Routine deleted');
        await fetchOverview({ forceRender: true });
      }
    } catch (err) {
      showToast(`Action failed: ${(err as Error).message}`);
    }
  });

  document.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const form = ev.target as HTMLFormElement;
    const space = getActiveSpace();

    try {
      if (form.id === 'modal-new-space-form') {
        const fd = new FormData(form);
        const res = await apiFetch<{ space?: Space }>('/api/space/create', {
          method: 'POST',
          body: {
            name: fd.get('name'),
            folder: fd.get('folder'),
            modelPreset: fd.get('modelPreset'),
            maxWorkers: Number(fd.get('maxWorkers')) || 6,
            instructions: fd.get('instructions'),
            verdictGateEnabled: fd.get('verdictGateEnabled') === 'on',
            mainChatMode: fd.get('mainChatMode'),
            currentConversationId: state.data?.currentConversationId || '',
          },
        });
        state.selectedSpaceId = res.space?.id || '';
        closeModal();
        showToast(`Space "${res.space?.name}" created`);
        await fetchOverview({ forceRender: true });
      } else if (form.id === 'modal-dispatch-form' && space) {
        const fd = new FormData(form);
        const writeScopes = String(fd.get('writeScopes') || '')
          .split(/[,，\n]+/)
          .map((s) => s.trim())
          .filter(Boolean);
        const dep = String(fd.get('dependsOn') || '').trim();
        const res = await apiFetch<{ task?: Task; scopeConflicts?: unknown[] }>('/api/task/dispatch', {
          method: 'POST',
          body: {
            spaceId: space.id,
            title: fd.get('title'),
            goal: fd.get('goal'),
            isolationMode: fd.get('isolationMode') || 'worktree',
            writeScopes,
            dependsOn: dep ? [dep] : [],
            modelTier: fd.get('modelTier') || undefined,
            priority: Number(fd.get('priority')) || 0,
            doneWhen: parseDoneWhenLines(fd.get('doneWhenText')),
            requireVerdict: fd.get('requireVerdict') === 'on',
          },
        });
        closeModal();
        const conflictWarn = res.scopeConflicts?.length ? ` (overlaps with ${res.scopeConflicts.length} active task(s))` : '';
        showToast(`Task "${res.task?.title}" dispatched${conflictWarn}`);
        await fetchOverview({ forceRender: true });
      } else if (form.id === 'modal-rotate-form' && space) {
        const fd = new FormData(form);
        const openAfter = fd.get('openAfter') === 'on';
        const res = await apiFetch<{ newConversationId?: string }>('/api/space/rotate', {
          method: 'POST',
          body: { spaceId: space.id, customSummary: fd.get('customSummary') || '' },
        });
        closeModal();
        if (res.newConversationId) {
          const newId = res.newConversationId;
          if (openAfter) openConversation(newId);
          showToast('Main Chat rotated cleanly', {
            actionLabel: 'Open New Chat',
            onAction: () => openConversation(newId),
          });
        } else {
          showToast('Generated 8-section handoff checkpoint');
        }
        await fetchOverview({ forceRender: true });
      } else if (form.id === 'modal-land-form') {
        const taskId = form.dataset.taskId || '';
        const fd = new FormData(form);
        const res = await apiFetch<{ targetRef?: string; landedSha?: string }>('/api/task/land', {
          method: 'POST',
          body: {
            taskId,
            action: 'merge',
            targetRef: fd.get('targetRef'),
            strategy: fd.get('strategy'),
            commitMessage: fd.get('commitMessage'),
            cleanupWorktree: fd.get('cleanupWorktree') === 'on',
          },
        });
        closeModal();
        showToast(`Landed onto ${res.targetRef} (${String(res.landedSha || '').slice(0, 7)})`);
        await fetchOverview({ forceRender: true });
        if (state.drawerTaskId === taskId) {
          await openTaskDrawer(taskId);
        }
      } else if (form.id === 'modal-routine-form' && space) {
        const fd = new FormData(form);
        await apiFetch('/api/routine/create', {
          method: 'POST',
          body: {
            spaceId: space.id,
            name: fd.get('name'),
            cronExpr: fd.get('cronExpr'),
            timezone: fd.get('timezone'),
            prompt: fd.get('prompt'),
          },
        });
        closeModal();
        showToast('Routine created');
        await fetchOverview({ forceRender: true });
      } else if (form.id === 'modal-new-memory-form' && space) {
        const fd = new FormData(form);
        const file = String(fd.get('file') || '').trim();
        const res = await apiFetch<{ ok: boolean; error?: string }>('/api/memory/write', {
          method: 'POST',
          body: { spaceId: space.id, file, content: fd.get('content') },
        });
        if (!res.ok) throw new Error(res.error || 'Write failed');
        closeModal();
        showToast(`Saved ${file}`);
        await loadMemoryFile(space.id, file);
        await fetchOverview({ forceRender: true });
      } else if (form.id === 'modal-forget-form' && space) {
        const fd = new FormData(form);
        const res = await apiFetch<{ ok: boolean; scrubbedLines?: number; error?: string }>('/api/memory/forget', {
          method: 'POST',
          body: { spaceId: space.id, pattern: fd.get('pattern'), reason: fd.get('reason') },
        });
        if (!res.ok) throw new Error(res.error || 'Forget rule failed');
        closeModal();
        showToast(`Forget rule recorded; scrubbed ${res.scrubbedLines || 0} existing line(s)`);
        await fetchOverview({ forceRender: true });
      } else if (form.id === 'memory-search-form' && space) {
        const fd = new FormData(form);
        const q = String(fd.get('q') || '').trim();
        state.memorySearchQuery = q;
        if (!q) {
          state.memorySearchResults = null;
          renderAll();
          return;
        }
        state.memorySearchResults = await apiFetch<{ hits: MemorySearchHit[] }>(
          `/api/memory/search?spaceId=${encodeURIComponent(space.id)}&q=${encodeURIComponent(q)}`,
        );
        renderAll();
      } else if (form.dataset.answerForm) {
        const taskId = form.dataset.answerForm;
        const input = form.querySelector<HTMLInputElement>('input');
        const val = input?.value?.trim();
        if (!val) return;
        await apiFetch('/api/task/answer', { method: 'POST', body: { taskId, answer: val } });
        state.drafts.delete(`answer:${taskId}`);
        showToast('Reply sent; waking worker with priority');
        await fetchOverview({ forceRender: true });
      } else if (form.dataset.sendForm) {
        const taskId = form.dataset.sendForm;
        const input = form.querySelector<HTMLInputElement>('input');
        const val = input?.value?.trim();
        if (!val) return;
        await apiFetch('/api/task/send', { method: 'POST', body: { taskId, message: val, humanPriority: true } });
        state.drafts.delete(`send:${taskId}`);
        state.openSendBoxTaskId = '';
        showToast('Follow-up sent to worker thread');
        await fetchOverview({ forceRender: true });
      } else if (form.id === 'ledger-add-form' && space) {
        const fd = new FormData(form);
        const content = String(fd.get('content') || '').trim();
        if (!content) return;
        await apiFetch('/api/ledger/add', {
          method: 'POST',
          body: { spaceId: space.id, kind: fd.get('kind'), content },
        });
        state.drafts.delete('ledger:new');
        showToast('Recorded in Working-State Ledger');
        await fetchOverview({ forceRender: true });
      } else if (form.id === 'memory-edit-form' && space) {
        const fd = new FormData(form);
        const file = state.selectedMemoryFile || 'MEMORY.md';
        const baseHash = state.memoryDetail?.file === file ? state.memoryDetail.hash || '' : '';
        const content = String(fd.get('content') || '');
        const res = await apiFetch<{ ok: boolean; hash?: string; error?: string }>('/api/memory/write', {
          method: 'POST',
          body: { spaceId: space.id, file, content, baseHash },
        });
        if (!res.ok) throw new Error(res.error || 'Save failed');
        state.memoryDetail = { spaceId: space.id, file, content, hash: res.hash || '' };
        showToast('Memory file saved');
        await fetchOverview({ forceRender: true });
      } else if (form.id === 'space-settings-form' && space) {
        const fd = new FormData(form);
        const copyFiles = String(fd.get('worktreeCopyFiles') || '')
          .split(/[,，\n]+/)
          .map((s) => s.trim())
          .filter(Boolean);
        await apiFetch('/api/space/update', {
          method: 'POST',
          body: {
            spaceId: space.id,
            name: fd.get('name'),
            maxWorkers: Number(fd.get('maxWorkers')) || 6,
            modelPreset: fd.get('modelPreset'),
            defaultBaseRef: fd.get('defaultBaseRef') || '',
            worktreeCopyFiles: copyFiles,
            worktreeSetupCmd: fd.get('worktreeSetupCmd') || '',
            instructions: fd.get('instructions'),
            verdictGateEnabled: fd.get('verdictGateEnabled') === 'on',
          },
        });
        showToast('Space settings saved');
        await fetchOverview({ forceRender: true });
      }
    } catch (err) {
      showToast(`Submit failed: ${(err as Error).message}`);
    }
  });

  detectMode();
  syncThemeScheme();
  if (window.sidecar?.getWorkspaceUris) {
    void window.sidecar.getWorkspaceUris().then((uris) => {
      state.workspaceUris = Array.isArray(uris) ? uris : [];
    });
    window.sidecar.onWorkspaceChange?.((uris) => {
      state.workspaceUris = Array.isArray(uris) ? uris : [];
    });
  }
  void fetchOverview({ forceRender: true });
  state.pollTimer = setInterval(() => void fetchOverview({ forceRender: false }), POLL_MS);
})();
