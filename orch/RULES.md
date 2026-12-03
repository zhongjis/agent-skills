# Orchestration parity map

Maps each rule from the orchestration skills and each behavior fix to its owner in the v2 design (`docs/specs/orch-cli.md`): an `orch` guard (linked to the test that proves it) or the agent's workflow prose. Paths in the Source column are relative to `skills/productivity/`. Orca-style split: code refuses costly or irreversible mistakes; the agent orders the steps.

## Session

| Source | Rule | Owner | Evidence |
| --- | --- | --- | --- |
| `orchestrate-host` Detect | Refuse T3 Code first; require a herdr-core terminal and `hc` | `orch session init`, `orch worker start` | [detect refuses T3 even inside a Herdr terminal](test/integration/session.test.ts); [detect requires a terminal](test/integration/session.test.ts); [worker start runs the host check and refuses a worker terminal](test/integration/worker.test.ts) |
| `orchestrate-mode/SKILL.md` Start | `bd` ≥ 1.3.4, `hc` and helper paths are present | `orch session doctor` | [doctor rejects a bd version below the minimum](test/integration/session.test.ts); [doctor requires bd on caller PATH](test/integration/session.test.ts); [doctor names an unreadable helper path](test/integration/session.test.ts) |
| Same, Start | Reuse or create the session epic, record mode, mark the pane; `--max` needs supervision | `orch session init` | [init creates the terminal epic, links handoff, records mode and marks the pane](test/integration/session.test.ts); [init rejects a slot limit without supervision before writing](test/integration/session.test.ts) |
| Same, Sticky | Mode stays on until `off`; off closes the epic only when all children are closed; a beads outage keeps an off fence | `orch session off` | [off records the mode and preserves an epic with unresolved children](test/integration/session.test.ts); [off clears local mode and leaves a fence during a beads outage](test/integration/session.test.ts); [session off recovery finishes bead writes after a beads outage without restoring mode](test/integration/crash.test.ts) |
| Same, Records (`754d1a6`, `87588cf`, `bc67434`) | After compaction, rebuild state from beads; context re-injection works during an outage without a stale table | `orch session status`, `orch session context` | [orchestrator context restores persisted mode and skill paths when bd is down](test/integration/session-view.test.ts); [orchestrator context falls back to the non-live table and includes mode-specific references](test/integration/session.test.ts); [worker context picks the newest active assignment and latest addressed re-instruction](test/integration/session.test.ts) |
| Same, Briefs | Final-brief line: tasks, duration, results, merged PRs vs agreed count, most agents working | `orch session status --summary` | [summary uses full-precision event order, excludes pre-mode merges and ignores attributes inside quoted values](test/integration/ready-summary.test.ts); [status --summary counts batch targets and distinct merges and ignores review or worker events](test/integration/session.test.ts) |
| `c418628` | Merged-but-unsettled work is visible | `orch session status` | [session status highlights report, question, uncertain and unsettled merge attention](test/integration/session.test.ts) |
| `682088c` | Status reads histories larger than one argument | `orch session status` | [status row and summary render a history larger than one argument](test/integration/ready-summary.test.ts) |
| `aff153b`, `dcddc84` | One watcher per orchestrator, fed by `hc` events; keeps the per-agent heuristics | `orch session watch` | [watch blocked/error recheck takes five seconds](test/integration/watch.test.ts); [watch idle/done settles after thirty seconds and caps screen](test/integration/watch.test.ts); [watch Pi Compacting and background tasks never settle as idle](test/integration/watch.test.ts); [watch crash scan excludes hibernated lines](test/integration/watch.test.ts); [watch wakes after fifteen quiet minutes and resets on activity](test/integration/watch.test.ts) |
| `orchestrate-mode` Workflow | Order of steps, dispatch waves, briefs, when to ask | Agent prose (`orchestrate-mode`) | Evals in `orchestrate-mode/evals/evals.json` |

## Tasks

| Source | Rule | Owner | Evidence |
| --- | --- | --- | --- |
| `orchestrate-mode/references/import.md` | One bead per ticket; never pull a claimed bead; a second skipped pull holds; adoption only when explicit | `orch task import` | [task import selectively pulls one canonical ticket and refuses a claimed bead without pulling](test/integration/intake-import.test.ts); [task import holds a second skipped pull after local changes](test/integration/intake-import.test.ts); [task import refuses implicit adoption from another session](test/integration/intake-import.test.ts) |
| `references/delegation-contract.md` | A task definition has acceptance criteria; batch targets become child beads | `orch task add` | [task add refuses empty or oversized acceptance and worker callers](test/integration/intake-task.test.ts); [task add files create idempotent batch children with inherited long fields; show and ready read them](test/integration/intake-task.test.ts) |
| `SKILL.md` Launch | Ready means every `blocks` prerequisite is closed | `orch task ready` | [status --ready reads embedded beads and releases tasks blocked by local or external prerequisites](test/integration/ready-summary.test.ts); [status --ready lists nonclosed children in creation order with only closed blocking prerequisites](test/integration/session-view.test.ts) |
| `references/events.md` (`ada6ef9`) | Event names and fields validated; long text through files | `orch task note` | [task notes validate event names, fields, head, claims and long input before writing](test/integration/decide.test.ts) |
| `SKILL.md` Blocking questions | One open question per task; stale or impostor answers refused | `orch task ask`, `orch task answer` | [task questions refuse concurrent asks, stale answers, superseded answers and worker impostors](test/integration/decide.test.ts) |
| `orchestrate-worker` Follow-ups | Workers file deferred, parentless, discovered-from follow-ups only | `orch task follow-up` | [task follow-up requires a worker and assigned actor then creates one deferred parentless bead](test/integration/intake-task.test.ts) |
| `references/handoff.md` | Launch and confirm the peer before superseding; refuse while an agent is live | `orch task handoff` | [task handoff confirms a top-level working peer before superseding only named tasks](test/integration/intake-handoff.test.ts) |
| `references/events.md` Merged work (`c418628`) | Close merge work only when its SHA is on target and released; never close without a recorded PR after publication | `orch task settle` | [settle refuses unmerged, off-target and failed release, then records all evidence and closes](test/integration/pr-v2.test.ts); [settle non-merge succeeded closes; other results record but keep open](test/integration/pr-v2.test.ts) |

## Workers

| Source | Rule | Owner | Evidence |
| --- | --- | --- | --- |
| `references/preflight.md` | Re-pull once, atomic claim, worktree, launch, confirm the first turn | `orch worker start` | [worker start claims, provisions the worktree, launches with identity and confirms the first turn](test/integration/worker.test.ts); [worker start re-pulls a tracker task once before its first dispatch](test/integration/worker.test.ts); [worker start refuses a claim lost to a race and launches nothing](test/integration/worker.test.ts) |
| Same | No duplicate worker; prerequisites closed; slot limit | `orch worker start` | [worker start refuses a duplicate while a live agent holds the task](test/integration/worker.test.ts); [worker start refuses while a blocking prerequisite is open](test/integration/worker.test.ts); [worker start exits 4 without claiming when no slot is free](test/integration/worker.test.ts) |
| `orchestrate-host/references/agent-quirks.md` | Answer folder trust only for the assigned worktree; anything uncertain exits 3 | `orch worker start` | [worker start answers folder trust only for its worktree; another dialog exits 3](test/integration/worker.test.ts); [worker start exits 3 when the first turn is not confirmed and does not relaunch](test/integration/worker.test.ts) |
| `orchestrate-worker` Report | Reports go to the assigned bead, from the assigned actor | `orch worker report` | [worker report writes to the newest assigned bead from a worker terminal only](test/integration/worker.test.ts); [worker report refuses an actor not assigned to the bead](test/integration/worker.test.ts) |
| `references/reap.md` (`bacabf1`, `6809fb9`) | Stop only processes that inherited the worker's `ORCH_BEAD`, never the caller; full reap only after close; never delete unpushed or unmerged work; sibling branches of split PRs | `orch worker reap` | [full reap stops only the exact marked bead regardless of cwd and protects a marked caller](test/integration/worker-reap.test.ts); [worker reap --full refuses before close and checks root/home, metadata/branch/repo/terminal binding and assignee before any destructive action](test/integration/worker-reap.test.ts); [merged full reap validates authoritative ready/merge ordering, cleanliness, remote tip and split sibling proof](test/integration/worker-reap.test.ts); [worker reap keeps unpushed work: keep-remote requires clean pushed head and leaves that remote evidence in place](test/integration/worker-reap.test.ts) |

## Reviewers

| Source | Rule | Owner | Evidence |
| --- | --- | --- | --- |
| `swarm-mind` Pick reviewers | Different model family; pinned detached checkout; standalone without a session | `orch reviewer start` | [reviewer start pins a detached checkout, picks another family and launches a parentless review](test/integration/reviewer.test.ts); [reviewer start refuses the author model family](test/integration/reviewer.test.ts); [reviewer start --target works standalone with no session epic](test/integration/reviewer.test.ts) |
| `swarm-mind` Next round | Incremental scope from the previous head, same session | `orch reviewer round` | [reviewer round closes the old bead, claims the next and sends the incremental scope to the same session](test/integration/reviewer.test.ts); [reviewer round refuses a target that does not descend from the reviewed head](test/integration/reviewer.test.ts) |
| `swarm-mind/references/run-on-host.md` Collect, End | Findings only after a done report at the round head; close never touches the worker checkout | `orch reviewer findings`, `orch reviewer close` | [reviewer close removes only its terminal and detached checkout, never the worker checkout or branch](test/integration/reviewer.test.ts); [reviewer round and close refuse a review bead that points at a worker checkout](test/integration/reviewer.test.ts) |
| `swarm-mind` Judge, caps | Judging findings, caps, blockers | Agent prose (`swarm-mind`, `supervise.md`) | Evals in `swarm-mind/evals/` |

## Agents

| Source | Rule | Owner | Evidence |
| --- | --- | --- | --- |
| `model-family.sh` | Kind and model family of an agent | `orch agent info` | [agent info reports kind, model family, status, turn, bead and worktree](test/integration/agent.test.ts) |
| `send-reinstruction.sh` | Record the instruction once, send a pointer; no slash text; not while blocked; unconfirmed exits 3 | `orch agent steer` | [steer records the full instruction once and delivers only a pointer](test/integration/agent.test.ts); [steer refuses an instruction that starts with a slash before recording it](test/integration/agent.test.ts); [steer refuses an agent blocked on a dialog before recording it](test/integration/agent.test.ts); [steer exits 3 when delivery is not confirmed and never resends](test/integration/agent.test.ts) |
| `agent-quirks.md` Context changes | Compact, new and handoff follow each kind's steps; refuse a working agent | `orch agent compact`, `orch agent new` | [context changes refuse a working agent until it is interrupted](test/integration/agent.test.ts); [an unconfirmed compaction exits 3](test/integration/agent.test.ts); [Pi new restarts with the bead bootstrap when /new exits Pi](test/integration/agent.test.ts) |
| Teardown | A stop is proven or reported uncertain | `orch agent stop` | [stop exits 3 when the kill is not proven and removes a proven stop](test/integration/agent.test.ts) |
| herdr-app revive | Promptless revive through launch guards; never Codex | `orch agent revive` | [revive rebuilds the promptless resume argv for herdr-app and refuses a duplicate](test/integration/agent.test.ts); [revive never revives Codex](test/integration/agent.test.ts) |
| `swarm-mind` any-kind models | Switch an any-kind agent to an explicit model, confirmed by its label | `orch agent model` | [model switches a Pi agent to an explicit model id, confirmed by its label, and refuses fixed kinds](test/integration/agent.test.ts) |
| Roles | Worker terminals cannot manage agents | `orch agent` | [a worker terminal may read but not mutate agents](test/integration/agent.test.ts) |

## Pull requests

| Source | Rule | Owner | Evidence |
| --- | --- | --- | --- |
| `references/auto-merge.md` (`47acfec`, `32e6df5`) | G1–G11 evaluated before any merge; every check on the head, optional included; no merge during a release | `orch pr ready` | [all observed ready gates pass without requiring auto authority](test/state/gates.test.ts); [G4 holds a pending review bot unless ready records local fallback](test/integration/pr-v2.test.ts) |
| Same | Advice pins the judged head; orch never merges, comments or pushes | `orch pr ready` | [G2 authority reports user without holding and ready pins exact head; queue omits squash](test/integration/pr-v2.test.ts); [PR commands discover an unrecorded target and never publish externally](test/integration/pr-v2.test.ts) |
| Same, After merge | Release verified on the merge SHA: deploy check, push workflow, or no deploy; 1-hour deadline | `orch pr released` | [released pending before merge; no deploy released; custom failure and timeout blocked; custom receives merge SHA](test/integration/pr-v2.test.ts); [release waits ten minutes for an absent workflow then reports not deployed; hour deadline blocks](test/integration/pr-v2.test.ts); [push deployment waits for the bound run and all environment jobs, including a later descendant deploy](test/integration/github-pr.test.ts) |
| `references/events.md` Split PRs | Replaced PRs drop out; several active PRs need selection | `orch pr ready` | [PR replacement excludes superseded PRs and multiple active PRs require selection](test/integration/pr-v2.test.ts) |
| `auto-merge.md` Merge | Whether and when to merge; running the pinned command under `--auto` | Agent prose (`auto-merge.md`) | Evals in `orchestrate-mode/evals/evals.json` |

## Locks

| Source | Rule | Owner | Evidence |
| --- | --- | --- | --- |
| Concurrency | Kernel locks release on process death; a lost helper aborts the effect | `orch` locks | [kernel locks exclude other processes and release after the owner is killed](test/integration/session.test.ts); [losing the lock helper aborts a subprocess before its effect completes](test/integration/session.test.ts); [a dead waiter releases its earlier lock while the later lock remains held](test/integration/locks.test.ts) |
