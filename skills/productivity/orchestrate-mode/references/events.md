# Events and bead state

The routine recording rule is in [Records](../SKILL.md#records); user holds are in [Blocking questions](../SKILL.md#blocking-questions).

## Events

Use `orch task log <task> --event <event> [--field key=value]… [--file <body.md>]` for `note`, `queued`, `blocked` (not needs-user), `ready`, `claims` (`result=clear|open`). To record a decision without a held question, run `orch task answer <task> --by orchestrator --file <decision.md>` with `## Question` and `## Answer` sections. Each entire `k=v` is one shell argument; values are single-line and at most 200 characters. The command validates and encodes the comment as `o-<terminal>`; consume structured state rather than splitting event text on whitespace. Use `orch task ask` and `orch task answer` for question holds.

Record `orch task log <task> --event ready --field head=<sha>` only after that head's bot round with every check passed or skipped; add `--field fallback=local` for local fallback. Record the claims audit with `orch task log <task> --event claims --field head=<sha> --field result=clear` only with [verified claims evidence](supervise-and-merge.md#claims-audit).

## Bead status and closure

Queued work is open, claimed work in_progress, held work blocked, completed work closed. Imported work retains pulled status before claim. Lifecycle commands own dispatch, steering, review rounds, PR tracking and settlement records. Read `orch task show <task>` and current reports; metadata includes worktree, branch, base, prs, review_round and blocked_reason. `orch task show <task> --json` exposes `mode`: the task override or the mode recorded at worker start, or `null` before start without an override.

Use `orch task settle <task> --result succeeded|failed|blocked|uncertain --file <evidence.md>`. Non-merge work closes on succeeded; other results retain evidence, terminal and worktree. Dropped work is not success: ask what its blocking dependents should do before any closure makes them dispatchable.

## Merged work

Applies whoever merged: you for an `auto` task, the user for a `watch` task or after unsupervised dispatch. For each active PR (excluding replaced PRs), verify its canonical URL, authorized repo, expected target and `MERGED` state; a user's message or queue entry is not proof. In the source checkout obtain the authoritative GitHub tip, fetch that exact tip and the merge SHA if absent without moving local refs, and prove merge ancestry with Git replacement objects disabled. `orch task settle` repeats this merge proof independently.

In the examples, `repo` is the authorized lowercase `owner/name`, `pr_url` is canonical, and `target_path` is the URL-encoded target branch name (preserve `/` between ref path segments). Read `mergeCommit.oid` as `merge_sha`.

```bash merged-pr
gh pr view "$pr_url" --json url,state,baseRefName,headRefOid,mergeCommit &&
  gh api "repos/$repo/git/ref/heads/$target_path" --jq .object.sha
```

### Project delivery and settlement

For every active PR, follow the project's delivery instructions and invoke its release skill when required. Read `sha` only from `phase=post_merge` in the PR watch result or `orch gh status pr --task <task> --json`. For multiple active PRs use `orch gh status pr <url> --json` per PR. Verify the merge SHA. For Actions, run `orch gh watch commit <merge-sha> --repo <owner/name> --json`. Require `phase=commit` at that exact SHA. Use `--workflow <file-or-id>` for a required workflow. For a Deployments-only release, verify the target environment and latest deployment status at the merge SHA through the project skill. Investigate failures. Missing runs, pending approval, timeouts and unreadable results cannot prove delivery. Without deployment requirements, `no_runs` permits settlement as merged after verified ancestry. It never proves deployment.

Hold successful settlement until required checks and project delivery evidence are complete. Record each PR's repo, target, merge SHA and applicable evidence in `<evidence.md>`. Run `orch task settle <task> --result succeeded --file <evidence.md>`. It verifies merge ancestry, closes as claimant, reconciles the batch parent and [cleans up](#settlement-and-cleanup). Claim live only with project-specific proof.

## Settlement and cleanup

Settlement accounts for the outcome and runs cleanup; stopping a terminal alone leaves browsers and daemons.

- **What settle cleans:** it closes the task's open review beads and their reviewers, then runs `orch task reap <task> --full <branch>` after `--result succeeded` on merge work with a recorded PR (terminal, worktree, local and remote branches, sibling branches of split PRs; a remote branch the host already deleted counts as deleted), or `--keep-agent` for a local task without a PR and for any other result (browsers, dev servers and Compose stop; terminal, worktree and branch stay as evidence, and only a confirmed non-Codex agent gets `hibernate=ok`). Non-success keeps the bead open and its claim intact, so dependents stay blocked.
- **Cleanup pending:** a guard refusal (unpushed or unmerged commits, a changed remote tip, a reviewer serving a newer round) leaves the settlement in place and prints `cleanup pending` with the rerun command. Inspect the named guard, resolve it, then rerun `orch task settle <task> --result <result>`; it skips verified steps. List every retained branch or worktree in Risks.
- **By hand:** `orch task reap <task> --keep-agent|--full <branch> [--keep-remote | --ported <checkout>]` and the Close step in [swarm-mind's review loop](../../swarm-mind/references/run-reviews.md) stay available for a retry, non-merge evidence (`--keep-remote`) or an actual port destination (`--ported`). A reviewer's detached worktree is separate from the worker checkout.
- With orchestrator mode off, reap or settle closes the session epic when the last child closes. Commands record their own reaping. On refusal or uncertain effects inspect, preserve PR/worktree/evidence and report the blocker; never bypass guards by hand: no `bd close --force`, reassignment, `git worktree remove` or `git branch -D` in place of `orch task settle` or `orch task reap`.

## Worker results

Read `orch agent result <name> --json` for the current assignment. Check `bead`, `report`, `kind` and `head`. If the wake names an earlier report, use `orch task show <task> --json` to match its exact comment ID, author and head. Workers write these through `orch agent report --kind <kind> --head <sha> --file <r.md> [--pr <url>] [--replaces <old-url>]`; kinds are ready-local, pushed, pr-opened, blocked, done. PR reports include the URL and replacement identity when applicable. Bodies hold results, checks and external evidence paths. Lifecycle and screen are not results: verify claims at the destination.
