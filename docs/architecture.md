# `agy-butler` Architecture

`agy-butler` is a persistent multi-thread project orchestration plugin for **Google Antigravity**, built end-to-end on **Bun 1.5+**, **TypeScript 7.1**, and native `bun:sqlite`.

---

## 1. Design Principles

`agy-butler` addresses the attention bottleneck of managing multiple parallel agent sessions by consolidating each repository into one long-lived **Space** managed by a disciplined coordinator:

1. **Enforce coordinator discipline in code, not just prompts**: `PreToolUse` hooks enforce `RoundBudget`, `FirstLookupDispatchCheck`, anti-sleep/poll rules, role-based MCP authorization, worktree write containment, and protected-root locks.
2. **Decouple authoritative state from chat windows**: Spaces, tasks, runs, ledger entries, baselines, routines, and outbox effects live in a single-writer SQLite WAL database (`butler.sqlite`). Conversations are disposable execution windows.
3. **Preserve prompt KV prefix caches**: Delivery baselines inject `<butler-state mode="full">` once and `<butler-state mode="delta">` only when tracked state actually changes—zero injection on unchanged turns.
4. **Never interrupt an active Main Chat turn**: Worker reports, verdicts, and stall alerts write to a transactional `effects` outbox; the background Watchdog waits until Main Chat is `RUN_STATE_IDLE` and coalesces updates into a single concise digest.
5. **Separate short-lived working state from durable memory**: Temporary corrections, constraints, and open questions live in the Working-State Ledger (with TTL and `supersedes` chains). Durable project knowledge lives in flat Markdown files (`MEMORY.md`, `*.md`) plus `forgotten.md` active scrubbing, always wrapped as untrusted historical reference data.
6. **Gate completion with machine checks and independent verification**: `Stop` hooks and `butler_worker_report` run deterministic `done_when` assertions and enforce clean worktree commits. Gated or high-impact tasks trigger an independent read-only verifier (`butler-verifier`), and Butler must explicitly claim the verdict before closing.
7. **Crash recovery and pause safety by default**: Single-active DB Watchdog lease with automatic expiry takeover, transactional `effects` backoff and dead-letter health alerts, online `VACUUM INTO` backups, and `passedInPause` auto-disabling of expired one-shot routines.

---

## 2. Package Layout & Runtime Components

Installed runtime payload lives at `~/.gemini/config/plugins/agy-butler/` (installed cleanly via `bun scripts/install.ts`, excluding development dependencies and tests):

```text
agy-butler/
├── plugin.json                      # Plugin manifest, metadata, logo, and suggested prompts
├── package.json                     # Bun >= 1.5.0 & TypeScript 7.1 dev toolchain scripts
├── mcp_config.json                  # Registers agy-butler_core stdio MCP server (`bun mcp/server.ts`)
├── hooks.json                       # 6 lifecycle hooks (`bun ./scripts/hook.ts`)
├── agents/
│   ├── butler.md                    # mainAgent: true, model: pro — Space coordinator
│   ├── butler-worker.md             # subagent: true, model: flash — isolated worktree executor
│   ├── butler-explorer.md           # subagent: true, model: flash — read-only recon
│   └── butler-verifier.md           # subagent: true, model: pro — independent read-only verifier
├── skills/
│   ├── butler/SKILL.md              # /butler coordinator skill
│   └── send-to-butler/SKILL.md      # /send-to-butler explicit-confirmation handoff skill
├── lib/
│   ├── types.ts                     # Shared domain and host client interfaces
│   ├── paths.ts                     # Persistent plugin_data layout resolution
│   ├── crypto-trust.ts              # Domain-separated HMAC-SHA256 folder trust signer
│   ├── cron.ts                      # 5-field cron parser & IANA timezone scheduler
│   ├── store.ts                     # Native bun:sqlite WAL store, FTS5 index, VACUUM INTO backup
│   ├── host-client.ts               # Antigravity ConversationService & agentapi adapter
│   ├── memory.ts                    # Space Markdown memory, FTS5 search, CAS writes, forgotten.md
│   ├── worktree-pool.ts             # Git worktree lifecycle, diff inspection, merge preview & landing
│   ├── runaway-guard.ts             # PreToolUse guardrails, shell parser & 6-signal loop detector
│   ├── done-checks.ts               # Deterministic done_when evaluator & review-tier classifier
│   ├── engine.ts                    # Single-writer domain engine & state transition invariants
│   └── watchdog.ts                  # Outbox processor, slot admission, stall monitor, coalesced relays
├── mcp/
│   └── server.ts                    # 26-tool stdio JSON-RPC 2.0 MCP server
├── scripts/
│   ├── hook.ts                      # Lifecycle hook CLI (fast read-only check for non-Butler chats)
│   └── install.ts                   # UI bundler, clean runtime installer, strict plugin validator
└── sidecars/
    └── butler/
        ├── sidecar.json             # Dual-view UI config: SIDEBAR (/full) + AUX_PANE (/)
        ├── main.ts                  # sidecar_sdk daemon: Watchdog + HTTP JSON API + static assets
        ├── index.html               # Command Center shell
        ├── styles.css               # Light/Dark host-token adaptive stylesheet
        └── app.ts                   # Frontend TypeScript source (bundled to app.js via bun build)
```

---

## 3. Data & Concurrency Architecture

All persistent runtime state is stored under `${PLUGIN_DATA}` (typically `~/.gemini/antigravity/plugin_data/agy-butler/`):

- **`butler.sqlite`**: Single-writer SQLite database (`WAL`, `foreign_keys = ON`, `busy_timeout = 5000`) managed via native `bun:sqlite`:
  - `spaces` & `space_folders`: Space metadata, `main_conversation_id`, HMAC-verified repository folders, model preset, slot limit, and pause timestamp.
  - `tasks` & `task_events`: Optimistically versioned task tickets (`revision`, `stage`, `outcome`, `done_when_json`, `review_tier`, `verdict_json`, `verdict_head_sha`, `write_scopes_json`, `depends_on_json`, `request_id` idempotency key) plus append-only event timelines.
  - `runs`: Underlying execution attempts (`role: worker | explorer | verifier`, `conversation_id`, `worktree_path`, `branch_name`, `holds_slot`, `uses_human_slot`, `generation`, `last_activity_at_ms`, `stall_reason`).
  - `working_state_entries`: Short-term constraints, corrections, open questions, and context gaps with `supersedes_id` links, TTL auto-expiry, and a 7-day closed grace window.
  - `delivery_baselines`: Per-conversation state digest for computing minimal `<butler-state mode="delta">` payloads.
  - `routines`: `CRON_TZ` recurring schedules and one-shot triggers with `passed_in_pause_at_ms` tracking.
  - `effects`: Transactional outbox (`launch_worker`, `deliver_input`, `stop_worker`, `run_verifier`, `relay_to_butler`, `routine_fire`, `memory_consolidate`) with exponential backoff, lease ownership, and dead-letter health reporting.
  - `memory_fts` & `memory_candidates`: SQLite FTS5 (`unicode61`) index mirroring Space Markdown memory files for fast CJK/English retrieval, plus queued worker learning consolidation candidates.
  - `watchdog_lease`, `hook_turn_state`, `rotation_checkpoints`, `artifacts`, `health_entries`, `schema_meta`.
- **`space-trust.key`**: 32-byte local secret key (created atomically with `0600` permissions) backing domain-separated HMAC-SHA256 verification on Space folder bindings.
- **`spaces/<spaceId>/memory/`**: Flat Markdown memory directory (`MEMORY.md`, `learnings.md`, custom `*.md`, and `forgotten.md`) capped at 256 KiB per file and 200 files per Space.
- **`backups/`**: Online SQLite snapshots produced via `VACUUM INTO`.

---

## 4. Concurrency & Safety Invariants

- **Slot Admission & Anti-Starvation**: Each Space enforces `maxWorkers` normal execution slots (default `6`). When a worker calls `butler_worker_ask` (`waiting_answer` or `waiting_approval`), it immediately yields its normal slot so queued work continues. Human replies (`butler_task_answer` / `butler_task_send` with `humanPriority`) can consume a dedicated `+1` emergency slot so human-unblocked work never starves behind batch jobs.
- **Worktree Isolation & Conflict Prevention**: Every coding task gets a collision-proof slug and isolated `.butler-worktrees/<slug>` checkout on branch `butler/<slug>`. Overlapping `writeScopes` are flagged at dispatch time, actual touched-file overlaps trigger `PostToolUse` warnings, and landing always runs a dry-run merge preview before touching the target branch.
- **Verdict SHA Pinning**: Passing a Verdict Gate pins `verdict_head_sha`. Any subsequent commit or dirty file in the worktree invalidates closure until re-verified.
- **Non-Butler Fast Path**: On every hook invocation for an ordinary non-Butler conversation, `scripts/hook.ts` performs a lightweight read-only `bun:sqlite` lookup (~18 ms cold start) and exits immediately with `{}` without touching write locks.
