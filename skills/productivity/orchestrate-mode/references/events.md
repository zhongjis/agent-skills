# Events and bead state

The routine recording rule is in [Records](../SKILL.md#records); user holds are in [Blocking questions](../SKILL.md#blocking-questions).

## Events

Use `orch task note <task> <event> [k=v…] [--file <body.md>]` for `note`, `queued`, `blocked` (not needs-user), `ready`, `claims` (`result=clear|open`) and `decided`. `decided` needs the question and answer: `orch task note <task> decided by=orchestrator "q=<question>" "a=<answer>"`. Each entire `k=v` is one shell argument; values are single-line and at most 200 characters. The command validates and encodes the comment as `o-<terminal>`; consume structured state rather than splitting event text on whitespace. Use `orch task ask` and `orch task answer` for question holds.

Record `orch task note <task> ready head=<sha>` only after that head's bot round with every check passed or skipped; add `fallback=local` for local fallback. Record the claims audit with `orch task note <task> claims head=<sha> result=clear` only with [verified claims evidence](supervise-and-merge.md#claims-audit).

## Bead status and closure

Queued work is open, claimed work in_progress, held work blocked, completed work closed. Imported work retains pulled status before claim. Lifecycle commands own dispatch, steering, review rounds, PR tracking and settlement records. Read `orch task show <task>` and current reports; metadata includes worktree, branch, base, mode, prs, review_round and blocked_reason.

Use `orch task settle <task> --result succeeded|failed|blocked|uncertain --file <evidence.md>`. Non-merge work closes on succeeded; other results retain evidence, terminal and worktree. Dropped work is not success: ask what its blocking dependents should do before any closure makes them dispatchable.

## Merged work

Applies whoever merged: you under `--auto`, the user under `--watch` or after unsupervised dispatch. For each active PR (excluding replaced PRs), verify its canonical URL, authorized repo, expected target and `MERGED` state; a user's message or queue entry is not proof. In the source checkout obtain the authoritative GitHub tip, fetch that exact tip and the merge SHA if absent without moving local refs, and prove merge ancestry with Git replacement objects disabled. `orch task settle` repeats this merge proof independently and also requires the release proof below.

In the examples, `repo` is the authorized lowercase `owner/name`, `pr_url` is canonical, and `target_path` is the URL-encoded target branch name (preserve `/` between ref path segments). Read `mergeCommit.oid` as `merge_sha` and use `mergedAt` for the release deadline.

```bash merged-pr
gh pr view "$pr_url" --json url,state,baseRefName,headRefOid,mergeCommit,mergedAt &&
  gh api "repos/$repo/git/ref/heads/$target_path" --jq .object.sha
```

### Release contract

Resolve the contract from the first applicable explicit source before `--auto` submits a merge, and reuse it after merge; after a user merge where it was not resolved, resolve it before settlement. The order is `task.metadata.deploy_check`, then `release: none|workflow=<name>|environment=<name>` in the task definition or repo `AGENTS.md`, then a recorded orchestrator `decided` event. `deploy_check` is post-merge only; see the [separate pre-merge window requirement](supervise-and-merge.md#merge-gates).

When no source declares one, choose it from evidence: the one GitHub Deployments environment or workflow whose recent successful runs on the base branch release the changed service. `orch release wait` lists those candidates and the exact `next=` command that records your choice; the active window and the exact-merge-SHA check still apply to it. Record the decision, and list it under Risks. Hold and ask only when the evidence names no candidate or several. Empty histories are never a no-deploy declaration.

### Release verification

After the merge, whoever merged it, run `orch release wait <task>` (mechanics and refusal codes in `orch --skill`). It verifies every active PR against the contract, fails closed on API errors and partial results, and records `event=released` as proof. Stay inside its refusals: `release_failed`, `release_timeout`, `release_pending_approval` and `release_contract_missing` hold release, and exit 3 (`release_uncertain`) is inspected, not retried blindly. Keep this bounded wait independent of local and other PR watchers. Release failure or timeout is a shared blocker: merge nothing more until understood and pause affected dependents.

#### Deployment status

For a pre-merge window check, read the newest status (first in the returned newest-first list) of each deployment: `queued`, `in_progress` or `pending` is active, and a missing status counts as pending. `gh run watch` is for Actions only, not deployments.

```bash deployment-status
gh api "repos/$repo/deployments/$deployment_id/statuses?per_page=100"
```

### Settle after release

Write the merge and release evidence for **every active PR** in `<evidence.md>`: repo/target, merge SHA, selected contract and the `released` evidence (or the explicit `release: none` declaration). Run `orch task settle <task> --result succeeded --file <evidence.md>` only after `orch release wait` succeeded; settle refuses `release_unverified` without it. It records merges, closes the bead as its claimant, reconciles the batch parent, records `settled` and [cleans up](#settlement-and-cleanup). Report live only with successful release evidence, and apply this gate in every mode.

## Settlement and cleanup

Settlement accounts for the outcome and runs cleanup; stopping a terminal alone leaves browsers and daemons. On merged work verify release for every active PR first.

- **What settle cleans:** it closes the task's open review beads and their reviewers, then runs `orch worker reap <task> --full <branch>` after `--result succeeded` on merge work with a recorded PR (terminal, worktree, local and remote branches, sibling branches of split PRs; a remote branch the host already deleted counts as deleted), or `--keep-agent` for a local task without a PR and for any other result (browsers, dev servers and Compose stop; terminal, worktree and branch stay as evidence, and only a confirmed non-Codex agent gets `hibernate=ok`). Non-success keeps the bead open and its claim intact, so dependents stay blocked.
- **Cleanup pending:** a guard refusal (unpushed or unmerged commits, a changed remote tip, a reviewer serving a newer round) leaves the settlement in place and prints `cleanup pending` with the rerun command. Inspect the named guard, resolve it, then rerun `orch task settle <task> --result <result>`; it skips verified steps. List every retained branch or worktree in Risks.
- **By hand:** `orch worker reap <task> --keep-agent|--full <branch> [--keep-remote | --ported <checkout>]` and the Close step in [swarm-mind's review loop](../../swarm-mind/references/run-reviews.md) stay available for a retry, non-merge evidence (`--keep-remote`) or an actual port destination (`--ported`). A reviewer's detached worktree is separate from the worker checkout.
- Commands record their own reaping. On refusal or uncertain effects inspect, preserve PR/worktree/evidence and report the blocker; never bypass guards by hand: no `bd close --force`, reassignment, `git worktree remove` or `git branch -D` in place of `orch task settle` or `orch worker reap`.

## Worker results

Read `bd comments <task> --json`, selecting the assigned actor's latest `event=report` at the expected head. Workers write these through `orch worker report --kind <kind> --head <sha> --file <r.md>`; kinds are ready-local, pushed, pr-opened, blocked, done. PR reports include the URL and replacement identity when applicable. Bodies hold results, checks and external evidence paths. Lifecycle and screen are not results: verify claims at the destination.
