---
name: send-to-butler
description: >-
  Hand off work from the current chat into a persistent Butler Space as a
  scoped background worker task. Use when the user asks to hand off work to
  Butler; never auto-dispatch without explicit confirmation.
---

# Send to Butler Handoff Skill

## Hard Rules
- **Explicit confirmation before dispatch**: Present the distilled target Space, task title, goal, write scopes, and `doneWhen` checks to the user and stop until they explicitly confirm.
- **Not confirmation**: impatience, unrelated follow-up questions, partial edits to the draft, or generic button text. Re-confirm after updating any draft.
- **Distill, never dump**: Carry forward only verified facts, exact file/module scopes, constraints, and open blockers—not raw conversation logs.

## Procedure
1. **Locate target Space**: List active Spaces (`butler_space_list`); if none owns the current repository, offer to create one first.
2. **Draft a concise handoff**:
   - **Target Space**: name and folder
   - **Task Title & Goal**: one-sentence outcome
   - **Write Scopes & Constraints**: files/modules in scope or off-limits, plus any upstream `dependsOn` tasks
   - **Verified Context**: current branch state and key facts already confirmed
   - **Acceptance Checks (`doneWhen`) & Verdict Gate**: concrete verifiable checks and whether independent verification is required
3. **Wait for explicit approval**: Present the draft cleanly and stop.
4. **Dispatch after approval**: Dispatch the task (and record any standing constraints in the Working-State Ledger), then share the branch/worktree summary and `[Butler](sidecar://agy-butler/butler/)`.
