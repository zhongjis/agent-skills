# Spec: `orch` orchestration CLI

Status: draft (simplified from revision 6)

Source: 2026-11-30 investigation of the orchestration skills (`orchestrate-mode`, `orchestrate-host`, `orchestrate-worker`, `swarm-mind`), `herdr-mcp`, and `t3code`. Today `orchestrate-mode` holds ~420 lines of prose rules and `orchestrate-host/scripts/` holds 16 bash scripts; 55 of the 103 orchestration commits since 2026-10-16 were bug fixes.

## Problem Statement

Today the orchestrator agent *is* the state machine. Individual scripts (`start-worker.sh`, `event.sh`, `reap-worker.sh`, etc.) work, but LLM-driven sequencing between them fails in recurring ways:

- Merged work was settled only under `--auto`, leaving dependents of hand-merged PRs stuck (`c418628`).
- The orchestrator dropped out of orchestrator mode after a brief (`754d1a6`).
- Sibling branches of split tasks and non-merge work were not reaped (`bacabf1`, `6809fb9`).
- Per-agent background watchers were killed by memory guards, leaving stuck workers unnoticed (`aff153b`, `dcddc84`).
- Event fields broke on shell splitting or argument-length limits (`ada6ef9`, `682088c`).
- Merges ran while a gate was still open (`47acfec`, `32e6df5`).
- State was lost or misread after compaction (`87588cf`, `bc67434`).

## Goals and Constraints

User decisions:

- Make orchestration and beads interactions deterministic instead of relying on an LLM to follow prose checklists.
- A full rewrite is fine as long as test and eval coverage is thorough.
- Ship a standalone CLI exported from this flake and installed via `nix-config`.
- We own the `herdr-app` mods (`nix-config/modules/home-manager/services/herdr-app/mods/`) and can update them.
- Do not silently drop any current capability; track parity in `orch/RULES.md`.

Constraints:

- **Platforms:** Linux and macOS (all four flake systems). No `flock(1)`. State and locks live under `$HOME/.local/state/orch/` (`ORCH_STATE_DIR` override for tests), so CLI shells and `herdr-app` mods always share one directory regardless of `XDG_*`.
- **Tools:** `bd` (≥ 1.3.4) and `hc` come from the user's `PATH`; `nodejs_24`, `git`, `gh`, `jq`, `python3`, `bash`, and `coreutils` are bundled in the wrapper.
- **Concurrency:** Multiple orchestrators may run at once on different epics in the same repository on one machine. (Remote `hc` machines are out of scope.)
- **Safety:** Never invoke subprocesses through a shell (always argv arrays). Pass long text (tickets, comments, prompts) via files or stdin.
- **Compatibility:** `herdr-app` panels keep parsing both old and new event comments during rollout.

## Solution

A standalone CLI, `orch`, in `orch/` at the repository root, exported as `packages.<system>.orch` with `checks.<system>.orch`:

- **Stateless derivation:** Every call rebuilds task state from beads (epic, children, metadata, event comments), `hc ls --all --json`, `git`, and gated `gh` queries. Compaction cannot desync state.
- **Mechanical steps in code, judgment in the agent:** `orch next` reconciles, executes all due deterministic steps, and returns at most one typed judgment request; the agent answers with `orch decide`.
- **Safe retries:** Idempotent operations check live state directly; non-idempotent actions (`start`, `revive`, `send`, `type`, `handoff`) record intent/receipts and hold as `unknown-state` rather than retrying blindly when an outcome is ambiguous.
- **One watcher per orchestrator:** One background `orch watch` exits with a wake line whenever beads, terminals, or PRs change, keeping the agent idle and reachable between wakes.
- **Direct `herdr-app` integration:** Compaction re-inject, worker revive, and fleet panel answers call `orch` directly instead of hardcoded skill script paths.

## User Stories

1. Merged work settles in every mode (after release when the repo deploys) so dependents unblock only on verified success.
2. Orchestrator mode stays active until `orch off`, even across beads outages or compactions.
3. `--auto` merges only when all 11 gates pass for the exact reviewed head, reporting which gate holds otherwise.
4. Fleet panel answers write straight to the bead without round-tripping through the orchestrator's terminal.
5. The user can talk to the orchestrator while it supervises work.
6. `--handoff`, `--track`, `--max`, batch tickets, split/repair PRs, and standalone `swarm-mind` reviews keep working with full parity.
7. Workers and reviewers report via `orch report`, which targets their current bead and writes valid structured events.
8. Every current rule and historical behavior fix is mapped to a test or eval.

## Architecture & Implementation Decisions

### Target file structure

```text
orch/
├── AGENTS.md                 # local DOX contract for the CLI
├── RULES.md                  # parity map: legacy rules & fixes -> owner + test
├── tsconfig.json             # Node 24 type-stripping config (erasableSyntaxOnly, noEmit)
├── src/
│   ├── cli.ts                # subcommand dispatch and exit codes
│   ├── state/                # pure logic, zero I/O
│   │   ├── types.ts          # task/PR lifecycles, events, judgment request types
│   │   ├── derive.ts         # rebuild state from beads, hc, git, gh snapshots
│   │   ├── transition.ts     # pure transition(state, input) -> [effects, request]
│   │   └── gates.ts          # G1–G11 merge gates & release checks
│   ├── adapters/             # external tools (argv arrays only, no shell)
│   │   ├── exec.ts           # subprocess runner + python3 fcntl.flock helper
│   │   ├── bd.ts             # beads queries, comments, metadata, atomic claims
│   │   ├── hc.ts             # herdr-core ls/get/run/send/keys/events/rm
│   │   ├── git.ts            # worktrees, merge-base, branches, direnv guard
│   │   └── gh.ts             # PR view/merge, merge queue, deploy runs, pr-wait --once
│   └── commands/             # CLI entry points wiring state + adapters
│       ├── session.ts        # detect, doctor, init, off, status, context
│       ├── next.ts           # reconcile, execute mechanical effects, emit request
│       ├── decide.ts         # decide (chat + panel) & event escape hatch
│       ├── intake.ts         # import, task add, handoff
│       ├── agent.ts          # start, send, type, reap, revive, report, slot, model-family
│       └── watch.ts          # single level-triggered watcher, cursor, wait-until
└── test/
    ├── fixtures/             # fake hc/gh + golden event/context fixtures for herdr-app
    ├── state/                # transition tables, G1–G11, split PRs, invariants
    ├── contracts/            # herdr-app shared/events.js & tasks.js compatibility
    └── integration/          # ported check/import/ready tests + locks, watch, revive, crashes
```

### Package and install

- **Language:** TypeScript under `orch/src/` run directly by Node 24 type stripping — no build step, no runtime npm dependencies (`tsconfig.json`: `erasableSyntaxOnly`, `allowImportingTsExtensions`, `noEmit`). Tests run with `node:test`; typecheck with nixpkgs `typescript` (`tsc --noEmit -p orch`).
- **Flake package:** `packages.<system>.orch` is a `writeShellApplication` invoking `node ${./orch/src}/cli.ts` with runtime inputs `nodejs_24`, `git`, `gh`, `jq`, `python3`, `bash`, `coreutils`.
  - Exports paths to helper scripts still owned by their skills: `ORCH_REVIEW_DIFF` (`axis-review`), `ORCH_REVIEWERS` (`swarm-mind`), `ORCH_PR_WAIT` and `ORCH_BOT_ACTIVE` (`babysit-pr`), `ORCH_PUSH_PINNED` (`git-master`).
  - Exports skill paths for `orch context`: `ORCH_MODE_SKILL_DIR` (`orchestrate-mode/`), `ORCH_WORKER_SKILL` (`orchestrate-worker/SKILL.md`), `ORCH_QUIRKS` (`orchestrate-host/references/agent-quirks.md`).
- **nixpkgs bump:** Bump this flake's locked `nixpkgs` to a revision providing `beads` ≥ 1.3.4 (matching `nix-config`; current lock has 1.0.3). `orch doctor` refuses `bd` < 1.3.4.
- **Flake check:** `checks.<system>.orch` runs `tsc --noEmit -p orch` and `node --test 'orch/test/**/*.test.ts'` (glob required on Node 24) with `beads` ≥ 1.3.4 in check inputs so offline tests run cleanly in the Nix sandbox.
- **Install in `nix-config`:** `home.packages = [ inputs.agent-skills.packages.${pkgs.stdenv.hostPlatform.system}.orch ];`.
- **`pr-wait` update:** Add `--once --json` to `babysit-pr`'s `pr-wait` for single-shot evaluation, persisting bot-window start per PR head in its existing state dir (`~/.local/state/pr-wait`).
- **DOX:** Add `orch/AGENTS.md` and register it in the root `AGENTS.md` Child DOX Index.

### Host detection

`orch detect` ports `detect-host.sh`: refuses `T3_MCP_URL`, then requires `HC_TERMINAL_ID` and `hc` on `PATH`. `orch init`, `orch start`, and `orch handoff` run the same check. `orch revive`, `orch decide --source panel`, and `orch context` require only `hc` on `PATH` because `herdr-app` invokes them outside a terminal.

### Commands

| Command | Run by | Purpose |
| --- | --- | --- |
| `orch detect`, `orch doctor` | anyone | Host check; verify `bd` ≥ 1.3.4, `hc`, and helper paths |
| `orch init <slug> --mode "<flags>" [--from <handoff>] [--apply-to <bead…\|all>]` | orchestrator | Replaces `orchestrate-init.sh`: `ORCH_SOURCE`, epic reuse/create, `--max` validation, `event=mode`, `[o] <title>`, `orch-context=orch:orchestrator`, `--from` link. Re-running updates epic mode; `--apply-to` updates named tasks |
| `orch off` | orchestrator | Writes local off-fence, clears label and `[o]` prefix, records `event=mode flags=--off`, closes epic only when all children are closed, closes linked handoff beads, prints `unset` lines. On a beads outage, keeps the fence so a retry finishes the beads writes |
| `orch handoff --json <handoff>` | orchestrator | Ports `handoff.md` (see Handoff) |
| `orch import <tracker> <url> --key <key> [--blocker] [--adopt <epic>]` | orchestrator | Ports `import-ticket.sh` import/adopt/blocker; first-dispatch re-pull and claim run in `orch next` |
| `orch task add --json <definition>` | orchestrator | Creates ad-hoc, Lark/`docs/specs`, or batch parent + target beads (`key=<slug>-<target>`). Refuses empty acceptance criteria |
| `orch next [--dry-run] [--json]` | orchestrator | Reconciles state, runs due mechanical steps, prints one judgment request or `none` (with what it waits on). `--dry-run` plans without mutating |
| `orch decide <request-id> --answer-file <path\|-> [--by user --source chat]` | orchestrator | Records decision/answer and releases held step |
| `orch decide --bead <bead> --question <comment-id> --answer <text> --by user --source panel` | fleet panel | Panel form (single argument up to 32 KiB, since `herdr-app`'s `exec` has no stdin); derives request/gen and writes as `o-<session>` |
| `orch watch [--terminal <name>… [--bead <id>…] [--since <token>]]` | orchestrator; `swarm-mind` | Single level-triggered watcher for agents, beads, PRs, and releases (see Waking) |
| `orch revive <address>` | `herdr-app` `shared/revive.js` | Revives a finished orchestrated terminal without a prompt and prints `{ "address": … }` |
| `orch status [--live] [--summary] [--all-sessions]` | orchestrator | Replaces `status.sh`, `status-summary.jq`, `ready.sh` |
| `orch context orchestrator\|worker` | `herdr-app` integrations | Replaces `compact-context.sh`, `worker-context.sh` |
| `orch report --kind <ready-local\|pushed\|pr-opened\|blocked\|done> --head <sha> [--pr <url>] [--replaces <url>] --body-file <path\|->` | worker, reviewer | Writes structured `event=report` to the newest `in_progress` bead assigned to `$BEADS_ACTOR` (else `$ORCH_BEAD`). Validates `--replaces` against task PR entries |
| `orch start <name> <worktree> <bead> [--kind <kind>] [--resume <session>] [--check]` | `orch next`, `swarm-mind` | Ports `start-worker.sh` with all guards and exit codes |
| `orch send <name> <bead> --text-file <path\|-> [--worktree <path>] [--new-context] [--last-reviewed <sha>]` | `orch next`, `swarm-mind`, escape hatch | Ports `send-reinstruction.sh` including revival; refuses text starting with `/` |
| `orch type <name> <command>` | `orch next`, escape hatch | Ports `type-command.sh`; slash commands only |
| `orch reap --bead <bead> <worktree> <name> (--keep-agent \| --full <branch> [--keep-remote \| --ported <checkout>])` | `orch next`, escape hatch | Ports `reap-worker.sh` with all guards |
| `orch reap --reviewer <name> --bead <review-bead>` | `swarm-mind` | Stops/removes one reviewer terminal and closes its browser namespace without touching any worktree |
| `orch event <bead> <event> k=v… [--body-file …]` | escape hatch | Ports `event.sh` validation, encoding, and `decided` guards |
| `orch slot`, `orch model-family <terminal>`, `orch wait-until --deadline <dur> -- <check>` | `orch next`, escape hatch | Ports `slot-free.sh`, `model-family.sh`, `wait-until.sh` |

### Task and PR Lifecycle

States are always derived from the sources, never persisted as a separate state column.

```text
Task lifecycle:
queued ─(slot, ready)→ preparing (name pick, re-pull, claim) → defining (define-task)
  → provisioning (worktree) → starting → working
working ─report ready-local→ reviewing(n) → judging(n) ─fix→ repairing(n) → reviewing(n+1, incremental)
                                          └─clean or cap→ claims-audit(head) → publishing → delivering
working ─report done (non-merge)→ accepting
delivering ─all PRs terminal, all active released→ accepting (--watch) | claims-audit(final) (--auto) | settled(succeeded) (dispatch-only)
delivering ─all PRs terminal, mixed [released, abandoned]→ accepting (--watch, dispatch-only) | claims-audit(final) (--auto)
delivering ─all PRs terminal, all active abandoned→ abandoning ─dependents decided→ settled(abandoned) → closed → reaped(full)
claims-audit(final) ─clear→ settled(succeeded) → closed → reaped(full)
claims-audit(final) ─open claims→ repairing
accepting ─accepted→ settled(succeeded) → closed → reaped(full, or --keep-remote|--ported for non-merge)
accepting ─rejected→ repairing (reopens with gen + 1 if closed)
settled(failed|blocked|uncertain) → reaped(keep-agent); bead stays open
any ─needs-user→ held(user) ─decided→ previous;  any ─shared blocker→ held(shared) → previous
unmodeled screen or ambiguous effect → unknown-state

PR entry lifecycle (one entry per PR in task `prs` metadata):
open → bot-rounds(head) ─cap→ cap-decision
open ─head changed→ task back to reviewing (gen + 1)
open ─gates green (--auto)→ merging ─merged at reviewed head→ merged
merging ─dequeued (still open)→ open (gen + 1 if head changed)
merging ─merged at unexpected head→ merged + held(user) (release fence kept)
open ─gates green (--watch)→ verified ─merged by anyone→ merged
merged → releasing ─release verified or no deploy→ released
releasing ─failed or timed out→ held(shared): target merges paused, running dependents paused
open ─closed unmerged, replaced via --replaces→ superseded
open ─closed unmerged, no replacement→ abandoned
```

Key lifecycle rules:

- **Signals vs results:** `hc` `idle`/`done` are only lifecycle signals; results require a `report` event from the assigned actor plus `gh` verification at the reported head.
- **Mode & sticky mode:** Each task stores its dispatching `mode` metadata (`--apply-to` updates existing tasks); `--max` is read from the epic's newest `event=mode`. Sticky mode lasts until `orch off`.
- **Generation (`gen`):** Starts at 1, increments on reopen (head change after readiness or rejected acceptance after close), fencing stale decisions and allowing re-close/re-reap.
- **Split and repair PRs:** `prs` metadata tracks each PR's number, head, and state; each PR gets its own `ready`, `merged`, and `released` events (supporting sibling-branch cleanup). Aggregate task settlement runs once all PR entries are terminal (`released`, `superseded`, `abandoned`), evaluated over active (non-superseded) entries so partial landings never silently settle.
- **Dispatch-only mode:** Without `--watch`/`--auto`, `orch next` yields a `brief` after `working` and reconciles later results on the next `orch next` (settling externally merged & released PRs).

### Judgment Requests

Each request is JSON with a stable ID (`<bead>:<kind>:<gen>:<n>`), attached facts, and answer schema. Stale or wrong-generation answers are refused.

| Request | When | Answer |
| --- | --- | --- |
| `define-task` | Imported beads after claim (before worktree); ad-hoc at `task add` | Delegation contract fields, `Broad run:`, base & landing shape (`land-change`), whether an existing branch must reset to `origin/<branch>` |
| `context` | Before re-instruction or repair | `keep`, `compact`, `handoff`, or `new` + instruction text (`orch` runs `agent-quirks.md` steps) |
| `judge-review` | Review bead reported `done` at round head | Per finding: `fix`, `list-in-pr-body`, `drop` (reason), or `follow-up` (title). `widen` is automatic under `--auto`, asked under `--watch` |
| `claims-audit` | Pre-publish, pre-`--auto`-merge, and post-release `claims-audit(final)` under `--auto` | `clear` for that head/released set, or open claims → `repairing` |
| `visual-check` | Visual target before publish | `match` or differences |
| `accept` | Non-merge `done`, `--watch` post-release, or mixed `[released, abandoned]` dispatch-only | `accepted` or `rejected` with reasons |
| `cap-decision` | Local or bot round cap reached | `--watch`: user choice via `needs-user`; `--auto`: restart from last reviewed-good head or hold |
| `abandon` | All active PRs abandoned or work dropped | Disposition of each `blocks` dependent via `needs-user` |
| `answer` | `decided by=user` arrived | Acknowledge; `orch` resumes held step |
| `unknown-state` | Unmodeled dialog/screen, ambiguous leftover intent, or guard refusal | Manual intervention, then `orch next` |
| `brief` | At each yield | None; agent summarizes from `orch status` |

Blocking user questions stay the agent's choice via `orch event <bead> blocked reason=needs-user --body-file …`.

### Safe Effects, Receipts, and Concurrency

- **Natural idempotency first:** `claim` (`bd update --claim` atomic CAS), `close` (`bd close`), `reap` (checks `hc`/worktree/disk), `release` (`event=released`), `decision` (`event=decided` for question ID), `review bead` (checked by `(task, round)`), and `merge` (`--match-head-commit` + `gh pr view` confirmation) derive completion directly from their authoritative sources.
- **Receipts for non-idempotent terminal/agent effects (`start`, `revive`, `send`, `type`, `handoff`):**
  - Each step has a deterministic receipt key (e.g. `<bead>:<gen>:start:<agent>:<op>`, `revive:<finished-address>`, `<bead>:<gen>:send:<agent>:<op>`, `<bead>:<gen>:type:<agent>:<op>:<cmd>`, `<epic>:handoff:<req>`).
  - `hc run` launches (`start`, `revive`, send-revival) attach `--label orch.receipt=<key>` atomically.
  - Before executing `start`, `send`, `type`, or `handoff`, `orch` writes `orch_intent=<key>` (plus pre-turn/screen fingerprint for `send`/`type`). For `send`, `event=re-instructed receipt=<key>` is checked/reused before writing so retries never duplicate the instruction, and the pointer message includes `<key>`.
  - On completion, `orch` writes the completion record (`event=dispatched`/`handed-off` comment, or appends `<key>` to bead `orch_sent` metadata for `send`/`type`) and clears `orch_intent`.
  - On reconcile: if completion or an atomic `orch.receipt` live terminal exists, finish cleanly; if `orch_intent` is left over without proof, **hold as `unknown-state`** instead of retrying automatically.
- **Simple kernel locks:** A tiny `python3` helper holds `fcntl.flock(LOCK_EX)` on lock files under `$HOME/.local/state/orch/locks/` (mode `0700`, sha256-named) until its stdin closes; if the helper ever exits early, `orch` aborts immediately. Kernel releases locks automatically on process death (no stale lock files on Linux or macOS).
  - Three lock scopes, always acquired in order: `target-<sha256(repo, branch)>` → `epic-<id>` (or `bead-<id>`) → `repo-<sha256(repo)>` (short-held during import/re-pull, name allocation, worktree creation/reap, and revive).
- **Target reservation:** `<state>/orch/targets/<sha256(repo, branch)>.json` (updated under the target lock) holds active PR entries (`bead`, `pr`, `head`, `merge_sha`, `phase`, `deadline`). G9 holds whenever any *other* PR has an entry on that target. Entries clear on their own `released` event (or a `decided` clearing a shared blocker). External merges append as `releasing` without overwriting existing entries.
- **Slots:** Under `--max`, `start` and re-instruction `send` count toward active slots while `orch_intent` or a live working agent exists; waiting tasks dispatch FIFO by `queued` event. Idle UI `orch revive` starts no turn and only checks a free slot at launch.

### Merge Gates and Releasing

`orch` checks all 11 gates from `auto-merge.md` immediately before merging:

| Gate | Requirement |
| --- | --- |
| G1 claims-audit | `claims-audit` decided `clear` for this head & generation |
| G2 mode | Task `mode` includes `--auto` |
| G3 head | PR head matches reviewed head (no unexpected commits) |
| G4 ready | `ready head=<sha>` recorded after this head's bot round or local fallback |
| G5 mergeable | PR is open, non-draft, and mergeable |
| G6 checks | Every check on the head passed or was skipped |
| G7 no hold | No `blocked_reason=needs-user` on the task bead |
| G8 approvals | Required approvals & threads resolved; no protected `CHANGES_REQUESTED` |
| G9 release window | No target reservation for another PR, and no deploy/release run queued or in progress on target branch |
| G10 infra plan | Infra plan current for head and non-destructive, else `needs-user` |
| G11 prerequisites | Every `blocks` prerequisite has `settled result=succeeded` |

- **Merge:** Squash merge (via merge queue when configured, else `gh pr merge --squash --match-head-commit`); if squash is disallowed, raise `needs-user`. `orch` never records `merged` from `gh pr merge` exit 0 alone — it reads back `gh pr view` (`MERGED`, `mergeCommit`, head SHA) and verifies the merge SHA on the target branch.
- **Unexpected-head merge:** If a queued PR merges at a different head, keep the target reservation as `releasing`, record `merged` with the observed SHA, and raise `needs-user` rather than reopening or dropping the fence.
- **Releasing:** Fixed 1-hour deadline from `merged`, evaluated once per `orch next` (and polled by `orch watch`):
  - If the task defines `deploy_check`: run it with `ORCH_MERGE_SHA`; exit 0 confirms release, non-zero stays pending until the 1-hour deadline (never auto-skipped).
  - Otherwise, if a GitHub Actions workflow triggered by `push` to the target branch has a job with `environment:`: wait up to 10 minutes for a matching run on the merge SHA (recording skipped/absent build as not deployed if none triggers after 10 minutes), and once running require every applicable deploy job to pass (or a newer ancestor deploy via `merge-base --is-ancestor`).
  - If the repo has no deploy workflow on merge, settle immediately as merged (not deployed).
  - Failure or 1-hour timeout becomes `held(shared)`, keeping the reservation and pausing merges/dependents on that target.

### Reviews, Import, Workers, Handoff, Decisions, Waking

- **Reviews & bot rounds (`supervise.md`):**
  - `review-diff.sh` sizes whole branch (round 1) or `--last-reviewed..HEAD` (incremental).
  - Parentless review bead per round, linked, `review_round` incremented.
  - Different model family via `orch model-family` + `reviewers.sh --not <family>` (`--visual` when visual), skipping quota/outage kinds; `any`-kind model switched per `agent-quirks.md`; reuse same reviewer session when resumable.
  - Caps: whole branch + 1 local incremental round, 2 bot rounds (unless overridden). One bot round per published head regardless of how many bots skip/review; if no bot reviews a head, the local reviewer runs fallback inside that same round (bound to G4, not consuming local cap).
  - `pr-wait --once` + `bot-active.sh` (3-min cutoff); `@codex review` on repair heads; flaky untouched checks rerun per `babysit-pr`, red check never passes G6; reply & resolve handled threads before `ready`; follow-up beads deduplicated via `bd duplicate`.
- **Import & preflight (`preflight.md`, `import.md`):**
  - Order: slot → readiness (`bd list --all --limit 0`) → name pick (`w-<stem>` + discriminator checking `hc`, worktrees, open bead assignees) → re-pull & claim (exact `import-ticket.sh` behavior under `repo` lock: body-diff comment, reparent, guarded status/assignee prep, skipped-pull retry, exit 13 stale guard / exit 1 lost claim, never pull claimed beads) → `define-task` → worktree (`~/.herdr/worktrees/<repo>/<name>`, `direnv allow` only when source allowed & byte-identical) → write `worktree`/`branch`/`base`/`mode` → `orch start`.
  - Batch parents refresh once and are never claimed; targets claim individually and parent closes when all targets close.
- **Workers & context (`start-worker.sh`, `agent-quirks.md`, `reap-worker.sh`):**
  - Preserves hidden child terminal, env vars (`AGENT_BROWSER_NAMESPACE`, `BEADS_ACTOR`, `ORCH_BEAD`, `BEADS_DIR`, `BEADS_DOLT_SHARED_SERVER`, shim `PATH`), `--no-notify`, labels (`orch`, `orch.in`, `orch-context=orch:worker`), per-kind prompts (Pi `$skill:` + `ulw`, Claude `/<skill>`), turn-count confirmation, and reviewer worktree exclusivity (exit 3).
  - Auto-answers folder trust for the assigned worktree only (Claude, Codex, agy); any other dialog (including Codex hook trust) becomes `unknown-state`.
  - Context transitions (`/compact`, `/new`, `/handoff`, Claude `/<skill>` auto-typed after `/new` before `--new-context`, Pi `/new` exit/revival) follow `agent-quirks.md`.
  - Reaping: `--keep-agent` sets `hibernate=ok` only on confirmed non-Codex agents; `--full` runs only after bead close with all `reap-worker.sh` safety guards (including sibling-branch cleanup, `--keep-remote`, `--ported`); `--reviewer` removes only the reviewer terminal & browser namespace. Standalone `swarm-mind` manages its own detached worktree with plain `git worktree add --detach` / `git worktree remove` (plus Codex trust cleanup) as `run-on-host.md` does today.
- **Handoff (`handoff.md`):** Refuse overlap with live `w-`/`r-` terminals → create parentless handoff bead claimed for `h-<slug>` → launch top-level peer via `herdr-app do tab.new` → confirm peer agent status is `working` with no parent → `bd supersede` + `event=handed-off`.
- **Decisions & needs-user hold:** Preserves every `event.sh` guard (`by`, `q`, `a`, `question`, `stale answer`, legacy fallback when `blocked_question` absent, duplicate refusal). Walks parent chain to find the session epic (or parentless review bead's `session`). Panel form accepted only without `HC_TERMINAL_ID`; all other `orch decide` calls accepted only when `HC_TERMINAL_ID` matches resolved `session`. Terminals labelled `orch=<…>` are refused everything except `orch report`. Non-`o-` actors ignored for `ready`/`merged`/`settled`/questions.
- **Waking (`orch watch`):**
  - One `hc events --label orch=<caller> --json` stream (resubscribed with backoff on EOF) porting `watch-agent.sh` heuristics (5 s blocked/error recheck, 30 s idle/done settle, Pi `Compacting` / `◉ N bg tasks`, crash scan excluding `hibernated`, screen tail, 15 min quiet threshold).
  - Polls watched beads every 10 s (epic, children, batch targets, review beads, open parentless review beads with `session=<caller>`).
  - Polls non-terminal PRs (`pr-wait --once`) and `releasing` PRs (release/deadline check) every 60 s (skipping when GraphQL budget low).
  - Reads `<state>/orch/<caller>/cursor.json` (written only by `orch next`, storing bead `updated_at`/comment count, terminal address/`created_ms`/status/turn/fingerprint, PR state/queue/head/checks/bot hash/release status). Any diff exits with `wake <reason> <bead|terminal>`.
  - Standalone `orch watch --terminal <name>… [--bead <id>…] [--since <token>]` appends `since=<token>` for `swarm-mind` callers with no epic.
  - Runs whenever the epic has a supervised task or open `needs-user` hold; `--foreground --timeout <dur>` fallback if background shells are reaped.

### `herdr-app` Mods (`nix-config`)

| Mod | Change |
| --- | --- |
| `shared/events.js` | Add `receipt`, `replaces`, and any new field keys to `KNOWN_KEYS`. Write `receipt` first after `event=<name>` so old parsers keep working. |
| `shared/orch.js` (new) | Resolve `orch` from `PATH`, `$HOME/.nix-profile/bin`, `/etc/profiles/per-user/$USER/bin`; show `"orch not installed"` if missing. Used by `revive.js` and `fleet/main.js`. |
| `panda-focus/integrations/claude.sh`, `pi.ts` | For `orch-context=orch:<role>`, run `orch context <role>` (resolving `orch` with Nix profile bins on `PATH`). Keep legacy script path until Stage 3. |
| `shared/revive.js` | For `orch-context=orch:worker`, call `orch revive <address>` and use returned `{ address }`. Keep legacy branch until Stage 3. |
| `fleet/main.js` `submit` | For `orch-context=orch:orchestrator`, run `orch decide --bead <bead> --question <id> --answer <text> --by user --source panel` via `exec("/usr/bin/env", ["BEADS_DIR=<dir>", orchBin, …])`. Show `"Recorded"` on success or keep draft + show error. Keep legacy typed fallback until Stage 3. |
| `shared/tasks.js`, `shared/words.js`, `beads/` | Unchanged (event names, report kinds, labels, and field encoding stay compatible). |

`orch revive <address>` (runs without `HC_TERMINAL_ID`):
1. Check `hc ls --all --label orch.receipt=revive:<address> --json` first; if a live replacement already exists, remove `<address>` if still present and print `{ "address": <replacement> }`.
2. Otherwise read `hc get <address> --json` (requiring `orch-context=orch:worker`, `resume` label, `ORCH_BEAD`). Never revive Codex.
3. Under `epic-` → `repo-` locks, run launch guards (name, worktree, assignee, reviewer exclusivity, resumable kind, agent binary on `PATH`, free slot).
4. Port `shared/revive.js`'s resume plan: command/session from `resume` label (never saved argv's bootstrap prompt), `env K=V` assignments from argv, `--parent` only if parent is live, non-runtime labels kept (excluding `orch.receipt`), `--no-notify`, no prompt, `--label orch.receipt=revive:<address>`.
5. Confirm replacement is `live`, then `hc rm <address>` and print `{ "address": <replacement> }`.

### Rollout

Simple three-stage rollout for a single-user workstation:

1. **Stage 1 (side by side):** Land `orch/`, flake package/check, `pr-wait --once`, and dual-branch `herdr-app` mods; install `orch` via `nix-config`. Legacy skills and scripts stay completely untouched. Run shadow sessions (`orch next --dry-run`) and live toy-repo smoke.
2. **Stage 2 (cutover):** Once the testing gate passes, finish/`--off` active sessions and confirm quiet via `orch status --all-sessions`. In one commit, switch the skills to `orch` and delete `orchestrate-host/scripts/` and `tests/`, then update and switch `nix-config`. Rollback = revert that commit and switch `nix-config` (additive bead fields stay readable by legacy scripts).
3. **Stage 3 (cleanup):** Remove legacy mod branches from `nix-config`.

### Skills After Cutover

- `orchestrate-mode/SKILL.md`: Keeps flags, authority, briefs, blocking-question policy, and judgment rules; workflow becomes `orch next` → `orch decide` with background `orch watch`. Step-sequencing reference files are deleted once mapped in `orch/RULES.md`.
- `orchestrate-worker/SKILL.md`: Reports via `orch report`.
- `orchestrate-host/`: Keeps `references/agent-quirks.md`; `detect-host.sh` and `scripts/` are removed.
- `swarm-mind/references/run-on-host.md`: Uses `orch start`, `orch watch --terminal`, `orch send --worktree`, and `orch reap --reviewer` (with plain `git worktree add --detach` / `git worktree remove` as today).
- `track.md`: Stays with the agent, feeding `orch import`.

## Testing and Verification

Commands (from repo root):
- Sandbox (`nix flake check path:.`): runs `tsc --noEmit -p orch` and `node --test 'orch/test/**/*.test.ts'` (Layers 1–4 offline).
- Host checks: `nix eval --file tests/selector.nix`, `bash tests/packs.sh`, `bash tests/check-updates.sh`, `python3 skills/productivity/babysit-pr/tests/check.py`, package smoke (`nix build .#orch` + clean `PATH` `orch doctor` pass/fail), `ORCH_REQUIRE_MODS=1 HERDR_MODS_DIR=~/personal/nix-config/modules/home-manager/services/herdr-app/mods node --test 'orch/test/contracts/*.test.ts'`, and `nix-config`'s `herdr-app` tests (`agents-shared.mjs`, `agents-revive.mjs`, `fleet-model.mjs`).

Test layers:

1. **Rule & fix parity checklist (`orch/RULES.md`):** Maps every normative rule from the current skills/scripts and every behavior `fix` commit from the source window to its new owner (`orch` step, judgment request, or agent policy) and named test or eval. Cutover requires every row covered.
2. **Pure state-machine & gate unit tests:** Transition tables covering every task and PR lifecycle state × input, all 11 merge gates (G1–G11), split/repair PR aggregation (including `[superseded, abandoned]` and mixed `[released, abandoned]`), bot-round accounting, and core invariants (no merge with an open gate or wrong head, no `--full` reap before close, no stale/duplicate decision, merged work settles in every mode, mode stays sticky until `orch off`, `--max` respected, failed release blocks target merges).
3. **`herdr-app` contract tests:** Golden fixtures for event comments (with/without `receipt`, `replaces`), labels, and `orch context` output; outside the sandbox (`ORCH_REQUIRE_MODS=1`), imports `shared/events.js` and `shared/tasks.js` directly to verify parsing across old and new `KNOWN_KEYS`.
4. **Integration & crash-recovery tests (with fakes):** Disposable git remotes, throwaway embedded `bd`, fake `hc`, and fake `gh` (with merge queue):
   - Ports every test case from `orchestrate-host/tests/check.sh`, `import.sh`, and `ready-summary.sh`.
   - Covers multi-epic target gating, concurrent claims/locks, split & external merges, dequeue vs unexpected-head merge, explicit `deploy_check` & deploy wait, batch-target panel answers, `orch watch` cursor & standalone `--terminal`/`--since`, `orch revive` (promptless, dead parent, Codex refused), FIFO slots, and crash/retry recovery on `start`, `send`, `revive`, `merge`, and `decide` (confirming no duplicate sends/launches and clean `unknown-state` holds when ambiguous).
5. **Agent evals & live smoke:** Port/update `orchestrate-mode` and `orchestrate-worker` evals (grading judgment requests and `orch report`). Run at least one real shadow session (`orch next --dry-run`) with every mismatch explained, then a live toy-repo run on `herdr-app` exercising `--watch`, `--auto` with merge + release, `--max 1`, `--handoff`, panel answer, compaction re-inject, and revive.

## Out of Scope

- MCP server (can wrap `next`/`decide`/`status` later if ever wanted).
- XState (plain pure `transition(state, event) -> [state, effects]` function).
- T3 Code host (`orch detect` keeps refusing it).
- Background daemon or separate state database.
- Changes to `bd`, `hc`, or `gh`.
- Multi-machine `hc` orchestration.
