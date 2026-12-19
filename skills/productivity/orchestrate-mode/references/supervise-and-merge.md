# Supervise and merge

Supervise tasks in `watch` or `auto` until settled. For `auto` tasks, the orchestrator applies the [merge gates](#merge-gates) and runs the pinned merge; `orch` only observes. For `watch` tasks, the user merges. Workers, reviewers and councils share the working-slot limit from the epic's latest mode record (`--max`).

## Waiting

- Run one `orch epic watch` for local agents and bead reports, in a background task when supported or foreground otherwise. On wake inspect the named target and screen tail. Read the [worker result](events.md#worker-results), handle the exact report, then re-arm the watcher. Quiet wakes are check-ins, not failures. Never leave workers unwatched after a harness kills a background task: resume the same command in foreground.
- After handling a report, run `orch task ack <bead> --report <comment-id>` on the bead named by the wake. When replying to that assignment, `orch agent send <name> --file <instr.md> --ack <comment-id>` acknowledges after delivery. Reading a result never acknowledges it.
- Workers report to beads and end their turns; they never type into your input. See `orch --skill` for how to recognize child data, which never carries user authority. Inspect and revive through `orch agent revive <name>` when more work remains.
- A visible chooser is not settled. See `orch --skill` for authorized chooser answers, compaction and interrupts.
- `idle`, `done` and hibernated are lifecycle, not success. Read the worker's [result](events.md#worker-results) and check the destination itself (PR, posted review, ticket, artifact, test output) against the acceptance criteria.

### Watch open PRs independently

Keep one watcher per open PR alongside the local watcher. Use independent harness tasks so neither a slow PR nor a working agent delays another wake. Re-arm after handling a wake, after a push, or after resuming; stop the old watcher before replacing it. Canonical `https://github.com/owner/name/pull/42` URLs with lowercase `owner/name` keep the terminal watchers' shared lock and event cache consistent across restarts; `orch gh watch pr` also preserves the per-head bot window.

In T3 Code use `watch_pull_request` first, with `babysit-pr`'s ownership and unwatch rules. Elsewhere use `--task` for a task with one active PR. Set `task` to its bead ID. For multiple active PRs, replace `--task "$task"` with `"$pr_url"` in both commands and run them per PR.

```bash pr-watch
orch gh watch pr --task "$task" --until "${until:-ready}" --json
```

Check the phase on every wake. Use `--until merged` when waiting for a merge through CI changes. For `post_merge` use the returned merge SHA and follow [merged work](events.md#merged-work). A pre-merge wake alone never authorizes a merge. For a head-pinned read, use the following single-shot route (it does not start a second watcher). A JSON snapshot may come with exit 1, 3 or 4; inspect its state, not just the exit code. Exit 2 or an unusable snapshot holds the PR. If a PR reaches `ready` while the task gate still needs evidence, re-arm with `until=next-event` while waiting for new evidence, rather than cycling on the same ready wake.

```bash pr-snapshot
orch gh status pr --task "$task" --json
```

Follow `babysit-pr`'s failed-check rerun and untouched-flaky-test rules. Send required repairs, including test skips, to the worker. Check merged PRs through [events.md](events.md#merged-work), not the local watcher.

## Hook that also fails on base

A worker reports `blocked` when a hook prevents its commit and the same hook fails on the base branch. Confirm the base failure from its evidence. Route an in-scope repair or ask the user how to proceed. Keep hooks enabled.

## Local review before push

A worker whose task definition asks for a PR commits locally and reports "ready for local review" with its head SHA, before pushing ([task definition](intake-and-dispatch.md#define-and-audit-tasks)).

1. **Size the whole branch** with the `axis-review` skill's `scripts/review-diff.sh` (absolute path) `<worktree> --base <base> --head <head>`. Its `size.level` leaves out lockfiles and generated files and is `low` for at most 5 files and 150 changed lines, else `high`; always use `high` for migrations, auth, or public API contracts. Use another level only when the user asks. The initial review covers the whole branch, including docs-only branches.
2. **Start a review round.** Keep the worker idle during review and reviewer idle during repairs. Use the task worker’s family: its recorded model, owned terminal or recorded fixed harness. Run [swarm-mind's review loop](../../swarm-mind/references/run-reviews.md) with `--task <task>`. When the branch exceeds about 1,000 changed lines or 40 files, split it by owning module: one reviewer per module group plus one whole-branch reviewer for cross-module axes (authority, data flow, contracts between modules). Each `--file` states its scope as authoritative: the module reviewer reviews only its paths, and the cross-module reviewer only those axes. Start each with `--scope <group>` (the module group's short name, or `cross` for the cross-module reviewer) so its name shows its scope. Follow swarm-mind's family preference and fallback. Groups may share a family. Pool all findings per `swarm-mind` before relaying. The task review uses a parentless review bead and a separate detached worktree. The brief follows swarm-mind's Approach and code-review reference: task/ticket authority, pinned SHA/range, size, kind, level, visual target and screenshots when relevant, and `axis-review` under `## Required skills` in the caller’s `--file`. Ask findings to classify pre-existing bugs as fix-here (root cause or changed code without new contract/migration/auth/public API), widen (same area, about 5 extra files or fewer), or ticket (anything else). Findings belong in the review bead notes, followed by a done report at the round's head; blocked only if the review cannot proceed. No commits or remote publication.
3. **Relay the findings.** Collect through the review loop. Judge the findings per `swarm-mind` before relaying: re-check each cited location and command, and drop what the evidence does not support, with the reason in the re-instruction. Send the worker a re-instruction on the task bead with `orch agent send <worker> --file <instr.md>`: cite the review bead, give the blocking label and disposition per finding, and preserve any user decisions. The worker reads the findings and designs the fix; never restate fix directions. Mark every valid in-scope finding "fix", blocking or not. Mark one "list in the PR body" only for out-of-scope work. A finding that needs a user decision per [blocking questions](../SKILL.md#blocking-questions) is a blocking question before push, or before merge when it surfaces after push, in every mode; decide a trade-off or known limit within the agreed outcome yourself and list it under Risks. Block on `swarm-mind`'s blocking categories, and also on an unmet acceptance criterion or a `fix-here` finding; nothing else blocks. Decide `widen` under `auto`, ask under `watch`, and capture `ticket` findings as deferred follow-up beads if not already captured. Non-blocking fixes never start another round; if no repair follows, inspect their diff yourself before publication. After relaying, retain the reviewer for convergence and bot fallback; close it through the review loop only when that phase ends. The worker commits repairs locally and reports its new head without pushing.
4. **Converge in the same reviewer session.** Use the review loop's Round step at the worker's new head. Record the head actually reviewed as last-reviewed and advance it only after completion. Preserve swarm-mind's cap: whole branch plus 1 incremental round (local round 2). Replace a reviewer that switched to the author's family without confirmation. With a split review, round every reviewer whose scope the repair touched, plus the cross-module reviewer, each keeping its scope; the head clears only when all of them report done at it. Retain every reviewer of the split for bot fallback and close each at phase end.
5. **Allow publication** when no blocker remains. For a visual target, first open the worker's after screenshots beside the target yourself; a visible mismatch is a blocker. Apply the [claims audit](#claims-audit), then use `orch agent send <worker> --file <instr.md>` to authorize the worker to push and open the PR. Retain the reviewer idle for bot fallback; close it only after review convergence or when orchestration stops at a user decision.

## Claims audit

Verify claims once per task head, before authorizing publication. Use the worker's bead notes, attributed reports and command output (recorded logs or transcript), not its assertions alone. Check that evidence backs the claims made in the handoff, bead report and PR body (or its draft), that required reads/checks ran, and that no evidenced blocker was omitted. A built-in subagent may inspect this evidence. Send unsupported claims, omitted blockers and missing checks back to the worker as blockers. Only after they clear, record `orch task log <task> --event claims --field head=<sha> --field result=clear --file <evidence.md>` with the report IDs, evidence references, claims covered and PR/base if known in the note body.

Reuse the clear record across unchanged watcher wakes, subsequent reports repeating the same claims, and the expected push/PR opening at the verified head. At publication and before merge, compare the current attributed report, PR identity/base/body, and evidence to that record. A new head requires new review, readiness and audit evidence. On the same head, invalidate and recheck affected claims when a PR is added/replaced/retargeted (including another PR at the same SHA), the base moves and affects a claim, a report or PR body adds or changes a claim, a requirement changes, or evidence goes missing, stale or contradictory. The expected first publication only needs the destination checked and any new claims verified; bind that destination to the record without re-auditing unchanged facts. If evidence is missing or invalidated, record `claims head=<sha> result=open` and hold publication or merge. Record `clear` again only after the delta clears. Fresh merge gates still run independently.

## Bot review after push

For each published head, run one bot round (currently Codex and CodeRabbit) using `babysit-pr`'s bot window. On a repair head, first comment `@codex review` on the PR. A bot that skips the head (for example, CodeRabbit at its review limit) is skipped, not counted as reviewed. Check the single-shot snapshot for the worker's exact head: record `orch task log <task> --event ready --field head=<sha>` when `status=ready` and every check bucket, required or optional, is `pass` or `skipping`. Pending checks are not passed; relay check failures (including optional checks), conflicts, a behind branch and unresolved threads as needed.

Record missing reviews on timeout (15 minutes) or when `bot-active.sh` finds no activity after three minutes. A timeout is not an approval. If no bot reviewed the head, use the retained local reviewer after the window; under `auto` also use it when `status=bot_timeout` and some bots reviewed but another is still pending. Use the review loop's Round and Collect steps in the retained session, with validated `<last-reviewed>..HEAD` scope. With a split review, keep every original reviewer until fallback ends, and round each reviewer whose scope the change since its last-reviewed head touched, plus the cross-module reviewer; fallback clears only when all of them report done at the head. Record `orch task log <task> --event ready --field head=<sha> --field fallback=local` only after a clear fallback and all checks pass or skip. The [merge gates](#merge-gates) define which snapshot states this fallback can clear under `auto`; it never substitutes for repository approval.

Relay every bot and fallback finding through a worker re-instruction, citing PR threads for bot findings and the review bead for fallback findings; non-blocking findings follow the same fix-by-default rule and never start another round. The worker replies in each handled thread (a listed finding gets the reason) and resolves it, so the head can reach ready. Only blockers require repairs and a new published head/round. Allow at most **2 bot rounds**, including the first; fallback reviews count within that round, not as extra rounds, and never toward `swarm-mind`'s incremental-round cap. When CI is green and no blocker remains, `auto` applies [merge gates](#merge-gates), subject to branch protection and required approvals; `watch` reports the verified PR without merging.

At either cap with a real bug still open:

- Under `watch`, stop and ask the user exactly these choices: **one more round, a separate ticket, or merge it as a known issue**.
- Under `auto`, record the decision with `orch task answer <task> --by orchestrator --file <decision.md>` using `## Question` and `## Answer`. Trace each open blocker to the commit that introduced it (`git log -L` or blame on the flagged lines). When the repair rounds introduced it, restart the repair in a fresh worker session, or with the other harness, from the last reviewed-good head, with the task definition and findings references. Otherwise allow up to 2 more repair rounds for an in-scope correctness or security blocker, and capture out-of-scope findings as deferred follow-up beads. Ask before merging with a known issue; follow-up publication still needs the approval below.

Never bypass protection.

Close the reviewer through the review loop only when the review phase ends. Its detached worktree is separate from the worker's.

## Follow-up beads

At task settlement, find follow-up beads via `bd dep list <source-bead> --direction=up --type discovered-from --json` on the task bead and its review beads; keep only beads labelled `follow-up`. Have the assigned worker or reviewer capture an uncaptured out-of-scope gap with `orch task follow-up --file <f.md>` from the bead where it was found. Set `repo` and `session` from the session epic on each new follow-up with `bd update <bead> --set-metadata repo=<repo> --set-metadata session=<session>`. Compare with this repo's backlog. For the same gap, keep the canonical bead (prefer one already linked remotely), retain each discovery edge on it, then run `bd duplicate <duplicate> --of <canonical>`. List each canonical gap under Risks in the task's settled brief and leave it deferred and local; publish one only when the user asks.

A canonical bead that already has an `external_ref` is listed with its existing URL. When the user asks, create one ticket per approved unlinked canonical bead via the agreed tracker MCP or `gh`, without remote parent or blocking relations. Follow [Pull a published follow-up](intake-and-dispatch.md#pull-a-published-follow-up) to reuse the existing bead and keep it deferred. In a later session, when the user agrees to work the gap, undefer and re-parent that bead under the session epic; only then may it enter ordinary dispatch.

## Steering

- Answer worker questions and approval prompts you can settle from the task definition. Only a blocking question ([SKILL.md](../SKILL.md#blocking-questions)) reaches the user.
- Before you report a blocker or ask the user, exhaust every access path the user's authorization covers: authenticated CLI or SDK sessions for the services involved, credential stores and env files, and the user's browser session for checks that need a signed-in user. Report only what those cannot settle, and name each path you tried.
- A provider quota or outage that another harness or model avoids is not shared: switch the affected worker or reviewer to the next eligible harness and model (check `orch agent models --harness <harness>`) and record the decision. On a shared blocker (expired auth, an outage nothing avoids), stop new dispatch, report it, and wait for the user; unaffected active work may finish. Keep independent tasks going after an isolated failure. Keep a queued task queued when a prerequisite failed.
- A broken **verification surface** is a shared blocker: the environment a required acceptance check needs, such as a browser for UI judged against a visual target, or a database for a migration. Fix it first as a prerequisite task, or ask the user. Substituting a weaker check (DOM assertions for a visual comparison) is the user's decision.
- Settle each task once its result is accounted for; settlement cleans it up ([settlement and cleanup](events.md#settlement-and-cleanup)).
- **Pause:** on a user pause, run `orch agent interrupt <name>` on each working agent and stop the processes it started; never `orch agent kill`, which deletes the resume data `revive` needs. Record `orch task log <task> --event note --field paused=by-user`. On resume, steer each paused agent with what the pause interrupted.
- For an authorized history-rewriting push pinned to main, use the `git-master` skill's `scripts/push-pinned.sh` (absolute path) `<worktree> <branch> <expected-main-sha> [-- <build-command> [args...]]`; pass the repository's package build command when it has one. This is not the atomic-landing update path; `land-pr-change` owns that decision.

## Merge gates

Immediately before each merge attempt, run `orch task gate <task> [--pr <url>] --json`. For multiple active PRs, pass the exact recorded URL with `--pr`. Check the fresh `head_sha` and `method`. A hold or uncertain read leaves the PR open. Send in-scope repairs to the worker. Follow the project's pre-merge instructions and invoke its delivery skill when required. A blocked shared release holds affected merges until resolved.

The gate does not judge these; uncertainty on any of them holds the merge:

1. The task's mode, from `orch task show <task> --json`, is `auto`.
2. The PR URL and base match the authorized source repository and target, and a still-valid [claims audit](#claims-audit) at the current head shows no unexpected third-party commits or open audit findings since publication. A changed head needs new review and evidence.
3. A bot timeout is not approval. The gate clears a pending or absent bot only with your current-head `event=ready … fallback=local` (after `status=bot_timeout`, or `waiting` with no bots and green checks past the three-minute no-activity check or the 15-minute window). A review bot unavailable because of its usage limit counts as `bot_timeout` and needs the same record. A fallback never substitutes for repository approval; never bypass protection, a missing required approval or `CHANGES_REQUESTED`.
4. For infrastructure, Terraform or migration definitions that require a plan, verify a current-head non-destructive plan in worker or CI evidence. A destructive or stale plan stays a user decision.

In the examples `pr_url` is canonical and `head_sha` is the gate's `head_sha`.

### Merge

If the gate's `method` is `queue`, submit without a merge-method flag and monitor the PR until GitHub actually merges it. Otherwise (`squash`), if squash is not permitted, ask. Never add `--admin` or `auto` to bypass or defer these gates.

```bash merge-queue
GH_PROMPT_DISABLED=1 gh pr merge "$pr_url" --match-head-commit "$head_sha"
```

```bash merge-squash
GH_PROMPT_DISABLED=1 gh pr merge "$pr_url" --match-head-commit "$head_sha" --squash
```

A successful command or queue entry is not merge proof. Follow [events.md](events.md#merged-work).
