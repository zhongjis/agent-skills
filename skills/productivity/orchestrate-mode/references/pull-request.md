# Pull request review and readiness

**Entry:** With a plan, audit readiness after `done`; skip watches and worker repairs. Otherwise follow PR wakes. For an open-PR limit, verify head and target and [settle](settle.md). For recorded `--no-ci`, skip `--until ready`: use snapshots, the full-suite receipt and `orch task gate` in step 4. Otherwise use `babysit-pr` watch steps, not its repair reference. Replace stale watchers; keep one per PR beside the local watcher.

Use each canonical URL instead of `--task "$task"` for multiple PRs. Set `until=merged timeout=24h` for User merge, or `next-event` for repeated ready wakes. On timeout (exit 6), read a snapshot and re-arm.

```bash pr-watch
orch gh watch pr --task "$task" --until "${until:-ready}" --timeout "${timeout:-30m}" --json
```

```bash pr-snapshot
orch gh status pr --task "$task" --json
```

1. Inspect phase and exact head; a watch wake alone proves neither readiness nor authority. On post-merge or closed without merge, route to [Settle](settle.md). For an open PR, verify the destination and any new claims against the [audit](review-before-delivery.md#claims-audit). Give all bots the observation window. Request fresh bot review after repairs, within step 6's cap.
2. Ignore skipped bots and bots that reported a usage or rate limit on this commit. On `bot_timeout` (exit 3), proceed to the gate without a replacement review or User question.
3. Apply the [review policy](review-policy.md) to local reviews. Opening a PR grants no extra round.
4. Verify passing or skipped checks, including optional ones. Log `task log --event ready` with `--field` values `pr=<url>`, `target=<branch>` and `head=<full SHA>`. For recorded `--no-ci`, without actual or required CI checks, record `--field full=pass` after the full suite passes at that head, then require `orch task gate <task> --pr <url>` to pass. For every PR run `orch task gate <task> --pr <url>` before announcing readiness.
5. Apply Decisions to findings and replies. Relay CI, conflicts, behind state and threads with references. Mark known limits “list”. Have the authorized worker reply in each handled thread, then resolve it. Use `orch agent send --handoff` when the PR repair phase no longer needs implementation history. Route repairs to the definition's recorded repair owner (`land-pr-change`). Keep acceptance and verification yourself, not implementation.
6. Request another bot round only for blockers. Cap bot rounds at two including the first. Verify remaining repairs yourself.

**Stop:** Close reviewers via [Reviewer](reviewer.md). Re-arm as needed. Require a clear gate before announcing readiness. In watch wait for the User to merge. In auto follow [Merge](merge.md).
