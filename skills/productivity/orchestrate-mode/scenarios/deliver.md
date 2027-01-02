# Engineering delivery

Select delivery before [launch](../references/worker.md). Import [tickets](../references/tickets.md) into an epic before [implementation](../references/implementation.md), even yours. Tracking alone grants no publication.

Supervise every task. Recover permission and limits with `orch task show <task>`. Only on User request, run `orch task mode <task> <manual|watch|auto> --file <words>`. Quote the User even for same-mode limits. Earlier limits stand until lifted. For held old records use only the User’s original words, never your summary. Ask if missing or insufficient.

- **Manual:** Verify tests and commit. Tell the User and keep the task open. Review only on request. For an explicitly requested squash follow [Local land](../references/local-land.md).
- **Open a PR:** Switch to watch. Continue with the same worker. For a lead commit start a worker from the normal base, not the lead branch. Have it merge the lead branch. Review the whole branch before the first push.
- **Merge it:** Switch to auto. Require a fresh gate. Ask before an unmentioned release.
- **That’s all:** [Settle](../references/settle.md) unlanded. Link later work from the retained branch.

With a [review plan](../references/worker.md), the worker owns reviews and PR watches. Route questions and supervised `done` to [planned review](../references/review-before-delivery.md). Settle after merge notices; hold unmerged closures.

## Follow supervised events without a plan

| Event | Action |
| --- | --- |
| Local wake, blocker, repair or uncertainty | [Supervise](../references/supervise.md) |
| `pushed` or `pr-opened` at a stored limit | Verify that step and [settle](../references/settle.md) unlanded. |
| `ready-local` for remote delivery or local squash | [Review before delivery](../references/review-before-delivery.md). Publish only the reviewed head or its verified last repairs. For local squash review only on request. Always audit and record `result=clear`, head, target and latest report ID. Skip PR steps; follow [Local land](../references/local-land.md). |
| `pr-opened`, changed PR head, retarget or PR wake | [Pull request](../references/pull-request.md). Refresh review and claims for changed evidence. |
| Reviewed, ready PR with delegated merge | [Merge](../references/merge.md) after a fresh gate. |
| `landed`, merged, closed, `merged_unsettled` or `landed_unsettled` | [Settle](../references/settle.md), including User landings. |

Keep acceptance and supervision here. Commit to worker branches only when assigned. Launch dependents after verified prerequisite success. Pause running dependents on prerequisite release failure.

## Report delivery

Use the [executive brief](../references/brief.md). Explain PR count changes and disclose retained resources. Use `orch epic status --summary` for requested totals and `--live` for status. Send the completion brief only after every agreed task is done, canceled, replaced or handed off. Stay in mode.
