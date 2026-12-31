# Engineering delivery

Select delivery before [launch](../references/worker.md). Import [tickets](../references/tickets.md) into an epic before [implementation](../references/implementation.md), even yours. Tracking alone grants no publication.

| Requested result | New task mode and deliverable | Finish |
| --- | --- | --- |
| Launch only | `dispatch`, agreed finish line (default `local`) | Confirm launch and give paths. Worker completes independently. |
| Tested commit | `watch`, `local` | Verify exact head and checks. Retain branch. |
| Push or open PR only | `pushed` or `pr-open` | Verify remote head or open PR; no merge. |
| GitHub implementation under `--watch` | `watch`, `pr-ready` | Report readiness, wait for User merge. |
| Local squash | `watch` or `auto`, `local-squash` | User lands in watch, supervisor in auto. Never push. |
| Merge or release | `merged` or `released` (auto defaults to `released`) | Worker lands in dispatch; supervisor lands in auto or explicitly delegated watch. |

Default to a tested local commit absent mode or delivery instructions. Respect narrower requests and current holds. Recover recorded authority per task; consult original definitions for legacy tasks.

For `dispatch`, acknowledge progress without taking over. Tell the User on `question`, `failed`, `blocked` or `done`. Verify `done` against the finish line and [settle](../references/settle.md) when met; start no new work.

With a [review plan](../references/worker.md), the worker owns reviews and PR watches. Route questions and supervised `done` to [planned review](../references/review-before-delivery.md). Settle after merge notices; hold unmerged closures.

## Follow supervised events without a plan

| Event | Action |
| --- | --- |
| Local wake, blocker, repair or uncertainty | [Supervise](../references/supervise.md) |
| `ready-local` for `local`, `pushed` for push-only, or `done` | Verify and [settle](../references/settle.md) against the finish line. |
| `ready-local` for remote delivery or local squash | [Review before delivery](../references/review-before-delivery.md). Publish only the reviewed head or its verified last repairs. For local squash record `result=clear`, head, target and latest report ID. Skip PR steps; follow [Local land](../references/local-land.md). |
| `pr-opened`, changed PR head, retarget or PR wake | [Pull request](../references/pull-request.md). Refresh review and claims for changed evidence. |
| Reviewed, ready PR with delegated merge | [Merge](../references/merge.md) after a fresh gate. |
| `landed`, merged, closed, `merged_unsettled` or `landed_unsettled` | [Settle](../references/settle.md), including User landings. |

Keep acceptance and supervision here. Commit to worker branches only when assigned. Launch dependents after verified prerequisite success. Pause running dependents on prerequisite release failure.

## Report delivery

Use the [executive brief](../references/brief.md). Explain PR count changes and disclose retained resources. Use `orch epic status --summary` for requested totals and `--live` for status. Send the completion brief only after all agreed tasks settle successfully. Stay in mode.
