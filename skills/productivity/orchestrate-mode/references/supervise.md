# Supervise

**Entry:** A supervised task starts, a local wake arrives, or the User changes or pauses work.

Stay silent on unchanged wakes. Report new blockers immediately, including failed verification. Recheck named agents, PRs and releases live before reporting status. Use the [executive brief](brief.md) for material updates.

1. Report initial wave and prerequisites once. Follow `orch epic context` for inbox or manual watch. Watch only unplanned PRs. If stopped in background, resume in foreground. Inspect target and screen on wake. Use [Delivery](../scenarios/deliver.md) for engineering events and [Investigate](../scenarios/investigate.md#collect) for findings. Idle, done and hibernated do not prove success.
2. Read the assigned actor's report with its head SHA and evidence via `orch agent result` or the exact comment in `orch task show`. Match the wake's bead and report. Verify evidence at the destination. Route by event.
3. Acknowledge the handled report with `orch task ack <bead> --report <id>` or `orch agent send --ack` when steering. Re-arm the watcher.
4. Compare every supervised worker’s plan with the ticket and design: a `question` before approval, notes at your next wake and no later than its first report. Send it back if it deletes something neither names, adds something the outcome does not need, needs several PRs, or first runs the outcome in its last step. Answer routine questions from the task definition and record answers and context changes only in bead event comments. Resolve a blocked worker’s missing resource or decision yourself if within scope and authority; otherwise use the decision rule below.
5. Send decisions and original finding or thread IDs by file, never rewritten findings. Keep useful history: `agent send --clear` for idle agents with misleading history, `--handoff` for a new phase, `agent compact` for retained history.
6. Add new worker-facing rules to later task definitions and send them to all running workers. Wait out background work and compaction first. After a guarded context change, confirm the intended worker is active on the new instruction before re-arming.
7. Recover the assigned bead and latest instruction with `orch agent context`; do not re-pull to steer.
8. Inspect dialogs before retry. Revive resumable workers with remaining work. Before asking, try relevant authorized CLIs, credential sources or signed-in browser. Record the failure and attempts. File unsupported refusals or crashes as `orch-defect` and report the impact.
9. For isolated failure, preserve notes and stop the old worker before relaunching the same task on an eligible harness. Omit `--playbook` to reuse it. The new conversation starts fresh. Record why. Pause dispatch for shared outages or broken verification. Fix required verification or ask; only the user can accept weaker checks. Continue independent tasks; queue those with failed prerequisites.
10. For a hook blocking the worker's commit, verify the same failure on base and route an in-scope repair or ask. Leave hooks enabled.
11. On user pause, interrupt each working agent without destroying resume data, stop its processes and record a pause note. On resume steer what was interrupted. For a separately authorized history-rewriting push pinned to main use `git-master`'s pinned push script and any build gate, unless `land-pr-change` calls for stable atomic updates.

## Decisions

Apply [Decisions](../SKILL.md#decisions) in every mode. Resolve remaining in-scope choices with available tools. Record decisions beyond the definition with `orch task answer --by orchestrator`. Disclose tradeoffs and deferred follow-ups without asking to publish.

`orch task answer --by orchestrator` returns `decisions`, the running count for that task. At every sixth decision before its first review, stop answering, hold that task and compare its work with the ticket, which is unclear or too big:

- **Small fix**, such as clearer wording or a split that keeps the same outcome: make it and tell the User.
- **Big change**, meaning a different outcome or acceptance criterion, a conflict with the approved design, or a new service, data store, permission or public API: get a [plan review](../scenarios/plan-review.md) of the proposed change from another model family, then ask the User with its verdict.

Check pending questions for duplicates; acknowledge reports and preserve the original hold. Use recorded wording, one decision per question, recommendation first. Repeat only for changed decisions or requested status. Match the User’s direct reply to the exact open question. Record `orch task answer --by user` before acting. On stale refusal retain the hold and tell the User what changed.

## Recover attention items

Handle `report_waiting`, `blocked` and `open_question` through the report and decision rules above.


- Idle or gone without a report: inspect evidence and screen; recover the assigned worker if it can finish. No report is not success.
- Uncertain effect: reconcile exact bead, terminal and PR facts before retrying or relaunching.
- Invalid PR metadata: hold PR actions; reconcile recorded links with attributed reports and verified PR identity before re-arming.

**Stop:** Wake handled and appropriate watches re-armed, or the affected work is held. Keep progress and uncertainty in beads.
