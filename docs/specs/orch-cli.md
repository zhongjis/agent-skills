# Spec: `orch` orchestration CLI (v2)

> Superseded by the [orch v3 simplification spec](orch-v3-simplification.md). This document records the earlier design.

Status: approved design, replacing the scheduler-based revision. Design page reviewed by Copilot (`gpt-5.3-codex`) in three plan-review rounds; round 3 approved. The file-input convention was added after that review.

## Problem Statement

Orchestration today is skill prose plus 17 bash scripts in `skills/productivity/orchestrate-host/scripts/`. The scripts mostly work; recurring failures came from missing guards and lost state:

- Merges ran while a gate was still open, because the checklist lacked rules (failed optional checks, running releases) (`47acfec`, `32e6df5`).
- Merged work was not settled outside `--auto`, leaving dependents stuck (`c418628`).
- Sibling branches of split tasks and non-merge work were not reaped (`bacabf1`, `6809fb9`).
- Per-agent background watchers were killed by memory guards (`aff153b`, `dcddc84`).
- Event fields broke on shell splitting or argument-length limits (`ada6ef9`, `682088c`).
- The orchestrator dropped out of mode or misread state after compaction (`754d1a6`, `87588cf`, `bc67434`).

The previous `orch` revision made the whole workflow deterministic with a step scheduler (`orch next`), judgment requests and intent receipts. It was judged over-engineered: one call could run up to about a dozen effects across `bd`, `git`, `hc` and `gh`, including a merge.

## Goals and Constraints

- Follow Orca's split (stablyai/orca): code makes each **building block** safe; the **workflow order** stays in `orchestrate-mode` prose, and the agent decides it. No step scheduler.
- Code refuses only mistakes that are costly or cannot be undone, or that caused a past failure. Cheap ordering mistakes become visible in `orch session status`.
- **Advisory for anything other people see.** `orch` writes only to its own records: beads, worktrees and agent terminals. It never merges or comments, and pushes only to delete a settled task's own merged branches during cleanup. `orch pr ready` advises; the agent runs `gh`/`git`.
- **Long input goes through files.** No command needs a long or multiline shell argument.
- Platforms: Linux (aarch64, x86_64) and Apple-silicon macOS. `bd` (≥ 1.3.4) and `hc` come from `PATH`; the flake wrapper bundles `git`, `gh`, `jq`, `python3`, `bash`, `coreutils`.
- Never invoke subprocesses through a shell (argv arrays only).
- `herdr-app` mods keep parsing existing event comments and labels.

## Solution

A standalone TypeScript CLI in `orch/`, run on Bun with `@stricli/core` and shipped as a `bun build --compile` binary, exported as `packages.<system>.orch` with `checks.<system>.orch`. Five nouns plus a shared `agent` noun, each with verb subcommands:

```text
orch session  init|off|status|watch|context|doctor
orch task     import|add|show|ready|note|ask|answer|settle|follow-up|handoff
orch worker   start|report|reap
orch reviewer start|round|findings|close
orch agent    <name> info|read|steer|compact|new|handoff|interrupt|stop|revive|model
orch pr       <task> ready|released
```

Every command rebuilds what it needs from live sources (`bd`, `hc ls/get`, `git`, `gh`), so compaction cannot desync it. There is no persisted state column, cursor or receipt store.

## Command Contracts

Roles: **O** orchestrator terminal, **W** worker or reviewer terminal (labelled `orch=<owner>`), **S** standalone caller (`swarm-mind`) with no session, **UI** `herdr-app`. A W terminal may run only `worker report`, `task follow-up`, and read-only commands; everything else is refused with `role_denied`.

**Host check** (ports `detect-host.sh`): refuse when `T3_MCP_URL` is set; require `HC_TERMINAL_ID` and `hc` on `PATH`. Runs first in `session init`, `worker start`, `reviewer start`, and `task handoff`. `session context`, `agent revive`, and `session doctor` need only `hc` on `PATH`.

Exit codes: `0` success; `1` refused (message names the guard); `2` usage error (any invalid argument, including a repeated scalar flag; parse errors end with `run: orch <route> --help`); `3` uncertain (an effect may or may not have happened; never retried automatically); `4` no free slot under `--max`; `6` pending (`reviewer findings` before the reviewer reported; keep watching); `7` not installed (a launched agent exited 127 before confirming; its terminal is removed and a review claim released). Every `<noun> <verb> --help` prints that verb's usage and runs nothing. Intake keeps `5` (duplicate `external_ref`) and `13` (bead changed identity or was claimed during the pull).

### `orch session`

| Command | Effect | Guards |
| --- | --- | --- |
| `init <slug> --mode "<flags>" [--from <handoff>]` | Reuses this terminal's open session epic or creates one (metadata `repo`, `session`, `source` from `ORCH_SOURCE`); records `event=mode flags=… max=<N>`; marks the pane `[o] <title>`; sets label `orch-context=orch:orchestrator`; prints `export ORCH_EPIC=…` and `export ORCH_MAX=…`/`unset ORCH_MAX` | Host check; `bd ping`; with `--watch` or `--auto`, exactly one `github.com` origin (`no_pr_host` otherwise, before any write; GitHub Enterprise is not supported); `--max` needs `--watch` or `--auto`; refused from W |
| `off` | Records `event=mode flags=--off`; clears label and `[o]`; closes the epic only when every child is closed; closes linked handoff beads; prints `unset` lines. A beads outage keeps a local off-fence so a retry finishes the beads writes | Refused from W |
| `status [--live] [--summary] [--all-sessions]` | Task table from the epic and children (status, metadata, latest event) plus **needs attention**: merged but unsettled, report waiting, blocked, agent idle with no report, open questions, uncertain effects. `--summary` prints the final-brief line: tasks, duration, results, merged PRs vs `prs_agreed`, the `--max` cap | Read only |
| `watch [--terminal <name>…] [--bead <id>…] [--timeout <dur>]` | One watcher: an `hc events --label orch=<caller>` stream (resubscribed with backoff), beads polled every 10 s, open PRs (`pr-wait --once`) and releasing PRs polled every 60 s. Exits with `wake <reason> <target>` plus a capped screen tail. Keeps `watch-agent.sh`'s heuristics: blocked/error recheck after 5 s, idle/done settle after 30 s (skipping terminals already effectively settled in a session baseline), Pi `Compacting` and `bg` label / `◉ N bg tasks`, crash scan excluding `hibernated`, 15-minute quiet. A non-epic bead (task or review) wakes only on a status change or an `event=report` comment, not on notes or other comments. A working agent's screen change never wakes; the screen only feeds the quiet clock and excerpts. Standalone `--bead` without `--terminal` also watches the terminal of the bead's `w-*`/`r-*` assignee when one exists; passing `--terminal` restricts watched terminals while `--bead` still watches bead and PR wakes. Standalone with `--terminal` needs no epic | Read only |
| `context orchestrator\|worker` | Text re-injected after compaction (replaces `compact-context.sh`, `worker-context.sh`). Silent with exit 0 when no context applies | Read only |
| `doctor` | Checks `bd` ≥ 1.3.4, `hc`, helper paths | Read only |

### `orch task`

| Command | Effect | Guards |
| --- | --- | --- |
| `import <tracker-url> --key <key> [--blocker] [--adopt <epic>]` | Pulls one ticket into its task bead (found by `external_ref`), parents it under the epic. Under `--track` the agent first creates a missing ticket itself, then imports it | One bead per ticket; never pulls a claimed bead; second skipped pull holds the bead; adoption only on explicit `--adopt` for a dead session ; `--key` at most 30 characters |
| `add --file <task.md> [--key <slug>]` | Creates an ad-hoc task bead (or a batch parent plus `## Targets` children) from `##` sections. The key names worker, branch and worktree: `--key`, else the title slug cut at a word boundary to 30 characters | Refuses empty `## Acceptance`; keys (including `<key>-<target>`) longer than 30; a key already used under the epic by a different title |
| `show <task>` / `ready [--epic <id>]` | One task; children whose `blocks` prerequisites are all closed | Read only |
| `note <task> <event> [k=v…] [--file <path\|->]` | Records a validated event comment as `o-<terminal>`. Allowed: `note`, `queued`, `blocked` (not `needs-user`), `ready` (head after a bot round or local fallback), `claims` (claims audit for a head), `decided` (orchestrator decision) | Event name and field validation; `k=v` values single-line and ≤ 200 chars |
| `ask <task> --file <q.md>` | Records `blocked reason=needs-user` with a question ID and holds the task | One open question per task |
| `answer <task> --question <id> --file <a.md> [--by user\|orchestrator]` | Records `decided` for that question and releases the hold | Stale or superseded question refused; worker-authored comments cannot impersonate a question |
| `settle <task> --result succeeded\|failed\|blocked\|uncertain [--file <evidence.md>]` | For `succeeded` on merge work records one `merged` record per PR (`merged_sha`, landed `head`, `target`) and `released`, closes the bead as its claimant (the dispatched worker keeps its claim until then; batch parent closes when all targets close), then records `settled`. Then cleans up: closes the task's open review beads and reviewers, and runs `worker reap --full <branch>` after `succeeded` on merge work (a recorded PR) or `--keep-agent` otherwise (a local task's branch and worktree are its deliverable). A cleanup refusal leaves the settlement in place and prints `cleanup pending` with the rerun command; rerunning settle skips verified steps and resumes cleanup | Task must belong to the caller's session epic; merge work closes only when every active PR's merge SHA is on its target **and** `pr released` passes (or the repo has no deploy); reports count from every worker dispatched on the task; `succeeded` with no recorded PR is refused when such a worker reported `pushed` or `pr-opened`; a claim held by anyone other than a dispatched worker is refused; non-merge work closes on `succeeded` |
| `follow-up --file <f.md>` | Creates a deferred bead `discovered-from` the caller's bead, label `follow-up`, no parent | W only, from its assigned bead |
| `handoff --file <h.md> [--task <task>…] [--kind <kind>] [--flags "<flags>"]` | Creates the handoff bead claimed for `h-<slug>`, launches the peer in a new tab via `herdr-app`, confirms it is top-level and working, then supersedes each named task with `event=handed-off` | Host check; refused while a `w-`/`r-` agent is live on a named task; an unconfirmed launch exits 3 and supersedes nothing |

### `orch worker`

| Command | Effect | Guards |
| --- | --- | --- |
| `start <task> [--task-file <task.md>] [--kind <kind>] [--resume <session>] [--base <ref>] [--name <name>]` | Re-pulls (tracker tasks, once before first dispatch), claims for `w-<key>-<title words>` (up to three task-title words that fit 32 characters; a numeric suffix when taken), writes the `--task-file` `## Description`/`## Acceptance`/`## Design` sections to the claimed bead before the first prompt, creates the worktree `~/.herdr/worktrees/<repo>/<name>` (`direnv allow` only when the source is allowed and byte-identical), writes `worktree`/`branch`/`base` metadata, launches the hidden child terminal with env (`ORCH_BEAD`, `BEADS_ACTOR`, `BEADS_DIR`, `AGENT_BROWSER_NAMESPACE`, shim `PATH`) and labels (`orch=<owner>`, `orch-context=orch:worker`), sends the per-kind first prompt, and confirms the first turn started. Records `dispatched` | Host check; no live agent on the task; slot free under `--max` (exit 4); every `blocks` prerequisite closed; atomic claim (`--if-status open`); folder trust answered only for the assigned worktree; any other dialog or an unconfirmed first turn exits 3 |
| `report --kind ready-local\|pushed\|pr-opened\|blocked\|done --head <sha> [--pr <url>] [--replaces <url>] --file <r.md>` | Writes `event=report` on the newest `in_progress` bead assigned to `$BEADS_ACTOR` (else `$ORCH_BEAD`) | W only; assigned actor; valid SHA and PR URL |
| `reap <task> (--keep-agent \| --full <branch> [--keep-remote \| --ported <checkout>])` | Closes the browser namespace, removes Compose projects rooted in the worktree, and stops the worker's leftover processes: own-user processes whose environment holds exactly `ORCH_BEAD=<task>` (inherited by detached daemons), found in one scan (`/proc/<pid>/environ` on Linux, `sysctl(KERN_PROCARGS2)` on macOS); never the caller or its ancestors. `--full` also removes the terminal, worktree and branches, including sibling branches of split PRs; a remote branch the host already deleted counts as deleted. `task settle` runs this cleanup itself; use `reap` to retry or by hand | `--full` only after the bead is closed; never deletes unpushed or unmerged commits; `--keep-agent` stops only marked TCP listeners and sets `hibernate=ok` only on confirmed non-Codex agents |

### `orch reviewer`

| Command | Effect | Guards |
| --- | --- | --- |
| `start (--task <task> \| --target <commit> --brief-file <b.md>) [--kind <kind>] [--model <model-id>] [--not <family>] [--scope <name>] [--visual]` | Creates a parentless review bead (design holds the brief; `session=<caller>` metadata), claims it for `r-<stem>[-<scope>]` (a numeric suffix when taken), creates a detached worktree pinned at the head, picks the kind via `reviewers.sh --not <author family>`, switches an `any` kind to `--model` (an `any` kind without `--model` is not eligible, per swarm-mind), launches. With `--task`, the head and base come from the task's worktree and `review-diff.sh` sizes the range | Host check; different model family from the author; never shares a worker's checkout; slot rules as `worker start` |
| `round <review> --target <commit> [--repin]` | Closes the previous review bead as claimant, creates and claims the next, sends an incremental instruction from the previous head, reusing the reviewer session (fresh reviewer when it cannot resume) | Previous head must be an ancestor of the new target; after a rebase `--repin` continues the chain (round n+1) with the full `<base>..<head>` range and a `git range-diff` hint |
| `findings <review>` | Prints the Findings section of the bead notes (to the next heading of the same or higher level); a diagnostic when no notes were recorded | Only with a `done` report from the assigned actor at the round's head; exit 6 `pending` while the live reviewer is still working without one, refused `review_incomplete` otherwise |
| `close <review>` | Closes the review bead, stops and removes the reviewer terminal and browser namespace, removes its detached worktree | Never touches a worker's worktree or branch |

### `orch agent <name>`

Works for any `w-` or `r-` agent of the caller. Per-kind behavior follows `orchestrate-host/references/agent-quirks.md` (pi, claude, codex, copilot, agy).

| Command | Effect | Guards |
| --- | --- | --- |
| `info` | Kind, model family (`gpt`, `gemini`, `claude`), effective status (idle/done with Pi `◉ N bg tasks` on screen reports `working` plus `bg=<N>`; `--max` slots count it busy), turn, bead, worktree (replaces `model-family.sh`) | Read only |
| `read [--lines <n>]` | Recent screen and history, capped | Read only |
| `steer --file <instr.md> [--new-context]` | Records `event=re-instructed` with the full text on the bead, sends a pointer to it, confirms delivery; revives a finished agent first | No text starting with `/`; refused while blocked on a dialog; unconfirmed delivery exits 3 |
| `compact [--file <keep.md>]` · `new` · `handoff --file <h.md>` | Context change typed per kind (`/compact`, `/new`, `/handoff`, Claude's three-step handoff, Pi's `/new` exit and revival) | Refused while working unless `interrupt` first; unconfirmed outcome exits 3 |
| `interrupt` · `stop` | Stops the turn / the process (`hc interrupt`, `hc kill` then `hc rm`) | `stop` exits 3 (`stop_unknown`) unless the stop is proven |
| `revive` | Restarts a finished orchestrated agent without a prompt from its `resume` label and prints `{ "address": … }`; removes the old terminal | Runs `worker start`'s launch guards; never revives Codex |
| `model <model-id>` | Switches an `any`-kind agent (Pi, Copilot) to an explicit model id, confirmed by its `model` label | Refused for fixed kinds; unconfirmed switch exits 3 |

### `orch pr <task>`

Read only. `pr-wait` (`babysit-pr/scripts/pr-wait`) stays the PR engine.

| Command | Output |
| --- | --- |
| `ready [--pr <url>]` | Runs `pr-wait --once --json` and evaluates G1–G11. Not ready: `{"ready":false,"hold":["G6 checks: 2 pending", …]}`. Ready: `{"ready":true,"head":"<sha>","merge_authority":"auto\|user","merge":"gh pr merge <n> --squash --match-head-commit <sha>"}` (merge-queue form when the target uses one) |
| `released [--pr <url>]` | Deploy status on the merge SHA: `released` (deployed or no deploy), `pending`, or `blocked` (failed or past the 1-hour deadline) |

Gates (from `orchestrate-mode/references/auto-merge.md`):

| Gate | Requirement |
| --- | --- |
| G1 claims | A `claims` event for this head with `result=clear` |
| G2 authority | Reported, never failing: `auto` under `--auto`, else `user` |
| G3 head | PR head equals the head in the assigned worker's latest `report` (no unreported commits) |
| G4 ready | `ready head=<sha>` recorded for this head, and every review bot `pr-wait` sees on the PR has reviewed or skipped it; or `ready … fallback=local` |
| G5 mergeable | Open, non-draft, mergeable |
| G6 checks | Every check on the head passed or skipped, optional checks included |
| G7 no hold | No open needs-user question on the task |
| G8 approvals | Required approvals; every review thread resolved; no protected `CHANGES_REQUESTED` |
| G9 release window | No deploy run queued or in progress on the target, and no other task in any open session merged on the target but not yet released |
| G10 infra plan | Infra plan current for the head and non-destructive, or not required |
| G11 prerequisites | Every `blocks` prerequisite settled `succeeded` |

Release: with a task `deploy_check` command, run it with `ORCH_MERGE_SHA`; otherwise wait for a push-triggered workflow job with `environment:` on the merge SHA, including jobs of local reusable workflows (`uses: ./.github/workflows/…`) it calls; a skipped deploy job is released without deploy, and an absent run stays pending; no deploy workflow means released without deploy. Failure or a 1-hour timeout is `blocked`.

## Long Input

- Structured commands take one `--file` with Markdown `##` sections, the shape `bd` already uses (`# Title`, `## Description`, `## Acceptance`, `## Design`; `## Targets` for batch tasks).
- Each free-text flag has a `-file` twin taking a path or `-` for stdin; giving both is a usage error.
- A plain flag value containing a newline or longer than 200 characters is refused with a pointer to the `-file` form.
- Skills say: draft long text with your file tool in `${TMPDIR:-/tmp}/orch/`, pass the path, never use heredocs.

## Records

- Events are bead comments whose first line is `event=<name> k=v…`, as today; `herdr-app` parses them unchanged.
- Task metadata after the claim: `repo`, `worktree`, `branch`, `base`, `mode`, `blocked_reason`, optional `target` and `deploy_check`. A task's PRs are the `pr=` URLs in its assigned worker's `report` events, minus those a later report `replaces` (a `prs` metadata list is also read when present). Without `target`, the PR's base branch is the target.
- Labels: workers `orch=<owner>`, `orch-context=orch:worker`; orchestrator `orch-context=orch:orchestrator`; reviewers as workers.
- Locks: `fcntl.flock` via a `python3` helper under `$HOME/.local/state/orch/locks/` (`ORCH_STATE_DIR` override for tests), short-held around import, name allocation, claim, worktree creation and reap.

## `herdr-app` Consumers (`nix-config`)

- `panda-focus/integrations/claude.sh` and `pi.ts`: a label `orch-context=orch:<role>` runs `orch session context <role>` (resolving `orch` on `PATH`, then `$HOME/.nix-profile/bin`, then `/etc/profiles/per-user/$USER/bin`).
- `fleet/revive.js` and `panda-subagents/revive.js`: an `orch-context=orch:worker` terminal revives through `orch agent <address> revive`, using the returned address.
- Fleet panel answers keep reaching the orchestrator by message; the orchestrator records them with `orch task answer`.

## Skills After Cutover

- `orchestrate-mode`: keeps flags, authority, roles, briefs and judgment rules; its workflow and references call `orch` commands; the merge step reads `orch pr ready` and runs `gh` itself under `--auto`.
- `orchestrate-host`: keeps `SKILL.md` (now naming the `orch` commands) and `references/agent-quirks.md`; `scripts/` and `tests/` are deleted.
- `orchestrate-worker`: reports with `orch worker report`, files follow-ups with `orch task follow-up`.
- `swarm-mind/references/run-on-host.md`: `orch reviewer start|round|findings|close`, `orch agent <name> info|read|steer`, `orch session watch --terminal`.

## Removed From the Previous Revision

`orch next`, `orch decide <request>`, judgment requests and generations, intent receipts and `unknown-state` holds, the watch cursor, target-reservation files, merge execution and merge-queue writes, `orch event` (replaced by `orch task note|ask|answer|settle`), `orch wait-until` (`session watch` covers PR and release waits).

## Testing and Verification

- `nix flake check path:.` runs `tsc --noEmit` and `bun test` in `orch/`, then smoke-tests the compiled binary.
- Tests drive commands through the CLI with a throwaway embedded `bd` (`BEADS_DIR` in a temp folder), a fake `hc`, fake `gh` and a fake `pr-wait`; they assert bead fields, comments, metadata, exit codes and printed output. Subprocess timeouts in fixtures scale with `ORCH_TEST_TIMEOUT_MS` (default 180 s) so a loaded host does not fail them.
- Pure tests cover G1–G11; CLI tests cover release evaluation.
- Every guard named in the Command Contracts tables has a refusal test.
- `orch/RULES.md` maps each normative rule from the skills and each behavior fix to its owner: an `orch` guard (with test) or `orchestrate-mode` prose.
- `nix-config` `herdr-app` tests (`agents-revive.mjs`, `session-integrations.mjs`) cover the new label branches.

## Out of Scope

- An MCP server, a daemon, or a step scheduler.
- `orch` merging, commenting or pushing.
- T3 Code and multi-machine `hc`.
- Changes to `bd`, `hc`, `gh` or `pr-wait`'s behavior.
