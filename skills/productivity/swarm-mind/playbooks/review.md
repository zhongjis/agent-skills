# Review loop

**Entry:** A pinned code or plan review is needed. Read the matching playbook for method and caps.

1. Read `orch --skill`. Pin the commit. For uncommitted work, commit a snapshot in a separate checkout and keep it local. Draft a read-only brief: intent, authority, range, scope, exclusions and result shape. Put method names in `## Required skills`. Keep all review commands in the same caller terminal.
2. Start reviewers with `orch agent start reviewer`. For a standalone review supply the pinned target and any range base. For a task use `--task`, verify the checkout head against the report, and supply caller-selected scope and method. Keep the returned IDs. Follow the refusal's safe action; inspect uncertain launches before retrying.
3. Wait for capacity instead of skipping older slot waits.
4. Watch with the caller's active watcher or `orch epic watch --agent <name>`. Read `orch agent result <name> --json`; handle the exact report and acknowledge it on its review bead. A blocked report is incomplete; inspect the bead and agent and send needed clarification. Keep watching a pending review.
5. Use `orch agent round` for the next head within the cap. Keep the same eligible reviewer and scope; advance the reviewed head only after a done report. For a rewritten head, repin the full range; retain the round count. If a replacement model is needed, apply the selection rules again.
6. Recover names and beads with `orch agent ls --role reviewer --json` after compaction. Use the current round and evidence, not a summary. Close each reviewer with `orch agent close` only at phase end. Leave the owning epic's mode alone; do not close the epic by hand.

**Stop:** Every reviewer is closed or retained idle for a named later review phase.
