# Pull-only import and first dispatch

Planning sources remain authoritative. Import only agreed tickets and blockers, never a backlog, unrelated relation or remote planning parent. No tracker sync/push, Dolt push or ticket close-out comment.

## Import the agreed set

1. Resolve tracker and canonical URL; bare keys are ambiguous between Jira and Linear. Run `orch task import <tracker-url> --key <key>`. Keep the returned bead ID: one bead per ticket via external_ref, never a second local bead. Under --track create a missing ticket remotely first.
2. Read the full ticket and blocking links through tracker MCP or gh. Jira's pulled description is an index, not its full task definition. Import outside blockers with `orch task import <url> --key <key> --blocker`; they stay outside the session epic. Import agreed prerequisites normally, then add native `bd dep add <dependent> <prerequisite>` edges. Never import unrelated relation endpoints.
3. The session epic remains the agreed task's parent. Preserve planning-source references rather than treating remote parents as local dispatch tasks. Do not write task fields/metadata before the dispatch re-pull; local writes can hide remote changes.
4. Claimed beads are never pulled. A task in another live session is a conflict. Only after explicit user approval for a dead session use `orch task import <url> --key <key> --adopt <old-epic>`. Uncertain terminal state is not proof of death.

## Re-pull, then claim

`orch task ready` lists non-closed children whose blocks prerequisites are closed, regardless of pulled status. Wait for capacity; `orch worker start <task>` checks slots itself (exit 4), re-pulls tracker work once before first dispatch, checks prerequisites and claims atomically. Never re-pull for steering. Pass the drafted definition with `--task-file`: the command writes it after the claim and before the first prompt, and owns worktree/branch/base metadata and bootstrap. Then compare `orch task show <task>` (and the full Jira ticket through MCP) with the draft, and steer the worker on any change.

A failed or held pull, remote done/cancelled ticket, readiness failure or claim race stops dispatch. A second skipped pull holds the bead rather than hiding a possible remote change: report it, never forge timestamps or last_sync. Inspect exit 3 before retrying any effect. Prerequisite outputs become inputs; merging a dependent still requires every prerequisite settled succeeded, including release.

## Pull a published follow-up

Only when the user asks, publish the approved canonical follow-up via the tracker and set the existing bead's external_ref to its canonical URL. Run `orch task import <url> --key <key> --blocker` and verify the returned ID matches. Keep the bead deferred, label follow-up, original repo/session metadata and discovered-from links, with no remote assignee or dispatch. If publication succeeded but pulling failed, inspect and leave deferred, report the URL and retry by URL; never create another ticket.

## Lark and local specs

Read only the agreed document/spec and blockers. Look up its exact external_ref before creating anything; enforce one task per source and the same conflict/adoption boundary. Draft `# Title`, `## Description`, `## Acceptance`, `## Design` and optional `## Targets` in a file, then use `orch task add --file <task.md>` for local work; retain canonical source pointers and native dependencies. Immediately before dispatch reread the source, compare and update the existing definition; stop and ask on withdrawn work. Launch through `orch worker start <task>` rather than claiming by hand.
