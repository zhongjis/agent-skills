# Epics, task modes and merge authority

**Legacy terminal contract** (see [conversation ownership](orch-conversation-epics.md) for verified callers) — Supersedes epic lookup, mode, lifetime and output in [Name `orch` commands by entity](orch-epic-and-entity-naming.md). Other command names and role boundaries are unchanged.

## Problem Statement

Shell exports can go stale or differ between calls from the same terminal. An epic-wide mode change can also change the apparent merge authority for work already underway. Standalone reviews need the same session tracking and recovery as delivery, but should not require a separate epic kind or start command.

## Solution

Use one open session epic per terminal. Orchestrator mode is on or off; it governs supervision and epic lifetime. Separately, the epic sets a default task mode (`dispatch`, `watch`, or `auto`). Task intake records the effective mode and delivery once, so later changes to the default leave existing work and its merge authority alone.

## User Stories

- I can start work, open another shell in the same terminal, and run commands against the same epic without copying exports.
- I can change the default for future dispatches or give one task a different mode without changing a running task's authority.
- I can set one working-agent limit shared by workers, reviewers, and councils.
- I can ask for a standalone review and recover it after compaction without starting delivery mode or cleaning up an empty session manually.
- I can end orchestrator mode explicitly or by starting a fresh conversation, without killing workers or changing their task modes.

## Implementation Decisions

- **Epic lookup:** Resolve `HC_TERMINAL_ID` to the open epic whose `session` matches the caller terminal. There is at most one. The former shell settings for epic selection, max and source are ignored. `epic status` and `task ls` keep their read-only `--epic` or positional epic selection. Start prints only `epic=<id>` (JSON has no `env` key); stop emits no shell commands. `epic start --source <ref>` sets the `source` metadata at creation, not when reusing an epic.
- **Default and override:** `epic start --mode dispatch|watch|auto` sets the default (`dispatch` if omitted). `task add` and `task import` accept the same modes as optional task overrides. The skill normally starts a watch epic unless the user selects another default. Without a GitHub origin it uses a dispatch epic and explicit task modes for local work. Apply task overrides for different requested endpoints, including dispatch for explicit launch only. Later work otherwise inherits the epic default. At add or import, record the override or current default and `--delivery none|pr|local-squash`. Dispatch requires `none`. Supervised tasks default to `pr`. Use watch with `none` for local results. Read `mode` and `metadata.delivery` from `task show --json`. Legacy tasks can lack these fields. The orchestrator's merge check reads this field and requires `auto` in addition to the existing merge gates.
- **Epic settings:** `--max` and `--track` belong to the epic; `--max` requires epic default `watch` or `auto`. Workers, reviewers and councils read the cap from the latest epic mode record. Councils read local active-session state (`readActiveSession`) without requiring Beads.
- **Mode and lifetime:** The latest epic mode record turns orchestrator mode on unless it is `--off`. The skill activates in conversation and defers `epic start` until worker delegation. `epic stop` turns it off; on a review-only epic it is a no-op with exit 0. Review close/round teardown and task reap/settle close an epic with mode off when its last child closes. User-visible closure JSON reports `epic_closed`.
- **Review start and context:** `agent start reviewer` joins the open epic without changing its mode, or creates one titled from the review with mode off and associates the review bead with it. `epic context` prints the orchestrator note when mode is on, open review identities and commands to read briefs and findings when mode is off and reviews are open, and nothing otherwise. Both contexts use `orch-context=orch:orchestrator` and the `[o]` pane mark.
- **New conversation:** On Claude `SessionStart` with source `clear` or Pi `session_start` with reason `new`, Herdr app runs `orch epic stop` when the terminal is labelled `orch-context=orch:orchestrator`. It discards output and treats stop as best effort. It leaves worker terminals labelled `orch:worker` alone.

## Testing Decisions

- Exercise terminal lookup and explicit read-only selection. Check start and stop output and creation-only source metadata.
- Cover defaults, add/import overrides, pinned delivery before start, and worker start before and after a default change. Verify merge authority comes from the task, not the current default.
- Cover the shared cap for all three roles, including council start with no Beads service.
- Exercise standalone review creation and reuse, no-op stop in review-only mode, context selection, and last-child closure via the review and task paths. Check the context label and pane mark.
- Cover Claude clear and Pi new on orchestrator and worker terminals. Run orch's typecheck, unit and real tests and the repo flake checks and build at cutover.

## Out of Scope

- Changes to `task handoff --mode`, the mode names `dispatch`, `watch`, `auto`, and `plain`, or existing review and merge gates.
- Aliases or migration shims for retired settings or epic kinds. An already-open epic from before the cutover can be closed by hand. Internal review-bead keys need not change.
