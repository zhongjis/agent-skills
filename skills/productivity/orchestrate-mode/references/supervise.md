# Supervise

**Entry:** A supervised task starts, a local wake arrives, or the user changes or pauses work.

1. Report the initial multi-task wave and queued prerequisites once before waiting. Keep one `orch epic watch` beside independent PR watches. If stopped in background, resume in foreground. Inspect the target and screen on wake. Use [Delivery](../scenarios/deliver.md) for engineering events and [Investigate](../scenarios/investigate.md#collect) for findings. Quiet wakes are check-ins; idle, done and hibernated do not prove success.
2. Read the assigned actor's report with its head SHA and evidence via `orch agent result` or the exact comment in `orch task show`. Match the wake's bead and report. Verify evidence at the destination. Route by event.
3. Acknowledge the handled report with `orch task ack <bead> --report <id>` or `orch agent send --ack` when steering. Re-arm the watcher.
4. Answer routine questions from the task definition and record answers and context changes only in bead event comments. Resolve a blocked worker’s missing resource or decision yourself if within scope and authority; otherwise use the decision rule below.
5. Send steering deltas by file with decisions, review or thread references and blocking dispositions. Keep useful history: `agent send --clear` for idle agents with misleading history, `--handoff` for a new phase, `agent compact` for retained history.
6. Add new worker-facing rules to later task definitions and send them to all running workers. Wait out background work and compaction first. After a guarded context change, confirm the intended worker is active on the new instruction before re-arming.
7. Recover the assigned bead and latest instruction with `orch agent context`; do not re-pull to steer.
8. Inspect dialogs before retry. Revive resumable workers with remaining work. Before asking, try relevant authorized CLIs, credential sources or signed-in browser. Record the failure and attempts. File unsupported refusals or crashes as `orch-defect` and report the impact.
9. For isolated failure, preserve notes and stop the old worker before relaunching the same task on an eligible harness. Omit `--playbook` to reuse it. The new conversation starts fresh. Record why. Pause dispatch for shared outages or broken verification. Fix required verification or ask; only the user can accept weaker checks. Continue independent tasks; queue those with failed prerequisites.
10. For a hook blocking the worker's commit, verify the same failure on base and route an in-scope repair or ask. Leave hooks enabled.
11. On user pause, interrupt each working agent without destroying resume data, stop its processes and record a pause note. On resume steer what was interrupted. For a separately authorized history-rewriting push pinned to main use `git-master`'s pinned push script and any build gate, unless `land-pr-change` calls for stable atomic updates.

## Decisions

Resolve routine choices yourself. Use authorized operator tools within scope before asking for help. Record decisions beyond the task definition with `orch task answer --by orchestrator` and disclose tradeoffs. List each deferred finding by subject without asking to publish it. Ask before irreversible steps or when no option preserves the agreed outcome and authority. Hold affected delivery in every mode. Record each question with `orch task ask`. Verify a duplicate against the pending question, acknowledge the report and keep the original hold. Continue independent tasks.

When none can move, batch new questions with recorded wording, one decision each and the recommended option first. Match unwrapped panel answers to exact questions and record `orch task answer`. On a stale answer, retain the hold and tell the user what changed.

## Recover attention items

Handle `report_waiting`, `blocked` and `open_question` through the report and decision rules above.


- Idle or gone without a report: inspect evidence and screen; recover the assigned worker if it can finish. No report is not success.
- Uncertain effect: reconcile exact bead, terminal and PR facts before retrying or relaunching.
- Invalid PR metadata: hold PR actions; reconcile recorded links with attributed reports and verified PR identity before re-arming.

**Stop:** Wake handled and appropriate watches re-armed, or the affected work is held. Keep progress and uncertainty in beads.
