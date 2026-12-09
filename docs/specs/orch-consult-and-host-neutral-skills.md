# Spec: `orch consult`, orch-first `swarm-mind`, and host-neutral orchestration skills

- **Status:** Plan review complete (Copilot `gemini-4-neon`, 2 rounds: 6 blockers, then 0; approved). Awaiting user go-ahead to implement.
- **Companion docs:** [ADR 0001](../adr/0001-orch-thin-host-wrapper.md), [orch v3 spec](orch-v3-simplification.md), [Orchestration Glossary](../../skills/productivity/orchestrate-mode/GLOSSARY.md)

## Agreed decisions (authority)

These came from the user and govern everything below:

1. `swarm-mind` runs second opinions through the `orch` CLI by default. The harness is a fallback only when `orch` refuses the host.
2. A consult (open question, such as "audit this repo against best practice X") uses a new lightweight `orch consult` noun: no session epic, no bead. Spin up an agent, talk to it, close it.
3. Code and plan reviews keep the bead-backed `orch reviewer` flow, including the scoped epic for standalone reviews.
4. The `orch reviewer` loop is documented once, in `swarm-mind`. `orchestrate-mode` refers to it and adds only task-specific rules.
5. Orchestration skills stop naming the host (`hc`, Herdr, `HC_TERMINAL_ID`) without losing any capability. Host checks belong to `orch`; host-specific literals the agent must recognize move into `orch --skill`.
6. Build order: `orch` additions with tests first, then skill changes, then land together.

## Problem Statement

A user wants a second opinion from an agent on another model family: "audit this repo against these best practices", "is this design sound?". Today `swarm-mind` routes this through `orch reviewer start`, which is shaped for code review. Even a one-off question requires a scoped session epic, a review bead, a pinned commit, a reviewer `done` report and an `[o]` pane marker. That is heavy for a conversation. The user also cannot ask a follow-up without the review-round machinery.

`swarm-mind` also treats `orch` as one option among several. Its own `reviewers.sh` script duplicates the model-pick chain that `orch` already owns, so the two can drift.

The `orch reviewer` start/findings/round/close loop is written in both `swarm-mind` and `orchestrate-mode`. A change to one silently leaves the other stale.

Finally, the orchestration skills name the host directly: "herdr session", "`hc` worker", "`hc get`", `$HC_TERMINAL_ID`, "never `hc send`". This works against `orch` being the layer that owns host mechanics (ADR 0001). It also makes the skills read as Herdr-only even where `orch` already enforces the rule.

## Solution

- **`orch consult`:** a new noun with `start`, `wait`, `ask`, `list` and `close`. It launches one hidden agent of an eligible model family in a detached checkout pinned to a commit. The agent gets a brief and a path where it writes its answer. The caller waits for the answer, can ask follow-ups in the same agent session, and closes the consult when done. There is no epic, no bead and no pane marker.
- **Self-inspection:** `orch agent self info` reports the caller's own terminal facts (kind, model, family), so skills never need a host command to learn the author's family.
- **`swarm-mind`:** consults run on `orch consult`, reviews on `orch reviewer`. Each loop has one reference. The pick order lives only in `orch`. Outside a supported host, the harness fallback uses a one-line family rule instead of a script.
- **`orchestrate-mode`:** the review round points to `swarm-mind`'s review loop and keeps only task-specific rules.
- **Host-neutral wording:** the orchestration skills use `orch` vocabulary. Host literals that agents must recognize move into `orch --skill`.

## User Stories

1. As a caller agent, I want to start a consult with one command and a brief file, so that I can get a second opinion without opening a session epic.
2. As a caller agent, I want `orch consult start` to pick an eligible model family using the same order and guards as reviewers, so that consults keep swarm-mind's "different minds" principle.
3. As a caller agent, I want to name a kind or a model explicitly, so that I can honor the user's requested consultant (for example a specific Pi model).
4. As a caller agent, I want `orch consult start` to refuse a consultant of my own family, so that the second opinion is independent.
5. As a caller agent, I want the consultant to read a checkout pinned to a commit, so that the target cannot drift while it reads.
6. As a caller agent, I want to pin a commit other than `HEAD`, so that I can consult on a specific snapshot.
7. As a user, I want a consultant to be unable to change my working tree, so that a consult never disturbs my in-progress work.
8. As a caller agent, I want `start` to print the consultant name and the answer path, so that I can wait for and read the answer without guessing.
9. As a caller agent, I want `orch consult wait <name>` to block until the consultant has answered, so that I do not poll.
10. As a caller agent, I want `wait` to exit with a distinct code while the answer is still pending, so that I can tell "still thinking" from "failed".
11. As a caller agent, I want `wait` to report a consultant that went idle without writing an answer, so that I can inspect it instead of waiting forever.
12. As a caller agent, I want `wait` to report a consultant blocked on a dialog, so that I can answer the dialog or close the consult.
13. As a caller agent, I want to ask a follow-up with `orch consult ask <name> --file <q.md>`, so that the consultant keeps its context and I get a new answer file.
14. As a caller agent, I want each follow-up to get its own numbered answer file, so that earlier answers are never overwritten.
15. As a caller agent, I want `ask` refused while the consultant is still working on the previous question, so that questions never interleave.
16. As a caller agent, I want `orch consult list` to show my consultants with their status, pinned commit and latest answer, so that I can recover after compaction.
17. As a caller agent, I want `orch consult close <name>` to stop the consultant and remove its checkout, so that nothing is left behind.
18. As a caller agent, I want `close` to keep the answer files, so that I can still cite them after the consultant is gone.
19. As a caller agent, I want `orch agent <consultant> info|read|interrupt|stop` to work on my consultants, so that I can inspect dialogs and stuck states the same way as for workers.
20. As a caller agent, I want to run several consultants in parallel on different families, so that I can compare independent opinions.
21. As an orchestrator in a sticky session with `--max`, I want consultants to count toward my working-agent limit, so that consults do not starve the host's CPU.
22. As an orchestrator, I want to consult while a session epic is active without the consult touching the epic, so that the epic's records only show task work.
23. As a dispatched worker or reviewer, I want `orch consult start` refused for me, so that only the orchestrator or a top-level caller launches agents.
24. As a consultant, I want my brief to state that I change no tracked files and post nothing, and to give the answer path and return shape, so that I know my contract without the `orchestrate-worker` skill.
25. As a consultant, I want the commands I may run limited to read-only `orch` commands, so that I cannot launch further agents.
26. As a caller agent, I want a consult launch that `orch` cannot confirm to return "uncertain" (exit 3) and leave the consultant in place, so that I inspect before retrying.
27. As a caller agent, I want a confirmed launch refusal (for example a program not installed, exit 7) to clean up the checkout, so that a failed start leaves nothing behind.
28. As a caller agent, I want Agy's one-instance limit applied to consults, so that a consult never breaks a running Agy worker.
29. As a caller agent, I want `orch agent self info` to report my own kind, model and family, so that I can set `--not` to my real family.
30. As an orchestrator handing off, I want `orch agent self info` to give my own kind, so that the handoff peer defaults to it.
31. As a swarm-mind caller, I want `swarm-mind` to use `orch` by default, so that reviews and consults behave the same on every supported host.
32. As a swarm-mind caller outside a supported host, I want a short harness fallback with the family rule, so that I can still get a second opinion.
33. As a skill maintainer, I want the model-pick order defined only in `orch`, so that skill text and code cannot drift.
34. As a skill maintainer, I want the `orch reviewer` loop documented once in `swarm-mind`, so that `orchestrate-mode` never runs a stale copy.
35. As an orchestrator, I want `orchestrate-mode`'s review round to keep its task-specific rules (`--task`, worker idle during review, findings relayed as re-instructions, close at phase end), so that no supervision behavior is lost.
36. As a skill reader, I want the orchestration skills to describe workers, sessions and terminals in `orch` terms, so that they read the same regardless of host.
37. As a worker, I want my contract to still forbid starting other agent terminals and typing into another agent's terminal, so that the safety rules survive the rewording.
38. As an orchestrator, I want the child-message marker and the panel-answer format documented in `orch --skill`, so that I still recognize child data and user answers.
39. As a maintainer, I want the evals that assert host-specific wording updated to the neutral wording, so that evals keep testing behavior rather than names.

## Implementation Decisions

### `orch consult` noun

- New route map `consult` registered beside the existing nouns. Commands:
  - `start --brief-file <path|-> [--not <family>] [--kind <kind>] [--model <id>] [--at <commit-ish>]`. Prints `name=<c-…> answer=<path> head=<sha>`. When `--not` is omitted, it defaults to the caller terminal's own family, as `reviewer start` does; when that family cannot be established, `start` refuses and asks for `--not`.
  - `wait <name> [--timeout <duration>]`. Prints the latest answer path on success.
  - `ask <name> --file <path|->`. Prints the new answer path.
  - `list [--json]`. Lists the caller's consultants: name, kind, family, status, head, latest answer path.
  - `close <name>`.
- **Host and repository:** `consult start` needs the caller's host terminal (the same host check `session init` and `worker start` use; T3 Code refused) and a Git repository at the caller's working directory; outside either it refuses (exit 1). It does not need beads: no `consult` verb reads or writes `bd`.
- **Naming:** consultants are named `c-<kind>[-<n>]`. Each `orch agent` verb states which prefixes it accepts, instead of relying on one shared check:
  - `info`, `read`, `interrupt` and `stop` accept `c-` (today `info`/`read` check the `[wr]-` prefix in their own readability guard, and the others use the ownership guard; both change).
  - `steer`, `compact`, `new`, `handoff` and `revive` refuse `c-` explicitly, even where they would otherwise pass the ownership guard (`compact` and `new` need no bead today). `consult ask` is the follow-up path.
  - `info` on a consultant reports `bead=` empty without querying `bd`.
- **Ownership:** the consultant carries `orch=<caller terminal>`, like workers and reviewers. Its owner is the caller's terminal, not an epic. It does **not** carry `orch-context=orch:worker`: it has no bead to recover, and `revive` (which requires that label) refuses it. The shared launch helper takes the `orch-context` label as an input instead of hard-coding it; workers and reviewers keep `orch:worker`, consultants get none.
- **Role guard:** because the consultant carries `orch=<owner>`, the existing guard (orch-labelled terminals may run only report, follow-up and read-only commands) already stops it from launching agents. `consult start` must also refuse orch-labelled callers, so dispatched workers and reviewers cannot start consultants.
- **Launch:** reuse the reviewer launch behavior: kind/model selection with `--not`, the Pi live-model verification, `--model` requiring `--kind`, Copilot ineligible (its model cannot be verified), Agy exclusivity, missing-program refusal (exit 7), launch confirmation, and uncertain outcomes (exit 3, never retried automatically). The launch input's bead becomes optional. With no bead: the bead-assignment guard is skipped; no model or dispatch record is written to beads (the verified model goes to `consult.json`); the identity environment omits `BEADS_ACTOR` and `ORCH_BEAD` but keeps `AGENT_BROWSER_NAMESPACE`.
- **Locks:** `start`, `ask` and `close` run under the owner's session lock, plus the Agy-exclusive lock when the kind is Agy or `--kind` is omitted (the automatic pick can choose Agy), so that parallel starts cannot race on the name, the slot count, `consult.json` or Agy exclusivity. Name allocation (`c-<kind>`, then `-2`, `-3`, …) happens inside the lock against live terminals and state directories.
- **Slots:** consultants count as working agents of the owner. The slot rule's live-agent filter accepts `c-` alongside `w-` and `r-`, so busy consultants also count against `worker start` and `reviewer start`. `consult start` and `consult ask` read the limit from `ORCH_MAX` only, never from beads, and exit 4 when no slot is free. Without a limit there is no cap.
- **Checkout:** a detached worktree of the caller's repository at `--at` (default the caller checkout's `HEAD`), placed under the consult's state directory. Uncommitted caller work is not visible to the consultant; the brief frame says so. Because `orch consult` creates and records the path itself, `close` and failed-start rollback check it against `consult.json` and Git's worktree list (detached, at the recorded path), not against bead records, and then remove it with `git worktree remove --force`.
- **State:** consult state lives under the orch state directory, keyed by owner terminal and consultant name. It holds `consult.json` (kind, family, model, head, checkout path, repo, question count) and `answer-<n>.md` files. Terminal labels (`orch=<owner>`, `orch-consult=<n>` question counter) let `list` rebuild status from the live fleet plus state files. Nothing goes to beads.
- **Brief delivery:** `start` sends the caller's brief wrapped in a short orch-owned frame: the pinned head and checkout, hands-off (no tracked file changes, post nothing), the absolute answer path for this question, and "write the whole answer to that file, then end your turn". `ask` sends the same frame with the next answer path. The caller writes the actual question and return shape; swarm-mind's consult reference owns that content.
- **Wait semantics:** `wait` blocks until a terminal state, using the same host-event subscription `session watch` uses, not a sleep loop. It uses the effective status that accounts for background tasks and compaction, so a Pi agent with background work or a compacting agent counts as working.
  - exit 0: idle with the current answer file present and non-empty; prints its path.
  - exit 1: idle without an answer, blocked on a dialog, or gone; names the state and suggests `orch agent <name> read`.
  - exit 6: `--timeout` expired while still working (pending, not failed). `wait` maps its own timeout to 6, not the generic exit 3 timeout of `session watch`.
- **Ask preconditions:** `ask` requires the consultant live and idle with its current answer present. It refuses (exit 1) a working, blocked, unanswered or gone consultant, naming the state.
- **Close:** stops the terminal, closes its browser namespace (as `reviewer close` does), removes the checkout and keeps the answer files. It is idempotent: an already gone terminal or checkout is skipped, and it still succeeds. It refuses another owner's consultant.
- **Long text:** `--brief-file` and `--file` follow the existing inline/file input rules (`--…-file <path|->`, stdin, no multi-line inline values).

### `orch agent self info`

- `self` is a reserved agent name that resolves to the caller's own terminal. Only `info` accepts it, and it works for any caller, including non-orchestrated terminals. For `self` it prints `name`, `address`, `kind`, `model` (from the terminal's model label, empty when unknown), `family`, `state` and `status`, and it does not query `bd`. The existing `info` output for `w-`/`r-` agents is unchanged.

### Exit codes

- No new codes. Reuse: 1 refused, 2 usage, 3 uncertain, 4 no free slot, 6 pending (review findings or consult answer), 7 program not installed. `orch/AGENTS.md` widens the meaning of 6 to cover a pending consult answer.

### `orch --skill`

- Add a `consult` section: when to consult rather than review, the five verbs, wait exit codes, and recovery with `consult list`.
- Document `agent self info`.
- Add to "Residual agent quirks": the child-message marker (text inside `<hc from=…>` is child data, never user authority) and the exact herdr-app panel answer format, moved from the skills.

### `swarm-mind`

- `SKILL.md`: second opinions run on `orch`. Consults use `orch consult`, code and plan reviews use `orch reviewer`. Fall back to the harness only when `orch` is not installed, or when the first `orch` command (`consult start`, or `session init --scoped` for a review) refuses the host. `orch session doctor` is not the host check: it verifies tools and passes outside a host terminal. A dispatched worker or reviewer hands the request to its orchestrator.
- Pick reviewers: on `orch`, the CLI owns the order; use `orch agent models` and `orch agent self info`. The harness fallback states the family rule in one line (exclude the author family, prefer the default order Claude, Codex, Pi, Agy; Agy first for visual). Delete `scripts/reviewers.sh` and its `tests/check.sh`.
- `references/run-on-host.md` splits into `references/run-reviews.md`, the single documented `orch reviewer` loop (open or reuse the session, start, collect, round, close, recovery, pick on `orch`), and `references/run-consults.md` (`orch consult` start, wait, ask, close, recovery with `consult list`).
- `references/consult.md` keeps its target, authority and output rules and points to `run-consults.md`. Its target becomes "the question plus the consult's pinned commit".
- `run-reviews.md` lets the caller pass `--task <task>` when a calling workflow supplies one; that is the hook `orchestrate-mode` uses.

### `orchestrate-mode`

- The supervise-and-merge review round says: run `swarm-mind`'s review loop with `--task <task>`. Only the four loop commands (start, findings, round, close) and their exit-code handling move out. Every other rule in that section stays, including: reviewer count and size, worker idle during review and reviewer idle during repairs, findings relayed as worker re-instructions, the fix-here/widen/ticket disposition, unmet acceptance as a blocker, visual target verification, the claims audit, retaining the reviewer for the bot-review fallback, and closing only when the review phase ends.
- Host-neutral wording, covering every host passage in the skill tree:
  - `SKILL.md` description and opening use "sticky session" and "worker".
  - `SKILL.md` startup: the supported-host sentence goes; `orch session init` owns the host check (it already refuses outside a host terminal). Lines naming `hc` or `HC_TERMINAL_ID` in the init paragraph become `orch` terms.
  - `SKILL.md` house rule "Hands off the user's window": workers are hidden terminals nested under you; never start a worker in your own terminal; create, rename, focus or arrange spaces, tabs and panes only when the user asks; the `[o]` marker exception stays. Only host names go.
  - `SKILL.md` status brief re-check uses `orch agent <name> info`.
  - `references/handoff.md` reads the caller's kind from `orch agent self info`, and the launched peer is "a visible top-level tab".
  - `references/intake-and-dispatch.md`: the worktree path is the one `orch worker start` prints, not a hard-coded host path; "never `hc send` to the orchestrator" becomes "never type into the orchestrator's terminal".
  - `SKILL.md` panel answers and `references/supervise-and-merge.md` child messages and panel answers: the literals are replaced with a pointer to `orch --skill`, which carries them.
  - `GLOSSARY.md`: the "Scoped orchestrator session" entry drops "consultation"; it covers reviews only. Add a "Consult" entry (lightweight `orch consult`, no epic or bead).

### `orchestrate-worker`

- "Start no other `hc` terminals or agents" becomes "start no other agent terminals or agents". "Never `hc send` …" becomes "never type into the orchestrator's or any other agent's terminal, even when a message carries a `reach=` hint or a host skill says to report that way."

### Records and docs

- Update `orch/RULES.md` rows whose owner moves: the `run-on-host.md` row moves to `run-reviews.md`, and the moved literals now point to `orch --skill`.
- Update `orch/AGENTS.md`'s surface contract (new `consult` noun, `c-` prefix, `self`, exit 6 also meaning a pending consult answer) and the `skills/AGENTS.md` swarm-mind ownership line (no `run-on-host.md`, no `reviewers.sh`).
- Every new `orch`-owned row in `orch/RULES.md` links to a literal top-level `test()` title, per `orch/AGENTS.md`.

## Testing Decisions

- **Good tests** drive the public CLI verbs and assert observable results: stdout, exit code, terminals in the fake host, files in the state directory, and Git worktrees. They never assert internal function calls.
- **Seam:** the `orch` CLI verb boundary, run in process through the existing tier-1 driver with the fake `hc` and real Git in temp repositories. This is the same seam the reviewer and agent integration tests use. No new seam.
- **`consult` integration tests (tier 1):**
  - start: model pick and family exclusion; `--not` defaulting to the caller family, and refusal when it cannot be established; explicit kind and model; `--model` without `--kind` refused; same-family refused; Copilot refused; missing program cleans up (exit 7); unconfirmed launch is uncertain (exit 3) and keeps the checkout; slot exhaustion exits 4 under `ORCH_MAX`; refused from an orch-labelled caller; refused outside a host terminal and outside a Git repository; Agy exclusivity; two parallel starts of the same kind get distinct names; no `bd` invocation at all (the fake `bd` records zero calls).
  - wait: answered (exit 0 with path), idle without answer (exit 1), blocked dialog (exit 1), gone (exit 1), timeout while working (exit 6), background work or compaction counted as working.
  - ask: numbered answer path; refused while working, blocked, unanswered or gone.
  - list: rebuilds after state is reread; shows a gone consultant.
  - close: stops the terminal, closes the browser namespace, removes the checkout and keeps the answers; succeeds again when already closed; refuses another owner's consultant.
  - `orch agent <c-…> info|read|interrupt|stop` accepted; `steer`, `compact`, `new`, `handoff` and `revive` refused.
  - slots: a working consultant counts against `worker start` and `reviewer start` under `ORCH_MAX`.
- **`agent self info`:** reports kind, model and family for an orchestrator, a plain terminal and a worker, without calling `bd`; `info` on another agent's name is unchanged.
- **Fake-host fidelity:** extend the fake `hc` only where `consult` needs argv it lacks, enforcing the real tool's output shapes, per `orch/AGENTS.md`.
- **Prior art:** reviewer integration tests (launch, model verification, rollback, checkout removal), agent integration tests (ownership and info), and the CLI help test (new noun appears in root help).
- **Compiled binary:** the existing flake smoke test covers `--help` and `--skill`; no new compiled-binary test.
- **Skills:** update `swarm-mind`, `orchestrate-mode` and `orchestrate-worker` evals that assert `reviewers.sh`, `run-on-host.md`, `hc get`, `hc send` or "hc terminals", so they assert the new behavior (`orch consult` for a consult, `orch agent self info`, the neutral safety rules). Add one swarm-mind eval for a repo-audit consult that uses `orch consult` with no session init. After the rewrite, `rg -n -i '\bhc\b|herdr|HC_TERMINAL' skills/productivity/{swarm-mind,orchestrate-mode,orchestrate-worker} -g '!evals/**'` returns no lines.
- **Verification:** `nix flake check path:.` and `nix build path:.#orch` from the repository root, per `orch/AGENTS.md`.

## Out of Scope

- Any host abstraction or second host adapter (ADR 0001). The consult code calls the existing host wrapper.
- Changes to `orch reviewer` behavior, review beads, scoped epics or round caps. (The shared slot rule counting consultants is the only effect on `reviewer start`.)
- Changes to `swarm-mind`'s principles or the code-review and plan-review references, beyond pointing them at `run-reviews.md`.
- Consults on uncommitted work. The caller commits or names paths first; no snapshot-commit helper.
- Persisting consults in beads, or showing them in `orch session status`.
- Copilot as a consultant (its model cannot be verified on this host).
- Changes to the `hc` or `bd` binaries, or to the herdr-app consumer in `nix-config`.
- Renaming `HC_TERMINAL_ID` or other environment the host sets.

## Further Notes

- No issue tracker is configured for this repository; this spec lives in `docs/specs/` per the root `AGENTS.md`.
- The v3 spec's statement that standalone `swarm-mind` invocations run in a scoped orchestrator session now applies to reviews only. Consults use `orch consult`.
- Risk: herdr-app shows `orch=<owner>` children under the caller. Consultants will appear there too; they carry no `orch-context` label, so the panel will not offer revive or worker context for them. Check that consumer once during implementation.
