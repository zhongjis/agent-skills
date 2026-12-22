---
name: orchestrate-mode
description: Coordinate independent work across harnesses and optionally supervise delivery.
disable-model-invocation: true
---

# Orchestrate mode

`/orchestrate-mode [--handoff] [--watch | --auto] [--max <N>] [--track] [tasks…]` or `/orchestrate-mode --off`.

Activate for this conversation until turned off. Without agreed work or handoff, confirm activation and wait. Retain requested defaults for later delegation. Defer infrastructure until delegation. Preserve agreed outcomes and blocking order.

## Choose who owns the work

Handle small direct work here. Use native subagents for quick tracing, lookups and result checks. Delegate substantial outcomes such as tickets, evaluations and independent investigations to workers. Keep cross-harness delegation here. Own decisions and verify results.

For independent judgment, read `swarm-mind/SKILL.md` directly at the absolute path printed by `orch --skill`. Use reviewers for code or plans and councils for open questions. These do not require a delivery epic.

## Delegate

Invocation grants definitions, worktrees and launch. `--track` grants missing tickets, not a mode; alone it starts `dispatch`. Publication, deployment and shared rewrites need separate authority. Commit to worker branches only when assigned. Preserve window layout.

Handle `--off` first. Exit mode and run `orch epic stop` for an active epic. Resume open reviews through `swarm-mind`. Claude `/clear` and Pi `/new` also end mode. Running workers keep their task modes. For handoff, skip startup.

For worker dispatch, load the built-in command manual once with `orch --skill`, then run `orch doctor` before startup or dispatch. Run `orch epic start` for the first worker wave with a short slug, requested settings, agreed parent `--source` or received handoff `--from`. Keep epic and terminal. Stop dispatch if Beads or tools are unavailable. Ask before downgrading supervision. Follow refusal guidance.

| Recorded task mode | Stop line |
| --- | --- |
| `dispatch` (default) | Brief after launch; no supervision or publication. |
| `watch` | Supervise delivery. The user merges or squashes. |
| `auto` | Land within verified gates. Recalled holds apply only if restated in this conversation. |

Keep later tasks in the epic. Change its default only when asked; carry retained settings. Use recorded task modes, not the latest epic default.

## Route by event

Consult the relevant references for each task. When recovering an active epic, read `orch epic context`, reload `orch --skill`, and run `orch epic status --live` before acting.

| Event | Read |
| --- | --- |
| User transfers work | [Handoff](references/handoff.md) |
| Ticket needs creation, import or refresh | [Tickets](references/tickets.md) |
| Agreed tasks ready to define or launch | [Dispatch](references/dispatch.md) |
| Local wake, blocked report, re-instruction or pause | [Supervise](references/supervise.md) |
| Attention: `report_waiting`, `open_question`, `blocked`, `agent_idle_no_report`, `agent_gone_no_report`, `uncertain_effect`, `invalid_pr_metadata` | [Supervise](references/supervise.md) |
| `ready-local`, Design `PR` or local squash | [Publish](references/publish.md); after local review, [Local land](references/local-land.md) |
| `pushed`, `pr-opened`, or PR watch wake | [Pull request](references/pull-request.md) |
| Reviewed and green `auto` PR | [Merge](references/merge.md) |
| `ready-local` with deliverable `None`, `done`, `landed`, PR merge/closure, `merged_unsettled`, or `landed_unsettled` | [Settle](references/settle.md) |

## Decisions and briefs

Handle worker tripwires. Ask before irreversible steps or when no option preserves agreed outcome and authority. Hold delivery on any finding that needs user input, in every mode. Use `orch task ask` and record the matching `orch task answer`. On a stale answer, retain the hold and tell the user the question changed. Put held questions first in Needs you while independent work continues. When none can move, batch questions in one call; use recorded wording, one decision each, recommended option first. Decide and record in-scope choices beyond the task definition; list them under Risks in the next and final briefs. Unwrapped panel answers apply only to matching questions.

Use the user's language and glossary. Brief at yields; when nothing changed say only `Waiting for <what>.` Keep section order; omit empty sections.

1. **Needs you:** blocking decisions and user-only actions; otherwise «Nothing needs you» and what the next brief waits for. Omit that line at finish.
2. **Outcome:** one line per task: user-visible change, linked PR if any, and whether live.
3. **Risks:** one line per trade-off, known limit, decision (including worker switches and kept policy), follow-up or retained worktree. State consequence and response. For any PR-count change give the reason and `PRs: agreed ~10, now 14` using actual counts.
4. **Checked:** one line naming checks behind the outcome.

Use task slugs with linked ticket keys. Keep identifiers and logs in `orch epic status` except pinned user commands. Record routine progress, answers, retries and context changes only in bead events.

| Yield | Brief detail |
| --- | --- |
| Dispatch wave, before waiting | Started and queued tasks with prerequisites. Without supervision this is final; include worktree paths. |
| Handoff | Peer tab, transferred tasks and where the peer reports. Final for those tasks. |
| Shared blocker | Affected tasks and one action under Needs you, as `! <command>` when available. |
| Supervised settlement | Outcome, Risks and dependents launched. |
| All tasks settled | Print `ALL WORK FINISHED`, the `orch epic status --summary` line, then the final brief. Stop the turn, still in orchestrator mode. |
| User asks status | Recheck each named agent, PR and release live in the same turn. State no unverified agent or deployment status. Append `orch epic status --live` to the brief. |
