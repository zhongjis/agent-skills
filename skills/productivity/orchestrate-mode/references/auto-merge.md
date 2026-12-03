# Auto merge (`--auto`)

The worker delivers a PR under the PR worker contract in [delegation-contract.md](delegation-contract.md), the same as under `--watch`; you merge it only when every gate closes. Never bypass branch protection or human approval.

## Merge gates (you)

Complete [supervise.md](supervise.md)'s local whole-branch review before push, same-session incremental review, and post-push bot convergence first. Its round budgets, no-bot-review fallback, relay of every finding, and cap handling apply here too. Non-blocking findings never trigger another round.

Immediately before merging, confirm all of these for the recorded head SHA:

- a [claims audit](supervise.md#local-review-before-push) of the worker's evidence since publication finds nothing open;
- the session epic's latest `event=mode` comment shows `--auto` for this task; under it, merge when the remaining gates close, without asking ([SKILL.md](../SKILL.md) Authority);
- the head SHA is unchanged and has no unexpected third-party commits;
- `orch task note <task> ready head=<sha>` is recorded for this SHA after its last bot round, including a green-only fallback, and only once every check on that SHA passed or skipped;
- the PR is open, non-draft, and mergeable;
- every check on that SHA passed or was skipped, required or not, and no blocker remains. A failed optional check, such as a preview deployment, holds the merge until it passes on that head after a rerun or a repair, since production often builds the same way;
- the task bead has no `blocked_reason=needs-user` metadata: an open user question holds the merge, even one asked by an earlier session;
- repository-required approvals and review-thread resolution are satisfied for that SHA, including protection that blocks merging on `CHANGES_REQUESTED`;
- no release or deploy run is in progress or queued on the default branch (another merge, possibly from a peer orchestrator). If one is, wait for it to finish, then re-check every gate. A wait past the release workflow's own timeout is a shared blocker ([supervise.md](supervise.md)).
- a saved infrastructure plan that the merge applies is current for the head SHA and marked non-destructive; `--auto` approves it with the merge. A destructive or stale plan stays a user decision.

Run `orch pr <task> ready` immediately before merging. It is advisory and never merges. Under --auto, only when ready is true and authority is auto, run the printed `gh pr merge … --match-head-commit <sha>` yourself (including the queue form when configured). Under --watch the user merges. If squash is not permitted, leave open and ask. Every blocks prerequisite must have settled succeeded. A hold or changed head requires another gate check, never a bypass. An optional configured bot still silent after the 15-minute review window is not itself a merge blocker; non-blocking findings may be listed in the PR body. Any failed or uncertain repository-required gate (including a missing required approval, protected `CHANGES_REQUESTED`, or required thread resolution) leaves the PR open with evidence; send in-scope repairs back to the worker.

## After merge

Follow [events.md](events.md#merged-work).
