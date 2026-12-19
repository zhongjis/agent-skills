# Review before publication

**Entry:** A supervised PR task reports a committed local head. Keep the worker idle during review and reviewers idle during repairs.

1. Size the branch with the `axis-review` script at the recorded base and reported head. High is mandatory for migrations, auth or public API, or when the script rates it high. First round covers the whole branch including docs. Start via the `swarm-mind` code review and review loop references.
2. Give the review ticket, decisions, pinned range, size/level, targets, screenshots and `axis-review` in required skills.
3. Above about 1,000 lines or 40 files, review by owning module and add a cross-module reviewer for authority, data flow and contracts. Give each its scope, `--scope` label and limits. Merge findings before relaying. On repair round touched scopes plus cross-module, requiring completion from each.
4. Retain the same eligible sessions, replacing only a disallowed model choice. Advance last-reviewed only at confirmed completion.
5. Judge evidence with `swarm-mind`. Send the worker the sources and dispositions with reasons for dropped findings, not implementation directions. Fix all valid in-scope findings; nonblockers need no added review round, so inspect their repairs yourself if no round follows. List only out-of-scope findings in the PR. Block on the skill's blockers, unmet acceptance and root-cause or changed-code fixes without new contracts, migration, auth or public API.
6. For a necessary widening (same area, about five extra files), decide in auto or ask in watch. Defer larger gaps.
7. Use the code review reference’s local cap. At either local or bot cap with a real bug, in watch ask: one more round, separate ticket, or merge as known issue. In auto record the decision and trace the bug's introducing commit.
8. If repairs introduced it, restart from the last reviewed-good head in a fresh worker session or another harness. Otherwise allow up to two more repairs for in-scope correctness/security blockers. Ask before known-issue merge. Record out-of-scope gaps separately.

## Claims audit

Before release verify the worker's attributed reports and notes against actual logs, evidence and the PR draft. Check required reads and tests, claims and omitted blockers. Send unsupported claims, omitted blockers and missing checks to the worker as blockers. Record clear claims with `orch task log --event claims` at the exact head, with report IDs, evidence, covered claims and destination if known. For visual targets compare actual after screenshots with the target yourself.

Reuse unchanged evidence; bind the expected first PR after checking its destination and new claims. Reopen the affected claims if the head, destination (PR or target), relevant base, requirements or claims change, or evidence becomes stale, conflicting or missing. Record open and hold until the delta clears. New heads need new review, readiness and audit evidence. Check the record again before merge.

**Stop:** Send explicit release to push and open the PR when clear; retain reviewers idle for fallback. On hold, route repairs or ask through the mode and await their next event.
