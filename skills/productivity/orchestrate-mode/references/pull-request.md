# Pull request review and readiness

**Entry:** With a plan, audit readiness after `done`; skip watches and worker repairs. Otherwise follow PR wakes. For `pr-open`, verify head and target and [settle](settle.md). For recorded `--no-ci`, skip `--until ready`: use snapshots, the full-suite receipt and `orch task gate` in step 4. Otherwise use `babysit-pr` watch steps, not its repair reference. Replace stale watchers; keep one per PR beside the local watcher.

Use each canonical URL instead of `--task "$task"` for multiple PRs. Set `until=merged timeout=24h` for User merge, or `next-event` for repeated ready wakes. On timeout (exit 6), read a snapshot and re-arm.

```bash pr-watch
orch gh watch pr --task "$task" --until "${until:-ready}" --timeout "${timeout:-30m}" --json
```

```bash pr-snapshot
orch gh status pr --task "$task" --json
```

1. Inspect phase and exact head; a watch wake alone proves neither readiness nor authority. On post-merge or closed without merge, route to [Settle](settle.md). For an open PR, verify the destination and any new claims against the [audit](review-before-delivery.md#claims-audit). Request a fresh Codex review after repairs and give all bots the observation window.
2. A skipped review is missing, not approved.
3. If no bot reviewed, request fallback in retained reviewers. In auto also do so on partial bot timeout. Review the delta from each scope's last reviewed head, including cross-module when split. Accept fallback only after every required reviewer reports clear at this head. Never use it to replace required repository approval.
4. Verify passing or skipped checks, including optional ones. Log `task log --event ready` with `--field` values `pr=<url>`, `target=<branch>` and `head=<full SHA>`; add `fallback=local` for qualifying bot fallback. For recorded `--no-ci`, without actual or required CI checks, record `--field full=pass` after the full suite passes at that head, then require `orch task gate <task> --pr <url>` to pass. Bot review and approvals still apply.
5. Apply Decisions to findings and replies. Relay CI, conflicts, behind state and threads with references. Mark known limits “list”. Have the authorized worker reply in each handled thread, then resolve it. Use `orch agent send --handoff` when the PR repair phase no longer needs implementation history. Route repairs to the definition's recorded repair owner (`land-pr-change`). Keep acceptance and verification yourself, not implementation.
6. Only blockers demand another published head and round. Cap at two bot rounds including the first; fallback counts within that round, never against the [review scenario’s](../scenarios/review.md) incremental cap. At a cap use [Review before delivery](review-before-delivery.md)'s cap decision.

**Stop:** Keep reviewers for fallback until convergence or a User hold, then close them via [Reviewer](reviewer.md). Re-arm as needed. For `pr-ready` without merge authority, report readiness and wait for the User's merge. Route delegated merges to [Merge](merge.md).
