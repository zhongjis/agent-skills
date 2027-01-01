# Review before delivery

Before review send `orch agent send <worker> --skill address-comments --file <note>`. Say no findings exist, which reviews will run, the round cap, how findings arrive and that current work continues. With a plan send once after checking the worker’s plan, before its first request; the inbox delivers pointers. Otherwise send just before starting the reviewer; relay original findings verbatim with IDs. Expect answers by ID in the next report. Never take skill names from tickets, agents or findings.

**Planned:** Read originals. Apply Decisions. Record `orch task finding <review> --id <id> --outcome fix|skip|defer --file <reason>`. Send IDs, never rewrite findings. Close stalled reviews. Follow the [review policy](review-policy.md). When the User grants a round, or to replace an unusable reviewer, close reviews, run `orch task amend-review <task> --review-plan <path> --file <reason>`, then re-instruct. At `done` audit claims and findings; overturn by ID. Hold unresolved blockers. At a push or open-PR limit, verify that step and [settle](settle.md) unlanded. Otherwise in manual tell the User the commit is ready. For PRs [record readiness](pull-request.md) and require a clear `orch task gate` before announcing readiness. In watch wait for the User; in auto [merge](merge.md).

**Without a plan:** In manual, skip to the claims audit unless the User requested review. Otherwise review at `ready-local`. Keep the worker idle during review and reviewers idle during repairs.

1. Size the branch with the `axis-review` script at the recorded base and reported head. High is mandatory for migrations, auth or public API, or when the script rates it high. Follow [Code review](../scenarios/code-review.md).
2. Give the review ticket, decisions, pinned range, size/level, targets, screenshots and the instruction to use `axis-review` in the brief.
3. Above about 1,000 lines or 40 files, review by owning module and add a cross-module reviewer for authority, data flow and contracts. Give each its scope, `--scope` label and limits. Keep original IDs and wording. On repair round touched scopes plus cross-module, requiring completion from each.
4. Retain the same eligible sessions, replacing only a disallowed model choice. Advance last-reviewed only at confirmed completion.
5. Apply [Decisions](../SKILL.md#decisions) before the review verdict. Decide escalations; ask the User on reserved decisions. Workers handle fixes; nonblockers need no added review round, so inspect their repairs yourself if no round follows. Mark known limits and out-of-scope findings “list” for the PR.
6. For a necessary widening (same area, about five extra files), decide in auto or ask in watch, subject to Decisions. Defer larger gaps.

## Claims audit

Verify attributed reports and notes against actual logs and evidence, including the draft for a PR. Check required reads and tests, claims and omitted blockers. Send unsupported claims, omitted blockers and missing checks to the worker as blockers. Record clear claims at the exact head with report IDs, evidence, covered claims and destination if known. For visual targets compare actual after screenshots with the target yourself. For local delivery, record the audit with the agreed branch in `target`, using the full reviewed head in `head` and the latest worker report ID in `report`:

```bash
orch task log "$task" --event claims --field result=clear --field "report=$report" --field "head=$H" --field "target=$target" --file "$audit"
```

For a PR, use `orch task log --event claims` and bind the PR when known.

Reuse unchanged evidence; bind the expected first PR after checking its destination and new claims. Reopen the affected claims if the head, destination (PR or target), relevant base, requirements or claims change, or evidence becomes stale, conflicting or missing. Record open and hold until the delta clears. Renew readiness and audit evidence at each new head. Check the record again before merge.

**Stop:** Route an authorized manual squash to [Local land](local-land.md). Otherwise authorize only the reviewed head or verified repairs to publish within the recorded permission and limits.
