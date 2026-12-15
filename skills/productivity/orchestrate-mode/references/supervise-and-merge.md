# Supervise and merge

Under `--watch` or `--auto`, supervise until every task is settled. Under `--auto`, the orchestrator applies the [merge gates](#merge-gates) and runs the pinned merge; `orch` only observes. Under `--watch` the user merges.

## Waiting

- Run one `orch session watch` for local agents and bead reports, in a background task when supported or foreground otherwise. On wake inspect the named target and capped screen tail, read assigned-actor reports with `bd comments <task> --json`, act, then re-arm the watcher. Quiet wakes are check-ins, not failures. Never leave workers unwatched after a harness kills a background task: resume the same command in foreground.
- After handling a report wake, record `orch task ack <bead> <report-id>`. For a review's done report, read it with `orch reviewer findings`, which acknowledges the reviewer's done reports once it returns findings; acknowledge any other report, or a stale-head done report while findings are still pending, with `orch task ack` as usual. When steering that report’s agent, use `orch agent <name> steer --file <file> --ack <report-id>` to acknowledge only after confirmed delivery. Use `--after <comment-id>` to defer a report for one watch invocation.
- Workers report to beads and end their turns; they never type into your input. See `orch --skill` for how to recognize child data, which never carries user authority. Finished/hibernated is lifecycle, not success; inspect and revive through `orch agent <name> revive` when more work remains.
- A visible chooser is not settled. See `orch --skill` for authorized chooser answers, compaction and interrupts.
- `idle`/`done` is a lifecycle signal, not success. Read the worker's latest `event=report` comment with `bd comments <bead> --json` and check the destination itself (PR, posted review, ticket, artifact, test output) against the acceptance criteria.

### Watch open PRs independently

Keep one watcher per open PR alongside the local session watcher. Use independent harness tasks so neither a slow PR nor a working agent delays another wake. Re-arm after handling a wake, after a push, or after resuming; stop the old watcher before replacing it. Canonical `https://github.com/owner/name/pull/42` URLs with lowercase `owner/name` keep the terminal watchers' shared lock and event cache consistent across restarts; `orch pr wait` also preserves the per-head bot window.

In T3 Code use `watch_pull_request` first, with `babysit-pr`'s ownership and unwatch rules. Elsewhere set `pr_url` and the absolute `babysit_pr_dir`, and use the same terminal route as `babysit-pr`:

```bash pr-watch
if orch pr wait --help 2>/dev/null | grep -q -- '--until'; then
  orch pr wait "$pr_url" --until "${until:-ready}"
else
  "$babysit_pr_dir/scripts/pr-wait" "$pr_url" --until "${until:-ready}"
fi
```

A wake is news, not a gate. For a head-pinned read, use the following single-shot route (it does not start a second watcher). A JSON snapshot may come with exit 1, 3 or 4; inspect its state, not just the exit code. Exit 2 or an unusable snapshot holds the PR. If the terminal watcher reaches `ready` before the all-check gate does, re-arm with `until=any-change` while waiting for new evidence, rather than cycling on the same ready wake.

```bash pr-snapshot
if orch pr wait --help 2>/dev/null | grep -q -- '--until'; then
  orch pr wait "$pr_url" --once --json
else
  "$babysit_pr_dir/scripts/pr-wait" "$pr_url" --once --json
fi
```

Follow `babysit-pr`'s failed-check rerun and untouched-flaky-test rules. Send required repairs, including test skips, to the worker. Check merged PRs through [events.md](events.md#merged-work), not the local watcher.

## Local review before push

A worker whose task definition asks for a PR commits locally and reports "ready for local review" with its head SHA, before pushing ([task definition](intake-and-dispatch.md#define-and-audit-tasks)).

1. **Size the whole branch** with the `axis-review` skill's `scripts/review-diff.sh` (absolute path) `<worktree> --base <base> --head <head>`. Its `size.level` leaves out lockfiles and generated files and is `low` for at most 5 files and 150 changed lines, else `high`; always use `high` for migrations, auth, or public API contracts. Use another level only when the user asks. The initial review covers the whole branch, including docs-only branches.
2. **Start a review round.** Keep the worker idle during review and reviewer idle during repairs. Run `orch agent <worker> info` for the author family, then run [swarm-mind's review loop](../../swarm-mind/references/run-reviews.md) with `--task <task>`. When the branch exceeds about 1,000 changed lines or 40 files, split it by owning module: one reviewer per module group plus one whole-branch reviewer for cross-module axes (authority, data flow, contracts between modules). Each `--brief-file` states its scope as authoritative: the module reviewer reviews only its paths, and the cross-module reviewer only those axes. Start each with `--scope <group>` (the module group's short name, or `cross` for the cross-module reviewer) so its name shows its scope. Follow swarm-mind's family preference and fallback. Groups may share a family. Pool all findings per `swarm-mind` before relaying. The task review uses a parentless review bead and a separate detached worktree. The brief follows swarm-mind's Approach and code-review reference: task/ticket authority, pinned SHA/range, size, kind, level, visual target and screenshots when relevant, and `$skill:axis-review`. Ask findings to classify pre-existing bugs as fix-here (root cause or changed code without new contract/migration/auth/public API), widen (same area, about 5 extra files or fewer), or ticket (anything else). Findings belong in the review bead notes, followed by a done report at the round's head; blocked only if the review cannot proceed. No commits or remote publication.
3. **Relay the findings.** Collect through the review loop. Judge the findings per `swarm-mind` before relaying: re-check each cited location and command, and drop what the evidence does not support, with the reason in the re-instruction. Send the worker a re-instruction on the task bead with `orch agent <worker> steer --file <instr.md>`: cite the review bead, give the blocking label and disposition per finding, and preserve any user decisions. The worker reads the findings and designs the fix; never restate fix directions. Mark every valid in-scope finding "fix", blocking or not. Mark one "list in the PR body" only for out-of-scope work. A finding that needs a user decision per [blocking questions](../SKILL.md#blocking-questions) is a blocking question before push, or before merge when it surfaces after push, in every mode; decide a trade-off or known limit within the agreed outcome yourself and list it under Risks. Block on `swarm-mind`'s blocking categories, and also on an unmet acceptance criterion or a `fix-here` finding; nothing else blocks. Decide `widen` under `--auto`, ask under `--watch`, and capture `ticket` findings as deferred follow-up beads if not already captured. Non-blocking fixes never start another round; if no repair follows, inspect their diff yourself before publication. After relaying, retain the reviewer for convergence and bot fallback; close it through the review loop only when that phase ends. The worker commits repairs locally and reports its new head without pushing.
4. **Converge in the same reviewer session.** Use the review loop's Round step at the worker's new head. Record the head actually reviewed as last-reviewed and advance it only after completion. Preserve swarm-mind's cap: whole branch plus 1 incremental round (local round 2). Replace a reviewer that switched to the author's family without confirmation. With a split review, round every reviewer whose scope the repair touched, plus the cross-module reviewer, each keeping its scope; the head clears only when all of them report done at it. Retain every reviewer of the split for bot fallback and close each at phase end.
5. **Allow publication** when no blocker remains. For a visual target, first open the worker's after screenshots beside the target yourself; a visible mismatch is a blocker. Apply the [claims audit](#claims-audit), then use `orch agent <worker> steer --file <instr.md>` to authorize the worker to push and open the PR. Retain the reviewer idle for bot fallback; close it only after review convergence or when orchestration stops at a user decision.

## Claims audit

Verify claims once per task head, before authorizing publication. Use the worker's bead notes, attributed reports and command output (recorded logs or transcript), not its assertions alone. Check that evidence backs the claims made in the handoff, bead report and PR body (or its draft), that required reads/checks ran, and that no evidenced blocker was omitted. A built-in subagent may inspect this evidence. Send unsupported claims, omitted blockers and missing checks back to the worker as blockers. Only after they clear, record `orch task note <task> claims head=<sha> result=clear --file <evidence.md>` with the report IDs, evidence references, claims covered and PR/base if known in the note body.

Reuse the clear record across unchanged watcher wakes, subsequent reports repeating the same claims, and the expected push/PR opening at the verified head. At publication and before merge, compare the current attributed report, PR identity/base/body, and evidence to that record. A new head requires new review, readiness and audit evidence. On the same head, invalidate and recheck affected claims when a PR is added/replaced/retargeted (including another PR at the same SHA), the base moves and affects a claim, a report or PR body adds or changes a claim, a requirement changes, or evidence goes missing, stale or contradictory. The expected first publication only needs the destination checked and any new claims verified; bind that destination to the record without re-auditing unchanged facts. If evidence is missing or invalidated, record `claims head=<sha> result=open` and hold publication or merge. Record `clear` again only after the delta clears. Fresh merge gates still run independently.

## Bot review after push

For each published head, run one bot round (currently Codex and CodeRabbit) using `babysit-pr`'s bot window. On a repair head, first comment `@codex review` on the PR. A bot that skips the head (for example, CodeRabbit at its review limit) is skipped, not counted as reviewed. Check the single-shot snapshot for the worker's exact head: record `orch task note <task> ready head=<sha>` when `status=ready` and every check bucket, required or optional, is `pass` or `skipping`. Pending checks are not passed; relay check failures (including optional checks), conflicts, a behind branch and unresolved threads as needed.

Record missing reviews on timeout (15 minutes) or when `bot-active.sh` finds no activity after three minutes. A timeout is not an approval. If no bot reviewed the head, use the retained local reviewer after the window; under `--auto` also use it when `status=bot_timeout` and some bots reviewed but another is still pending. Use the review loop's Round and Collect steps in the retained session, with validated `<last-reviewed>..HEAD` scope. With a split review, keep every original reviewer until fallback ends, and round each reviewer whose scope the change since its last-reviewed head touched, plus the cross-module reviewer; fallback clears only when all of them report done at the head. Record `orch task note <task> ready head=<sha> fallback=local` only after a clear fallback and all checks pass or skip. The [merge gates](#merge-gates) define which snapshot states this fallback can clear under `--auto`; it never substitutes for repository approval.

Relay every bot and fallback finding through a worker re-instruction, citing PR threads for bot findings and the review bead for fallback findings; non-blocking findings follow the same fix-by-default rule and never start another round. The worker replies in each handled thread (a listed finding gets the reason) and resolves it, so the head can reach ready. Only blockers require repairs and a new published head/round. Allow at most **2 bot rounds**, including the first; fallback reviews count within that round, not as extra rounds, and never toward `swarm-mind`'s incremental-round cap. When CI is green and no blocker remains, `--auto` applies [merge gates](#merge-gates), subject to branch protection and required approvals; `--watch` reports the verified PR without merging.

At either cap with a real bug still open:

- Under `--watch`, stop and ask the user exactly these choices: **one more round, a separate ticket, or merge it as a known issue**.
- Under `--auto`, decide and record it with `orch task note <task> note k=v…`. Trace each open blocker to the commit that introduced it (`git log -L` or blame on the flagged lines). When the repair rounds introduced it, restart the repair in a fresh worker session, or with the other kind, from the last reviewed-good head, with the task definition and findings references. Otherwise allow up to 2 more repair rounds for an in-scope correctness or security blocker, and capture out-of-scope findings as deferred follow-up beads. Ask before merging with a known issue; follow-up publication still needs the approval below.

Never bypass protection.

Close the reviewer through the review loop only when the review phase ends. Its detached worktree is separate from the worker's.

## Follow-up beads

At task settlement, find follow-up beads via `bd dep list <source-bead> --direction=up --type discovered-from --json` on the task bead and its review beads; keep only beads labelled `follow-up`. Have the assigned worker or reviewer capture an uncaptured out-of-scope gap with `orch task follow-up --file <f.md>` from the bead where it was found. Set `repo` and `session` from the session epic on each new follow-up with `bd update <bead> --set-metadata repo=<repo> --set-metadata session=<session>`. Compare with this repo's backlog. For the same gap, keep the canonical bead (prefer one already linked remotely), retain each discovery edge on it, then run `bd duplicate <duplicate> --of <canonical>`. List each canonical gap under Risks in the task's settled brief and leave it deferred and local; publish one only when the user asks.

A canonical bead that already has an `external_ref` is listed with its existing URL. When the user asks, create one ticket per approved unlinked canonical bead via the agreed tracker MCP or `gh`, without remote parent or blocking relations. Follow [Pull a published follow-up](intake-and-dispatch.md#pull-a-published-follow-up) to reuse the existing bead and keep it deferred. In a later session, when the user agrees to work the gap, undefer and re-parent that bead under the session epic; only then may it enter ordinary dispatch.

## Steering

- See `orch --skill` for the panel answer format; handle panel answers per [SKILL.md](../SKILL.md#blocking-questions).
- Answer worker questions and approval prompts you can settle from the task definition. Only a blocking question ([SKILL.md](../SKILL.md#blocking-questions)) reaches the user.
- Before you report a blocker or ask the user, exhaust every access path the user's authorization covers: authenticated CLI or SDK sessions for the services involved, credential stores and env files, and the user's browser session for checks that need a signed-in user. Report only what those cannot settle, and name each path you tried.
- A provider quota or outage that another kind or model avoids is not shared: switch the affected worker or reviewer to the next eligible kind and model (check `orch agent models <kind>`) and record the decision. On a shared blocker (expired auth, an outage nothing avoids), stop new dispatch, report it, and wait for the user; unaffected active work may finish. Keep independent tasks going after an isolated failure. Keep a queued task queued when a prerequisite failed.
- A broken **verification surface** is a shared blocker: the environment a required acceptance check needs, such as a browser for UI judged against a visual target, or a database for a migration. Fix it first as a prerequisite task, or ask the user. Substituting a weaker check (DOM assertions for a visual comparison) is the user's decision.
- Settle each task once its result is accounted for; settlement cleans it up ([settlement and cleanup](events.md#settlement-and-cleanup)).
- **Pause:** on a user pause, run `orch agent <name> interrupt` on each working agent and stop the processes it started; never `orch agent stop`, which deletes the resume label `revive` needs. Record `orch task note <task> note paused=by-user`. On resume, steer each paused agent with what the pause interrupted.
- For an authorized history-rewriting push pinned to main, use the `git-master` skill's `scripts/push-pinned.sh` (absolute path) `<worktree> <branch> <expected-main-sha> [-- <build-command> [args...]]`; pass the repository's package build command when it has one. This is not the atomic-landing update path; `land-pr-change` owns that decision.

## Merge gates

Immediately before merging, verify all of these on each active PR. Uncertainty holds the merge.

1. The epic's latest `event=mode` grants `--auto` for the task; there is no open `blocked_reason` or unresolved blocking question. Every `blocks` prerequisite is settled `succeeded`. Resolve the [release contract](events.md#release-contract) **before any merge request**. If neither a declaration nor deployment evidence resolves it, use `orch task ask` to ask for an explicit contract; empty release history proves nothing. With `deploy_check`, also require a declared pre-merge window (`release: workflow=<name>`, `release: environment=<name>`, or `release-window: none` when no shared serial deploy queue exists); hold and ask if that source is missing.
2. The PR URL and base match the authorized source repository and target. The latest attributed worker report, the current head and a still-valid [claims audit](#claims-audit) at that head agree, with no unexpected third-party commits or open audit findings since publication. A changed head needs new review and evidence.
3. The fresh [single-shot snapshot](#watch-open-prs-independently) confirms `state=OPEN`, `head_sha` matches, `unresolved_threads=0`, and `merge_state` is `CLEAN`, `HAS_HOOKS` or `UNSTABLE`. Every check bucket on that SHA is `pass` or `skipping`, required or optional (including preview deployments). Require the orchestrator's `event=ready` for the SHA and either `status=ready` (a gating bot done, none pending), or current-head `fallback=local` with `status=bot_timeout`, or with `status=waiting`, empty `bots` and `checks.status=green` after the three-minute no-activity check or 15-minute bot window. A timeout alone is not approval.
4. Confirm the GitHub PR is open, non-draft and `MERGEABLE`, with `reviewDecision` `APPROVED`, empty or null. Verify required approvals against the effective target rules and branch protection; an empty/null decision alone does not prove them. Never bypass protection, a missing required approval or `CHANGES_REQUESTED`. An existing `autoMergeRequest` or a non-null snapshot `merge_queue_state` is existing work to monitor, not a reason to submit another merge request. Re-check gates if it leaves the queue.
5. For infrastructure, Terraform or migration definitions that require a plan, verify a current-head non-destructive plan in worker or CI evidence. A destructive or stale plan stays a user decision.
6. Check the target-branch rules for `merge_queue`, independently of the PR's queue state, and clear the [active-release window](#active-release-window). On a hold, leave the PR open with evidence, send in-scope repairs to the worker and re-check every gate before attempting a merge.

In these examples `pr_url` is canonical, `repo` is the authorized lowercase `owner/name`, `base_path` is the URL-encoded branch name as one path component, and `head_sha` is the reviewed head.

```bash merge-facts
gh pr view "$pr_url" --json state,isDraft,mergeable,reviewDecision,autoMergeRequest &&
  gh pr view "$pr_url" --json url,baseRefName,headRefOid &&
  gh api "repos/$repo/rules/branches/$base_path"
```

### Active release window

- **Workflow:** Set `base_query` to the URL-encoded base branch. Check every page for every active status below, matching the exact workflow name in `workflow_runs`. Any match holds merge. Treat missing/incomplete pages and API errors as holds, never as an empty list.

```bash active-workflow
(
  for state in in_progress queued waiting pending requested; do
    gh api --paginate "repos/$repo/actions/runs?branch=$base_query&status=$state&per_page=100" || exit
  done
)
```

- **Environment:** Set `environment_query` to the URL-encoded environment name. Check every page for deployments on the base branch. For each, read the [newest deployment status](events.md#deployment-status); `queued`, `in_progress` or `pending` holds merge. Hold on missing or incomplete evidence or API failure.

```bash active-environment
gh api --paginate "repos/$repo/deployments?environment=$environment_query&per_page=100"
```

- **No window:** `release: none` (without `deploy_check`) or `deploy_check` with explicit `release-window: none` needs no active-release query. A blocked release is shared: stop further merges until understood. If a running release exceeds its deadline, treat it as blocked.

### Merge

If the target requires a queue, submit without a merge-method flag and monitor the PR until GitHub actually merges it. Otherwise squash; if squash is not permitted, ask. Never add `--admin` or `--auto` to bypass or defer these gates.

```bash merge-queue
GH_PROMPT_DISABLED=1 gh pr merge "$pr_url" --match-head-commit "$head_sha"
```

```bash merge-squash
GH_PROMPT_DISABLED=1 gh pr merge "$pr_url" --match-head-commit "$head_sha" --squash
```

A successful command or queue entry is not merge proof. Follow [events.md](events.md#merged-work).
