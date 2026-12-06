# Events and bead state

The routine recording rule is in [Records](../SKILL.md#records); user holds are in [Blocking questions](../SKILL.md#blocking-questions).

## Events

Use `orch task note <task> <event> [k=v…] [--file <body.md>]` for note, queued, blocked (not needs-user), ready, claims and decided. `decided` needs the question and answer: `orch task note <task> decided by=orchestrator "q=<question>" "a=<answer>"`. Each entire `k=v` is one shell argument; values are single-line and at most 200 characters. Long prose belongs in the file. The command validates and encodes the comment as `o-<terminal>`; consume structured state rather than splitting event text on whitespace. Use `orch task ask` and `orch task answer` for question holds.

Record `orch task note <task> ready head=<sha>` only after that head's bot round with every check passed or skipped; add `fallback=local` for local fallback. Record the claims audit with `orch task note <task> claims head=<sha> result=clear` only with evidence.

## Bead status and closure

Queued work is open, claimed work in_progress, held work blocked, completed work closed. Imported work retains pulled status before claim. Lifecycle commands own dispatch, steering, review rounds, PR tracking and settlement records. Read `orch task show <task>` and current reports; metadata includes worktree, branch, base, mode, prs, review_round and blocked_reason.

Use `orch task settle <task> --result succeeded|failed|blocked|uncertain --file <evidence.md>`. Non-merge work closes on succeeded; other results retain evidence, terminal and worktree. Dropped work is not success: ask what its blocking dependents should do before any closure makes them dispatchable. A new head requires new review/readiness; an earlier clear audit does not cover it.

## Merged work

Applies whoever merged: you under --auto, the user under --watch or after unsupervised dispatch. Read back `gh pr view <pr> --json state,mergeCommit` and verify the merge SHA on its target; a user's message alone is not evidence. Run `orch pr <task> released`; while pending wait with `orch session watch --bead <task>` and inspect again on wake. Failed release or the one-hour deadline is a shared blocker: merge nothing more until understood and pause affected dependents.

Run `orch task settle <task> --result succeeded --file <evidence.md>` only after every active PR's merge is on its target and release passes. It records one merged record per PR (merge SHA, landed head, target) and a released event, closes the bead as its claimant, records `settled`, then cleans up per [reap.md](reap.md); batch parents close when all targets close. With no deploy, report merged, not live. With deploy, report live only with successful deployment evidence. Settlement applies in every mode.

## Worker results

Read `bd comments <task> --json`, selecting `event=report` from the assigned actor at the expected head. Workers write these through `orch worker report --kind <kind> --head <sha> --file <r.md>`; kinds are ready-local, pushed, pr-opened, blocked, done. PR reports include the URL and replacement identity when applicable. Bodies hold results, checks and external evidence paths. Lifecycle and screen are not results: verify claims at the destination.
