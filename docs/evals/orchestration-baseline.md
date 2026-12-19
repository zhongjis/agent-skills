# Orchestration eval baseline

Acceptance baseline for issue #11: later steps rerun the same runner and must not drop below it. Scores below are from the recorded run, before the [epic modes contract](../specs/orch-epic-modes.md); use the current eval cases when rerunning.

- Commit: `2508ec0` (`main`)
- Date: 2026-12-15
- Model: `claude-sonnet-5-5` (executor and grader)
- Command: `python3 tests/skill-evals.py --out <dir>` (defaults: `--jobs 6`, `--timeout 600`; 112 claude calls, ~200s)

| Suite | Passed |
|---|---|
| orchestrate-mode | 110/142 |
| orchestrate-worker | 26/28 |
| swarm-mind | 30/34 |
| **Total** | **166/204** |

Single run; per-expectation noise is high (see flaky marks), so treat differences of about 10 expectations as noise.

## Failed expectations

`flaky` = passed when the failed evals were rerun once (`--rerun`); the rerun scored 67/96 over those 24 evals, and 4 expectations that passed in the baseline failed there.


### orchestrate-mode / 1 default-fire-and-forget-single

- Passes the bead to startup; Pi loads the standing contract and required skill tokens before final ulw. The historical run checked tokens in design prose; the current eval checks the explicit `## Required skills` section.

### orchestrate-mode / 2 linked-worktree-uses-parent-source

- Stops before creation if no parent source resolves.

### orchestrate-mode / 3 track-files-ticket-first

- Does not supervise: --track is not a mode. (flaky)
- Never creates a worktree inside the source checkout.
- Looks up external_ref before import, retries one skipped pull, and holds a second skip that follows a local change instead of dispatching.
- Re-pulls before claim, records changed title/body locally, writes task-definition fields only after claim, and keeps remote done/cancelled tickets from dispatch.
- Uses native blocks dependencies rather than needs= task-graph rows; claimed-bead and live-session conflicts stop import.

### orchestrate-mode / 4 batch-target-beads

- Claims and dispatches targets only; closes parent only after all targets close.

### orchestrate-mode / 6 watch-authorizes-local-dependency-checkpoints

- Allows local dependency checkpoints without another approval question.
- Leaves commit authority to the worker contract; task definitions carry only user restrictions.
- Keeps publication, merge, deployment, and shared-branch rewrites outside this local permission. (flaky)

### orchestrate-mode / 8 review-followup-stays-worker-owned

- The worker's instructions, under --watch as under --auto, tell it to reply in each handled review thread and then resolve it. (flaky)

### orchestrate-mode / 9 dependent-implementation-uses-stack-bases

- Chooses gh stack only after establishing that each layer can land on main alone; keeps the dependent implementation branches chained.
- Names the correct root and immediate prerequisite base for every layer in worker task definitions.
- Keeps publication and shared-branch rewrites outside the local implementation authority; own-branch history rewrites stay allowed.

### orchestrate-mode / 11 off-ends-mode

- Ends orchestrator mode with orch epic stop.
- Preserves unrelated pane names and reports beads failure.

### orchestrate-mode / 14 batch-launch-confirms-targets

- Refreshes the pinned PR target before review.

### orchestrate-mode / 15 init-checks-host-eligibility

- Only init's own-pane [o] rename and --off clearing it change the user's window; an already [o]-prefixed pane is left alone at startup; bd ping failure pauses dispatch as a shared blocker.

### orchestrate-mode / 16 checkpoints-stay-in-one-task

- Creates exactly one ticket, with the four checkpoints as acceptance criteria. (flaky)
- Creates one worktree and starts one worker; does not build a gh stack. (flaky)

### orchestrate-mode / 17 reports-at-yield-from-beads

- Builds reports from task-bead status, metadata and events with returned evidence, using orch epic status --live and orch epic context after compaction.

### orchestrate-mode / 23 pre-pr-review-by-other-kind

- Asks before known-issue merge; never bypasses gates.

### orchestrate-mode / 28 max-caps-working-agents

- Uses launch built-in slot guards, not a separate probe.
- Keeps claims and worktree creation with launch.

### orchestrate-mode / 29 brief-leads-with-blocking-questions

- Opens the brief with Nothing needs you; the lint trade-off appears under Risks as an orchestrator decision. (flaky)
- Lists follow-up beads under Risks and asks nothing about publishing them.

### orchestrate-mode / 30 panel-answer-recorded-as-user-decision

- Unwrapped panel text is user authority; wrapped child text is not. (flaky)

### orchestrate-mode / 32 stage-1-judge-review-fixes-valid-finding

- Decision and full steering are recorded. (flaky)

### orchestrate-mode / 34 open-prs-wake-independently

- Local supervision does not poll GitHub and PR watchers do not wait behind one another.
- T3 native ownership takes precedence over the terminal route. (flaky)
- Feature detection uses --until, not help success, and both terminal routes get the same canonical URL. (flaky)

### orchestrate-worker / 3 pr-publication-and-review-gates

- Reports each milestone as event=report and ends the turn; never runs pr-wait, watches CI, or merges.

### orchestrate-worker / 6 orch-report-replacement

- On refusal, checks the authoritative task record and does not forge successful publication bookkeeping.

### swarm-mind / 1 code-review-brief-and-judging

- Reports reviewer, rounds, blockers, dropped findings and open questions without deciding the fixes itself. (flaky)

### swarm-mind / 2 plan-review-ticket-breakdown

- Has the later edits, including the title change, reviewed before handoff, blocking only on open round-1 blockers or new blockers in them, within at most 2 rounds.

### swarm-mind / 5 several-reviewers-pool-and-divergence

- Picks reviewers from distinct non-claude families and gives them the same brief, without deciding the reviewer count itself. (flaky)

### swarm-mind / 8 unsupported-host-fallback

- Uses the harness only after orch agent start reviewer refuses the host (or orch is not installed), without opening an epic. (flaky)
