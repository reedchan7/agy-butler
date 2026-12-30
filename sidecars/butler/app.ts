/**
 * agy-butler Frontend — Conversational Split Workspace modeled on Claude Projects.
 *
 * Full view (`/full`):
 * - Left pane (~58%): Live Coordinator Chat (Main Chat) with Markdown prose, inline clickable
 *   Thread pills, collapsible tool step summaries, and bottom pill composer.
 * - Right pane (~42%): `Threads` (searchable list -> click to open live side-by-side Thread chat
 *   with `+ Reply in thread` composer + inline Diff/Land/Rebase) and `Context` (Ledger, Memory,
 *   Folders, Routines).
 *
 * Aux Pane view (`/`):
 * - Focused single-column `Threads | Context` companion alongside Antigravity's native chat.
 */

import type {
  AvailableModel,
  HealthEntry,
  LedgerEntry,
  LiveActivitySnapshot,
  MemoryFileMeta,
  MemorySearchHit,
  Routine,
  SlotStats,
  Space,
  Task,
  TaskEvent,
} from '../../lib/types.ts';
import type { ChatMessageItem, ChatToolStep } from '../../lib/chat-stream.ts';

declare global {
  interface Window {
    sidecar?: {
      token?: string;
      conversationId?: string;
      projectId?: string;
      workspaceUris?: string[];
      theme?: string;
      locale?: string;
      language?: string;
      fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
      api?: (path: string, opts?: { method?: string; body?: unknown }) => Promise<unknown>;
      getWorkspaceUris?: () => Promise<string[]>;
      onWorkspaceChange?: (cb: (uris: string[]) => void) => () => void;
      openConversation?: (id: string) => void;
      openFile?: (path: string) => void;
      ui?: {
        setTabTitle?: (title: string) => void;
        toggleConversation?: (id: string) => void;
        toggleAuxPane?: (opts?: { tabType?: string; uri?: string }) => void;
      };
      onContextChange?: (cb: (ctx: { conversationId?: string; projectId?: string; workspaceUris?: string[]; theme?: string; locale?: string; language?: string }) => void) => void;
    };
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
  liveSignature?: string;
  counts: { spaces: number; needsMe: number; activeThreads: number; problems: number };
  problems: HealthEntry[];
  spaces: SpaceOverviewItem[];
  archivedSpaces?: Space[];
  liveByTask?: Record<string, LiveActivitySnapshot>;
}

interface ChatMessagesResponse {
  ok: boolean;
  available: boolean;
  conversationId: string;
  model: string;
  stepCount: number;
  contextTokens: number;
  outputTokens: number;
  currentAction: string;
  messages: ChatMessageItem[];
  truncated?: boolean;
  readError?: string;
  hash: string;
  runState: string;
  isRunning: boolean;
}

interface TaskDiffResponse {
  ok: boolean;
  error?: string;
  headSha?: string;
  changedFiles: Array<{ path: string; status: string; insertions: number; deletions: number }>;
  totalInsertions: number;
  totalDeletions: number;
  aheadCommits?: number;
  dirty?: boolean;
  dirtyFiles: string[];
  patch?: string;
  patchError?: string;
}

interface MergePreviewResponse {
  ok: boolean;
  cleanMerge: boolean;
  branchName: string;
  targetRef: string;
  headSha?: string;
  changedFiles?: Array<{ path: string; status: string; insertions: number; deletions: number }>;
  totalInsertions?: number;
  totalDeletions?: number;
  conflictFiles?: string[];
  detail?: string;
}

type Locale = 'zh' | 'en';
type RightTab = 'threads' | 'context';
type SettingsSection = 'general' | 'memory' | 'folders' | 'routines' | 'advanced';

(function () {
  const LANG_OVERRIDE_KEY = 'butler_lang_override';
  let hostPushedLocale: Locale | null = null;

  function parseLocaleTag(raw: unknown): Locale | null {
    const s = String(raw || '').trim().toLowerCase();
    if (!s) return null;
    if (s === 'zh' || s.startsWith('zh-') || s.startsWith('zh_')) return 'zh';
    if (s === 'en' || s.startsWith('en-') || s.startsWith('en_')) return 'en';
    return null;
  }

  function detectIdeLocale(): Locale {
    if (hostPushedLocale) return hostPushedLocale;
    const fromSidecar = parseLocaleTag(window.sidecar?.locale || window.sidecar?.language);
    if (fromSidecar) return fromSidecar;
    const fromIdeAttr = parseLocaleTag(document.documentElement.getAttribute('data-ide-locale'));
    if (fromIdeAttr) return fromIdeAttr;
    const navLang = (Array.isArray(navigator.languages) && navigator.languages[0]) || navigator.language || '';
    const fromNav = parseLocaleTag(navLang);
    if (fromNav) return fromNav;
    const fromHostAttr = parseLocaleTag(document.documentElement.getAttribute('data-host-locale'));
    if (fromHostAttr) return fromHostAttr;
    return 'en';
  }

  function hasManualLocaleOverride(): boolean {
    try {
      const q = new URLSearchParams(window.location.search).get('lang');
      if (q === 'zh' || q === 'en') return true;
      const saved = window.localStorage?.getItem(LANG_OVERRIDE_KEY);
      return saved === 'zh' || saved === 'en';
    } catch {
      return false;
    }
  }

  function detectInitialLocale(): Locale {
    try {
      const q = new URLSearchParams(window.location.search).get('lang');
      if (q === 'auto') {
        window.localStorage?.removeItem(LANG_OVERRIDE_KEY);
        window.localStorage?.removeItem('butler_lang');
        return detectIdeLocale();
      }
      if (q === 'zh' || q === 'en') return q;
      const saved = window.localStorage?.getItem(LANG_OVERRIDE_KEY);
      if (saved === 'zh' || saved === 'en') return saved;
    } catch {
      // ignore storage errors
    }
    return detectIdeLocale();
  }

  function parseCssColorRgb(raw: string): [number, number, number] | null {
    const s = String(raw || '').trim();
    if (!s) return null;
    if (s.startsWith('#')) {
      const hex = s.slice(1);
      if (hex.length === 3) {
        return [parseInt(hex[0] + hex[0], 16), parseInt(hex[1] + hex[1], 16), parseInt(hex[2] + hex[2], 16)];
      }
      if (hex.length >= 6) {
        return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)];
      }
      return null;
    }
    const m = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(s);
    if (m) return [Number(m[1]), Number(m[2]), Number(m[3])];
    return null;
  }

  function syncThemeScheme(): void {
    const qTheme = new URLSearchParams(window.location.search).get('theme');
    if (qTheme === 'light' || qTheme === 'dark') {
      document.documentElement.setAttribute('data-theme', qTheme);
      return;
    }
    const hostTheme = window.sidecar?.theme;
    if (hostTheme === 'light' || hostTheme === 'dark') {
      document.documentElement.setAttribute('data-theme', hostTheme);
      return;
    }
    const bg = getComputedStyle(document.documentElement).getPropertyValue('--background').trim();
    const rgb = parseCssColorRgb(bg);
    if (rgb) {
      const lum = (0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]) / 255;
      document.documentElement.setAttribute('data-theme', lum < 0.5 ? 'dark' : 'light');
      return;
    }
    const prefersLight = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches;
    document.documentElement.setAttribute('data-theme', prefersLight ? 'light' : 'dark');
  }

  const state: {
    locale: Locale;
    data: OverviewResponse | null;
    lastStructSig: string;
    lastLiveSig: string;
    selectedSpaceId: string;
    rightTab: RightTab;
    rightCollapsed: boolean;
    mobileShowRight: boolean;
    selectedThreadId: string;
    threadSearch: string;
    threadShowDiff: boolean;
    threadDiff: TaskDiffResponse | null;
    threadPreview: MergePreviewResponse | null;
    threadPreviewKey: string;
    threadDiffLoading: boolean;
    mainChat: ChatMessagesResponse | null;
    mainChatHash: string;
    mainOptimistic: Array<{ id: string; text: string; timestampMs: number }>;
    mainDrafts: Map<string, string>;
    mainPollError: string;
    mainModelOverride: string;
    mainSending: boolean;
    threadChat: ChatMessagesResponse | null;
    threadChatHash: string;
    threadOptimistic: Array<{ id: string; text: string; timestampMs: number }>;
    threadDrafts: Map<string, string>;
    threadLoading: boolean;
    threadError: string;
    threadLandError: string;
    threadSending: boolean;
    initialLoading: boolean;
    overviewError: string;
    pollError: string;
    pollSeq: number;
    threadSeq: number;
    diffSeq: number;
    expandedToolGroups: Set<string>;
    workspaceUris: string[];
    models: AvailableModel[];
    modelsLoaded: boolean;
    modelFilter: string;
    popover: string;
    modalKind: '' | 'settings' | 'new_space' | 'dispatch' | 'memory_edit' | 'forget' | 'new_ledger' | 'new_routine' | 'confirm_delete' | 'confirm_land';
    settingsSection: SettingsSection;
    settingsDraft: {
      name: string;
      instructions: string;
      coordinatorModel: string;
      workerModel: string;
      maxWorkers: number;
      verdictGateEnabled: boolean;
    } | null;
    settingsDraftCoordModel: string;
    settingsDraftWorkerModel: string;
    lastFocusBeforeModal: HTMLElement | null;
    editingMemory: { spaceId: string; file: string; content: string; hash?: string; isNew?: boolean } | null;
    confirmingLand: {
      taskId: string;
      title: string;
      branchName: string;
      targetRef: string;
      headSha: string;
      fileCount: number;
      insertions: number;
      deletions: number;
    } | null;
    shellSpaceId: string;
    shellMode: string;
    shellRightView: string;
    pollTimer: ReturnType<typeof setTimeout> | null;
  } = {
    locale: detectInitialLocale(),
    data: null,
    lastStructSig: '',
    lastLiveSig: '',
    selectedSpaceId: '',
    rightTab: 'threads',
    rightCollapsed: false,
    mobileShowRight: false,
    selectedThreadId: '',
    threadSearch: '',
    threadShowDiff: false,
    threadDiff: null,
    threadPreview: null,
    threadPreviewKey: '',
    threadDiffLoading: false,
    mainChat: null,
    mainChatHash: '',
    mainOptimistic: [],
    mainDrafts: new Map(),
    mainPollError: '',
    mainModelOverride: '',
    mainSending: false,
    threadChat: null,
    threadChatHash: '',
    threadOptimistic: [],
    threadDrafts: new Map(),
    threadLoading: false,
    threadError: '',
    threadLandError: '',
    threadSending: false,
    initialLoading: true,
    overviewError: '',
    pollError: '',
    pollSeq: 0,
    threadSeq: 0,
    diffSeq: 0,
    expandedToolGroups: new Set(),
    workspaceUris: [],
    models: [],
    modelsLoaded: false,
    modelFilter: '',
    popover: '',
    modalKind: '',
    settingsSection: 'general',
    settingsDraft: null,
    settingsDraftCoordModel: '',
    settingsDraftWorkerModel: '',
    lastFocusBeforeModal: null,
    editingMemory: null,
    confirmingLand: null,
    shellSpaceId: '__init__',
    shellMode: '',
    shellRightView: '',
    pollTimer: null,
  };

  function syncDocumentLang(): void {
    document.documentElement.lang = state.locale === 'zh' ? 'zh-CN' : 'en';
  }

  function L(zh: string, en: string): string {
    return state.locale === 'zh' ? zh : en;
  }

  function esc(str: unknown): string {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fileUriToPath(uri: string): string {
    if (!uri) return '';
    if (uri.startsWith('file://')) {
      try {
        return decodeURIComponent(new URL(uri).pathname);
      } catch {
        return uri.replace(/^file:\/\//, '');
      }
    }
    return uri;
  }

  function relTime(ms: number | null | undefined): string {
    if (!ms) return '';
    const diff = Math.max(0, Date.now() - Number(ms));
    const sec = Math.floor(diff / 1000);
    if (sec < 45) return L('刚刚', 'just now');
    const min = Math.floor(sec / 60);
    if (min < 60) return L(`${min}分钟前`, `${min}m`);
    const hr = Math.floor(min / 60);
    if (hr < 24) return L(`${hr}小时前`, `${hr}h`);
    const day = Math.floor(hr / 24);
    return L(`${day}天前`, `${day}d`);
  }

  function formatDateHeader(ms: number): string {
    const d = new Date(ms || Date.now());
    if (state.locale === 'zh') {
      return d.toLocaleString('zh-CN', { month: 'short', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit' });
    }
    return d.toLocaleString('en-US', { weekday: 'long', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  }

  function fmtTokens(n: number): string {
    if (!n || n <= 0) return '0';
    if (n >= 1000) return `${Math.round(n / 1000)}K`;
    return String(n);
  }

  const ICONS = {
    project: '<svg viewBox="0 0 24 24" class="icon sm"><path d="M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3z"></path><path d="M12 12l8-4.5M12 12v9M12 12L4 7.5"></path></svg>',
    dots: '<svg viewBox="0 0 24 24" class="icon"><circle cx="5" cy="12" r="1.3" fill="currentColor" stroke="none"></circle><circle cx="12" cy="12" r="1.3" fill="currentColor" stroke="none"></circle><circle cx="19" cy="12" r="1.3" fill="currentColor" stroke="none"></circle></svg>',
    bell: '<svg viewBox="0 0 24 24" class="icon"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"></path><path d="M13.73 21a2 2 0 0 1-3.46 0"></path></svg>',
    gear: '<svg viewBox="0 0 24 24" class="icon"><circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"></path></svg>',
    threads: '<svg viewBox="0 0 24 24" class="icon sm"><rect x="3" y="4" width="18" height="16" rx="2"></rect><line x1="7" y1="9" x2="17" y2="9"></line><line x1="7" y1="13" x2="13" y2="13"></line></svg>',
    context: '<svg viewBox="0 0 24 24" class="icon sm"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"></path><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"></path></svg>',
    plus: '<svg viewBox="0 0 24 24" class="icon"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>',
    arrowUp: '<svg viewBox="0 0 24 24" class="icon sm"><line x1="12" y1="19" x2="12" y2="5"></line><polyline points="5 12 12 5 19 12"></polyline></svg>',
    back: '<svg viewBox="0 0 24 24" class="icon"><polyline points="15 18 9 12 15 6"></polyline></svg>',
    search: '<svg viewBox="0 0 24 24" class="icon sm"><circle cx="11" cy="11" r="7"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>',
    external: '<svg viewBox="0 0 24 24" class="icon sm"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><polyline points="15 3 21 3 21 9"></polyline><line x1="10" y1="14" x2="21" y2="3"></line></svg>',
    close: '<svg viewBox="0 0 24 24" class="icon"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>',
    check: '<svg viewBox="0 0 24 24" class="icon sm"><polyline points="20 6 9 17 4 12"></polyline></svg>',
    branch: '<svg viewBox="0 0 24 24" class="icon sm"><circle cx="6" cy="6" r="2.5"></circle><circle cx="18" cy="18" r="2.5"></circle><circle cx="6" cy="18" r="2.5"></circle><path d="M6 8.5v7M8.5 6H14a4 4 0 0 1 4 4v5.5"></path></svg>',
    folder: '<svg viewBox="0 0 24 24" class="icon sm"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"></path></svg>',
    panel: '<svg viewBox="0 0 24 24" class="icon sm"><rect x="3" y="4" width="18" height="16" rx="2"></rect><line x1="15" y1="4" x2="15" y2="20"></line></svg>',
    chevronRight: '<svg viewBox="0 0 24 24" class="icon sm"><polyline points="9 18 15 12 9 6"></polyline></svg>',
    chevronDown: '<svg viewBox="0 0 24 24" class="icon sm"><polyline points="6 9 12 15 18 9"></polyline></svg>',
    clock: '<svg viewBox="0 0 24 24" class="icon sm"><circle cx="12" cy="12" r="9"></circle><polyline points="12 7 12 12 15 14"></polyline></svg>',
    memory: '<svg viewBox="0 0 24 24" class="icon sm"><path d="M12 2a7 7 0 0 0-7 7c0 2.4 1.2 4.5 3 5.7V17a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1v-2.3c1.8-1.2 3-3.3 3-5.7a7 7 0 0 0-7-7z"></path><line x1="9" y1="21" x2="15" y2="21"></line></svg>',
    sliders: '<svg viewBox="0 0 24 24" class="icon sm"><line x1="4" y1="21" x2="4" y2="14"></line><line x1="4" y1="10" x2="4" y2="3"></line><line x1="12" y1="21" x2="12" y2="12"></line><line x1="12" y1="8" x2="12" y2="3"></line><line x1="20" y1="21" x2="20" y2="16"></line><line x1="20" y1="12" x2="20" y2="3"></line></svg>',
  };

  async function apiFetch<T = unknown>(path: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
    if (window.sidecar?.api) {
      const res = (await window.sidecar.api(path, opts)) as T & { error?: string };
      if (res && typeof res === 'object' && 'error' in res && res.error) {
        throw new Error(String(res.error));
      }
      return res;
    }
    const fetcher = window.sidecar?.fetch || fetch;
    const headers: Record<string, string> = {};
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    if (window.sidecar?.token) headers['x-sidecar-token'] = window.sidecar.token;
    const res = await fetcher(path, {
      method: opts.method || 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const json = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok || (json && typeof json === 'object' && 'error' in json && json.error)) {
      throw new Error(String((json as { error?: string })?.error || `HTTP ${res.status}`));
    }
    return json;
  }

  function showToast(msg: string): void {
    const root = document.getElementById('toast-root');
    if (!root) return;
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = msg;
    root.appendChild(el);
    setTimeout(() => el.remove(), 2800);
  }

  function isAuxMode(): boolean {
    const attr = document.documentElement.getAttribute('data-view');
    if (attr === 'aux') return true;
    if (attr === 'full') return false;
    return window.innerWidth <= 560;
  }

  function syncModeClass(): void {
    document.body.classList.toggle('mode-aux', isAuxMode());
  }

  function getActiveSpace(): SpaceOverviewItem | null {
    const spaces = state.data?.spaces || [];
    if (spaces.length === 0) return null;
    if (state.selectedSpaceId) {
      const hit = spaces.find((s) => s.id === state.selectedSpaceId);
      if (hit) return hit;
    }
    if (state.data?.boundSpaceId) {
      const bound = spaces.find((s) => s.id === state.data?.boundSpaceId);
      if (bound) {
        state.selectedSpaceId = bound.id;
        return bound;
      }
    }
    state.selectedSpaceId = spaces[0].id;
    return spaces[0];
  }

  function findTask(space: SpaceOverviewItem | null, taskId: string): Task | null {
    if (!space || !taskId) return null;
    return space.tasks.find((t) => t.id === taskId) || null;
  }

  function isVerifierStopped(task: Task): boolean {
    return (
      task.stage === 'awaiting_review' &&
      task.verdictStatus === 'pending' &&
      task.latestVerifierRun?.status === 'ended'
    );
  }

  function taskDotClass(task: Task): string {
    if (isVerifierStopped(task)) return 'dot-warn';
    const isVerifying = task.stage === 'awaiting_review' && task.verdictStatus === 'pending';
    if (task.stage === 'working' || isVerifying) return task.latestRun?.stallReason ? 'dot-warn' : 'dot-run';
    if (task.stage === 'needs_answer' || task.stage === 'needs_approval') return 'dot-warn';
    if (task.stage === 'blocked_failed') return 'dot-err';
    if (task.stage === 'awaiting_review') return 'dot-ok';
    if (task.stage === 'ended' && task.outcome === 'completed') return 'dot-ok';
    return 'dot-muted';
  }

  function taskStageText(task: Task): { label: string; tone: string } {
    if (isVerifierStopped(task)) {
      return { label: L('核验中断', 'Verify stopped'), tone: 'warn' };
    }
    if (task.stage === 'awaiting_review' && task.verdictStatus === 'pending') {
      return { label: L('独立核验中', 'Verifying'), tone: 'run' };
    }
    if (task.stage === 'working') {
      return task.latestRun?.stallReason
        ? { label: L('进展停滞', 'Stalled'), tone: 'warn' }
        : { label: L('执行中', 'Running'), tone: 'run' };
    }
    if (task.stage === 'queued') return { label: L('排队中', 'Queued'), tone: '' };
    if (task.stage === 'needs_answer') return { label: L('等你回复', 'Needs input'), tone: 'warn' };
    if (task.stage === 'needs_approval') return { label: L('等你批准', 'Approval'), tone: 'warn' };
    if (task.stage === 'awaiting_review') return { label: L('待合入验收', 'Ready'), tone: 'ok' };
    if (task.stage === 'blocked_failed') return { label: L('受阻', 'Blocked'), tone: 'err' };
    if (task.stage === 'ended') {
      return task.outcome === 'completed'
        ? { label: L('已合入', 'Done'), tone: 'ok' }
        : { label: L('已结束', 'Ended'), tone: '' };
    }
    return { label: task.stage, tone: '' };
  }

  function taskNeedsYou(task: Task): boolean {
    if (task.stage === 'ended') return false;
    if (task.latestRun?.stallReason) return true;
    if (isVerifierStopped(task)) return true;
    if (task.stage === 'needs_answer' || task.stage === 'needs_approval' || task.stage === 'blocked_failed') return true;
    if (task.stage === 'awaiting_review' && task.verdictStatus !== 'pending') return true;
    return false;
  }

  function localizeActionText(raw: string): string {
    const s = String(raw || '').trim();
    if (!s || state.locale !== 'zh') return s;
    if (s.startsWith('Read ')) return `正在读取 ${s.slice(5)}`;
    if (s.startsWith('Edited ')) return `正在修改 ${s.slice(7)}`;
    if (s.startsWith('Created ')) return `正在新建 ${s.slice(8)}`;
    if (s.startsWith('Run: ')) return `正在运行：${s.slice(5)}`;
    if (s.startsWith('run_command: ')) return `正在运行：${s.slice(13)}`;
    if (s.startsWith('edit_file: ')) return `正在修改 ${s.slice(11)}`;
    if (s.startsWith('write_file: ')) return `正在新建 ${s.slice(12)}`;
    if (s.startsWith('read_file: ')) return `正在读取 ${s.slice(11)}`;
    if (s.startsWith('Dispatched ')) return `已派发 ${s.slice(11)}`;
    return s;
  }

  // ---------- Safe Minimal Markdown Renderer ----------

  function renderInlineMd(raw: string): string {
    let s = esc(raw);
    // Inline code first (protect content inside backticks)
    const codeSlots: string[] = [];
    s = s.replace(/`([^`\n]+)`/g, (_m, code) => {
      const idx = codeSlots.push(`<code>${code}</code>`) - 1;
      return `\u0000CODE${idx}\u0000`;
    });
    // Markdown links [label](https://... or sidecar://...)
    s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
    // Bold & italic
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, '$1<em>$2</em>');
    // Restore code slots
    s = s.replace(/\u0000CODE(\d+)\u0000/g, (_m, idx) => codeSlots[Number(idx)] || '');
    return s;
  }

  function renderMarkdown(raw: string): string {
    const src = String(raw || '').replace(/\r\n/g, '\n').trim();
    if (!src) return '';

    const codeBlocks: string[] = [];
    const withPlaceholders = src.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_m, _lang, body) => {
      const idx = codeBlocks.push(`<pre><code>${esc(body.replace(/\n$/, ''))}</code></pre>`) - 1;
      return `\n\u0000BLOCK${idx}\u0000\n`;
    });

    const lines = withPlaceholders.split('\n');
    const out: string[] = [];
    let listTag: '' | 'ul' | 'ol' = '';
    let paraBuf: string[] = [];

    const flushPara = () => {
      if (paraBuf.length === 0) return;
      out.push(`<p>${paraBuf.map(renderInlineMd).join('<br />')}</p>`);
      paraBuf = [];
    };
    const flushList = () => {
      if (!listTag) return;
      out.push(`</${listTag}>`);
      listTag = '';
    };

    for (const line of lines) {
      const trimmed = line.trim();
      const blk = /^\u0000BLOCK(\d+)\u0000$/.exec(trimmed);
      if (blk) {
        flushPara();
        flushList();
        out.push(codeBlocks[Number(blk[1])] || '');
        continue;
      }
      if (!trimmed) {
        flushPara();
        flushList();
        continue;
      }
      const hMatch = /^(#{1,3})\s+(.+)$/.exec(trimmed);
      if (hMatch) {
        flushPara();
        flushList();
        const lvl = hMatch[1].length;
        out.push(`<h${lvl}>${renderInlineMd(hMatch[2])}</h${lvl}>`);
        continue;
      }
      const ulMatch = /^[-*•]\s+(.+)$/.exec(trimmed);
      if (ulMatch) {
        flushPara();
        if (listTag !== 'ul') {
          flushList();
          listTag = 'ul';
          out.push('<ul>');
        }
        out.push(`<li>${renderInlineMd(ulMatch[1])}</li>`);
        continue;
      }
      const olMatch = /^\d+\.\s+(.+)$/.exec(trimmed);
      if (olMatch) {
        flushPara();
        if (listTag !== 'ol') {
          flushList();
          listTag = 'ol';
          out.push('<ol>');
        }
        out.push(`<li>${renderInlineMd(olMatch[1])}</li>`);
        continue;
      }
      flushList();
      paraBuf.push(line);
    }
    flushPara();
    flushList();
    return out.join('');
  }

  function renderDiffHtml(patch: string): string {
    return esc(patch || '')
      .split('\n')
      .map((line) => {
        if (line.startsWith('+') && !line.startsWith('+++')) return `<span class="diff-add">${line}</span>`;
        if (line.startsWith('-') && !line.startsWith('---')) return `<span class="diff-del">${line}</span>`;
        if (line.startsWith('@@')) return `<span class="diff-hunk">${line}</span>`;
        return line;
      })
      .join('\n');
  }

  // ---------- Chat Stream Rendering Helpers ----------

  function localizeToolStep(t: ChatToolStep): string {
    if (state.locale !== 'zh') return t.label;
    const tgt = t.target ? `「${t.target}」` : '';
    switch (t.tool) {
      case 'butler_task_dispatch':
        return tgt ? `已派发 ${tgt}` : '已派发后台线程';
      case 'butler_ledger_manage':
        return '已更新工作账本';
      case 'butler_memory_write':
        return tgt ? `已更新记忆 ${tgt}` : '已更新项目记忆';
      case 'butler_memory_search':
      case 'butler_memory_read':
        return '已查阅项目记忆';
      case 'butler_task_answer':
        return '已向线程发送决策';
      case 'butler_task_land':
        if (t.label.includes('Landed')) return '已合入目标分支';
        if (t.label.includes('rebase')) return '已请求变基复测';
        return '已预演合入差异';
      case 'butler_task_diff':
        return '已检查工作区差异';
      case 'butler_verdict_claim':
        return '已认领独立核验结论';
      case 'butler_verdict_record':
        return '已记录独立核验结论';
      case 'butler_worker_report':
        return tgt ? `已汇报进展 ${tgt}` : '已汇报线程状态';
      case 'butler_worker_ask':
        return '已发起人工拍板请求';
      case 'butler_overview':
        return '已检查空间总览';
      case 'read_file':
        return tgt ? `已读取 ${tgt}` : '已读取文件';
      case 'write_file':
        return tgt ? `已新建 ${tgt}` : '已新建文件';
      case 'edit_file':
        return tgt ? `已修改 ${tgt}` : '已修改文件';
      case 'run_command':
        return t.target ? `运行：${t.target}` : '已执行命令';
      case 'invoke_subagent':
        return tgt ? `子智能体：${tgt}` : '已启动子智能体';
      default:
        return t.label;
    }
  }

  function localizeMilestoneText(text: string): string {
    if (state.locale !== 'zh') return text;
    if (text === 'Context compacted automatically') return '上下文已自动压缩';
    if (text.startsWith('Context rotated')) return '主聊上下文已轮换交接';
    if (text === 'Main Chat rotated cleanly') return '主聊已无感轮换至新上下文';
    return text;
  }

  function ledgerKindLabel(kind: string): string {
    switch (kind) {
      case 'constraint':
        return L('约束', 'Constraint');
      case 'correction':
        return L('纠偏', 'Correction');
      case 'open_question':
        return L('待决', 'Open question');
      case 'context_gap':
        return L('缺口', 'Context gap');
      default:
        return kind;
    }
  }

  function renderToolGroup(msgId: string, tools: ChatToolStep[]): string {
    if (!tools || tools.length === 0) return '';
    const expanded = state.expandedToolGroups.has(msgId);
    const visible = expanded ? tools : tools.slice(0, 3);
    const hiddenCount = tools.length - visible.length;
    const rows = visible
      .map(
        (t) =>
          `<div class="tool-step-line"><span class="step-check">${ICONS.check}</span><span class="trunc">${esc(localizeToolStep(t))}</span></div>`,
      )
      .join('');
    const toggleBtn =
      tools.length > 3
        ? `<button type="button" class="tool-more-btn" data-toggle-tools="${esc(msgId)}">${
            expanded ? L('收起步骤', 'Show less') : L(`展开其余 ${hiddenCount} 步`, `Show ${hiddenCount} more`)
          }</button>`
        : '';
    return `<div class="tool-disclosure">${rows}${toggleBtn}</div>`;
  }

  function renderInlineThreadPills(space: SpaceOverviewItem | null, taskIds: string[] | undefined): string {
    if (!space || !taskIds || taskIds.length === 0) return '';
    const pills = taskIds
      .map((id) => findTask(space, id))
      .filter((t): t is Task => Boolean(t))
      .map((t) => {
        const selected = state.selectedThreadId === t.id ? ' selected' : '';
        return `
          <button type="button" class="thread-ref-pill${selected}" data-open-thread="${esc(t.id)}">
            <span class="dot ${taskDotClass(t)}"></span>
            <span class="trunc">${esc(t.title)}</span>
            ${ICONS.chevronRight}
          </button>
        `;
      })
      .join('');
    return pills ? `<div class="inline-threads">${pills}</div>` : '';
  }

  function renderTimelineHtml(
    space: SpaceOverviewItem | null,
    messages: ChatMessageItem[],
    optimistic: Array<{ id: string; text: string; timestampMs: number }>,
    { showWelcome = false, isRunning = false, currentAction = '', includeThreadPills = true }: {
      showWelcome?: boolean;
      isRunning?: boolean;
      currentAction?: string;
      includeThreadPills?: boolean;
    } = {},
  ): string {
    const blocks: string[] = [];

    if (showWelcome && space) {
      const startMs = space.createdAtMs || Date.now();
      blocks.push(`<div class="date-divider">${esc(formatDateHeader(startMs))}</div>`);
      blocks.push(`
        <div class="welcome-prose">
          <p>${L(
            `你好 👋 欢迎来到「${esc(space.name)}」。可以直接丢给我一件事或一整张任务清单，我会并行拆解协调并随时同步进展；你也可以给我立项目规则或安排定时任务。`,
            `Hi 👋 welcome to ${esc(space.name)}. Start with one thing or a whole list. I'll coordinate it all at once and keep you updated. You can also give me project instructions or scheduled tasks.`,
          )}</p>
          <p class="welcome-sub">${L('今天想先从哪里开始？', 'What would you like to start with?')}</p>
        </div>
      `);
    }

    let lastDateKey = '';
    for (const m of messages) {
      if (m.timestampMs) {
        const dayKey = new Date(m.timestampMs).toDateString();
        if (lastDateKey && dayKey !== lastDateKey) {
          blocks.push(`<div class="date-divider">${esc(formatDateHeader(m.timestampMs))}</div>`);
        }
        lastDateKey = dayKey;
      }

      if (m.role === 'milestone') {
        blocks.push(`<div class="milestone-row">${esc(localizeMilestoneText(m.text))}</div>`);
        continue;
      }

      if (m.role === 'user') {
        blocks.push(`<div class="msg-user-row"><div class="msg-user-bubble">${esc(m.text)}</div></div>`);
        continue;
      }

      const toolsHtml = m.tools?.length ? renderToolGroup(m.id, m.tools) : '';
      const pillsHtml = includeThreadPills ? renderInlineThreadPills(space, m.linkedTaskIds) : '';
      const bodyHtml = m.text ? `<div class="prose">${renderMarkdown(m.text)}</div>` : '';
      if (bodyHtml || toolsHtml || pillsHtml) {
        blocks.push(`<div class="msg-assistant">${toolsHtml}${pillsHtml}${bodyHtml}</div>`);
      }
    }

    for (const opt of optimistic) {
      blocks.push(`<div class="msg-user-row"><div class="msg-user-bubble optimistic">${esc(opt.text)}</div></div>`);
    }

    if (isRunning) {
      const statusText = currentAction ? esc(localizeActionText(currentAction)) : L('正在思考与协调…', 'Thinking…');
      blocks.push(`<div class="thinking-row"><span class="dot dot-run"></span><span class="trunc">${statusText}</span></div>`);
    }

    return blocks.join('');
  }

  // ---------- Workspace Shell & Targeted Slot Patching ----------

  function autoModelDisplayLabel(tier: string): string {
    const t = String(tier || '').trim();
    if (t === 'pro') return L('自动（默认 Pro）', 'Auto (Pro)');
    if (t === 'flash') return L('自动（默认 Flash）', 'Auto (Flash)');
    if (t === 'flash_lite') return L('自动（默认 Flash Lite）', 'Auto (Flash Lite)');
    return L(`自动（${modelDisplayLabel(t)}）`, `Auto (${modelDisplayLabel(t)})`);
  }

  function modelDisplayLabel(modelId: string): string {
    const id = String(modelId || '').trim();
    if (!id) return L('默认模型', 'Default');
    const hit = state.models.find((m) => m.id === id);
    if (hit) return hit.label;
    if (id === 'pro') return L('自动 · Pro', 'Auto · Pro');
    if (id === 'flash') return L('自动 · Flash', 'Auto · Flash');
    if (id === 'flash_lite') return L('自动 · Flash Lite', 'Auto · Flash Lite');
    return id;
  }

  function resolveCoordModel(space: SpaceOverviewItem): string {
    if (space.coordinatorModel) return space.coordinatorModel;
    if (space.modelPreset === 'fast') return 'flash';
    return 'pro';
  }

  function resolveWorkerModel(space: SpaceOverviewItem): string {
    if (space.workerModel) return space.workerModel;
    if (space.modelPreset === 'ultimate') return 'pro';
    if (space.modelPreset === 'fast') return 'flash_lite';
    return 'flash';
  }

  async function fetchAvailableModels(): Promise<void> {
    try {
      const res = await apiFetch<{ ok?: boolean; models?: AvailableModel[] }>('/api/models');
      if (Array.isArray(res.models) && res.models.length > 0) {
        state.models = res.models;
        state.modelsLoaded = true;
        const space = getActiveSpace();
        if (space) {
          const lbl = document.getElementById('model-picker-label');
          if (lbl) lbl.textContent = modelDisplayLabel(state.mainModelOverride || resolveCoordModel(space));
        }
      }
    } catch {
      // keep fallback tier options
    }
  }

  function modelVendorGroup(m: AvailableModel): string {
    const s = `${m.label} ${m.id}`.toLowerCase();
    if (s.includes('orchestrator')) return 'Orchestrator';
    if (s.includes('claude')) return 'Claude';
    if (s.includes('gemini')) return 'Gemini';
    return L('其他', 'Other');
  }

  function renderModelListItemsHtml(
    selectedId: string,
    dataAttr: string,
    filterQuery: string,
    { allowAuto = false, autoLabel = '' }: { allowAuto?: boolean; autoLabel?: string } = {},
  ): string {
    const list: AvailableModel[] =
      state.models.length > 0
        ? state.models
        : [
            { id: 'pro', label: L('自动 · Pro', 'Auto · Pro') },
            { id: 'flash', label: L('自动 · Flash', 'Auto · Flash') },
            { id: 'flash_lite', label: L('自动 · Flash Lite', 'Auto · Flash Lite') },
          ];
    const q = filterQuery.trim().toLowerCase();
    const filtered = q ? list.filter((m) => `${m.label} ${m.id}`.toLowerCase().includes(q)) : list;
    const parts: string[] = [];

    if (allowAuto && (!q || 'auto 默认 自动 default'.includes(q))) {
      const autoActive = !selectedId;
      parts.push(`
        <button type="button" class="popover-item ${autoActive ? 'active' : ''}" ${dataAttr}="__auto__">
          <span class="trunc">${esc(autoLabel || L('自动（跟随默认）', 'Auto (default)'))}</span>
          ${autoActive ? ICONS.check : ''}
        </button>
        <div class="popover-sep"></div>
      `);
    }

    if (filtered.length === 0) {
      return parts.join('') + `<div class="popover-body">${L('没有匹配的模型。', 'No matching models.')}</div>`;
    }

    const groups = new Map<string, AvailableModel[]>();
    for (const m of filtered) {
      const g = modelVendorGroup(m);
      const arr = groups.get(g) || [];
      arr.push(m);
      groups.set(g, arr);
    }

    for (const [groupName, items] of groups) {
      if (groups.size > 1) {
        parts.push(`<div class="popover-group-label">${esc(groupName)}</div>`);
      }
      for (const m of items) {
        const active = selectedId === m.id;
        const tagHtml = m.tag ? `<span class="model-tag">${esc(m.tag)}</span>` : '';
        parts.push(`
          <button type="button" class="popover-item ${active ? 'active' : ''}" ${dataAttr}="${esc(m.id)}">
            <span class="trunc" style="display:inline-flex;align-items:center;gap:6px;min-width:0;">
              <span class="trunc">${esc(m.label)}</span>
              ${tagHtml}
            </span>
            ${active ? ICONS.check : ''}
          </button>
        `);
      }
    }
    return parts.join('');
  }

  function renderModelListHtml(
    selectedId: string,
    dataAttr: string,
    title: string,
    { allowAuto = false, autoLabel = '' }: { allowAuto?: boolean; autoLabel?: string } = {},
  ): string {
    const showSearch = state.models.length > 6;
    return `
      <div class="popover-title">${esc(title)}</div>
      ${
        showSearch
          ? `<div class="popover-search-wrap"><input id="model-filter-input" class="popover-search-input" type="text" placeholder="${L('筛选模型…', 'Filter models…')}" value="${esc(state.modelFilter)}" data-model-attr="${esc(dataAttr)}" data-model-selected="${esc(selectedId)}" data-model-allow-auto="${allowAuto ? '1' : '0'}" data-model-auto-label="${esc(autoLabel)}" autocomplete="off" /></div>`
          : ''
      }
      <div id="model-list-items">${renderModelListItemsHtml(selectedId, dataAttr, state.modelFilter, { allowAuto, autoLabel })}</div>
    `;
  }

  function renderOnboardingHtml(): string {
    const wsPath = fileUriToPath(state.workspaceUris[0] || '');
    const wsName = wsPath ? wsPath.split('/').filter(Boolean).pop() || '' : '';
    return `
      <div class="onboarding-canvas">
        <div class="onboarding-mark">${ICONS.project}</div>
        <h1>${L('创建你的第一个 Butler 项目空间', 'Create your first Butler Project')}</h1>
        <p>${L(
          '左栏像同事一样和总控直接对话，右栏随时查看和插话并行干活的子线程；规则账本、项目记忆与冲突变基自动兜底。',
          'Chat directly with your Project Coordinator on the left while parallel isolated worker threads execute and stay inspectable on the right.',
        )}</p>
        <div class="onboarding-actions">
          ${
            wsPath
              ? `<button type="button" class="btn btn-primary" data-action="quick-init-workspace">${ICONS.plus}<span>${L(`一键初始化「${esc(wsName)}」`, `Start with "${esc(wsName)}"`)}</span></button>
                 <button type="button" class="btn" data-action="open-new-space">${L('自定义项目', 'Custom project')}</button>`
              : `<button type="button" class="btn btn-primary" data-action="open-new-space">${ICONS.plus}<span>${L('新建项目空间', 'New project')}</span></button>`
          }
          <button type="button" class="btn btn-ghost" data-action="toggle-locale">${state.locale === 'zh' ? 'EN' : '中文'}</button>
        </div>
      </div>
    `;
  }

  function renderWorkspaceShell(space: SpaceOverviewItem): void {
    const root = document.getElementById('workspace');
    if (!root) return;

    const aux = isAuxMode();
    const coordModel = state.mainModelOverride || resolveCoordModel(space);
    const activeCount = space.tasks.filter((t) => t.stage !== 'ended').length;
    const needsCount = space.tasks.filter(taskNeedsYou).length;

    const splitClasses = ['split-grid'];
    if (state.rightCollapsed && !aux) splitClasses.push('right-collapsed');
    if (state.mobileShowRight) splitClasses.push('mobile-show-right');

    const rightHeaderLeft = aux
      ? `
        <button type="button" class="project-switcher" data-popover="projects" id="btn-project-switcher">
          <span class="project-dot ${space.pausedAtMs ? 'paused' : ''}">${ICONS.project}</span>
          <span class="trunc">${esc(space.name)}</span>
          ${ICONS.chevronDown}
        </button>
        <div class="pane-tabs">
          <button type="button" class="pane-tab ${state.rightTab === 'threads' ? 'active' : ''}" data-right-tab="threads">
            <span>${L('线程', 'Threads')}</span>
            <span id="threads-tab-pill" class="tab-pill ${activeCount === 0 ? 'hidden' : ''}">${activeCount}</span>
          </button>
          <button type="button" class="pane-tab ${state.rightTab === 'context' ? 'active' : ''}" data-right-tab="context">
            <span>${L('上下文', 'Context')}</span>
          </button>
        </div>
      `
      : `
        <div class="pane-tabs">
          <button type="button" class="pane-tab ${state.rightTab === 'threads' ? 'active' : ''}" data-right-tab="threads">
            ${ICONS.threads}
            <span>${L('线程', 'Threads')}</span>
            <span id="threads-tab-pill" class="tab-pill ${activeCount === 0 ? 'hidden' : ''}">${activeCount}</span>
          </button>
          <button type="button" class="pane-tab ${state.rightTab === 'context' ? 'active' : ''}" data-right-tab="context">
            ${ICONS.context}
            <span>${L('上下文', 'Context')}</span>
          </button>
          <button type="button" class="icon-btn" data-action="open-dispatch" title="${L('新建独立线程', 'New thread')}">${ICONS.plus}</button>
        </div>
      `;

    const rightBodyHtml = renderRightPaneBodyHtml();

    const leftPaneHtml = aux
      ? ''
      : `
        <section class="pane-left">
          <header class="pane-head">
            <div class="pane-head-left">
              <button type="button" class="project-switcher" data-popover="projects" id="btn-project-switcher">
                <span class="project-dot ${space.pausedAtMs ? 'paused' : ''}">${ICONS.project}</span>
                <span class="trunc">${esc(space.name)}</span>
                ${ICONS.dots}
              </button>
            </div>
            <div class="pane-head-right">
              <button type="button" class="btn btn-xs mobile-only-btn" data-action="mobile-show-right">
                ${ICONS.threads}<span>${L('线程', 'Threads')}${activeCount > 0 ? ` (${activeCount})` : ''}</span>
              </button>
              <button type="button" class="icon-btn" data-popover="notifications" id="btn-notif" title="${L('待处理提醒', 'Notifications')}">
                ${ICONS.bell}
                <span id="notif-pip" class="notif-pip ${needsCount === 0 ? 'hidden' : ''}"></span>
              </button>
              <button type="button" class="icon-btn" data-action="open-settings" title="${L('项目设置', 'Project settings')}">${ICONS.gear}</button>
              ${
                space.mainConversationId
                  ? `<button type="button" class="icon-btn" data-open-conv="${esc(space.mainConversationId)}" title="${L('在原生标签页打开主聊', 'Open native conversation')}">${ICONS.external}</button>`
                  : ''
              }
              <button type="button" class="icon-btn" data-action="toggle-locale" title="${L('切换中英文', 'Switch language')}">${state.locale === 'zh' ? 'EN' : '中'}</button>
              ${
                state.rightCollapsed
                  ? `<button type="button" class="icon-btn" data-action="toggle-right-pane" title="${L('展开右栏', 'Show right pane')}">${ICONS.panel}</button>`
                  : ''
              }
            </div>
          </header>

          <div id="main-chat-scroll" class="chat-scroll">
            <div id="main-chat-column" class="chat-column"></div>
          </div>

          <div class="composer-wrap">
            <div class="composer-inner">
              <div id="main-attention-nudge" class="attention-nudge hidden"></div>
              <form id="main-composer-form" class="composer-box">
                <button type="button" class="composer-plus" data-popover="composer_plus" id="btn-composer-plus" title="${L('快捷操作', 'Quick actions')}">${ICONS.plus}</button>
                <textarea id="main-composer-input" class="composer-input" rows="1" placeholder="${L('给 Butler 发消息、布置任务或定规矩…', 'Ask Butler a question or start a task…')}"></textarea>
                <button type="submit" id="main-send-btn" class="composer-send" aria-label="${L('发送', 'Send')}">${ICONS.arrowUp}</button>
              </form>
              <div class="composer-meta">
                <span id="watchdog-mini-status" class="trunc"></span>
                <div class="composer-meta-right">
                  <button type="button" class="meta-pill-btn" data-popover="model_picker" id="btn-model-picker">
                    <span id="model-picker-label">${esc(modelDisplayLabel(coordModel))}</span>
                    ${ICONS.chevronDown}
                  </button>
                  <button type="button" class="meta-pill-btn" data-popover="context_usage" id="btn-context-usage" title="${L('上下文用量与主聊轮换', 'Context usage & rotation')}">
                    <span id="context-usage-text" class="num">0</span>
                    <span id="context-ring" class="context-ring"></span>
                  </button>
                </div>
              </div>
            </div>
          </div>
        </section>
      `;

    root.innerHTML = `
      <div id="poll-error-bar" class="reconnect-bar hidden"></div>
      <div class="${splitClasses.join(' ')}" id="split-grid">
        ${leftPaneHtml}

        <aside class="pane-right">
          <header class="pane-head">
            <div class="pane-head-left">
              ${!aux ? `<button type="button" class="btn btn-xs mobile-only-btn" data-action="mobile-show-left">${ICONS.back}<span>${L('对话', 'Chat')}</span></button>` : ''}
              ${rightHeaderLeft}
            </div>
            <div class="pane-head-right">
              ${
                aux
                  ? `
                    <button type="button" class="icon-btn" data-action="open-settings" title="${L('项目设置', 'Project settings')}">${ICONS.gear}</button>
                    <button type="button" class="icon-btn" data-action="toggle-locale">${state.locale === 'zh' ? 'EN' : '中'}</button>
                  `
                  : `<button type="button" class="icon-btn" data-action="toggle-right-pane" title="${L('收起右栏', 'Collapse right pane')}">${ICONS.panel}</button>`
              }
            </div>
          </header>
          <div id="right-pane-body" class="right-pane-body">${rightBodyHtml}</div>
        </aside>
      </div>
    `;

    state.shellSpaceId = space.id;
    state.shellMode = `${aux ? 'aux' : 'full'}:${state.rightCollapsed ? 'c' : 'o'}:${state.mobileShowRight ? 'r' : 'l'}:${state.locale}`;
    state.shellRightView = `${state.rightTab}:${state.selectedThreadId ? `detail:${state.selectedThreadId}` : 'list'}`;

    wireMainComposer();
    wireRightPaneInputs();
  }

  function renderRightPaneBodyHtml(): string {
    if (state.rightTab === 'context') {
      return `<div id="context-slot" class="context-scroll"></div>`;
    }
    if (state.selectedThreadId) {
      return `
        <div id="thread-subhead-slot" class="thread-subhead"></div>
        <div id="thread-chat-scroll" class="chat-scroll">
          <div id="thread-banner-slot" style="display:flex;flex-direction:column;gap:8px;margin-bottom:12px;"></div>
          <div id="thread-chat-column" class="chat-column"></div>
        </div>
        <div class="composer-wrap">
          <div class="composer-inner">
            <form id="thread-composer-form" class="composer-box">
              <button type="button" class="composer-plus" data-action="toggle-thread-diff" title="${L('查看代码差异', 'Toggle code diff')}">${ICONS.branch}</button>
              <textarea id="thread-composer-input" class="composer-input" rows="1" placeholder="${L('在此线程直接回复或追发指示…', 'Reply in thread…')}"></textarea>
              <button type="submit" id="thread-send-btn" class="composer-send" aria-label="${L('发送', 'Send')}">${ICONS.arrowUp}</button>
            </form>
          </div>
        </div>
      `;
    }
    return `
      <div class="thread-search-bar">
        <div class="search-input-wrap">
          ${ICONS.search}
          <input id="thread-search-input" class="search-input" type="text" placeholder="${L('搜索线程…', 'Search threads')}" value="${esc(state.threadSearch)}" />
        </div>
      </div>
      <div id="threads-list-slot" class="threads-list"></div>
    `;
  }

  function patchRightPaneShell(): void {
    const body = document.getElementById('right-pane-body');
    if (!body) return;
    body.innerHTML = renderRightPaneBodyHtml();
    document.querySelectorAll<HTMLButtonElement>('[data-right-tab]').forEach((el) => {
      el.classList.toggle('active', el.dataset.rightTab === state.rightTab);
    });
    state.shellRightView = `${state.rightTab}:${state.selectedThreadId ? `detail:${state.selectedThreadId}` : 'list'}`;
    wireRightPaneInputs();
  }

  function autoResizeTextarea(el: HTMLTextAreaElement): void {
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }

  function wireMainComposer(): void {
    const mainInput = document.getElementById('main-composer-input') as HTMLTextAreaElement | null;
    const mainSend = document.getElementById('main-send-btn') as HTMLButtonElement | null;
    const space = getActiveSpace();
    if (!mainInput || !space) return;
    const spaceId = space.id;
    const saved = state.mainDrafts.get(spaceId) || '';
    if (saved && !mainInput.value) {
      mainInput.value = saved;
    }
    const syncBtn = () => {
      state.mainDrafts.set(spaceId, mainInput.value);
      autoResizeTextarea(mainInput);
      if (mainSend) mainSend.disabled = state.mainSending || !mainInput.value.trim();
    };
    syncBtn();
    mainInput.addEventListener('input', syncBtn);
    mainInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
        ev.preventDefault();
        if (mainInput.value.trim() && !state.mainSending) {
          document.getElementById('main-composer-form')?.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
        }
      }
    });
  }

  function wireRightPaneInputs(): void {
    const threadInput = document.getElementById('thread-composer-input') as HTMLTextAreaElement | null;
    const threadSend = document.getElementById('thread-send-btn') as HTMLButtonElement | null;
    if (threadInput && state.selectedThreadId) {
      const tid = state.selectedThreadId;
      const savedDraft = state.threadDrafts.get(tid) || '';
      if (savedDraft && !threadInput.value) {
        threadInput.value = savedDraft;
      }
      const syncBtn = () => {
        state.threadDrafts.set(tid, threadInput.value);
        autoResizeTextarea(threadInput);
        if (threadSend) threadSend.disabled = state.threadSending || !threadInput.value.trim();
      };
      syncBtn();
      threadInput.addEventListener('input', syncBtn);
      threadInput.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
          ev.preventDefault();
          if (threadInput.value.trim() && !state.threadSending) {
            document.getElementById('thread-composer-form')?.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
          }
        }
      });
    }

    const searchInput = document.getElementById('thread-search-input') as HTMLInputElement | null;
    if (searchInput) {
      searchInput.addEventListener('input', () => {
        state.threadSearch = searchInput.value;
        patchThreadsList();
      });
    }
  }

  function isNearBottom(el: HTMLElement | null): boolean {
    if (!el) return true;
    return el.scrollHeight - el.scrollTop - el.clientHeight < 90;
  }

  function patchMainChat({ forceScroll = false }: { forceScroll?: boolean } = {}): void {
    const space = getActiveSpace();
    const col = document.getElementById('main-chat-column');
    const scroll = document.getElementById('main-chat-scroll');
    if (!space || !col) return;

    const wasNearBottom = forceScroll || isNearBottom(scroll);
    const msgs = state.mainChat?.messages || [];

    // Drop optimistic entries once real transcript includes matching text
    if (state.mainOptimistic.length > 0 && msgs.length > 0) {
      const recentUserTexts = new Set(msgs.slice(-6).filter((m) => m.role === 'user').map((m) => m.text.trim()));
      state.mainOptimistic = state.mainOptimistic.filter((o) => !recentUserTexts.has(o.text.trim()));
    }

    const mainMetaBanners: string[] = [];
    if (state.mainPollError) {
      mainMetaBanners.push(
        `<div class="thread-banner warn"><div class="thread-banner-row"><span>${L('同步主聊消息失败：', 'Failed to sync chat: ')}${esc(state.mainPollError)}</span><button type="button" class="btn btn-xs" data-action="retry-overview">${L('重试', 'Retry')}</button></div></div>`,
      );
    } else if (state.mainChat?.readError) {
      mainMetaBanners.push(
        `<div class="thread-banner err"><div class="thread-banner-row"><span>${L('读取主聊记录失败：', 'Failed to read chat log: ')}${esc(state.mainChat.readError)}</span><button type="button" class="btn btn-xs" data-action="retry-overview">${L('重试', 'Retry')}</button></div></div>`,
      );
    } else if (state.mainChat?.truncated) {
      mainMetaBanners.push(
        `<div class="milestone-row">${L('较早历史已折叠（仅展示最近 1.5 MB 记录）', 'Earlier history folded (showing latest 1.5 MB)')}</div>`,
      );
    }

    col.innerHTML =
      mainMetaBanners.join('') +
      renderTimelineHtml(space, msgs, state.mainOptimistic, {
        showWelcome: true,
        isRunning: Boolean(state.mainChat?.isRunning || state.mainSending),
        currentAction: state.mainChat?.currentAction || '',
        includeThreadPills: true,
      });

    // Update subtle bottom status & context token ring
    const ctxText = document.getElementById('context-usage-text');
    const ctxRing = document.getElementById('context-ring');
    const modelLbl = document.getElementById('model-picker-label');
    if (modelLbl) modelLbl.textContent = modelDisplayLabel(state.mainModelOverride || resolveCoordModel(space));
    const tokens = state.mainChat?.contextTokens || 0;
    if (ctxText) ctxText.textContent = tokens > 0 ? `${fmtTokens(tokens)}` : '';
    if (ctxRing) ctxRing.classList.toggle('warn', tokens >= 100_000);

    const wdMini = document.getElementById('watchdog-mini-status');
    if (wdMini) {
      const slots = space.slots;
      const alive = state.data?.watchdogAlive;
      wdMini.textContent = alive
        ? L(
            `${space.pausedAtMs ? '已暂停 · ' : ''}槽位 ${slots.normalUsed}/${slots.maxWorkers}`,
            `${space.pausedAtMs ? 'Paused · ' : ''}Slots ${slots.normalUsed}/${slots.maxWorkers}`,
          )
        : L('后台调度离线', 'Watchdog offline');
    }

    // Subtle attention nudge above composer only when tasks need user right now
    const nudge = document.getElementById('main-attention-nudge');
    const waitingTasks = space.tasks.filter(taskNeedsYou);
    if (nudge) {
      if (waitingTasks.length > 0) {
        const first = waitingTasks[0];
        nudge.classList.remove('hidden');
        nudge.innerHTML = `
          <span class="trunc">${L(
            `${waitingTasks.length} 个线程等你处理：${esc(first.title)}`,
            `${waitingTasks.length} thread(s) need attention: ${esc(first.title)}`,
          )}</span>
          <button type="button" class="btn btn-xs" data-open-thread="${esc(first.id)}">${L('查看', 'Open')}</button>
        `;
      } else {
        nudge.classList.add('hidden');
        nudge.innerHTML = '';
      }
    }

    if (scroll && wasNearBottom) {
      scroll.scrollTop = scroll.scrollHeight;
    }
  }

  function patchHeaderCounts(): void {
    const space = getActiveSpace();
    if (!space) return;
    const activeCount = space.tasks.filter((t) => t.stage !== 'ended').length;
    const needsCount = space.tasks.filter(taskNeedsYou).length;

    const pill = document.getElementById('threads-tab-pill');
    if (pill) {
      pill.textContent = String(activeCount);
      pill.classList.toggle('hidden', activeCount === 0);
    }
    const pip = document.getElementById('notif-pip');
    if (pip) {
      pip.classList.toggle('hidden', needsCount === 0);
    }

    const pollBar = document.getElementById('poll-error-bar');
    if (pollBar) {
      if (state.pollError) {
        pollBar.classList.remove('hidden');
        pollBar.innerHTML = `<span class="trunc">${L('与 Butler 服务同步暂时中断：', 'Connection to Butler interrupted: ')}${esc(state.pollError)}</span><button type="button" class="btn btn-xs" data-action="retry-overview">${L('立即重连', 'Reconnect')}</button>`;
      } else {
        pollBar.classList.add('hidden');
        pollBar.innerHTML = '';
      }
    }

    const totalNeeds = state.data?.counts?.needsMe || 0;
    window.sidecar?.ui?.setTabTitle?.(totalNeeds > 0 ? `Butler (${totalNeeds})` : 'Butler');
  }

  function patchThreadsList(): void {
    const space = getActiveSpace();
    const listEl = document.getElementById('threads-list-slot');
    if (!space || !listEl) return;

    const q = state.threadSearch.trim().toLowerCase();
    const tasks = space.tasks.filter((t) => {
      if (!q) return true;
      return `${t.id} ${t.title} ${t.goal || ''} ${t.branchName || ''} ${t.latestReport?.headline || ''} ${t.humanQuestion?.question || ''}`
        .toLowerCase()
        .includes(q);
    });

    if (tasks.length === 0) {
      listEl.innerHTML = `
        <div class="threads-empty">
          <div class="threads-empty-icons">
            <span class="threads-empty-chip">${ICONS.check}</span>
            <span class="threads-empty-chip">${ICONS.threads}</span>
            <span class="threads-empty-chip">${ICONS.branch}</span>
          </div>
          <p>${
            q
              ? L('没有匹配的线程。', 'No matching threads.')
              : L('还没有后台线程。在左侧对话框布置任务，这里就会实时出现。', 'No threads yet. Ask for some work and it will show up here.')
          }</p>
        </div>
      `;
      return;
    }

    const needs = tasks.filter(taskNeedsYou);
    const active = tasks.filter((t) => t.stage !== 'ended' && !taskNeedsYou(t));
    const done = tasks.filter((t) => t.stage === 'ended');

    const renderGroup = (title: string, items: Task[]): string => {
      if (items.length === 0) return '';
      const rows = items
        .map((t) => {
          const live = state.data?.liveByTask?.[t.id];
          const subText =
            t.humanQuestion?.question ||
            (t.stage === 'working' && live?.currentAction ? `${localizeActionText(live.currentAction)}${live.stepCount ? ` · #${live.stepCount}` : ''}` : '') ||
            t.latestReport?.headline ||
            t.branchName ||
            taskStageText(t).label;
          return `
            <button type="button" class="thread-item ${state.selectedThreadId === t.id ? 'selected' : ''}" data-open-thread="${esc(t.id)}">
              <div class="thread-item-top">
                <span class="thread-item-title"><span class="dot ${taskDotClass(t)}"></span><span class="trunc">${esc(t.title)}</span></span>
                <span class="thread-item-time num">${esc(relTime(t.updatedAtMs))}</span>
              </div>
              <div class="thread-item-sub"><span class="trunc">${esc(subText)}</span></div>
            </button>
          `;
        })
        .join('');
      return `<div class="threads-group-label">${esc(title)}</div>${rows}`;
    };

    listEl.innerHTML =
      renderGroup(L('等你处理', 'Needs you'), needs) +
      renderGroup(L('后台推进中', 'Running'), active) +
      renderGroup(L('已完成', 'Completed'), done);
  }

  function patchThreadDetail({ forceScroll = false }: { forceScroll?: boolean } = {}): void {
    const space = getActiveSpace();
    const task = findTask(space, state.selectedThreadId);
    const subhead = document.getElementById('thread-subhead-slot');
    const banners = document.getElementById('thread-banner-slot');
    const col = document.getElementById('thread-chat-column');
    const scroll = document.getElementById('thread-chat-scroll');
    if (!space || !task || !subhead || !banners || !col) return;

    const stageInfo = taskStageText(task);
    const convId = task.latestRun?.conversationId || '';
    const verifierStopped = isVerifierStopped(task);
    const isVerifying = task.stage === 'awaiting_review' && task.verdictStatus === 'pending' && !verifierStopped;

    const quickBtns: string[] = [];
    if (task.branchName || task.isolationMode === 'worktree') {
      quickBtns.push(
        `<button type="button" class="btn btn-xs ${state.threadShowDiff ? 'btn-accent' : ''}" data-action="toggle-thread-diff">${ICONS.branch}<span>${L('差异', 'Diff')}</span></button>`,
      );
    }
    const hasConflict = Boolean(state.threadPreview?.ok && !state.threadPreview.cleanMerge);
    if (task.stage === 'awaiting_review' && !isVerifying && task.branchName && !task.landedSha && !hasConflict) {
      quickBtns.push(
        `<button type="button" class="btn btn-xs btn-primary" data-land-task="${esc(task.id)}">${L('合入', 'Land')}</button>`,
      );
    } else if (task.stage === 'awaiting_review' && !isVerifying && !task.branchName) {
      quickBtns.push(
        `<button type="button" class="btn btn-xs btn-primary" data-close-task="${esc(task.id)}">${L('确认完成', 'Complete')}</button>`,
      );
    }
    if (task.stage !== 'ended') {
      const stopLabel = task.stage === 'awaiting_review' ? L('放弃', 'Discard') : L('终止', 'Stop');
      quickBtns.push(`<button type="button" class="btn btn-xs btn-ghost" data-stop-task="${esc(task.id)}">${stopLabel}</button>`);
    }
    if (convId) {
      quickBtns.push(
        `<button type="button" class="icon-btn" data-open-conv="${esc(convId)}" title="${L('在原生标签页打开此线程', 'Open native thread')}">${ICONS.external}</button>`,
      );
    }

    const displayStage =
      hasConflict && task.stage !== 'ended'
        ? { label: L('存在冲突', 'Conflict'), tone: 'err' }
        : stageInfo;

    subhead.innerHTML = `
      <button type="button" class="thread-back-btn trunc" data-action="back-to-threads">
        ${ICONS.back}
        <span class="dot ${hasConflict && task.stage !== 'ended' ? 'dot-err' : taskDotClass(task)}"></span>
        <span class="trunc">${esc(task.title)}</span>
      </button>
      <div class="thread-actions-strip">
        <span class="status-chip ${displayStage.tone}">${esc(displayStage.label)}</span>
        ${quickBtns.join('')}
      </div>
    `;

    // Contextual banners (Decision, Approval, Conflict Rebase, Verdict, Diff)
    const bannerParts: string[] = [];

    if (task.humanQuestion?.question && (task.stage === 'needs_answer' || task.stage === 'needs_approval')) {
      const opts = Array.isArray(task.humanQuestion.options) ? task.humanQuestion.options : [];
      const optBtns =
        task.stage === 'needs_approval' && opts.length === 0
          ? `<button type="button" class="btn btn-xs btn-primary" data-quick-reply="${esc(task.id)}" data-reply-val="${L('批准执行', 'Approve')}">${L('批准执行', 'Approve')}</button>
             <button type="button" class="btn btn-xs btn-danger" data-quick-reply="${esc(task.id)}" data-reply-val="${L('拒绝并中止', 'Deny and stop')}">${L('拒绝', 'Deny')}</button>`
          : opts
              .map(
                (o, idx) =>
                  `<button type="button" class="btn btn-xs ${idx === 0 ? 'btn-primary' : ''}" data-quick-reply="${esc(task.id)}" data-reply-val="${esc(o)}">${esc(o)}</button>`,
              )
              .join('');
      bannerParts.push(`
        <div class="thread-banner warn">
          <div><strong>${task.stage === 'needs_approval' ? L('等待批准：', 'Approval required: ') : L('需要你拍板：', 'Needs your input: ')}</strong>${esc(task.humanQuestion.question)}</div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            ${optBtns}
            ${task.stage === 'needs_approval' && convId ? `<button type="button" class="btn btn-xs" data-open-conv="${esc(convId)}">${L('去原生会话批准', 'Approve in native tab')}</button>` : ''}
          </div>
        </div>
      `);
    }

    if (verifierStopped) {
      bannerParts.push(`
        <div class="thread-banner warn">
          <div class="thread-banner-row">
            <span><strong>${L('独立核验中断：', 'Verification stopped: ')}</strong>${L('核验会话未提交结论即已退出，可重新发起核验。', 'Verifier ended without recording a verdict; re-run verification to continue.')}</span>
            <button type="button" class="btn btn-xs btn-primary" data-reverify-task="${esc(task.id)}">${L('重新核验', 'Re-verify')}</button>
          </div>
        </div>
      `);
    }

    if (state.threadLandError) {
      bannerParts.push(`
        <div class="thread-banner err">
          <div class="thread-banner-row">
            <span><strong>${L('合入失败：', 'Merge failed: ')}</strong>${esc(state.threadLandError)}</span>
            <button type="button" class="btn btn-xs" data-action="dismiss-land-error">${L('知道了', 'Dismiss')}</button>
          </div>
        </div>
      `);
    }

    if (state.threadPreview && state.threadPreview.ok && !state.threadPreview.cleanMerge && task.stage !== 'ended') {
      const conflicts = (state.threadPreview.conflictFiles || []).join(', ');
      bannerParts.push(`
        <div class="thread-banner err">
          <div class="thread-banner-row">
            <span><strong>${L('合并冲突：', 'Merge conflict: ')}</strong>${esc(conflicts || state.threadPreview.targetRef)}</span>
            <button type="button" class="btn btn-xs btn-primary" data-rebase-task="${esc(task.id)}" data-target-ref="${esc(state.threadPreview.targetRef)}">${L('一键变基复测', 'Rebase & Re-verify')}</button>
          </div>
        </div>
      `);
    }

    if (task.verdict) {
      const findings = Array.isArray(task.verdict.findings) ? task.verdict.findings.filter(Boolean) : [];
      const findingsHtml =
        findings.length > 0
          ? `<ul class="verdict-findings">${findings.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>`
          : '';
      bannerParts.push(`
        <div class="thread-banner ${task.verdict.verdict === 'passed' ? 'ok' : 'err'}">
          <div><strong>${task.verdict.verdict === 'passed' ? L('独立核验通过：', 'Verifier passed: ') : L('独立核验打回：', 'Verifier rejected: ')}</strong>${esc(task.verdict.summary)}</div>
          ${findingsHtml}
        </div>
      `);
    }

    if (state.threadShowDiff) {
      if (state.threadDiffLoading) {
        bannerParts.push(`<div class="thread-banner">${L('正在加载工作区差异与合入预演…', 'Loading diff & merge preview…')}</div>`);
      } else if (state.threadDiff && state.threadDiff.ok) {
        const d = state.threadDiff;
        const p = state.threadPreview;
        const cleanNote = p?.ok
          ? p.cleanMerge
            ? `<span class="status-chip ok">${L(`可无冲突合入 ${esc(p.targetRef)}`, `Clean merge → ${esc(p.targetRef)}`)}</span>`
            : `<span class="status-chip err">${L('存在冲突需变基', 'Has conflicts')}</span>`
          : '';
        bannerParts.push(`
          <div class="thread-banner">
            <div class="thread-banner-row">
              <span class="mono num">${esc(task.branchName || '')} · ${d.changedFiles.length} ${L('个文件', 'file(s)')} <span style="color:var(--ok);">+${d.totalInsertions}</span> <span style="color:var(--err);">-${d.totalDeletions}</span></span>
              <div style="display:flex;gap:6px;align-items:center;">
                ${cleanNote}
                ${task.stage === 'awaiting_review' && !isVerifying && !verifierStopped && task.branchName && !task.landedSha && p?.ok && p.cleanMerge ? `<button type="button" class="btn btn-xs btn-primary" data-land-task="${esc(task.id)}">${L(`确认合入 ${esc(p.targetRef)}`, `Land into ${esc(p.targetRef)}`)}</button>` : ''}
              </div>
            </div>
            ${
              d.patchError
                ? `<div class="thread-banner warn">${L('差异体积较大或读取受限，已自动要求核验；请在终端用 git diff 查看完整补丁。', 'Diff exceeded display buffer and was escalated to heavy verification; inspect full patch in git.')}</div>`
                : d.patch
                  ? `<pre class="diff-code">${renderDiffHtml(d.patch)}</pre>`
                  : `<div class="ctx-empty">${L('暂无未合入差异。', 'No diff patch available.')}</div>`
            }
          </div>
        `);
      } else if (state.threadDiff?.error) {
        bannerParts.push(`<div class="thread-banner">${esc(state.threadDiff.error)}</div>`);
      }
    }

    const nextBannersHtml = bannerParts.join('');
    if (banners.innerHTML !== nextBannersHtml) {
      const prevDiffScroll = banners.querySelector<HTMLElement>('.diff-code')?.scrollTop ?? 0;
      banners.innerHTML = nextBannersHtml;
      const nextDiff = banners.querySelector<HTMLElement>('.diff-code');
      if (nextDiff && prevDiffScroll > 0) nextDiff.scrollTop = prevDiffScroll;
    }

    const wasNearBottom = forceScroll || isNearBottom(scroll);
    const msgs = state.threadChat?.messages || [];
    if (state.threadOptimistic.length > 0 && msgs.length > 0) {
      const recentUsers = msgs.slice(-6).filter((m) => m.role === 'user').map((m) => m.text.trim());
      state.threadOptimistic = state.threadOptimistic.filter(
        (o) => !recentUsers.some((u) => u === o.text.trim() || u.includes(o.text.trim())),
      );
    }

    const goalCard = `<div class="thread-banner"><div><strong>${L('任务目标', 'Goal')}</strong></div><div style="color:var(--ink-2);white-space:pre-wrap;">${esc(task.goal)}</div></div>`;
    const threadMetaBanners: string[] = [];
    if (state.threadError) {
      threadMetaBanners.push(
        `<div class="thread-banner err"><div class="thread-banner-row"><span>${L('加载线程记录失败：', 'Failed to load thread: ')}${esc(state.threadError)}</span><button type="button" class="btn btn-xs" data-open-thread="${esc(task.id)}">${L('重试', 'Retry')}</button></div></div>`,
      );
    } else if (state.threadChat?.readError) {
      threadMetaBanners.push(
        `<div class="thread-banner err"><div class="thread-banner-row"><span>${L('读取线程日志异常：', 'Log read error: ')}${esc(state.threadChat.readError)}</span><button type="button" class="btn btn-xs" data-open-thread="${esc(task.id)}">${L('重试', 'Retry')}</button></div></div>`,
      );
    } else if (state.threadChat?.truncated) {
      threadMetaBanners.push(
        `<div class="milestone-row">${L('较早历史已折叠（仅展示最近 1.5 MB 记录）', 'Earlier history folded (showing latest 1.5 MB)')}</div>`,
      );
    } else if (state.threadLoading && !state.threadChat) {
      threadMetaBanners.push(
        `<div class="thinking-row"><span class="dot dot-run"></span><span>${L('正在加载线程对话…', 'Loading thread messages…')}</span></div>`,
      );
    }
    const timelineHtml = renderTimelineHtml(space, msgs, state.threadOptimistic, {
      showWelcome: false,
      isRunning: Boolean(state.threadChat?.isRunning || state.threadSending || task.stage === 'working' || isVerifying),
      currentAction: state.threadChat?.currentAction || state.data?.liveByTask?.[task.id]?.currentAction || '',
      includeThreadPills: false,
    });

    col.innerHTML = goalCard + threadMetaBanners.join('') + timelineHtml;
    if (scroll && wasNearBottom) {
      scroll.scrollTop = scroll.scrollHeight;
    }
  }

  function patchContextTab(): void {
    const space = getActiveSpace();
    const el = document.getElementById('context-slot');
    if (!space || !el) return;

    const activeLedger = space.ledger.filter((e) => e.status === 'active');
    const ledgerHtml =
      activeLedger.length > 0
        ? activeLedger
            .map(
              (e) => `
                <div class="ctx-row">
                  <div style="min-width:0;flex:1;">
                    <span class="status-chip" style="margin-right:6px;">${esc(ledgerKindLabel(e.kind))}</span>
                    <span>${esc(e.content)}</span>
                  </div>
                  <button type="button" class="btn btn-xs btn-ghost" data-resolve-ledger="${esc(e.id)}">${L('完成', 'Done')}</button>
                </div>
              `,
            )
            .join('')
        : `<div class="ctx-empty">${L('还没有生效规则，可以直接在左侧让 Butler 记录或点右上角添加。', 'No active constraints yet.')}</div>`;

    const memHtml =
      space.memory.files.length > 0
        ? space.memory.files
            .map(
              (f) => `
                <button type="button" class="ctx-row ctx-row-clickable" data-open-memory="${esc(f.file)}">
                  <span class="mono trunc">${esc(f.file)}</span>
                  <span class="num" style="color:var(--ink-3);flex:none;">${Math.max(1, Math.round(f.bytes / 1024))} KB</span>
                </button>
              `,
            )
            .join('')
        : `<div class="ctx-empty">${L('还没有项目记忆文档。', 'No memory documents yet.')}</div>`;

    const folderHtml =
      space.folders.length > 0
        ? space.folders
            .map(
              (f) => `
                <div class="ctx-row">
                  <span class="mono trunc" title="${esc(f.path)}">${esc(f.path)}</span>
                  <span class="status-chip ${f.verified ? 'ok' : 'err'}" style="flex:none;">${f.verified ? L('已验签', 'Trusted') : L('待重签', 'Unverified')}</span>
                </div>
              `,
            )
            .join('')
        : `<div class="ctx-empty">${L('未绑定工作目录。', 'No workspace folders bound.')}</div>`;

    const routineHtml =
      space.routines.length > 0
        ? space.routines
            .map(
              (r) => `
                <div class="ctx-row">
                  <div style="min-width:0;flex:1;">
                    <div style="font-weight:500;">${esc(r.name)}</div>
                    <div class="mono" style="font-size:11.5px;color:var(--ink-3);">${esc(r.cronExpr)} · ${esc(r.timezone)}</div>
                  </div>
                  <div style="display:flex;align-items:center;gap:6px;flex:none;">
                    <button type="button" role="switch" aria-checked="${r.enabled ? 'true' : 'false'}" class="toggle-switch ${r.enabled ? 'on' : ''}" data-toggle-routine="${esc(r.id)}" data-enabled="${r.enabled ? '0' : '1'}" aria-label="Toggle routine"></button>
                    <button type="button" class="btn btn-xs btn-ghost" data-delete-routine="${esc(r.id)}">${L('删除', 'Delete')}</button>
                  </div>
                </div>
              `,
            )
            .join('')
        : `<div class="ctx-empty">${L('暂无定时例行任务。', 'No scheduled routines.')}</div>`;

    el.innerHTML = `
      <section class="ctx-section">
        <div class="ctx-head">
          <span class="ctx-title">${L('项目指令（Instructions）', 'Project instructions')}</span>
          <button type="button" class="btn btn-xs btn-ghost" data-action="open-settings">${L('编辑', 'Edit')}</button>
        </div>
        <div class="ctx-row" style="color:var(--ink-2);white-space:pre-wrap;">${esc(space.instructions || L('尚未配置常驻项目指令。', 'No project instructions set.'))}</div>
      </section>

      <section class="ctx-section">
        <div class="ctx-head">
          <span class="ctx-title">${L(`工作账本（${activeLedger.length}）`, `Working Ledger (${activeLedger.length})`)}</span>
          <button type="button" class="btn btn-xs btn-ghost" data-action="open-new-ledger">${L('+ 添加', '+ Add')}</button>
        </div>
        <div class="ctx-list">${ledgerHtml}</div>
      </section>

      <section class="ctx-section">
        <div class="ctx-head">
          <span class="ctx-title">${L(`项目记忆（${space.memory.files.length}）`, `Memory (${space.memory.files.length})`)}</span>
          <div style="display:flex;gap:4px;">
            <button type="button" class="btn btn-xs btn-ghost" data-action="consolidate-memory">${L('整理经验', 'Consolidate')}</button>
            <button type="button" class="btn btn-xs btn-ghost" data-action="open-forget">${L('遗忘清理', 'Forget')}</button>
            <button type="button" class="btn btn-xs btn-ghost" data-action="open-new-memory">${L('+ 新建', '+ New')}</button>
          </div>
        </div>
        <div class="ctx-list">${memHtml}</div>
      </section>

      <section class="ctx-section">
        <div class="ctx-head">
          <span class="ctx-title">${L('受信任仓库目录', 'Workspace folders')}</span>
          <button type="button" class="btn btn-xs btn-ghost" data-action="open-settings-folders">${L('管理', 'Manage')}</button>
        </div>
        <div class="ctx-list">${folderHtml}</div>
      </section>

      <section class="ctx-section">
        <div class="ctx-head">
          <span class="ctx-title">${L(`定时例行（${space.routines.length}）`, `Routines (${space.routines.length})`)}</span>
          <button type="button" class="btn btn-xs btn-ghost" data-action="open-new-routine">${L('+ 新建', '+ New')}</button>
        </div>
        <div class="ctx-list">${routineHtml}</div>
      </section>
    `;
  }

  function renderWorkspace({ forceShell = false, forceScrollMain = false, forceScrollThread = false } = {}): void {
    syncModeClass();
    syncDocumentLang();
    const space = getActiveSpace();
    const root = document.getElementById('workspace');
    if (!root) return;

    if (!state.data) {
      state.shellSpaceId = '';
      if (state.overviewError) {
        root.innerHTML = `
          <div class="onboarding-canvas">
            <div class="onboarding-mark">${ICONS.project}</div>
            <h1>${L('连接 Butler 服务失败', 'Unable to connect to Butler')}</h1>
            <p>${esc(state.overviewError)}</p>
            <div class="onboarding-actions">
              <button type="button" class="btn btn-primary" data-action="retry-overview">${L('重新加载', 'Retry')}</button>
            </div>
          </div>
        `;
      } else {
        root.innerHTML = `
          <div class="onboarding-canvas">
            <div class="thinking-row"><span class="dot dot-run"></span><span>${L('正在加载工作空间…', 'Loading workspace…')}</span></div>
          </div>
        `;
      }
      return;
    }

    if (!space) {
      state.shellSpaceId = '';
      root.innerHTML = renderOnboardingHtml();
      window.sidecar?.ui?.setTabTitle?.('Butler');
      return;
    }

    const aux = isAuxMode();
    const wantMode = `${aux ? 'aux' : 'full'}:${state.rightCollapsed ? 'c' : 'o'}:${state.mobileShowRight ? 'r' : 'l'}:${state.locale}`;
    const wantRight = `${state.rightTab}:${state.selectedThreadId ? `detail:${state.selectedThreadId}` : 'list'}`;

    if (forceShell || state.shellSpaceId !== space.id || state.shellMode !== wantMode) {
      renderWorkspaceShell(space);
    } else if (state.shellRightView !== wantRight) {
      // Surgical right-pane update ONLY — preserves left composer DOM, focus, and half-typed drafts!
      patchRightPaneShell();
    }

    patchHeaderCounts();
    if (!aux) patchMainChat({ forceScroll: forceScrollMain });
    if (state.rightTab === 'context') {
      patchContextTab();
    } else if (state.selectedThreadId) {
      patchThreadDetail({ forceScroll: forceScrollThread });
    } else {
      patchThreadsList();
    }
  }

  // ---------- Popovers (Projects switcher, Notifications, Composer +, Model picker, Context usage) ----------

  function closePopover(): void {
    state.popover = '';
    const layer = document.getElementById('popover-layer');
    if (layer) {
      layer.classList.add('hidden');
      layer.innerHTML = '';
    }
  }

  function openPopover(kind: string, anchor: HTMLElement): void {
    if (state.popover === kind) {
      closePopover();
      return;
    }
    const space = getActiveSpace();
    const layer = document.getElementById('popover-layer');
    if (!layer || !space) return;

    let html = '';
    if (kind === 'projects') {
      const spaces = state.data?.spaces || [];
      const archived = state.data?.archivedSpaces || [];
      html = `
        <div class="popover-title">${L('切换项目空间', 'Projects')}</div>
        ${spaces
          .map(
            (s) => `
              <button type="button" class="popover-item ${s.id === space.id ? 'active' : ''}" data-switch-space="${esc(s.id)}">
                <span class="trunc">${esc(s.name)}</span>
                <span class="num" style="font-size:11.5px;color:var(--ink-3);">${s.slots.normalUsed}/${s.slots.maxWorkers}</span>
              </button>
            `,
          )
          .join('')}
        <div class="popover-sep"></div>
        <button type="button" class="popover-item" data-action="open-new-space"><span>${L('+ 新建项目空间', '+ New project')}</span></button>
        <button type="button" class="popover-item" data-action="toggle-pause"><span>${space.pausedAtMs ? L('恢复后台调度', 'Resume scheduling') : L('暂停后台调度', 'Pause scheduling')}</span></button>
        <button type="button" class="popover-item" data-action="rotate-main-chat"><span>${L('无感轮换主聊上下文', 'Rotate Main Chat cleanly')}</span></button>
        ${
          archived.length > 0
            ? `<div class="popover-sep"></div><div class="popover-title">${L('已归档项目', 'Archived')}</div>${archived
                .map(
                  (a) =>
                    `<button type="button" class="popover-item" data-restore-space="${esc(a.id)}"><span class="trunc">${esc(a.name)}</span><span style="font-size:11.5px;color:var(--accent-fg);">${L('恢复', 'Restore')}</span></button>`,
                )
                .join('')}`
            : ''
        }
      `;
    } else if (kind === 'notifications') {
      const waiting = space.tasks.filter(taskNeedsYou);
      const probs = state.data?.problems || [];
      html = `
        <div class="popover-title">${L('需要你关注', 'Needs attention')}</div>
        ${
          waiting.length > 0
            ? waiting
                .map(
                  (t) => `
                    <button type="button" class="popover-item" data-open-thread="${esc(t.id)}">
                      <span class="trunc"><span class="dot ${taskDotClass(t)}" style="margin-right:6px;"></span>${esc(t.title)}</span>
                      <span style="font-size:11px;color:var(--ink-3);flex:none;">${esc(taskStageText(t).label)}</span>
                    </button>
                  `,
                )
                .join('')
            : `<div class="popover-body">${L('当前没有待拍板或异常事项。', 'Everything is running smoothly.')}</div>`
        }
        ${
          probs.length > 0
            ? `<div class="popover-sep"></div><div class="popover-body" style="color:var(--warn);">${probs.map((p) => esc(p.message)).join('<br />')}</div>`
            : ''
        }
      `;
    } else if (kind === 'composer_plus') {
      html = `
        <button type="button" class="popover-item" data-action="open-dispatch"><span>${L('手动派发独立线程', 'Dispatch isolated thread')}</span></button>
        <button type="button" class="popover-item" data-action="open-new-ledger"><span>${L('添加一条规则到账本', 'Add constraint to Ledger')}</span></button>
        <button type="button" class="popover-item" data-action="open-new-memory"><span>${L('新建项目记忆文档', 'Create memory document')}</span></button>
        <div class="popover-sep"></div>
        <button type="button" class="popover-item" data-action="rotate-main-chat"><span>${L('主聊上下文轮换交接', 'Rotate Main Chat')}</span></button>
      `;
    } else if (kind === 'model_picker') {
      const cur = state.mainModelOverride || resolveCoordModel(space);
      html = renderModelListHtml(cur, 'data-pick-model', L('选择总控模型', 'Coordinator model'));
    } else if (kind === 'settings_coord_model') {
      const cur = state.settingsDraftCoordModel;
      html = renderModelListHtml(cur, 'data-pick-settings-coord', L('选择总控模型', 'Coordinator model'), {
        allowAuto: true,
        autoLabel: autoModelDisplayLabel(resolveCoordModel({ ...space, coordinatorModel: '' })),
      });
    } else if (kind === 'settings_worker_model') {
      const cur = state.settingsDraftWorkerModel;
      html = renderModelListHtml(cur, 'data-pick-settings-worker', L('选择子线程默认模型', 'Threads model'), {
        allowAuto: true,
        autoLabel: autoModelDisplayLabel(resolveWorkerModel({ ...space, workerModel: '' })),
      });
    } else if (kind === 'context_usage') {
      const tokens = state.mainChat?.contextTokens || 0;
      const pct = Math.min(100, Math.round((tokens / 120_000) * 100));
      html = `
        <div class="popover-title">${L('主聊上下文与槽位', 'Context & slots')}</div>
        <div class="popover-body">
          <div style="display:flex;justify-content:space-between;"><span>${L('当前上下文', 'Context window')}</span><span class="num">${fmtTokens(tokens)} / 120K (${pct}%)</span></div>
          <div style="height:4px;border-radius:99px;background:var(--surface-3);overflow:hidden;"><div style="height:100%;width:${pct}%;background:${pct >= 80 ? 'var(--warn)' : 'var(--accent)'};"></div></div>
          <div style="display:flex;justify-content:space-between;"><span>${L('并行工作槽位', 'Worker slots')}</span><span class="num">${space.slots.normalUsed} / ${space.slots.maxWorkers}</span></div>
          <div style="font-size:11.5px;color:var(--ink-3);">${L('超过 120K 时可一键生成交接清单并无感切换到全新主聊，不丢失任何在跑任务与规则。', 'Rotate cleanly into a fresh Main Chat with an 8-section handoff checkpoint whenever context grows long.')}</div>
        </div>
        <div class="popover-sep"></div>
        <button type="button" class="popover-item" data-action="rotate-main-chat"><span>${L('立即无感轮换主聊', 'Rotate Main Chat now')}</span></button>
      `;
    }

    state.popover = kind;
    state.modelFilter = '';
    const rect = anchor.getBoundingClientRect();
    layer.innerHTML = `<div class="popover-menu" id="active-popover">${html}</div>`;
    layer.classList.remove('hidden');

    const menu = document.getElementById('active-popover');
    if (menu) {
      const mRect = menu.getBoundingClientRect();
      let top = rect.bottom + 6;
      const preferRightAlign =
        kind === 'context_usage' ||
        kind === 'model_picker' ||
        kind === 'notifications' ||
        kind === 'settings_coord_model' ||
        kind === 'settings_worker_model';
      let left = preferRightAlign ? rect.right - mRect.width : rect.left;
      if (top + mRect.height > window.innerHeight - 12) {
        top = Math.max(12, rect.top - mRect.height - 6);
      }
      if (left + mRect.width > window.innerWidth - 12) {
        left = window.innerWidth - mRect.width - 12;
      }
      if (left < 12) left = 12;
      menu.style.top = `${top}px`;
      menu.style.left = `${left}px`;

      const filterEl = document.getElementById('model-filter-input') as HTMLInputElement | null;
      if (filterEl) {
        let kbdIdx = -1;
        const getItems = () => Array.from(menu.querySelectorAll<HTMLButtonElement>('#model-list-items .popover-item'));
        const highlight = (nextIdx: number) => {
          const items = getItems();
          items.forEach((el) => el.classList.remove('kbd-focus'));
          if (items.length === 0) {
            kbdIdx = -1;
            return;
          }
          kbdIdx = ((nextIdx % items.length) + items.length) % items.length;
          items[kbdIdx].classList.add('kbd-focus');
          items[kbdIdx].scrollIntoView({ block: 'nearest' });
        };
        filterEl.addEventListener('input', () => {
          state.modelFilter = filterEl.value;
          const box = document.getElementById('model-list-items');
          if (box) {
            box.innerHTML = renderModelListItemsHtml(
              filterEl.dataset.modelSelected || '',
              filterEl.dataset.modelAttr || 'data-pick-model',
              state.modelFilter,
              {
                allowAuto: filterEl.dataset.modelAllowAuto === '1',
                autoLabel: filterEl.dataset.modelAutoLabel || '',
              },
            );
            kbdIdx = -1;
          }
        });
        filterEl.addEventListener('keydown', (ev) => {
          if (ev.key === 'ArrowDown') {
            ev.preventDefault();
            highlight(kbdIdx + 1);
          } else if (ev.key === 'ArrowUp') {
            ev.preventDefault();
            highlight(kbdIdx - 1);
          } else if (ev.key === 'Enter') {
            ev.preventDefault();
            const items = getItems();
            const target = kbdIdx >= 0 && items[kbdIdx] ? items[kbdIdx] : items[0];
            target?.click();
          }
        });
        requestAnimationFrame(() => filterEl.focus());
      }
    }
  }

  // ---------- Modals (Project Settings 1:1 Screenshot 3 + Quick Forms) ----------

  function closeModal(): void {
    state.modalKind = '';
    state.editingMemory = null;
    state.confirmingLand = null;
    state.settingsDraft = null;
    const bg = document.getElementById('modal-backdrop');
    const dlg = document.getElementById('modal-dialog');
    if (bg) bg.classList.add('hidden');
    if (dlg) dlg.innerHTML = '';
    const prev = state.lastFocusBeforeModal;
    state.lastFocusBeforeModal = null;
    if (prev && prev.isConnected) prev.focus();
  }

  function renderModal(): void {
    const bg = document.getElementById('modal-backdrop');
    const dlg = document.getElementById('modal-dialog');
    if (!bg || !dlg) return;
    if (!state.modalKind) {
      bg.classList.add('hidden');
      dlg.innerHTML = '';
      return;
    }

    const space = getActiveSpace();
    bg.classList.remove('hidden');

    if (state.modalKind === 'settings' && space) {
      dlg.className = 'modal-dialog';
      const sec = state.settingsSection;
      const navItems: Array<[SettingsSection, string, string]> = [
        ['general', L('常规设置', 'General'), ICONS.gear],
        ['memory', L('项目记忆', 'Memory'), ICONS.memory],
        ['folders', L('受信任目录', 'Folders'), ICONS.folder],
        ['routines', L('定时例行', 'Routines'), ICONS.clock],
        ['advanced', L('高级维护', 'Advanced'), ICONS.sliders],
      ];

      let bodyHtml = '';
      if (sec === 'general') {
        const draft = state.settingsDraft || {
          name: space.name,
          instructions: space.instructions || '',
          coordinatorModel: space.coordinatorModel || '',
          workerModel: space.workerModel || '',
          maxWorkers: space.maxWorkers,
          verdictGateEnabled: space.verdictGateEnabled,
        };
        const instLen = draft.instructions.length;
        const coordModelId = state.settingsDraftCoordModel;
        const workerModelId = state.settingsDraftWorkerModel;
        const coordLabel = coordModelId
          ? modelDisplayLabel(coordModelId)
          : autoModelDisplayLabel(resolveCoordModel({ ...space, coordinatorModel: '' }));
        const workerLabel = workerModelId
          ? modelDisplayLabel(workerModelId)
          : autoModelDisplayLabel(resolveWorkerModel({ ...space, workerModel: '' }));
        bodyHtml = `
          <form id="settings-general-form" style="display:flex;flex-direction:column;gap:16px;">
            <div class="field">
              <label>${L('项目名称', 'Name')}</label>
              <input name="name" class="text-input" value="${esc(draft.name)}" required />
            </div>
            <div class="field">
              <label>${L('项目常驻指令（Project instructions）', 'Project instructions')}</label>
              <span class="field-hint">${L('每个新线程和总控都会自动读取并遵守这些规则。', 'Instructions and rules you write that every new thread reads and follows.')}</span>
              <textarea name="instructions" id="settings-instructions-ta" class="text-area" maxlength="32768" placeholder="${L('例如：回答简洁中文、所有改动必须补单测、禁改数据库表结构…', 'Think step by step and follow repository conventions…')}">${esc(draft.instructions)}</textarea>
              <div style="text-align:right;font-size:11.5px;color:var(--ink-3);" class="num"><span id="inst-char-count">${instLen}</span> / 32,768</div>
            </div>
            <div style="display:flex;flex-direction:column;gap:10px;">
              <div class="settings-section-label">${L('模型', 'Models')}</div>
              <div class="model-setting-row">
                <span>${L('总控模型（Coordinator）', 'Coordinator')}</span>
                <button type="button" class="model-select-btn" id="btn-settings-coord-model" data-popover="settings_coord_model">
                  <span class="trunc" id="settings-coord-model-label">${esc(coordLabel)}</span>
                  ${ICONS.chevronDown}
                </button>
                <input type="hidden" name="coordinatorModel" id="settings-coord-model-input" value="${esc(coordModelId)}" />
              </div>
              <div class="model-setting-row">
                <span>${L('子线程模型（Threads）', 'Threads')}</span>
                <button type="button" class="model-select-btn" id="btn-settings-worker-model" data-popover="settings_worker_model">
                  <span class="trunc" id="settings-worker-model-label">${esc(workerLabel)}</span>
                  ${ICONS.chevronDown}
                </button>
                <input type="hidden" name="workerModel" id="settings-worker-model-input" value="${esc(workerModelId)}" />
              </div>
              <div class="model-setting-row">
                <span>${L('最大并行线程数', 'Max parallel threads')}</span>
                <input name="maxWorkers" type="number" min="1" max="12" class="text-input num" style="width:96px;text-align:right;" value="${draft.maxWorkers}" />
              </div>
            </div>
            <div class="setting-row">
              <div class="setting-label">
                <strong>${L('默认开启独立只读核验门禁', 'Independent read-only Verdict Gate')}</strong>
                <span>${L('子任务完工后自动派发独立核验官检查 diff 与单测', 'Automatically launch a read-only verifier before landing')}</span>
              </div>
              <button type="button" id="toggle-verdict-gate" role="switch" aria-checked="${draft.verdictGateEnabled ? 'true' : 'false'}" class="toggle-switch ${draft.verdictGateEnabled ? 'on' : ''}" data-toggle-verdict></button>
              <input type="hidden" name="verdictGateEnabled" id="verdict-gate-hidden" value="${draft.verdictGateEnabled ? '1' : '0'}" />
            </div>
            <div style="display:flex;justify-content:flex-end;">
              <button type="submit" class="btn btn-primary">${L('保存修改', 'Save changes')}</button>
            </div>
          </form>

          <div class="danger-zone">
            <div class="setting-row">
              <div class="setting-label">
                <strong>${L('归档项目', 'Archive project')}</strong>
                <span>${L('暂停后台任务并隐藏到归档列表，随时可恢复', 'Pause active threads and move to archived list')}</span>
              </div>
              <button type="button" class="btn" data-action="exec-archive-space">${L('归档', 'Archive')}</button>
            </div>
            <div class="setting-row">
              <div class="setting-label">
                <strong>${L('删除项目', 'Delete project')}</strong>
                <span>${L('从 Butler 中移除项目记录与记忆（不会删除本地 Git 仓库）', 'Remove this project and its Butler metadata (local Git repo stays untouched)')}</span>
              </div>
              <button type="button" class="btn btn-danger" data-action="open-confirm-delete">${L('删除', 'Delete')}</button>
            </div>
          </div>
        `;
      } else if (sec === 'memory') {
        bodyHtml = `
          <div class="setting-row">
            <div class="setting-label">
              <strong>${L('项目记忆文档', 'Project memory')}</strong>
              <span>${L('沉淀的架构事实、踩坑经验与遗忘防复活规则', 'Durable architecture facts, learnings, and forget rules')}</span>
            </div>
            <div style="display:flex;gap:6px;">
              <button type="button" class="btn btn-xs" data-action="consolidate-memory">${L('整理经验', 'Consolidate')}</button>
              <button type="button" class="btn btn-xs" data-action="open-forget">${L('遗忘规则', 'Forget')}</button>
              <button type="button" class="btn btn-xs btn-primary" data-action="open-new-memory">${L('+ 新建', '+ New')}</button>
            </div>
          </div>
          <div class="ctx-list">
            ${
              space.memory.files.length > 0
                ? space.memory.files
                    .map(
                      (f) =>
                        `<button type="button" class="ctx-row ctx-row-clickable" data-open-memory="${esc(f.file)}"><span class="mono">${esc(f.file)}</span><span class="num" style="color:var(--ink-3);">${Math.max(1, Math.round(f.bytes / 1024))} KB</span></button>`,
                    )
                    .join('')
                : `<div class="ctx-empty">${L('还没有记忆文件。', 'No memory files yet.')}</div>`
            }
          </div>
        `;
      } else if (sec === 'folders') {
        bodyHtml = `
          <div class="setting-label">
            <strong>${L('受信任工作目录（HMAC-SHA256 验签保护）', 'Trusted folders (HMAC-SHA256 signed)')}</strong>
            <span>${L('所有隔离 worktree 与文件读写护栏都绑定在这些目录内', 'Worktrees and write-containment guards are anchored to these paths')}</span>
          </div>
          <div class="ctx-list">
            ${space.folders
              .map(
                (f) => `
                  <div class="ctx-row">
                    <span class="mono trunc">${esc(f.path)}</span>
                    <div style="display:flex;align-items:center;gap:6px;flex:none;">
                      ${f.isPrimary ? `<span class="status-chip">${L('主目录', 'Primary')}</span>` : ''}
                      <span class="status-chip ${f.verified ? 'ok' : 'err'}">${f.verified ? L('已验签', 'Verified') : L('待重签', 'Unverified')}</span>
                      <button type="button" class="btn btn-xs btn-ghost" data-remove-folder="${esc(f.path)}">${L('移除', 'Remove')}</button>
                    </div>
                  </div>
                `,
              )
              .join('')}
          </div>
          <form id="settings-add-folder-form" style="display:flex;gap:8px;align-items:center;">
            <input name="folder" class="text-input mono" placeholder="/absolute/path/to/repo" required />
            <button type="submit" class="btn btn-primary" style="flex:none;">${L('添加目录', 'Add folder')}</button>
          </form>
        `;
      } else if (sec === 'routines') {
        bodyHtml = `
          <div class="setting-row">
            <div class="setting-label">
              <strong>${L('定时例行任务', 'Scheduled routines')}</strong>
              <span>${L('按 Cron 周期自动拉起后台线程执行巡检或汇总', 'Run recurring background threads on a cron schedule')}</span>
            </div>
            <button type="button" class="btn btn-xs btn-primary" data-action="open-new-routine">${L('+ 新建例行', '+ New routine')}</button>
          </div>
          <div class="ctx-list">
            ${
              space.routines.length > 0
                ? space.routines
                    .map(
                      (r) => `
                        <div class="ctx-row">
                          <div style="min-width:0;flex:1;">
                            <div style="font-weight:500;">${esc(r.name)}</div>
                            <div class="mono" style="font-size:11.5px;color:var(--ink-3);">${esc(r.cronExpr)} · ${esc(r.timezone)}</div>
                          </div>
                          <div style="display:flex;align-items:center;gap:6px;flex:none;">
                    <button type="button" role="switch" aria-checked="${r.enabled ? 'true' : 'false'}" class="toggle-switch ${r.enabled ? 'on' : ''}" data-toggle-routine="${esc(r.id)}" data-enabled="${r.enabled ? '0' : '1'}" aria-label="Toggle routine"></button>
                    <button type="button" class="btn btn-xs btn-ghost" data-delete-routine="${esc(r.id)}">${L('删除', 'Delete')}</button>
                  </div>
                        </div>
                      `,
                    )
                    .join('')
                : `<div class="ctx-empty">${L('暂无定时例行任务。', 'No scheduled routines yet.')}</div>`
            }
          </div>
        `;
      } else {
        bodyHtml = `
          <form id="settings-advanced-form" style="display:flex;flex-direction:column;gap:14px;">
            <div class="field">
              <label>${L('默认基线分支（Base branch）', 'Default base branch')}</label>
              <input name="defaultBaseRef" class="text-input mono" value="${esc(space.defaultBaseRef || '')}" placeholder="main" />
            </div>
            <div class="field">
              <label>${L('新 Worktree 自动复制的本地配置（逗号分隔）', 'Files copied into new worktrees (comma-separated)')}</label>
              <input name="worktreeCopyFiles" class="text-input mono" value="${esc((space.worktreeCopyFiles || []).join(', '))}" placeholder=".env.local, config/local.json" />
            </div>
            <div class="field">
              <label>${L('新 Worktree 初始化命令（可选）', 'Worktree setup command (optional)')}</label>
              <input name="worktreeSetupCmd" class="text-input mono" value="${esc(space.worktreeSetupCmd || '')}" placeholder="bun install" />
            </div>
            <div style="display:flex;justify-content:flex-end;">
              <button type="submit" class="btn btn-primary">${L('保存高级配置', 'Save advanced')}</button>
            </div>
          </form>
          <div class="danger-zone">
            <div class="setting-row">
              <div class="setting-label">
                <strong>${L('维护操作', 'Maintenance')}</strong>
                <span>${L('在线备份数据库、清理干净孤立 Worktree 或轮换主聊', 'Online SQLite backup, sweep clean orphan worktrees, or rotate Main Chat')}</span>
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap;">
                <button type="button" class="btn btn-xs" data-action="sweep-worktrees">${L('清理 Worktree', 'Sweep worktrees')}</button>
                <button type="button" class="btn btn-xs" data-action="create-backup">${L('在线备份', 'Backup DB')}</button>
                <button type="button" class="btn btn-xs" data-action="rotate-main-chat">${L('轮换主聊', 'Rotate chat')}</button>
              </div>
            </div>
          </div>
        `;
      }

      dlg.innerHTML = `
        <div class="modal-top">
          <h2>${L('项目设置', 'Project settings')}</h2>
          <button type="button" class="icon-btn" data-close-modal aria-label="Close">${ICONS.close}</button>
        </div>
        <div class="settings-layout">
          <nav class="settings-nav">
            ${navItems
              .map(
                ([key, label, icon]) =>
                  `<button type="button" class="settings-nav-btn ${sec === key ? 'active' : ''}" data-settings-sec="${key}">${icon}<span>${label}</span></button>`,
              )
              .join('')}
          </nav>
          <div class="settings-body">${bodyHtml}</div>
        </div>
      `;

      const genForm = document.getElementById('settings-general-form') as HTMLFormElement | null;
      const ta = document.getElementById('settings-instructions-ta') as HTMLTextAreaElement | null;
      const cnt = document.getElementById('inst-char-count');
      const syncGeneralDraft = () => {
        if (!genForm || !state.settingsDraft) return;
        const nameEl = genForm.querySelector<HTMLInputElement>('input[name="name"]');
        const maxEl = genForm.querySelector<HTMLInputElement>('input[name="maxWorkers"]');
        const vgEl = document.getElementById('verdict-gate-hidden') as HTMLInputElement | null;
        if (nameEl) state.settingsDraft.name = nameEl.value;
        if (ta) state.settingsDraft.instructions = ta.value;
        if (maxEl) state.settingsDraft.maxWorkers = Math.min(Math.max(Number(maxEl.value) || 6, 1), 12);
        if (vgEl) state.settingsDraft.verdictGateEnabled = vgEl.value === '1';
      };
      if (genForm) {
        genForm.addEventListener('input', syncGeneralDraft);
        genForm.addEventListener('change', syncGeneralDraft);
      }
      if (ta && cnt) {
        ta.addEventListener('input', () => {
          cnt.textContent = String(ta.value.length);
        });
      }
      const firstFocusable = dlg.querySelector<HTMLElement>('input:not([type="hidden"]), textarea, button');
      if (firstFocusable && !dlg.contains(document.activeElement)) {
        requestAnimationFrame(() => firstFocusable.focus());
      }
      return;
    }

    dlg.className = 'modal-dialog compact';

    if (state.modalKind === 'new_space') {
      const defFolder = fileUriToPath(state.workspaceUris[0] || '');
      const defName = defFolder ? defFolder.split('/').filter(Boolean).pop() || '' : '';
      dlg.innerHTML = `
        <div class="modal-top">
          <h2>${L('新建项目空间', 'New project')}</h2>
          <button type="button" class="icon-btn" data-close-modal>${ICONS.close}</button>
        </div>
        <form id="modal-new-space-form">
          <div class="modal-body-pad">
            <div class="field">
              <label>${L('项目名称', 'Project name')}</label>
              <input name="name" class="text-input" value="${esc(defName)}" placeholder="${L('例如：showmaker-runtime', 'e.g. showmaker-runtime')}" required />
            </div>
            <div class="field">
              <label>${L('仓库目录路径', 'Repository folder')}</label>
              <input name="folder" class="text-input mono" value="${esc(defFolder)}" placeholder="/Users/.../my-repo" />
            </div>
            <div class="field">
              <label>${L('常驻项目指令（可选）', 'Project instructions (optional)')}</label>
              <textarea name="instructions" class="text-area" placeholder="${L('例如：用自然中文同步进展，所有改动必须带单测…', 'Conventions every thread should follow…')}"></textarea>
            </div>
          </div>
          <div class="modal-foot">
            <button type="button" class="btn" data-close-modal>${L('取消', 'Cancel')}</button>
            <button type="submit" class="btn btn-primary">${L('创建并开启对话', 'Create project')}</button>
          </div>
        </form>
      `;
      return;
    }

    if (state.modalKind === 'dispatch' && space) {
      dlg.innerHTML = `
        <div class="modal-top">
          <h2>${L('派发独立线程', 'New isolated thread')}</h2>
          <button type="button" class="icon-btn" data-close-modal>${ICONS.close}</button>
        </div>
        <form id="modal-dispatch-form">
          <div class="modal-body-pad">
            <div class="field">
              <label>${L('线程标题', 'Title')}</label>
              <input name="title" class="text-input" placeholder="${L('例如：修复登录态刷新竞态', 'e.g. Fix auth token refresh race')}" required />
            </div>
            <div class="field">
              <label>${L('任务目标与验收要求', 'Goal & acceptance')}</label>
              <textarea name="goal" class="text-area" placeholder="${L('描述要改什么、验证哪些测试…', 'Describe scope, expected changes, and verification…')}" required></textarea>
            </div>
            <div class="field">
              <label>${L('预计改动路径（可选，逗号分隔，用于冲突预警）', 'Write scopes (optional, comma-separated)')}</label>
              <input name="writeScopes" class="text-input mono" placeholder="src/auth.ts, tests/auth.test.ts" />
            </div>
            <div class="field">
              <label>${L('验收命令（可选，例如 bun test）', 'Verification command (optional)')}</label>
              <input name="verifyCmd" class="text-input mono" placeholder="bun test" />
            </div>
          </div>
          <div class="modal-foot">
            <button type="button" class="btn" data-close-modal>${L('取消', 'Cancel')}</button>
            <button type="submit" class="btn btn-primary">${L('启动线程', 'Start thread')}</button>
          </div>
        </form>
      `;
      return;
    }

    if (state.modalKind === 'memory_edit' && state.editingMemory) {
      const m = state.editingMemory;
      dlg.innerHTML = `
        <div class="modal-top">
          <h2>${m.isNew ? L('新建记忆文档', 'New memory file') : esc(m.file)}</h2>
          <button type="button" class="icon-btn" data-close-modal>${ICONS.close}</button>
        </div>
        <form id="modal-memory-form">
          <div class="modal-body-pad">
            ${
              m.isNew
                ? `<div class="field"><label>${L('文件名', 'Filename')}</label><input name="file" class="text-input mono" placeholder="architecture.md" required /></div>`
                : `<input type="hidden" name="file" value="${esc(m.file)}" />`
            }
            <div class="field">
              <label>${L('Markdown 内容', 'Content')}</label>
              <textarea name="content" class="text-area mono" style="min-height:240px;">${esc(m.content)}</textarea>
            </div>
          </div>
          <div class="modal-foot">
            <button type="button" class="btn" data-close-modal>${L('取消', 'Cancel')}</button>
            <button type="submit" class="btn btn-primary">${L('保存记忆', 'Save memory')}</button>
          </div>
        </form>
      `;
      return;
    }

    if (state.modalKind === 'forget' && space) {
      dlg.innerHTML = `
        <div class="modal-top">
          <h2>${L('添加遗忘规则并清理', 'Forget & scrub')}</h2>
          <button type="button" class="icon-btn" data-close-modal>${ICONS.close}</button>
        </div>
        <form id="modal-forget-form">
          <div class="modal-body-pad">
            <div class="field">
              <label>${L('要永久遗忘并清理的短语', 'Phrase to forget and scrub')}</label>
              <input name="pattern" class="text-input" placeholder="${L('例如：旧版测试域名', 'e.g. legacy-staging-host')}" required />
            </div>
            <div class="field">
              <label>${L('原因（可选）', 'Reason (optional)')}</label>
              <input name="reason" class="text-input" placeholder="${L('已下线替换', 'Decommissioned')}" />
            </div>
          </div>
          <div class="modal-foot">
            <button type="button" class="btn" data-close-modal>${L('取消', 'Cancel')}</button>
            <button type="submit" class="btn btn-primary">${L('记录并清理', 'Forget & scrub')}</button>
          </div>
        </form>
      `;
      return;
    }

    if (state.modalKind === 'new_ledger' && space) {
      dlg.innerHTML = `
        <div class="modal-top">
          <h2>${L('添加规则到工作账本', 'Add ledger entry')}</h2>
          <button type="button" class="icon-btn" data-close-modal>${ICONS.close}</button>
        </div>
        <form id="modal-ledger-form">
          <div class="modal-body-pad">
            <div class="field">
              <label>${L('类别', 'Kind')}</label>
              <select name="kind" class="select-input">
                <option value="constraint">${L('生效约束（constraint）', 'Constraint')}</option>
                <option value="correction">${L('纠偏记录（correction）', 'Correction')}</option>
                <option value="open_question">${L('待决问题（open_question）', 'Open question')}</option>
                <option value="context_gap">${L('上下文缺口（context_gap）', 'Context gap')}</option>
              </select>
            </div>
            <div class="field">
              <label>${L('内容', 'Content')}</label>
              <textarea name="content" class="text-area" required placeholder="${L('例如：所有随机计算必须传入确定性 Rng 参数', 'e.g. All RNG logic must accept deterministic Rng')}"></textarea>
            </div>
          </div>
          <div class="modal-foot">
            <button type="button" class="btn" data-close-modal>${L('取消', 'Cancel')}</button>
            <button type="submit" class="btn btn-primary">${L('写入账本', 'Add entry')}</button>
          </div>
        </form>
      `;
      return;
    }

    if (state.modalKind === 'new_routine' && space) {
      dlg.innerHTML = `
        <div class="modal-top">
          <h2>${L('新建定时例行', 'New routine')}</h2>
          <button type="button" class="icon-btn" data-close-modal>${ICONS.close}</button>
        </div>
        <form id="modal-routine-form">
          <div class="modal-body-pad">
            <div class="field">
              <label>${L('名称', 'Name')}</label>
              <input name="name" class="text-input" placeholder="${L('例如：每日构建巡检', 'e.g. Daily test check')}" required />
            </div>
            <div class="field">
              <label>${L('Cron 表达式（5 段）', 'Cron expression (5-field)')}</label>
              <input name="cronExpr" class="text-input mono" value="0 9 * * 1-5" required />
            </div>
            <div class="field">
              <label>${L('执行指令', 'Prompt')}</label>
              <textarea name="prompt" class="text-area" required placeholder="${L('巡检仓库测试与未合入改动并生成简报…', 'Check open branches and summarize test health…')}"></textarea>
            </div>
          </div>
          <div class="modal-foot">
            <button type="button" class="btn" data-close-modal>${L('取消', 'Cancel')}</button>
            <button type="submit" class="btn btn-primary">${L('创建例行', 'Create routine')}</button>
          </div>
        </form>
      `;
      return;
    }

    if (state.modalKind === 'confirm_delete' && space) {
      dlg.innerHTML = `
        <div class="modal-top">
          <h2>${L('确认删除项目', 'Delete project')}</h2>
          <button type="button" class="icon-btn" data-close-modal>${ICONS.close}</button>
        </div>
        <div class="modal-body-pad">
          <p style="margin:0;color:var(--ink-2);">${L(
            `确定要删除项目「${esc(space.name)}」吗？这会清理 Butler 中保存的任务记录、账本与项目记忆，不会删除你本机的 Git 代码仓库。`,
            `Delete "${esc(space.name)}"? This removes its Butler task history, ledger, and memory. Your local Git repository is never deleted.`,
          )}</p>
        </div>
        <div class="modal-foot">
          <button type="button" class="btn" data-close-modal>${L('取消', 'Cancel')}</button>
          <button type="button" class="btn btn-danger" data-action="exec-delete-space">${L('确认删除', 'Delete permanently')}</button>
        </div>
      `;
      return;
    }

    if (state.modalKind === 'confirm_land' && state.confirmingLand) {
      const info = state.confirmingLand;
      dlg.innerHTML = `
        <div class="modal-top">
          <h2>${L('确认合入目标分支', 'Confirm merge into target branch')}</h2>
          <button type="button" class="icon-btn" data-close-modal>${ICONS.close}</button>
        </div>
        <div class="modal-body-pad">
          <p style="margin:0;color:var(--ink-1);font-weight:500;">${esc(info.title)}</p>
          <div class="ctx-row" style="flex-direction:column;gap:4px;">
            <div><span style="color:var(--ink-3);">${L('源分支：', 'Branch: ')}</span><span class="mono">${esc(info.branchName)}</span></div>
            <div><span style="color:var(--ink-3);">${L('目标分支：', 'Target: ')}</span><span class="mono">${esc(info.targetRef)}</span></div>
            <div><span style="color:var(--ink-3);">${L('变动统计：', 'Diff: ')}</span><span class="mono num">${info.fileCount} ${L('个文件', 'file(s)')} <span style="color:var(--ok);">+${info.insertions}</span> <span style="color:var(--err);">-${info.deletions}</span></span></div>
            ${info.headSha ? `<div><span style="color:var(--ink-3);">${L('锁定提交：', 'Pinned HEAD: ')}</span><span class="mono">${esc(info.headSha.slice(0, 10))}</span></div>` : ''}
          </div>
          <p style="margin:0;font-size:12px;color:var(--ink-2);">${L('将以 Squash 方式合入本地目标分支，并在成功后自动清理该任务的隔离 worktree。', 'Changes will be squash-merged into the local target branch and the isolated worktree will be cleaned up.')}</p>
        </div>
        <div class="modal-foot">
          <button type="button" class="btn" data-close-modal>${L('取消', 'Cancel')}</button>
          <button type="button" class="btn btn-primary" data-action="exec-land-task">${L('确认合入', 'Confirm land')}</button>
        </div>
      `;
    }
  }

  // ---------- Polling & Live Data Sync ----------

  async function loadThreadDiffAndPreview(taskId: string): Promise<void> {
    const seq = ++state.diffSeq;
    state.threadDiffLoading = true;
    patchThreadDetail();
    try {
      const [diff, preview] = await Promise.all([
        apiFetch<TaskDiffResponse>(`/api/task/diff?taskId=${encodeURIComponent(taskId)}`).catch((e: Error) => ({
          ok: false,
          error: e.message,
          changedFiles: [],
          totalInsertions: 0,
          totalDeletions: 0,
          dirtyFiles: [],
        })),
        apiFetch<MergePreviewResponse>('/api/task/land', { method: 'POST', body: { taskId, action: 'preview' } }).catch(() => null),
      ]);
      if (state.diffSeq !== seq || state.selectedThreadId !== taskId) return;
      state.threadDiff = diff;
      state.threadPreview = preview;
    } finally {
      if (state.diffSeq === seq && state.selectedThreadId === taskId) {
        state.threadDiffLoading = false;
        patchThreadDetail();
      }
    }
  }

  async function pollOnce({ forceAll = false }: { forceAll?: boolean } = {}): Promise<void> {
    const seq = ++state.pollSeq;
    try {
      const params = new URLSearchParams();
      params.set('includeArchived', '1');
      if (window.sidecar?.conversationId) params.set('conversationId', window.sidecar.conversationId);
      const ov = await apiFetch<OverviewResponse>(`/api/overview?${params.toString()}`);
      if (state.pollSeq !== seq) return;

      state.initialLoading = false;
      state.overviewError = '';
      const hadPollError = Boolean(state.pollError);
      state.pollError = '';
      const structChanged = forceAll || ov.signature !== state.lastStructSig;
      const liveChanged = forceAll || (ov.liveSignature || '') !== state.lastLiveSig;
      state.data = ov;
      state.lastStructSig = ov.signature;
      state.lastLiveSig = ov.liveSignature || '';

      const space = getActiveSpace();
      if (!space) {
        renderWorkspace();
        return;
      }

      if (structChanged) {
        renderWorkspace();
      } else if (liveChanged || hadPollError) {
        patchHeaderCounts();
        if (state.rightTab === 'threads' && !state.selectedThreadId) {
          patchThreadsList();
        }
      }

      const reqSpaceId = space.id;
      // Poll live Main Chat transcript (left pane, non-aux)
      if (!isAuxMode() && space.mainConversationId) {
        let mainErr = '';
        const chat = await apiFetch<ChatMessagesResponse>(`/api/chat/messages?spaceId=${encodeURIComponent(reqSpaceId)}`).catch((e: Error) => {
          mainErr = e.message;
          return null;
        });
        if (state.pollSeq !== seq || state.selectedSpaceId !== reqSpaceId) return;
        if (mainErr) {
          if (state.mainPollError !== mainErr) {
            state.mainPollError = mainErr;
            patchMainChat();
          }
        } else if (chat) {
          const clearedMainErr = Boolean(state.mainPollError);
          state.mainPollError = '';
          if (forceAll || clearedMainErr || chat.hash !== state.mainChatHash || chat.isRunning !== state.mainChat?.isRunning) {
            state.mainChat = chat;
            state.mainChatHash = chat.hash;
            patchMainChat();
          }
        }
      } else if (!isAuxMode() && !space.mainConversationId && (state.mainChat || state.mainPollError)) {
        state.mainChat = null;
        state.mainChatHash = '';
        state.mainPollError = '';
        patchMainChat();
      }

      // Poll active drilled-in Thread transcript (right pane)
      if (state.rightTab === 'threads' && state.selectedThreadId) {
        const reqTaskId = state.selectedThreadId;
        const reqThreadSeq = state.threadSeq;
        const task = findTask(space, reqTaskId);
        if (!task) {
          state.selectedThreadId = '';
          renderWorkspace();
        } else {
          // Keep merge preview & diff fresh when the open thread advances (revision/stage/headSha changes)
          const curPreviewKey = `${task.id}:${task.revision}:${task.stage}:${task.headSha || ''}`;
          if (task.branchName && task.stage !== 'ended' && state.threadPreviewKey && state.threadPreviewKey !== curPreviewKey) {
            state.threadPreviewKey = curPreviewKey;
            if (state.threadShowDiff) {
              void loadThreadDiffAndPreview(reqTaskId);
            } else {
              apiFetch<MergePreviewResponse>('/api/task/land', { method: 'POST', body: { taskId: reqTaskId, action: 'preview' } })
                .then((p) => {
                  if (state.threadSeq === reqThreadSeq && state.selectedThreadId === reqTaskId) {
                    state.threadPreview = p;
                    patchThreadDetail();
                  }
                })
                .catch(() => null);
            }
          }
          let tErr = '';
          const tChat = await apiFetch<ChatMessagesResponse>(`/api/chat/messages?taskId=${encodeURIComponent(reqTaskId)}`).catch((e: Error) => {
            tErr = e.message;
            return null;
          });
          if (state.pollSeq !== seq || state.threadSeq !== reqThreadSeq || state.selectedSpaceId !== reqSpaceId || state.selectedThreadId !== reqTaskId) {
            return;
          }
          if (tErr) {
            if (state.threadError !== tErr) {
              state.threadError = tErr;
              patchThreadDetail();
            }
          } else if (tChat) {
            const clearedErr = Boolean(state.threadError);
            state.threadError = '';
            if (forceAll || clearedErr || tChat.hash !== state.threadChatHash || tChat.isRunning !== state.threadChat?.isRunning) {
              state.threadChat = tChat;
              state.threadChatHash = tChat.hash;
              patchThreadDetail();
            }
          }
        }
      }
    } catch (err) {
      if (state.pollSeq !== seq) return;
      state.initialLoading = false;
      const msg = (err as Error)?.message || String(err);
      if (!state.data) {
        state.overviewError = msg;
        renderWorkspace();
      } else {
        state.pollError = msg;
        patchHeaderCounts();
      }
      console.error('[butler-ui] poll error:', err);
    }
  }

  function schedulePoll(): void {
    if (state.pollTimer) clearTimeout(state.pollTimer);
    const fast = Boolean(state.mainChat?.isRunning || state.threadChat?.isRunning || state.mainSending || state.threadSending);
    state.pollTimer = setTimeout(async () => {
      await pollOnce();
      schedulePoll();
    }, fast ? 1200 : 2500);
  }

  async function openThread(taskId: string, { showDiff = false } = {}): Promise<void> {
    const space = getActiveSpace();
    if (!space) return;
    const reqSpaceId = space.id;
    const reqThreadSeq = ++state.threadSeq;
    state.rightTab = 'threads';
    state.rightCollapsed = false;
    if (window.innerWidth <= 820) state.mobileShowRight = true;
    state.selectedThreadId = taskId;
    state.threadShowDiff = showDiff;
    state.threadChat = null;
    state.threadChatHash = '';
    state.threadOptimistic = [];
    state.threadDiff = null;
    state.threadPreview = null;
    const initTask = findTask(space, taskId);
    state.threadPreviewKey = initTask ? `${initTask.id}:${initTask.revision}:${initTask.stage}:${initTask.headSha || ''}` : '';
    state.threadLoading = true;
    state.threadError = '';
    state.threadLandError = '';
    closePopover();
    renderWorkspace({ forceScrollThread: true });

    const task = findTask(space, taskId);
    let chatErr = '';
    const [tChat] = await Promise.all([
      apiFetch<ChatMessagesResponse>(`/api/chat/messages?taskId=${encodeURIComponent(taskId)}`).catch((e: Error) => {
        chatErr = e.message;
        return null;
      }),
      task?.branchName && task.stage !== 'ended'
        ? apiFetch<MergePreviewResponse>('/api/task/land', { method: 'POST', body: { taskId, action: 'preview' } })
            .then((p) => {
              if (state.threadSeq === reqThreadSeq && state.selectedThreadId === taskId) state.threadPreview = p;
            })
            .catch(() => null)
        : Promise.resolve(null),
    ]);
    if (state.threadSeq !== reqThreadSeq || state.selectedSpaceId !== reqSpaceId || state.selectedThreadId !== taskId) return;
    state.threadLoading = false;
    state.threadError = chatErr;
    if (tChat) {
      state.threadChat = tChat;
      state.threadChatHash = tChat.hash;
    }
    if (showDiff) {
      await loadThreadDiffAndPreview(taskId);
    } else {
      patchThreadDetail({ forceScroll: true });
    }
    schedulePoll();
  }

  // ---------- Event Wiring ----------

  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      if (state.popover) closePopover();
      else if (state.modalKind) closeModal();
    }
  });

  document.addEventListener('click', async (ev) => {
    const raw = ev.target as HTMLElement | null;
    if (!raw) return;

    if (raw.id === 'popover-layer') {
      closePopover();
      return;
    }
    if (raw.id === 'modal-backdrop') {
      closeModal();
      return;
    }

    const btn = raw.closest('button') as HTMLButtonElement | null;
    if (!btn) return;

    // Popover triggers
    if (btn.dataset.popover) {
      openPopover(btn.dataset.popover, btn);
      return;
    }
    if (btn.hasAttribute('data-close-modal')) {
      closeModal();
      return;
    }

    // Locale toggle (switches language; returning to IDE locale clears manual override so auto-follow resumes)
    if (btn.dataset.action === 'toggle-locale') {
      state.locale = state.locale === 'zh' ? 'en' : 'zh';
      try {
        window.localStorage?.removeItem('butler_lang');
        if (state.locale === detectIdeLocale()) {
          window.localStorage?.removeItem(LANG_OVERRIDE_KEY);
        } else {
          window.localStorage?.setItem(LANG_OVERRIDE_KEY, state.locale);
        }
      } catch {
        // ignore
      }
      closePopover();
      renderWorkspace({ forceShell: true });
      if (state.modalKind) renderModal();
      return;
    }

    // Right pane tabs & collapse & responsive mid-width toggle
    if (btn.dataset.action === 'retry-overview') {
      state.overviewError = '';
      state.initialLoading = true;
      renderWorkspace();
      await pollOnce({ forceAll: true });
      return;
    }
    if (btn.dataset.action === 'mobile-show-right') {
      state.rightCollapsed = false;
      state.mobileShowRight = true;
      renderWorkspace();
      return;
    }
    if (btn.dataset.action === 'mobile-show-left') {
      state.mobileShowRight = false;
      renderWorkspace();
      return;
    }
    if (btn.dataset.rightTab) {
      const tab = btn.dataset.rightTab as RightTab;
      state.rightTab = tab;
      if (tab === 'threads') state.selectedThreadId = '';
      renderWorkspace();
      return;
    }
    if (btn.dataset.action === 'toggle-right-pane') {
      if (window.innerWidth <= 820) {
        state.mobileShowRight = !state.mobileShowRight;
        state.rightCollapsed = false;
      } else {
        state.rightCollapsed = !state.rightCollapsed;
      }
      renderWorkspace({ forceShell: true });
      return;
    }
    if (btn.dataset.action === 'back-to-threads') {
      state.threadSeq++;
      state.diffSeq++;
      state.selectedThreadId = '';
      state.threadShowDiff = false;
      state.threadLoading = false;
      state.threadError = '';
      renderWorkspace();
      return;
    }
    if (btn.dataset.openThread) {
      await openThread(btn.dataset.openThread);
      return;
    }
    if (btn.dataset.toggleTools) {
      const id = btn.dataset.toggleTools;
      if (state.expandedToolGroups.has(id)) state.expandedToolGroups.delete(id);
      else state.expandedToolGroups.add(id);
      patchMainChat();
      if (state.selectedThreadId) patchThreadDetail();
      return;
    }
    if (btn.dataset.openConv) {
      const cid = btn.dataset.openConv;
      if (window.sidecar?.ui?.toggleConversation) {
        window.sidecar.ui.toggleConversation(cid);
      } else {
        window.sidecar?.openConversation?.(cid);
      }
      return;
    }
    if (btn.dataset.switchSpace) {
      state.pollSeq++;
      state.threadSeq++;
      state.diffSeq++;
      state.selectedSpaceId = btn.dataset.switchSpace;
      state.selectedThreadId = '';
      state.mainChat = null;
      state.mainChatHash = '';
      state.mainOptimistic = [];
      state.mainPollError = '';
      state.mainModelOverride = '';
      state.threadChat = null;
      state.threadChatHash = '';
      state.threadOptimistic = [];
      state.threadLoading = false;
      state.threadError = '';
      closePopover();
      await pollOnce({ forceAll: true });
      return;
    }
    if (btn.dataset.pickModel) {
      const picked = btn.dataset.pickModel;
      const prevOverride = state.mainModelOverride;
      state.mainModelOverride = picked;
      const lbl = document.getElementById('model-picker-label');
      if (lbl) lbl.textContent = modelDisplayLabel(picked);
      closePopover();
      const sp = getActiveSpace();
      if (sp) {
        apiFetch('/api/space/update', { method: 'POST', body: { spaceId: sp.id, coordinatorModel: picked } })
          .then(() => pollOnce({ forceAll: true }))
          .catch((e: Error) => {
            state.mainModelOverride = prevOverride;
            if (lbl) lbl.textContent = modelDisplayLabel(prevOverride || resolveCoordModel(sp));
            showToast(L(`保存模型失败：${e.message}`, `Failed to save model: ${e.message}`));
          });
      }
      return;
    }
    if (btn.dataset.pickSettingsCoord) {
      const rawPick = btn.dataset.pickSettingsCoord;
      const picked = rawPick === '__auto__' ? '' : rawPick;
      state.settingsDraftCoordModel = picked;
      if (state.settingsDraft) state.settingsDraft.coordinatorModel = picked;
      const lbl = document.getElementById('settings-coord-model-label');
      const inp = document.getElementById('settings-coord-model-input') as HTMLInputElement | null;
      const sp = getActiveSpace();
      const fallbackLabel = sp
        ? autoModelDisplayLabel(resolveCoordModel({ ...sp, coordinatorModel: '' }))
        : L('自动（默认）', 'Auto');
      if (lbl) lbl.textContent = picked ? modelDisplayLabel(picked) : fallbackLabel;
      if (inp) inp.value = picked;
      closePopover();
      return;
    }
    if (btn.dataset.pickSettingsWorker) {
      const rawPick = btn.dataset.pickSettingsWorker;
      const picked = rawPick === '__auto__' ? '' : rawPick;
      state.settingsDraftWorkerModel = picked;
      if (state.settingsDraft) state.settingsDraft.workerModel = picked;
      const lbl = document.getElementById('settings-worker-model-label');
      const inp = document.getElementById('settings-worker-model-input') as HTMLInputElement | null;
      const sp = getActiveSpace();
      const fallbackLabel = sp
        ? autoModelDisplayLabel(resolveWorkerModel({ ...sp, workerModel: '' }))
        : L('自动（默认）', 'Auto');
      if (lbl) lbl.textContent = picked ? modelDisplayLabel(picked) : fallbackLabel;
      if (inp) inp.value = picked;
      closePopover();
      return;
    }

    const space = getActiveSpace();

    // Onboarding & Creation
    if (btn.dataset.action === 'quick-init-workspace') {
      const wsPath = fileUriToPath(state.workspaceUris[0] || '');
      const wsName = wsPath ? wsPath.split('/').filter(Boolean).pop() || 'Project' : 'Project';
      try {
        const res = await apiFetch<{ space?: Space }>('/api/space/create', {
          method: 'POST',
          body: { name: wsName, folders: wsPath ? [wsPath] : [], mainChatMode: 'none', maxWorkers: 6 },
        });
        if (res.space?.id) state.selectedSpaceId = res.space.id;
        showToast(L(`已初始化「${wsName}」`, `Initialized "${wsName}"`));
        await pollOnce({ forceAll: true });
      } catch (e) {
        showToast((e as Error).message);
      }
      return;
    }
    if (btn.dataset.action === 'open-new-space') {
      closePopover();
      state.lastFocusBeforeModal = document.activeElement as HTMLElement | null;
      state.modalKind = 'new_space';
      renderModal();
      return;
    }
    if (btn.dataset.action === 'open-settings' || btn.dataset.action === 'open-settings-folders') {
      closePopover();
      state.lastFocusBeforeModal = document.activeElement as HTMLElement | null;
      if (space) {
        const coord = space.coordinatorModel || '';
        const worker = space.workerModel || '';
        state.settingsDraftCoordModel = coord;
        state.settingsDraftWorkerModel = worker;
        state.settingsDraft = {
          name: space.name,
          instructions: space.instructions || '',
          coordinatorModel: coord,
          workerModel: worker,
          maxWorkers: space.maxWorkers,
          verdictGateEnabled: space.verdictGateEnabled,
        };
      }
      state.settingsSection = btn.dataset.action === 'open-settings-folders' ? 'folders' : 'general';
      state.modalKind = 'settings';
      renderModal();
      if (!state.modelsLoaded) void fetchAvailableModels().then(() => renderModal());
      return;
    }
    if (btn.dataset.settingsSec) {
      state.settingsSection = btn.dataset.settingsSec as SettingsSection;
      renderModal();
      return;
    }
    if (btn.hasAttribute('data-toggle-verdict')) {
      btn.classList.toggle('on');
      const on = btn.classList.contains('on');
      btn.setAttribute('aria-checked', on ? 'true' : 'false');
      const hidden = document.getElementById('verdict-gate-hidden') as HTMLInputElement | null;
      if (hidden) hidden.value = on ? '1' : '0';
      if (state.settingsDraft) state.settingsDraft.verdictGateEnabled = on;
      return;
    }
    if (btn.dataset.action === 'open-dispatch') {
      closePopover();
      state.modalKind = 'dispatch';
      renderModal();
      return;
    }
    if (btn.dataset.action === 'open-new-ledger') {
      closePopover();
      state.modalKind = 'new_ledger';
      renderModal();
      return;
    }
    if (btn.dataset.action === 'open-new-routine') {
      closePopover();
      state.modalKind = 'new_routine';
      renderModal();
      return;
    }
    if (btn.dataset.action === 'open-forget') {
      closePopover();
      state.modalKind = 'forget';
      renderModal();
      return;
    }
    if (btn.dataset.action === 'open-new-memory' && space) {
      closePopover();
      state.editingMemory = { spaceId: space.id, file: '', content: '# \n', isNew: true };
      state.modalKind = 'memory_edit';
      renderModal();
      return;
    }
    if (btn.dataset.openMemory && space) {
      try {
        const res = await apiFetch<{ ok: boolean; content?: string; hash?: string }>(
          `/api/memory?spaceId=${encodeURIComponent(space.id)}&file=${encodeURIComponent(btn.dataset.openMemory)}`,
        );
        state.editingMemory = { spaceId: space.id, file: btn.dataset.openMemory, content: res.content || '', hash: res.hash || '' };
        state.modalKind = 'memory_edit';
        renderModal();
      } catch (e) {
        showToast((e as Error).message);
      }
      return;
    }
    if (btn.dataset.action === 'consolidate-memory' && space) {
      try {
        await apiFetch('/api/memory/consolidate', { method: 'POST', body: { spaceId: space.id } });
        showToast(L('已将近期经验整理到 learnings.md', 'Consolidated learnings into learnings.md'));
        await pollOnce({ forceAll: true });
      } catch (e) {
        showToast((e as Error).message);
      }
      return;
    }
    if (btn.dataset.resolveLedger) {
      try {
        await apiFetch('/api/ledger/resolve', { method: 'POST', body: { entryId: btn.dataset.resolveLedger } });
        showToast(L('已标记完成', 'Marked done'));
        await pollOnce({ forceAll: true });
      } catch (e) {
        showToast((e as Error).message);
      }
      return;
    }
    if (btn.dataset.toggleRoutine) {
      try {
        await apiFetch('/api/routine/toggle', {
          method: 'POST',
          body: { routineId: btn.dataset.toggleRoutine, enabled: btn.dataset.enabled === '1' },
        });
        await pollOnce({ forceAll: true });
        if (state.modalKind === 'settings') renderModal();
      } catch (e) {
        showToast((e as Error).message);
      }
      return;
    }
    if (btn.dataset.deleteRoutine) {
      try {
        await apiFetch('/api/routine/delete', {
          method: 'POST',
          body: { routineId: btn.dataset.deleteRoutine },
        });
        showToast(L('已删除例行任务', 'Routine deleted'));
        await pollOnce({ forceAll: true });
        if (state.modalKind === 'settings') renderModal();
      } catch (e) {
        showToast((e as Error).message);
      }
      return;
    }
    if (btn.dataset.removeFolder && space) {
      try {
        await apiFetch('/api/space/update', { method: 'POST', body: { spaceId: space.id, removeFolder: btn.dataset.removeFolder } });
        showToast(L('已移除目录', 'Folder removed'));
        await pollOnce({ forceAll: true });
        if (state.modalKind === 'settings') renderModal();
      } catch (e) {
        showToast((e as Error).message);
      }
      return;
    }
    if (btn.dataset.action === 'toggle-pause' && space) {
      closePopover();
      try {
        await apiFetch('/api/space/pause', { method: 'POST', body: { spaceId: space.id, paused: !space.pausedAtMs } });
        showToast(space.pausedAtMs ? L('已恢复调度', 'Scheduling resumed') : L('已暂停调度', 'Scheduling paused'));
        await pollOnce({ forceAll: true });
      } catch (e) {
        showToast((e as Error).message);
      }
      return;
    }
    if (btn.dataset.action === 'rotate-main-chat' && space) {
      closePopover();
      try {
        await apiFetch('/api/space/rotate', { method: 'POST', body: { spaceId: space.id } });
        state.mainChat = null;
        state.mainChatHash = '';
        state.mainOptimistic = [];
        showToast(L('主聊已无感轮换至新上下文', 'Main Chat rotated cleanly'));
        await pollOnce({ forceAll: true });
      } catch (e) {
        showToast((e as Error).message);
      }
      return;
    }
    if (btn.dataset.action === 'exec-archive-space' && space) {
      try {
        await apiFetch('/api/space/archive', { method: 'POST', body: { spaceId: space.id, stopActiveWorkers: true } });
        closeModal();
        state.selectedSpaceId = '';
        state.selectedThreadId = '';
        showToast(L('项目已归档', 'Project archived'));
        await pollOnce({ forceAll: true });
      } catch (e) {
        showToast((e as Error).message);
      }
      return;
    }
    if (btn.dataset.restoreSpace) {
      closePopover();
      try {
        await apiFetch('/api/space/archive', { method: 'POST', body: { spaceId: btn.dataset.restoreSpace, restore: true } });
        state.selectedSpaceId = btn.dataset.restoreSpace;
        showToast(L('项目已恢复', 'Project restored'));
        await pollOnce({ forceAll: true });
      } catch (e) {
        showToast((e as Error).message);
      }
      return;
    }
    if (btn.dataset.action === 'open-confirm-delete') {
      state.modalKind = 'confirm_delete';
      renderModal();
      return;
    }
    if (btn.dataset.action === 'exec-delete-space' && space) {
      try {
        const res = await apiFetch<{ skippedWorktrees?: string[] }>('/api/space/delete', {
          method: 'POST',
          body: { spaceId: space.id },
        });
        closeModal();
        state.selectedSpaceId = '';
        state.selectedThreadId = '';
        const skippedCount = res.skippedWorktrees?.length || 0;
        showToast(
          skippedCount > 0
            ? L(`项目已删除（保留了 ${skippedCount} 个含未合入改动的工作区）`, `Project deleted (preserved ${skippedCount} worktree(s) with unlanded changes)`)
            : L('项目已删除', 'Project deleted'),
        );
        await pollOnce({ forceAll: true });
      } catch (e) {
        showToast((e as Error).message);
      }
      return;
    }
    if (btn.dataset.action === 'sweep-worktrees' && space) {
      try {
        const res = await apiFetch<{ removed: unknown[]; skippedDirty?: unknown[] }>('/api/worktrees/sweep', {
          method: 'POST',
          body: { spaceId: space.id },
        });
        const removedCount = res.removed?.length || 0;
        const keptCount = res.skippedDirty?.length || 0;
        showToast(
          keptCount > 0
            ? L(`已清理 ${removedCount} 个孤立工作区，保留 ${keptCount} 个含未合入改动`, `Swept ${removedCount} orphan worktree(s), preserved ${keptCount} with unlanded changes`)
            : L(`已清理 ${removedCount} 个孤立工作区`, `Swept ${removedCount} orphan worktree(s)`),
        );
      } catch (e) {
        showToast((e as Error).message);
      }
      return;
    }
    if (btn.dataset.action === 'create-backup') {
      try {
        const res = await apiFetch<{ bytes: number }>('/api/backup', { method: 'POST', body: { label: 'ui' } });
        showToast(L(`备份完成（${Math.round((res.bytes || 0) / 1024)} KB）`, `Backup created (${Math.round((res.bytes || 0) / 1024)} KB)`));
      } catch (e) {
        showToast((e as Error).message);
      }
      return;
    }

    // Thread actions inside drilled-in Thread pane
    if (btn.dataset.action === 'toggle-thread-diff' && state.selectedThreadId) {
      state.threadShowDiff = !state.threadShowDiff;
      if (state.threadShowDiff) {
        await loadThreadDiffAndPreview(state.selectedThreadId);
      } else {
        patchThreadDetail();
      }
      return;
    }
    if (btn.dataset.quickReply) {
      const tid = btn.dataset.quickReply;
      const val = btn.dataset.replyVal || '';
      if (!val || state.threadSending) return;
      const optId = `opt-qr-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      state.threadSending = true;
      state.threadOptimistic.push({ id: optId, text: val, timestampMs: Date.now() });
      patchThreadDetail({ forceScroll: true });
      try {
        await apiFetch('/api/thread/reply', { method: 'POST', body: { taskId: tid, message: val } });
        showToast(L('已回复并唤醒线程', 'Reply sent to thread'));
        await pollOnce({ forceAll: true });
        schedulePoll();
      } catch (e) {
        state.threadOptimistic = state.threadOptimistic.filter((o) => o.id !== optId);
        showToast((e as Error).message);
      } finally {
        state.threadSending = false;
        patchThreadDetail();
      }
      return;
    }
    if (btn.dataset.rebaseTask) {
      const tid = btn.dataset.rebaseTask;
      try {
        await apiFetch('/api/task/rebase', {
          method: 'POST',
          body: { taskId: tid, targetRef: btn.dataset.targetRef || '', conflictFiles: state.threadPreview?.conflictFiles || [] },
        });
        state.threadPreview = null;
        showToast(L('已派发一键变基复测', 'Rebase & re-verify dispatched'));
        await pollOnce({ forceAll: true });
        schedulePoll();
      } catch (e) {
        showToast((e as Error).message);
      }
      return;
    }
    if (btn.dataset.action === 'dismiss-land-error') {
      state.threadLandError = '';
      patchThreadDetail();
      return;
    }
    if (btn.dataset.reverifyTask) {
      const tid = btn.dataset.reverifyTask;
      try {
        await apiFetch('/api/task/reverify', { method: 'POST', body: { taskId: tid } });
        showToast(L('已重新发起独立核验', 'Re-verification started'));
        await pollOnce({ forceAll: true });
        schedulePoll();
      } catch (e) {
        showToast((e as Error).message);
      }
      return;
    }
    if (btn.dataset.landTask && space) {
      const tid = btn.dataset.landTask;
      const t = findTask(space, tid);
      if (!t) return;
      state.threadLandError = '';
      try {
        // Always fetch a fresh merge preview right before opening the confirm modal so
        // threads that stayed open from dispatch -> ready never reuse a stale baseline headSha.
        const prev = await apiFetch<MergePreviewResponse>('/api/task/land', {
          method: 'POST',
          body: { taskId: tid, action: 'preview' },
        });
        if (state.selectedThreadId === tid) {
          state.threadPreview = prev;
          state.threadPreviewKey = `${t.id}:${t.revision}:${t.stage}:${t.headSha || ''}`;
        }
        if (!prev.ok) {
          const msg = prev.detail || L('合入预演失败，请检查目标分支状态', 'Merge preview failed; check target branch');
          state.threadLandError = msg;
          showToast(msg);
          patchThreadDetail();
          return;
        }
        if (!prev.cleanMerge) {
          showToast(L('当前存在合入冲突，请先执行一键变基复测', 'Conflicts detected; rebase first'));
          patchThreadDetail();
          return;
        }
        state.lastFocusBeforeModal = document.activeElement as HTMLElement | null;
        state.confirmingLand = {
          taskId: tid,
          title: t.title,
          branchName: prev.branchName || t.branchName || '',
          targetRef: prev.targetRef || t.targetRef || t.baseRef || 'main',
          headSha: prev.headSha || t.headSha || '',
          fileCount: prev.changedFiles?.length ?? 0,
          insertions: prev.totalInsertions ?? 0,
          deletions: prev.totalDeletions ?? 0,
        };
        state.modalKind = 'confirm_land';
        renderModal();
      } catch (e) {
        const msg = (e as Error).message;
        state.threadLandError = msg;
        showToast(msg);
        patchThreadDetail();
      }
      return;
    }
    if (btn.dataset.action === 'exec-land-task' && state.confirmingLand) {
      const info = state.confirmingLand;
      try {
        const res = await apiFetch<{ landedSha?: string; invalidatedSiblings?: unknown[] }>('/api/task/land', {
          method: 'POST',
          body: {
            taskId: info.taskId,
            action: 'merge',
            strategy: 'squash',
            targetRef: info.targetRef,
            expectedHeadSha: info.headSha,
          },
        });
        closeModal();
        state.threadLandError = '';
        const extra = res.invalidatedSiblings?.length
          ? L(`（${res.invalidatedSiblings.length} 个重叠线程需变基）`, ` (${res.invalidatedSiblings.length} sibling(s) need rebase)`)
          : '';
        showToast(L(`已合入 ${info.targetRef} ${String(res.landedSha || '').slice(0, 7)}${extra}`, `Landed into ${info.targetRef} at ${String(res.landedSha || '').slice(0, 7)}${extra}`));
        state.threadShowDiff = false;
        state.threadPreview = null;
        state.threadDiff = null;
        await pollOnce({ forceAll: true });
      } catch (e) {
        closeModal();
        const msg = (e as Error).message;
        state.threadLandError = msg;
        state.threadShowDiff = false;
        state.threadPreview = null;
        state.threadDiff = null;
        showToast(msg);
        patchThreadDetail();
        await pollOnce({ forceAll: true });
      }
      return;
    }
    if (btn.dataset.closeTask) {
      try {
        await apiFetch('/api/task/close', { method: 'POST', body: { taskId: btn.dataset.closeTask, outcome: 'completed' } });
        showToast(L('任务已确认完成', 'Task completed'));
        await pollOnce({ forceAll: true });
      } catch (e) {
        showToast((e as Error).message);
      }
      return;
    }
    if (btn.dataset.stopTask) {
      try {
        await apiFetch('/api/task/close', { method: 'POST', body: { taskId: btn.dataset.stopTask, outcome: 'cancelled', reason: 'Stopped from UI' } });
        showToast(L('已终止线程', 'Thread stopped'));
        await pollOnce({ forceAll: true });
      } catch (e) {
        showToast((e as Error).message);
      }
    }
  });

  document.addEventListener('submit', async (ev) => {
    const form = ev.target as HTMLFormElement | null;
    if (!form) return;
    ev.preventDefault();
    const space = getActiveSpace();

    // Main Chat Composer Submit (Left Pane!)
    if (form.id === 'main-composer-form' && space) {
      const input = document.getElementById('main-composer-input') as HTMLTextAreaElement | null;
      const sendBtn = document.getElementById('main-send-btn') as HTMLButtonElement | null;
      const text = (input?.value || '').trim();
      if (!text || state.mainSending) return;

      state.mainSending = true;
      state.mainDrafts.delete(space.id);
      if (input) {
        input.value = '';
        autoResizeTextarea(input);
      }
      if (sendBtn) sendBtn.disabled = true;
      const optId = `opt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      state.mainOptimistic.push({ id: optId, text, timestampMs: Date.now() });
      patchMainChat({ forceScroll: true });

      try {
        await apiFetch('/api/chat/send', {
          method: 'POST',
          body: {
            spaceId: space.id,
            message: text,
            model: state.mainModelOverride || undefined,
          },
        });
        await pollOnce({ forceAll: true });
        schedulePoll();
      } catch (e) {
        state.mainOptimistic = state.mainOptimistic.filter((o) => o.id !== optId);
        state.mainDrafts.set(space.id, text);
        if (input) {
          input.value = text;
          autoResizeTextarea(input);
        }
        showToast((e as Error).message);
      } finally {
        state.mainSending = false;
        if (sendBtn && input) sendBtn.disabled = !input.value.trim();
        patchMainChat();
      }
      return;
    }

    // Thread Composer Submit (Right Pane!)
    if (form.id === 'thread-composer-form' && state.selectedThreadId) {
      const tid = state.selectedThreadId;
      const input = document.getElementById('thread-composer-input') as HTMLTextAreaElement | null;
      const sendBtn = document.getElementById('thread-send-btn') as HTMLButtonElement | null;
      const text = (input?.value || '').trim();
      if (!text || state.threadSending) return;

      state.threadSending = true;
      state.threadDrafts.delete(tid);
      if (input) {
        input.value = '';
        autoResizeTextarea(input);
      }
      if (sendBtn) sendBtn.disabled = true;
      const optId = `opt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      state.threadOptimistic.push({ id: optId, text, timestampMs: Date.now() });
      patchThreadDetail({ forceScroll: true });

      try {
        await apiFetch('/api/thread/reply', { method: 'POST', body: { taskId: tid, message: text } });
        await pollOnce({ forceAll: true });
        schedulePoll();
      } catch (e) {
        state.threadOptimistic = state.threadOptimistic.filter((o) => o.id !== optId);
        state.threadDrafts.set(tid, text);
        if (input) {
          input.value = text;
          autoResizeTextarea(input);
        }
        showToast((e as Error).message);
      } finally {
        state.threadSending = false;
        if (sendBtn && input) sendBtn.disabled = !input.value.trim();
        patchThreadDetail();
      }
      return;
    }

    const fd = new FormData(form);

    if (form.id === 'modal-new-space-form') {
      const folder = String(fd.get('folder') || '').trim();
      try {
        const res = await apiFetch<{ space?: Space }>('/api/space/create', {
          method: 'POST',
          body: {
            name: String(fd.get('name') || '').trim(),
            folders: folder ? [folder] : [],
            instructions: String(fd.get('instructions') || '').trim(),
            mainChatMode: 'none',
            maxWorkers: 6,
          },
        });
        if (res.space?.id) state.selectedSpaceId = res.space.id;
        closeModal();
        showToast(L('项目空间已创建', 'Project created'));
        await pollOnce({ forceAll: true });
      } catch (e) {
        showToast((e as Error).message);
      }
      return;
    }

    if (form.id === 'settings-general-form' && space) {
      const coordinatorModel = state.settingsDraftCoordModel;
      const workerModel = state.settingsDraftWorkerModel;
      try {
        await apiFetch('/api/space/update', {
          method: 'POST',
          body: {
            spaceId: space.id,
            name: String(fd.get('name') || '').trim(),
            instructions: String(fd.get('instructions') || ''),
            coordinatorModel,
            workerModel,
            maxWorkers: Number(fd.get('maxWorkers') || 6),
            verdictGateEnabled: fd.get('verdictGateEnabled') === '1',
          },
        });
        state.mainModelOverride = '';
        state.settingsDraft = {
          name: String(fd.get('name') || '').trim(),
          instructions: String(fd.get('instructions') || ''),
          coordinatorModel,
          workerModel,
          maxWorkers: Number(fd.get('maxWorkers') || 6),
          verdictGateEnabled: fd.get('verdictGateEnabled') === '1',
        };
        const lbl = document.getElementById('model-picker-label');
        if (lbl) lbl.textContent = modelDisplayLabel(coordinatorModel || resolveCoordModel({ ...space, coordinatorModel: '' }));
        showToast(L('设置已保存', 'Settings saved'));
        await pollOnce({ forceAll: true });
        renderModal();
      } catch (e) {
        showToast((e as Error).message);
      }
      return;
    }

    if (form.id === 'settings-add-folder-form' && space) {
      try {
        await apiFetch('/api/space/update', {
          method: 'POST',
          body: { spaceId: space.id, addFolder: String(fd.get('folder') || '').trim() },
        });
        showToast(L('已添加并签发目录信任', 'Folder trusted & added'));
        await pollOnce({ forceAll: true });
        renderModal();
      } catch (e) {
        showToast((e as Error).message);
      }
      return;
    }

    if (form.id === 'settings-advanced-form' && space) {
      const copyFiles = String(fd.get('worktreeCopyFiles') || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      try {
        await apiFetch('/api/space/update', {
          method: 'POST',
          body: {
            spaceId: space.id,
            defaultBaseRef: String(fd.get('defaultBaseRef') || '').trim(),
            worktreeCopyFiles: copyFiles,
            worktreeSetupCmd: String(fd.get('worktreeSetupCmd') || '').trim(),
          },
        });
        showToast(L('高级配置已保存', 'Advanced settings saved'));
        await pollOnce({ forceAll: true });
        renderModal();
      } catch (e) {
        showToast((e as Error).message);
      }
      return;
    }

    if (form.id === 'modal-dispatch-form' && space) {
      const writeScopes = String(fd.get('writeScopes') || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const verifyCmd = String(fd.get('verifyCmd') || '').trim();
      const doneWhen = verifyCmd ? [{ kind: 'command_exit_0', command: verifyCmd }] : [];
      try {
        const res = await apiFetch<{ task?: Task }>('/api/task/dispatch', {
          method: 'POST',
          body: {
            spaceId: space.id,
            title: String(fd.get('title') || '').trim(),
            goal: String(fd.get('goal') || '').trim(),
            writeScopes,
            doneWhen,
          },
        });
        closeModal();
        showToast(L('已启动后台线程', 'Thread started'));
        await pollOnce({ forceAll: true });
        if (res.task?.id) await openThread(res.task.id);
      } catch (e) {
        showToast((e as Error).message);
      }
      return;
    }

    if (form.id === 'modal-memory-form' && space) {
      const rawFile = String(fd.get('file') || '').trim();
      const normalized = rawFile.toLowerCase().endsWith('.md') ? rawFile : `${rawFile}.md`;
      if (state.editingMemory?.isNew) {
        const dup = space.memory.files.some(
          (f) => f.file.toLowerCase() === rawFile.toLowerCase() || f.file.toLowerCase() === normalized.toLowerCase(),
        );
        if (dup) {
          showToast(L(`记忆文件「${normalized}」已存在，请直接点击编辑或更换文件名`, `Memory file "${normalized}" already exists`));
          return;
        }
      }
      try {
        await apiFetch('/api/memory/write', {
          method: 'POST',
          body: {
            spaceId: space.id,
            file: rawFile,
            content: String(fd.get('content') || ''),
            baseHash: state.editingMemory?.hash || '',
          },
        });
        closeModal();
        showToast(L('记忆已保存', 'Memory saved'));
        await pollOnce({ forceAll: true });
      } catch (e) {
        showToast((e as Error).message);
      }
      return;
    }

    if (form.id === 'modal-forget-form' && space) {
      try {
        await apiFetch('/api/memory/forget', {
          method: 'POST',
          body: {
            spaceId: space.id,
            pattern: String(fd.get('pattern') || '').trim(),
            reason: String(fd.get('reason') || '').trim(),
          },
        });
        closeModal();
        showToast(L('已记录遗忘规则并清理存量', 'Forget rule added & scrubbed'));
        await pollOnce({ forceAll: true });
      } catch (e) {
        showToast((e as Error).message);
      }
      return;
    }

    if (form.id === 'modal-ledger-form' && space) {
      try {
        await apiFetch('/api/ledger/add', {
          method: 'POST',
          body: {
            spaceId: space.id,
            kind: String(fd.get('kind') || 'constraint'),
            content: String(fd.get('content') || '').trim(),
          },
        });
        closeModal();
        showToast(L('已写入工作账本', 'Added to Working Ledger'));
        await pollOnce({ forceAll: true });
      } catch (e) {
        showToast((e as Error).message);
      }
      return;
    }

    if (form.id === 'modal-routine-form' && space) {
      try {
        await apiFetch('/api/routine/create', {
          method: 'POST',
          body: {
            spaceId: space.id,
            name: String(fd.get('name') || '').trim(),
            cronExpr: String(fd.get('cronExpr') || '').trim(),
            prompt: String(fd.get('prompt') || '').trim(),
            timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
          },
        });
        closeModal();
        showToast(L('例行任务已创建', 'Routine created'));
        await pollOnce({ forceAll: true });
      } catch (e) {
        showToast((e as Error).message);
      }
    }
  });

  let lastAuxState = isAuxMode();
  let resizeRaf = 0;
  window.addEventListener('resize', () => {
    if (resizeRaf) return;
    resizeRaf = requestAnimationFrame(() => {
      resizeRaf = 0;
      const nowAux = isAuxMode();
      syncModeClass();
      if (nowAux !== lastAuxState) {
        lastAuxState = nowAux;
        if (state.data) renderWorkspace({ forceShell: true });
      }
    });
  });

  function syncLocaleFromIde(): void {
    if (hasManualLocaleOverride()) return;
    const next = detectIdeLocale();
    if (next !== state.locale) {
      state.locale = next;
      renderWorkspace({ forceShell: true });
      if (state.modalKind) renderModal();
    }
  }

  window.addEventListener('languagechange', () => syncLocaleFromIde());

  window.addEventListener('message', (ev) => {
    if (ev.data?.type === 'theme-change') {
      const vars = ev.data?.payload?.cssVariables;
      if (vars && typeof vars === 'object') {
        for (const [k, v] of Object.entries(vars)) {
          document.documentElement.style.setProperty(k, String(v));
        }
      }
      requestAnimationFrame(syncThemeScheme);
    } else if (ev.data?.type === 'locale-change' || ev.data?.type === 'context-change') {
      const parsed = parseLocaleTag(ev.data?.payload?.locale || ev.data?.payload?.language);
      if (parsed) {
        hostPushedLocale = parsed;
        syncLocaleFromIde();
      }
    }
  });

  if (window.matchMedia) {
    window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => syncThemeScheme());
  }

  new MutationObserver(() => syncThemeScheme()).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style'],
  });

  // ---------- Bootstrap ----------

  syncThemeScheme();
  syncDocumentLang();
  renderWorkspace();
  void fetchAvailableModels();
  if (Array.isArray(window.sidecar?.workspaceUris)) {
    state.workspaceUris = window.sidecar.workspaceUris;
  }
  if (window.sidecar?.getWorkspaceUris) {
    void window.sidecar.getWorkspaceUris().then((uris) => {
      if (Array.isArray(uris)) state.workspaceUris = uris;
    });
    window.sidecar.onWorkspaceChange?.((uris) => {
      if (Array.isArray(uris)) state.workspaceUris = uris;
    });
  }
  window.sidecar?.onContextChange?.((ctx) => {
    if (Array.isArray(ctx.workspaceUris)) state.workspaceUris = ctx.workspaceUris;
    if (ctx.theme === 'light' || ctx.theme === 'dark') {
      document.documentElement.setAttribute('data-theme', ctx.theme);
    }
    const parsed = parseLocaleTag(ctx.locale || ctx.language);
    if (parsed) {
      hostPushedLocale = parsed;
      syncLocaleFromIde();
    }
    pollOnce({ forceAll: true });
  });

  pollOnce({ forceAll: true }).then(() => schedulePoll());
})();
