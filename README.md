# Butler (`agy-butler`)

English | [中文](./README_ZH.md)

A persistent project coordinator and super-agent orchestration plugin for **Google Antigravity**, built with **Bun 1.5+**, **TypeScript 7.1**, and native `bun:sqlite` with zero runtime npm dependencies.

Butler consolidates scattered multi-window agent sessions into long-lived **Spaces**—each backed by a coordinator Main Chat, parallel isolated Git worktree workers, code-enforced lifecycle guardrails, a two-step Verdict Gate, two-tier project memory, pause-aware scheduled routines, and a native split-pane Command Center.

## Key Capabilities

- **Persistent Project Spaces**: Bind one or more local repository folders (protected with HMAC-SHA256 trust signatures) to a dedicated Main Chat coordinator, standing instructions, concurrency slot limits, model preset, and pause state.
- **Conflict-Free Parallel Execution**: Dispatch background worker threads into isolated `.butler-worktrees/<slug>` branches with upfront `writeScopes` overlap warnings, task dependencies (`dependsOn`), waiting-slot yield, and a reserved `+1` human-priority slot so human answers wake immediately without starvation.
- **Code-Enforced Lifecycle Guardrails**: Six Antigravity lifecycle hooks (`SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, `PostInvocation`, `Stop`) enforce coordinator `RoundBudget`, `FirstLookupDispatchCheck`, anti-sleep/poll rules, worktree write containment, high-impact approval gates, a 6-signal `RunawayGuard`, and delta-only `<butler-state>` injection to preserve prompt KV caches.
- **Deterministic Acceptance & Two-Step Verdict Gate**: Run machine-verifiable `done_when` checks (`file_exists`, `contains`, `not_contains`, `heading`, `command_exit_0`) at completion, enforce clean commits on worktree branches, trigger an independent read-only verifier (`butler-verifier`) for high-risk or gated tasks, and require explicit verdict acknowledgement before closing or landing.
- **Safe Git Delivery**: Inspect real worktree diffs, run non-destructive merge conflict previews, and land via squash or merge commit with automatic worktree and branch cleanup.
- **Two-Tier Memory & Working-State Ledger**: Track short-lived corrections, constraints, and open questions in a TTL/supersede-aware SQLite ledger automatically inherited by workers; store durable facts in flat Markdown files (`MEMORY.md`, `*.md`) indexed with SQLite FTS5, plus `forgotten.md` active scrubbing and anti-resurrection.
- **Native Dual-View Command Center + Watchdog**: A single `sidecar_sdk` Bun daemon runs the transactional SQLite `effects` outbox scheduler, DB lease takeover, 10-minute stall detector, pause-aware `CRON_TZ` routines, and coalesced off-turn Main Chat wakeups—alongside both a full-page sidebar view (`/full`) and a compact auxiliary-pane view (`/`) with split-pane direct jump into any worker conversation.

## Included Components

| Component | Path | Purpose |
| --- | --- | --- |
| **Native Sidecar UI + Watchdog** | `sidecars/butler/` | Full-page (`/full`) & aux-pane (`/`) Command Center, HTTP JSON API, and background Watchdog daemon |
| **MCP Server (`agy-butler_core`)** | `mcp/server.ts` | 26 stdio JSON-RPC 2.0 tools for Spaces, Tasks, Git diff/landing, Verdict Gate, Ledger, Memory, Routines, and backups |
| **Lifecycle Hooks** | `hooks.json`, `scripts/hook.ts` | Fast fail-closed guardrails (~18 ms cold start on Bun), delta state injection, and collapsible chat status footers |
| **Custom Agents** | `agents/` | `butler` (Main Chat coordinator), `butler-worker` (isolated executor), `butler-explorer` (read-only recon), `butler-verifier` (independent read-only reviewer) |
| **Skills** | `skills/` | `/butler` (Space setup, status, dispatch, landing, rotation) and `/send-to-butler` (structured handoff with explicit confirmation) |

See [docs/architecture.md](./docs/architecture.md) for the full architecture and storage model.

## Requirements

- macOS or Linux (POSIX shell & Git worktrees)
- [Bun](https://bun.sh) `>= 1.5.0` (native TypeScript execution, `bun:sqlite`, `bun build`, and `bun test`; zero Node.js dependency)
- **Google Antigravity** (`>= hub-2.43`) with the `agy` CLI available on `PATH`

## Installation

```bash
git clone https://github.com/reedchan7/agy-butler.git
cd agy-butler
make setup
make install
```

`make install` bundles the browser UI, copies a clean runtime-only payload into `~/.gemini/config/plugins/agy-butler`, and verifies it with `agy plugin validate --strict`.

To uninstall while preserving your persistent SQLite database and Space memories under `~/.gemini/antigravity/plugin_data/agy-butler`:

```bash
make uninstall
```

## Quick Start

1. Open **Butler** from the Antigravity left sidebar (`/full`) or click the auxiliary pane pill `[Butler](sidecar://agy-butler/butler/)` in chat.
2. Create a Space bound to your repository folder(s) from the Command Center, or run `/butler` in any workspace.
3. Dispatch parallel tasks into isolated Git worktrees, answer prompts or inspect diffs directly in the Command Center, preview merges, and land clean commits back to your target branch.
4. Use `/send-to-butler` from any ad-hoc conversation to distill and hand off scoped work into a persistent Space after explicit confirmation.

## Development

```bash
make help           # Show all grouped targets
make typecheck      # Strict TypeScript 7.1 check (tsc --noEmit)
make test           # Build browser UI and run all 23 unit/integration tests
make validate       # Strictly validate the installed global plugin
make standalone-ui  # Launch standalone preview UI on http://127.0.0.1:4789/full
```

## License

[MIT](./LICENSE)
