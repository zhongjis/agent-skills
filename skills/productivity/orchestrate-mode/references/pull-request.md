# Pull request review and readiness

**Entry:** A supervised PR opens, changes head, retargets or wakes. Use `babysit-pr`'s watch steps for timing and check triage, not its repair reference. Keep one watcher per active PR beside the local watcher; stop an old one before replacing it and re-arm after handling changes or recovering.

For one active PR set `task` to its bead. For several, replace `--task "$task"` with each canonical URL. Set `until=merged timeout=24h` to wait on user merge, or `next-event` when a ready wake repeats without new evidence. Exit 6 is a timeout: take a snapshot, handle what it shows, then re-arm.

```bash pr-watch
orch gh watch pr --task "$task" --until "${until:-ready}" --timeout "${timeout:-30m}" --json
```

```bash pr-snapshot
orch gh status pr --task "$task" --json
```

1. Inspect phase and exact head; a watch wake alone proves neither readiness nor authority. On post-merge or closed without merge, route to [Settle](settle.md). For an open PR, verify the destination and any new claims against the [audit](review-before-delivery.md#claims-audit). Request a fresh Codex review after repairs and give all bots the observation window.
2. A skipped review is missing, not approved.
3. If no bot reviewed, request fallback in retained reviewers. In auto also do so on partial bot timeout. Review the delta from each scope's last reviewed head, including cross-module when split. Accept fallback only after every required reviewer reports clear at this head. Never use it to replace required repository approval.
4. Verify all checks pass or skip, including optional ones. If ready, log `event=ready` on the task with `pr=<url>`, `target=<branch>` and `head=<sha>`. For a qualifying local fallback record the same scope plus `fallback=local`. Unusable snapshots and failed/pending checks hold readiness. Do not loop on unchanged results.
5. Relay CI, conflicts, behind state and thread findings with references. In both watch and auto, instruct the worker to reply in every handled thread, then resolve it. Use `orch agent send --handoff` when the PR repair phase no longer needs implementation history. Route repairs to the definition's recorded repair owner (`land-pr-change`). Keep acceptance and verification yourself, not implementation.
6. Only blockers demand another published head and round. Cap at two bot rounds including the first; fallback counts within that round, never against the [review scenario’s](../scenarios/review.md) incremental cap. At a cap use [Review before delivery](review-before-delivery.md)'s cap decision.

**Stop:** Keep reviewers for fallback until convergence or a user hold, then close them via [Reviewer](reviewer.md). Re-arm as needed. Report verified readiness in watch and wait for user merge. For auto route verified work to [Merge](merge.md).
