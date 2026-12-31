# Operate reviewers

## Write the brief

Pin the version. Give each reviewer a self-contained read-only brief with intent, agreed spec, decisions, current behavior, exclusions, scope, method and verdict format. Include efficiency and scope creep for code. Require locations and command output for runtime claims. No findings is valid. Freeze the target through collection. Share neither your conclusions nor peers' answers during a round.

## Run

Use the same caller terminal throughout. For uncommitted work, commit only the scoped snapshot in a separate checkout and keep it local.

1. Read `orch --skill`, [select reviewers](selection.md) and honor requested counts. Start them with `orch agent start reviewer`. For a standalone review supply the pinned target and any range base. For a task use `--task`, verify the checkout head against the report, and supply caller-selected scope and method. Keep the returned IDs. Follow the refusal's safe action; inspect uncertain launches before retrying.
2. Wait for capacity instead of skipping older slot waits.
3. Watch with the caller's active watcher or `orch epic watch --agent <name>`. Read `orch agent result <name> --json`; handle the exact report and acknowledge it on its review bead. A blocked report is incomplete; inspect the bead and agent and send needed clarification. Keep watching a pending review.
4. Use `orch agent round` for the next head within the cap. Keep the same eligible reviewer and scope; advance the reviewed head only after a done report. For a rewritten head add `--repin`, which pins only the changed patches; retain the round count. If a replacement model is needed, apply [selection](selection.md) again.
5. Recover names, beads and live state with `orch agent ls --role reviewer --json` after compaction. Use the current round and evidence, not a summary. Close each reviewer with `orch agent close` only at phase end. Leave the owning epic's mode alone; do not close the epic by hand.

For an open review with mode off, read `orch epic context`, `orch task show <review> --json` and the reviewer result. Recover the brief, pinned range, round, prior findings and latest instructions. Leave mode off. Hold if the decision criteria are missing.

For clarification after close, use `orch agent send <name> --file <question>` with the saved session. Wait with `orch epic watch --agent <name>`, then read the answer via `orch agent screen`. Close it with `orch agent close` once answered. A clarification never changes the verdict.

## Judge and report

Apply [Decisions](../SKILL.md#decisions). Check each cited location and rerun focused commands before accepting findings. Use CI evidence for broad checks it covers. Pool common causes and note which reviewers found them or had findings dropped. Agreement is not proof. Work no requirement needs is scope creep; necessary work outside scope requires approval, not an automatic blocker. If findings disagree on intended behavior, clarify the authority, never average them. The caller decides repairs.

Continue with remaining reviewers and report dropouts. Late answers are feedback only. Stop once no blocker remains. Later rounds stay incremental, also after a rebase. With every verdict, name reviewers and models, rounds completed, blockers, dropped findings with reasons and open questions. State when none remain. Close reviewers unless the calling workflow needs them for a named later phase.
