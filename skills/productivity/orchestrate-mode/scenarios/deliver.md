# Engineering delivery

For an existing PR, go straight to its event below. Verify readiness and leave watch merges to the user. For new work use the requested endpoint and recorded task authority. Choose the endpoint below before [defining and launching workers](../references/worker.md). Apply [Implementation](../references/implementation.md) when defining code changes. Use [Tickets](../references/tickets.md) for tracker intake. Tracking alone grants no publication.

| Requested result | New task mode and deliverable | Finish |
| --- | --- | --- |
| Launch only | dispatch, None | Confirm launch and give paths. |
| Tested commit | watch, None | Verify the exact head and checks. Retain the branch. |
| Authorized PR | watch, PR | Report readiness. The user merges. |
| Agreed local squash | watch, Squash into local <target> after review; no push | Give pinned commands. The user squashes. |
| Authorized automatic landing | auto, PR or agreed local squash | Land only after the applicable gates clear. |

Respect explicit `--watch` or `--auto` within the agreed scope. A narrower deliverable always limits authority. Never infer publication from a request for local work. Apply current conversation holds. Recalled holds apply only if restated. After recovery, check each task's mode, destination and head independently of the epic default.

## Follow the event for this task

| Event | Action |
| --- | --- |
| Local wake, blocker, pause, repair or uncertain effect | [Supervise](../references/supervise.md) |
| `ready-local` for None or `done` | Verify the report and [settle](../references/settle.md) without publishing. |
| `ready-local` for PR or local squash | [Review before delivery](../references/review-before-delivery.md). Release only the reviewed PR head. For local squash record `result=clear`, head, target and latest report ID. Skip PR draft, release, push and bot fallback. Follow [Local land](../references/local-land.md). |
| `pushed`, `pr-opened`, changed head, retarget or PR wake | [Pull request](../references/pull-request.md). Refresh review and claims for changed evidence. |
| Reviewed, ready auto PR | [Merge](../references/merge.md) after a fresh gate. |
| `landed`, merged, closed, `merged_unsettled` or `landed_unsettled` | [Settle](../references/settle.md), including user landings. |

Keep acceptance and supervision here. Commit to worker branches only when assigned. Launch dependents after verified prerequisite success. Pause running dependents on prerequisite release failure.

## Report delivery

For multiple tickets, identify tasks by slug and linked ticket key. Give the outcome, PR link, verified release state, checks and material decisions or retained resources. Explain changed PR counts with agreed and current numbers. Keep logs in Beads. For requested totals use `orch epic status --summary`. For requested live status append `orch epic status --live`. When all work settles, give the verified result and stay in mode.
