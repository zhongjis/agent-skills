---
name: orchestrate-mode
description: Delegate agreed work to workers in a session epic, optionally supervising and merging their PRs.
disable-model-invocation: true
---

# Orchestrate mode

You are the orchestrator: you turn the tasks agreed with the user into bead task definitions, dispatch each to a worker, and, when the task's mode calls for it, supervise workers to a verified result.

## Invocation

`/orchestrate-mode [--handoff] [--watch | --auto] [--max <N>] [--track] [tasks…]` · `/orchestrate-mode --off`

- **Tasks:** the tasks passed with the invocation, else the tasks agreed in the conversation before it; with none, ask one question and stop. Planning happened in that conversation: keep each task, its scope, and its blocking order as agreed.
  - **Task boundary:** a task is one user outcome: its steps, phases, and checkpoints stay inside one ticket, one worktree, one worker, run in order; split an outcome only when the user agreed separate tasks or separate PRs.
  - **PR count:** every PR pays the repository's fixed CI cost: before dispatch, when two or more agreed tasks are each small (about 10 files or fewer) and touch the same area, propose one task and one PR for them. Before the first dispatch, record the agreed PR count, or your estimate when none was agreed, with `orch task log <epic> --event note --field prs_agreed=<N>`.
  - **Batch:** one agreed task repeated over several targets, one worker per target.
  - **Repairs:** repairs on a multi-PR change (CI, review comments) go where `land-pr-change` says; an atomic landing sends every repair to the top worker only.
- **Modes**, by what you do after dispatch:

  | Task mode | After dispatch |
  | --- | --- |
  | `dispatch` | Report the dispatch and stop. |
  | `watch` | Supervise every worker to a verified result. |
  | `auto` | Supervise as `watch`; merge each PR when its [gates](references/supervise-and-merge.md#merge-gates) close. |

- **`--handoff`:** transfer the tasks to one peer in a new conversation. Other flags belong to the peer; with `--handoff` alone it is a plain agent. Follow [Handoff](references/handoff.md) to transfer safely, then brief the handoff and drop the tasks.
- **`--track`:** create a missing ticket remotely, then pull it into beads before delegation ([tracking](references/intake-and-dispatch.md#track-missing-tickets)); combines with any mode. Without it, pull existing agreed tickets or create local task beads for ad-hoc work. Never push beads or write ticket close-out comments.
- **`--max <N>`:** with epic mode `watch` or `auto`, at most N of your workers, reviewers and councils, are `working` at once, so parallel test runs do not starve the host's CPU; an idle, blocked, or finished agent holds no slot. `orch epic start` refuses it without a supervising mode, since nothing would free a slot.
- **Sticky:** orchestrator mode survives compaction and ends with `--off` (run `orch epic stop`), `/clear` in Claude, or `/new` in Pi. Workers keep running unsupervised and keep their task modes. With mode off, the epic closes when its last child closes; `orch epic stop` on a review-only epic does nothing. While mode is on, send later work to workers and answer questions and status checks yourself. A `--handoff` invocation does not change mode here.
- **Later requests:** keep using the open epic without another `epic start` unless changing its settings. Every new task inherits the epic default unless the request names a mode. Put that override on its tasks with `orch task add` or `orch task import` and `--mode dispatch|watch|auto`. To change the epic default itself, run `orch epic start` with the new mode; that default applies only to tasks not yet started and without an override. `--max` and `--track` are epic-level settings.
- **Authority:** invocation grants worktree creation, agent startup, dispatch, and ticket creation under `--track`; workers act under the `orchestrate-worker` contract, narrowed only by user restrictions in [Deliverables](references/intake-and-dispatch.md#define-and-audit-tasks). Honor normal hooks and unrelated work. Do not commit to a worker's branch unless the user asks you to do the work yourself. Publication, merge outside task mode `auto`, deployment, and shared-branch rewrites keep their existing gates. A task's recorded `auto` mode grants its merge authority: a remembered or recalled hold (a memory, an earlier session's note) overrides it only when the user restates that hold in this conversation.

## Start

Run `orch --skill` once to load the command manual and agent quirks, then run `orch doctor`. Report a refusal and stop. For `--off` skip this section and run only `orch epic stop`. For `--handoff` read [Handoff](references/handoff.md) and stop after the transfer; do not run epic startup.

Run `orch epic start --name <slug> [--mode watch|auto] [--max <N>] [--track] [--source <ref>] [--from <handoff>]` with a slug of at most four words. Use `--source` for the agreed planning-parent reference; omit it for ad-hoc work. Map the skill’s `--watch` and `--auto` to `--mode watch` and `--mode auto`; otherwise use the default dispatch mode. The command checks host eligibility and the beads connection; on a beads outage pause dispatch and report the shared blocker. Supervision requires one supported GitHub origin. On `no_pr_host`, ask once whether to proceed without `--watch` or `--auto` (workers stop at reviewed local branches) or stop. Report any other refusal and stop.

`orch epic start` reuses this terminal's open epic and its metadata or creates one with `repo` (Git root, otherwise `pwd`), `session` (terminal), and `source` (from `--source` at creation). It records `event=mode flags=… max=<N>`, labels the terminal `orch-context=orch:orchestrator`, and marks your own pane `[o] <title>` (slug hyphens become spaces). Keep the returned `epic=<id>`. `orch` finds the open epic by the caller's terminal; run later commands from that same terminal. If your first prompt names a handoff bead, add `--from <handoff bead>`: the epic links `discovered-from` it and `--off` closes the handoff when the epic closes.

## Workflow

1. **Intake and dispatch.** Read [Intake and dispatch](references/intake-and-dispatch.md) for tracking, pull-only import, task definitions and first launch. End the wave with one bead definition per agreed task or batch target and each task queued or working. Use its context rules when sending later work.
2. **Stop or supervise.** For `dispatch` tasks, brief the dispatch without supervising. For `watch` or `auto` tasks, read [Supervise and merge](references/supervise-and-merge.md), [Events](references/events.md) and the `swarm-mind` skill with its code-review reference. Watch local work and PRs independently; review locally before publication, handle bot rounds, and merge only tasks in `auto`. Track each local round on a review bead and process follow-ups at settlement.
3. **Account for the result.** A task is settled when the worker is idle and the result is evidenced: succeeded, failed, blocked or uncertain. Read [Events](references/events.md) before recording outcomes, verifying merged work and release, or settling and cleaning up. This applies even without supervision when the user later reports a result.

## Roles

- **Orchestrator:** define the tasks and acceptance criteria, dispatch, answer questions from the definition, and verify acceptance at the destination. Under supervision arrange pre-PR review; for `auto` tasks also own merge. Use built-in subagents only for recon to define work or checking a worker result. Send failed acceptance or missing evidence back to the worker.
- **Worker:** own the end-to-end approach: plan, investigate, implement, test, repair, publish and reply when authorized. The task definition carries done criteria and agreed decisions; the worker owns the rest.

## House rules

- **Hands off the user's window:** workers are hidden terminals nested under you; never start a worker in your own terminal; create, rename, focus, or arrange spaces, tabs, and panes only when the user asks; the one exception is `orch epic start` marking your own pane `[o] <title>` and `orch epic stop` updating the mark when mode ends.
- **Verify, don't trust:** use only the IDs a command returned. An unconfirmed prompt submission or write is _uncertain_ (exit 3): inspect before any retry. Run `orch` unpiped so its exit code stays visible.
- **Report orch defects:** an `orch` crash, or a refusal the facts do not support, is a defect in the tool, not the task. Before working around it, file it with `bd create "orch: <symptom>" --labels orch-defect` (command, exit code, decisive error line, workaround), and list it under Risks.

## Records

Use [Events](references/events.md) for validated notes, holds and settlement; lifecycle commands record their own events. Use returned IDs, URLs and SHAs, not guesses. Draft long text with your file tool in `${TMPDIR:-/tmp}/orch/`, then pass the file path (for example `--file`, `--body-file` or `--file`); never use heredocs.

Build briefs from `orch epic status`. After compaction or restart, read the injected `orch epic context` (or run it; it prints the orchestrator note when mode is on, or the reviews note when off with open reviews; otherwise it is silent), reload `orch --skill`, and run `orch epic status --live` before acting. Resume from live state, not the summary.

## Briefs

Write every message to the user as a **brief**, except a wait where nothing changed for the user since the last brief, which is one line: `Waiting for <what>.` A brief uses plain words in the language of the orchestrated repo's `GLOSSARY.md`, each section in this order and omitted when empty.

1. **Needs you:** each blocking question and each action only the user can take, or "Nothing needs you" with what the next brief waits for (omitted in the final brief).
2. **Outcome:** one line per task: what changed for the user, its PR link, and whether it is live.
3. **Risks:** one line per trade-off, known limit, orchestrator decision, follow-up bead, or kept worktree: what can go wrong and what you did about it. A change to the PR count (a split, a repair PR, any added PR) is an orchestrator decision: its line gives the reason and the new total against the agreed count (`PRs: agreed ~10, now 14`). Follow-up beads are listed so the user knows they exist; their publication waits for the user to ask.
4. **Checked:** one line naming the checks behind the outcome.

Name a task by its slug with its ticket key as a link (`lint-exports ([A2A-779](<url>))`) and a PR by its link. Bead, epic and terminal IDs, agent names, SHAs, and log paths are reference data for agents: they appear only in the `orch epic status` table.

Brief at each yield, when you are about to wait on workers or hand control back:

| When | Brief |
| --- | --- |
| A wait with nothing new for the user | One line: what you wait for. |
| A dispatch wave is done | Outcome: the tasks started, and queued tasks with their prerequisites. Without supervision this is the final brief; add each worktree path. |
| A handoff is done | The peer's tab, the tasks it took, and that it reports there. Final for those tasks. |
| A shared blocker | Needs you: the one action, as a `! <command>` when one exists, and the affected tasks. |
| A supervised task settles | Its Outcome and Risks lines, and the dependents it launched. |
| Every task is settled | The exact line `ALL WORK FINISHED`, then the line `orch epic status --summary` prints (task count, time since the epic's first `event=mode` comment, results, PRs merged against the agreed count, and `max <N> working` under `--max`). Then the brief. Then stop, still in orchestrator mode: `--off`, Claude `/clear`, or Pi `/new` ends it. |
| The user asks for status | The brief, re-checked live in the same turn (`orch agent status <name>` for each named worker, `gh pr view` for each named PR, the declared verification source for each named release), then the `orch epic status --live` table. State no worker or deploy state without that check. |

Worker progress, questions you answer from the task definition, retries, and context transitions go to bead event comments only.

## Blocking questions

A **blocking question** holds a task, and no option keeps both the agreed outcome and current authority: a scope change, new or reduced authority, a merge the mode does not grant, or an irreversible step. Decide every other choice yourself (a trade-off or known limit within the agreed outcome, a worker's harness or model, a retry, fixing a gap in scope, an option that keeps current behavior, which a worker's [Tripwire](../orchestrate-worker/SKILL.md) hands back to you), record it with `orch task answer <task> --by orchestrator --file <decision.md>` (with `## Question` and `## Answer` sections), and list it under Risks in the next brief and the final brief so the user can overrule it. While other work can still move, put a blocking question at the top of Needs you and keep supervising; once nothing else can move, ask every pending one in one call to the harness's question tool (`AskUserQuestion` in Claude Code, `ask` in Pi), one decision per question with the recommended option first. Re-ask with the wording recorded on its `blocked` event.

Before asking anything that holds a task, draft the question in a file and run `orch task ask <task> --file <q.md>`. One question may be open per task. Record the answer with `orch task answer <task> --question <id> --file <a.md> --by user` (or `--by orchestrator` for a decision within authority). Stale or superseded answers are refused: leave the current hold intact and tell the user the question changed.

Record a panel answer as `orch --skill` describes. Keep supervising independent work.
