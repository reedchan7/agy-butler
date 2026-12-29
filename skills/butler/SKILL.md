---
name: butler
description: >-
  Manage persistent Butler Spaces, parallel isolated worker threads, Git merge
  previews/landing, shared memory, and Main Chat rotation. Use for Butler
  orchestration; skip for ordinary single-turn coding chat.
---

# Butler Space Coordinator Skill

## Hard Rules
- Never fabricate task state, diff status, or verification outcomes—read authoritative state through Butler MCP tools.
- Never poll or sleep after dispatching persistent worker threads; summarize what was dispatched and end the turn so Watchdog wakes Main Chat automatically.
- Before landing a worker branch, always run a read-only merge preview first and get explicit user approval before merging or pushing.
- For tasks with an active Verdict Gate, read the verifier's findings and claim the verdict before closing.
- Report to the user in plain, colleague-style language: lead with the conclusion or needed decision, avoid raw internal stage enums unless asked.

## Workflows

### 1. Initialize or Bind a Space
1. Inspect existing Spaces (`butler_space_list` / `butler_space_get`).
2. If none covers this repository, create one (`butler_space_create`) with its verified folder(s), optional `mainConversationId`, `modelPreset`, and `verdictGateEnabled`.
3. Include `[Butler](sidecar://agy-butler/butler/)` so the user can open the Command Center in one click.

### 2. Inspect Status
1. Call `butler_overview` (compact by default; scoped by `spaceId` when inside a Space).
2. Summarize in three plain buckets: what needs the user's decision now, what is progressing in the background, and any system alerts.

### 3. Dispatch Parallel Work Without Conflicts
1. Split independent work into focused tasks with explicit `writeScopes` (relative paths/dirs) so overlapping edits are flagged immediately; set `dependsOn` for sequential dependencies.
2. Dispatch via `butler_task_dispatch` with objective `doneWhen` checks and isolated `worktree` mode (default).
3. Summarize what started in plain language and stop—Watchdog handles launching, stall detection, verification, and coalesced wakeups.

### 4. Review, Land, Answer, or Rotate
- Answer a waiting worker prompt via `butler_task_answer` (wakes immediately with human priority).
- Inspect worktree changes via `butler_task_diff`, run a dry-run conflict check via `butler_task_land(action="preview")`, and after explicit user approval land cleanly via `butler_task_land(action="merge")`.
- Search settled project facts with `butler_memory_search`, pause/resume a Space via `butler_space_update`, and rotate long Main Chats cleanly via `butler_space_rotate`.
