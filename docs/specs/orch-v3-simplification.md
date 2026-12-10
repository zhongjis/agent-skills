# Spec & Implementation Plan: `orch` v3 Simplification & Skill Reorganization

- **Version:** `v6` (Codex Round 6 `global-ljhs` confirmed the Round 5 `deploy_check` blocker resolved; final Slice 2 transport-rewrite fixture sentence tightened to remove the advertised-tip contradiction)
- **Status:** Plan review complete (6 Codex `/swarm-mind` rounds: 17 → 10 → 7 → 5 → 1 → 0 functional blockers; ready for user approval and implementation)
- **Baseline commits:** `3b9229123935b051e2d8c127b2dd8fa3e8a13906` (`agent-skills`), `d1b057c080856baa7348c4f10c8f859c33882bba` (`nix-config` `herdr-app` consumer context)
- **Companion docs:** [ADR 0001](../adr/0001-orch-thin-host-wrapper.md), [Orchestration Glossary](../../skills/productivity/orchestrate-mode/GLOSSARY.md)

---

## 1. Agreed Decisions (Authority)

These decisions are settled with the user and govern every slice below:

1. **Thin host & agent-quirks wrapper:** Slim `orch`'s core orchestration plumbing back to a single flat TypeScript layer absorbing `hc`, `herdr-app`, coding-agent quirks, worktrees, and `bd` mechanics — not workflow policy, GitHub Actions YAML parsing, or Markdown scraping.
   - *Size accounting:* Report **core plumbing** (`orch/src/` excluding `pr-wait.ts` and `skill.md`) separately from the ported **`pr-wait.ts`** module (~700–900 LOC replacing Python `pr-wait` on `orch` hosts). With full v2 intake/handoff, session rendering/context, multi-lane watch, and checkout/OID-safe reap preserved in readable formatting (without line-packing), core plumbing settles around ~4,960 LOC (down from 5,401 LOC baseline across 34 nested files to 18 flat modules, with the ~580-LOC Actions YAML/release-gate subsystem and post-launch `/mode-model` switching deleted).
2. **PR watching (`orch pr wait`) with dual-path first draft:** Delete `orch pr ready`, `orch pr released`, and the 581-LOC GitHub Actions YAML / Go `yq` / NFA glob / cross-repo `unreleasedPeers()` subsystem. Translate `skills/productivity/babysit-pr/scripts/pr-wait` into TypeScript inside `orch` as `orch pr wait`. In the first draft, keep **both**: `babysit-pr/SKILL.md` keeps T3 Code's `watch_pull_request` routing first, detects v3 `orch pr wait` using a positive command-specific probe (`orch pr wait --help 2>/dev/null | grep -q -- '--until'`), and falls back to `scripts/pr-wait` (Python) otherwise.
3. **Lighter `orch task settle` & slim safe cleanup:** Remove the GitHub Actions release gate from `settle`. For `result=succeeded` tasks with recorded PRs, `settle` verifies trusted PR provenance and live merge onto the authorized target branch (using the authoritative GitHub branch tip) before closing as claimant, reconciling batch parents, recording settlement, and cleaning up (non-success outcomes preserve claims, open status, and worktrees). Slim `agent-reap.ts` preserving all anti-data-loss, linked-worktree checkout + atomic expected-OID protection, ref/owner/remote checks, `--keep-remote`, and `--ported`, while dropping `reap/*.json` journal creation/draining (refusing cleanup with an actionable path message if a leftover v2 journal exists), `insteadof` URL parsers, and dead `--reviewer` reap code. Post-merge deploy verification lives in `orchestrate-mode` against an explicit non-YAML release contract established before merge.
4. **Local-only `orch session watch` (after Slice 2 PR cutover):** Drop GitHub PR/release polling from `orch session watch` in Slice 2 (PR waiting moves to `orch pr wait`). Watch local `herdr` terminals and local `bd` task/review events, waking immediately on unhandled reports with explicit report-ID acknowledgement, plus a non-blocking `--once` mode.
5. **Models & optional `--model`:**
   - Workers **always** launch with each agent's default model — never pass `--model` for workers.
   - Add `orch agent models [kind]` so `orch` discovers available models and families per agent (`pi`, `agy`, `claude`, `codex`, `copilot`).
   - Reviewers keep `--model` **optional**: fixed-family reviewers use their default model; Pi reviewers launch on default first (no `--model` flag, no brief yet) and verify the live `model` label emitted at startup — passing native `--model` only when the default family matches the author's family; post-launch `/mode-model` keystroke switching is deleted.
6. **`orch --skill` replaces `orchestrate-host`:** Merge `skills/productivity/orchestrate-host/` (command guide + residual agent quirks) into a built-in `orch --skill` flag shipped inside `orch/` (like `hc --skill`). Retire `skills/productivity/orchestrate-host/`, leaving **3 orchestration skills**:
   - `orchestrate-mode` *(user-only slash command)* — sticky task delivery playbook, referencing `orch --skill`.
   - `swarm-mind` *(user- or model-invocable)* — keep core review principles intact; run standalone invocations inside a **Scoped orchestrator session** via `orch --skill` (`[o]` pane, session epic, compaction recovery, auto-closed when reviews finish), reusing an active **Sticky orchestrator session** when already inside `orchestrate-mode`.
   - `orchestrate-worker` *(dispatched agents only)* — standing worker/reviewer contract (core contract preserved).

---

## 2. Out of Scope

- **No multi-host abstraction or T3 Code adapter:** `T3_MCP_URL` remains an explicit refusal in `orch`. Do not introduce a host-driver interface for a hypothetical second host.
- **No replacement of `withLocks` (`python3` flock daemon):** `orch/src/exec.ts` keeps its existing kernel flock helper and `flake.nix` keeps `python3` in `orchRuntimeInputs`.
- **No changes to `hc` binary or `bd` binary:** Work within `hc` (0.1.23+) and `bd` (≥ 1.3.4) as installed.
- **No deletion of `babysit-pr/scripts/pr-wait` (Python):** Both `orch pr wait` and Python `pr-wait` remain shipped in this first draft.
- **No workflow scheduler or remote auto-mutation:** `orch` still never merges PRs, posts GitHub comments, pushes beads, or writes tracker close-out comments.
- **No rewrite of `swarm-mind` review principles or `orchestrate-worker` core contract:** Only `swarm-mind`'s host/model pointers (`SKILL.md`, `references/run-on-host.md`) and `orchestrate-worker`'s report-evidence clarity change.

---

## 3. Hard Constraints, Compatibility & Cutover Contracts

1. **Runtime & packaging (`flake.nix`, `orch/AGENTS.md`):**
   - Bun runtime with `@stricli/core`, shipped as a `bun build --compile` binary; argv-only subprocess invocation (never through a shell); Linux and Apple-silicon macOS support.
   - Full flake gate (`nix flake check path:.` + `nix build path:.#orch`) must pass at **every** slice boundary.
   - `orch/test/parity.test.ts` enforces that every `orch`-owned row in `orch/RULES.md` links to a literal top-level `test('...', ...)` title in `orch/test/**/*.test.ts`. Every slice updates `orch/RULES.md` in lockstep.
2. **`herdr-app` consumer wire compatibility & cross-repo cutover (`ORCH_REQUIRE_MODS=1`):**
   - Preserve terminal labels (`orch=<owner>`, `orch-context=orch:orchestrator|worker`, `orch.in=<ms>:<kind>`, `hibernate=ok`, `hibernated`, `resume`), event comment format (`shared/events.js`, `shared/tasks.js`), `orch session context orchestrator|worker` golden formats, and `orch agent <address> revive` stdout JSON (`{"address":"<new-addr>"}` consumed by `herdr-app/mods/shared/revive.js:126-130`).
   - **Legacy terminal cutover (both live AND finished resumable terminals):** `herdr-app/mods/shared/revive.js:86-96,133-137` derives and executes the old adjacent `start-worker.sh` script on any finished resumable terminal whose `orch-context` is a legacy script path, and `panda-focus/integrations/pi.ts:113-124` invokes that legacy context script on compaction. Therefore:
     1. Before switching `nix-config` after removing old store scripts, audit ALL terminals via `hc ls --all` + `hc get` for any live OR finished resumable (`resume` label present) terminal whose `orch-context` does not start with `orch:`.
     2. Drain live legacy terminals cleanly; for finished resumable legacy terminals, remove their `resume`/`orch-context` labels or `hc rm` them.
     3. In `nix-config` (`herdr-app/mods/shared/revive.js`), guard legacy script-path revival with an explicit existence check returning an actionable refusal (`"legacy worker script missing; start a fresh worker with orch"`) instead of an opaque spawn error.
   - **Two distinct cross-repo verification gates (`land-env-change` ordering):**
     - **Gate A (`agent-skills` Slice 3 boundary):** Run `ORCH_REQUIRE_MODS=1 HERDR_MODS_DIR=<pinned-d1b057c-mods>` against the currently installed `nix-config` (`d1b057c`) — proves `agent-skills` Slices 1–3 push safely without breaking existing `herdr-app`. Keep distinct contract assertions for modern `orch:orchestrator|worker` revive JSON + compaction context and legacy `orch-labels.golden.ts` classification.
     - **Gate B (`nix-config` staged checkout boundary, before switch):** Run `ORCH_REQUIRE_MODS=1 HERDR_MODS_STAGE=v3 HERDR_MODS_DIR=<staged-nix-config-mods>` against the staged `nix-config` checkout containing the `fleet/model.js` `slotsOf` Pi-`bg` parity change and `revive.js` legacy missing-script guard.
     - Rollback reverts the `nix-config` pin cleanly because `babysit-pr` and `orchestrate-mode` both probe `orch pr wait --help 2>/dev/null | grep -q -- '--until'` and fall back to Python `pr-wait` if `orch` rolls back to v2.
   - **Live bead compatibility:** Retain `handoff_receipt`, `handoff_signature`, and `orch_intent` in `intake.ts` (active incomplete-handoff guard at `intake-handoff.ts:162-186`). Retain read-only fallback for `orch_definition.landing.target` on in-flight beads while stopping new writes. Delete only dead v1 relics (`meta['gen']` / `generation`, `orch.receipt`).
3. **Long input & role guards:** Plain flag values with newlines or >200 chars remain refused (`--file` / `--<flag>-file <path|->` / stdin). Worker/reviewer terminals (`orch=<owner>`) remain restricted to `worker report`, `task follow-up`, and read-only commands (`role_denied`, exit 1).
4. **Exit codes:**
   - Core `orch`: `0` success; `1` refused; `2` usage / bad input; `3` uncertain effect; `4` no free slot (also `session watch --once` quiet); `5` intake duplicate `external_ref`; `6` review findings pending; `7` launched program not installed; `13` intake claim/identity race.
   - `orch pr wait` (exact Python `pr-wait` parity): `0` ready/merged; `1` blocked/closed/failed; `2` bad input/error/duplicate watcher; `3` bot timeout; `4` waiting (`--once --json` only).

---

## 4. Target Architecture & Detailed Contracts

### 4.1 Target CLI Surface (`orch`)

```text
orch --skill | --help | -h

orch session  init <slug> (--mode <flags> | --scoped) [--from <handoff>]
              off
              status [--live] [--summary] [--all-sessions]
              watch [--terminal <name>…] [--bead <id>…] [--timeout <dur>] [--after <comment-id>…] [--once]
              context orchestrator|worker
              doctor

orch task     import <tracker-url> --key <slug> [--blocker] [--adopt <epic>]
              add --file <path|-> [--key <slug>]
              show <task>
              ready [--epic <id>]
              note <task> <event> [k=v…] [--file <path|->]
              ask <task> --file <path|->]
              answer <task> --question <id> --file <path|-> [--by user|orchestrator]
              settle <task> --result succeeded|failed|blocked|uncertain [--file <evidence.md>]
              follow-up --file <path|->]
              handoff --file <path|-> [--task <task>…] [--kind <kind>] [--flags "<flags>"]

orch worker   start <task> [--task-file <task.md>] [--kind <kind>] [--resume <session>] [--base <ref>] [--name <name>]
              report --kind ready-local|pushed|pr-opened|blocked|done --head <sha> [--pr <url>] [--replaces <url>] --file <r.md|->]
              reap <task> (--keep-agent | --full <branch> [--keep-remote | --ported <checkout>])

orch reviewer start (--task <task> | --target <commit> --brief-file <b.md> [--base <ref>]) [--kind <kind>] [--not <family>] [--model <id>] [--visual]
              round <review> --target <commit> [--repin] [--base <ref>]
              findings <review>
              close <review>

orch agent    models [kind]
              <name> info | read [--lines <n>] | steer --file <f|-> [--new-context] [--ack <comment-id>]
                     compact [--file <f>] | new | handoff --file <f|->
                     interrupt | stop | revive | model <model-id>

orch pr       wait <pr-or-task> [--repo <owner/name>] [--until green|ready|any-change] [--interval <sec>]
              wait <pr-or-task> [--repo <owner/name>] --once --json
```

### 4.2 Detailed Behavioral Contracts

1. **Dispatch eligibility & same-claimant resume (`intake.ts`, `worker.ts`):**
   - `isSessionTask(bead, epic)`: `bead.parents.length === 1`, parent is `epic.id` OR a validated direct child of `epic.id` with `metadata.batch === true`, `bead.issueType !== 'epic'`, `bead.metadata.batch !== true`, `bead.status !== 'closed'`, `bead.status !== 'deferred'`. (Accepts any tracker delivery type: `task`, `bug`, `feature`, `chore`, etc.)
   - `isFirstDispatchReady(bead, epic)` (used by BOTH `orch task ready` and fresh `orch worker start`): `isSessionTask` AND `bead.status === 'open'` AND `!bead.assignee` AND `!bead.metadata.blocked_reason` AND all `blocks` deps `closed`.
   - **Same-claimant resume** in `orch worker start`: if `isSessionTask` AND `bead.status === 'in_progress'` AND `/^w-/.test(bead.assignee)` (matching `--name` if supplied) AND no live worker holds the bead AND `!bead.metadata.blocked_reason` AND all `blocks` deps `closed`, reuse the existing claim directly without re-pulling. First-dispatch tracker re-pull + atomic claim remain unchanged inside the single top-level lock.
   - `normalizeKey()`: lowercases mixed-case `--key` slugs (e.g. `A2A-911` → `a2a-911`) before validating `/^[a-z0-9][a-z0-9-]*$/` (≤ 30 chars).

2. **Reviewer range, `--repin` & verbatim findings (`reviewer.ts`):**
   - **Declared base ref:**
     - `--task <task>`: persists `review_base_ref` from `task.metadata.base` (stripping `@<sha>` suffix) AND `review_from` (round-1 `from` SHA).
     - Standalone `--target <commit> --brief-file <b.md>`: persists `review_base_ref` if `--base <ref>` is supplied; otherwise leaves `review_base_ref` unset (incremental rounds work from `prev.head`; `--repin` requires `--base <ref>` when no ref is recorded).
   - **Moving-base `--repin`:** `orch reviewer round <review> --target <commit> [--repin] [--base <ref>]`:
     - Without `--repin`: requires `prev.head` to be an ancestor of `<commit>` (exit 1 `not_ancestor` otherwise) and reviews incremental `prev.head..commit`.
     - With `--repin`: resolves `<base-ref>` (`--base` override → `review_base_ref`; refuses if missing or invalid). If `<base-ref>` is a remote-tracking ref like `origin/<branch>`, refreshes it via `git fetch --no-tags origin <branch>` into `FETCH_HEAD` (never moving local branches) and computes `git --no-replace-objects merge-base <fetched-tip> <commit>` (for local refs, resolves directly). Works cleanly whether `<commit>` is rebased or a descendant of `prev.head`, updating `review_base_ref` when `--base` is passed.
   - **Per-round positive `model_verified` gate & verbatim findings (`findings`):**
     - Keep actor + round-head `kind=done` gate (exit 6 `pending` while working; exit 1 if finished without done report).
     - For `any`-family review beads (`pi`, `copilot`), `findings` requires **`metadata.model_verified === true`** on **that specific round bead** (refusing `false` or unset/missing with exit 1 `model_unverified`, including legacy `any`-family beads lacking the key; fixed-family kinds `claude`/`codex`/`agy` are verified by kind and remain readable for legacy beads).
     - Delete `findingsOf()` heading slicing: return the review bead's full `notes` verbatim (or the done report comment body when `notes` is blank; exit 1 if both are empty — never synthesize `"No findings."`).

3. **Model discovery, Pi verified-default launch & Copilot baseline refusal (`models.ts`, `launch.ts`, `reviewer.ts`):**
   - `orch agent models [kind]` prints structured kind/family/available-models info:
     - Fixed kinds: `claude` (`claude`), `codex` (`gpt`), `agy` (`gemini`).
     - `pi`: `any`-family. Because Pi's `profiles` extension resolves defaults dynamically at TUI startup, `orch agent models pi` reports `defaultFamily: "unknown"` and lists available models via `pi --list-models` excluding `opencode`, `opencode-go`, `llama-swap` providers, classifying each `<provider>/<id>`'s family deterministically.
     - `copilot`: `any`-family. Because the pinned `herdr-app/mods/panda-focus/integrations/copilot.sh:1-23` hook emits only `resume` and does **not** emit a `model` label, `orch agent models copilot` reports `modelLabelSupported: false`, `models: []`, and `orch reviewer start --kind copilot` is **explicitly refused (exit 1 `model_unverified: copilot hook does not emit model label`)** on the current baseline (and never auto-selected from the chain) until a future consumer hook emits verified model labels.
   - **Workers:** NEVER pass `--model` (Pi always runs its user-configured default).
   - **Reviewers:** Preserve `swarm-mind` chain order (`claude codex pi agy`; visual: `agy claude codex pi`, skipping unverified `copilot`), quota skips, distinct families, and user-named `--kind`/`--model` override (and `orchestrate-mode` worker fallback chain).
     - **Pi reviewer with `--model` omitted (verified-default first!):**
       1. Create the review bead initialized with **`model_verified: false`** (never inheriting `true` across rounds).
       2. Launch Pi interactively with **NO `--model` flag** and **NO review brief in `argv`**.
       3. Wait for Pi TUI startup (when `herdr-app/mods/panda-focus/integrations/pi.ts:29-55` emits the live `model` label) and read `model` via `hc get`:
          - **Allowed family (≠ excluded author family):** Keep this default terminal (no `--model` ever passed!), record `model_id`, `model` (family), and **`model_verified: true`** on the bead, deliver the review brief via `hc send`, and confirm `working`.
          - **Excluded family (== author family):** Stop and remove that default terminal (the brief was NEVER sent!). Select the first eligible non-excluded model from `orch agent models pi` (if none exists, release/close the unstarted bead, run scoped rollback if applicable, and exit 1). Relaunch Pi with native `--model <provider>/<id>` (still no brief in `argv`), verify the live `model` label confirms the allowed family, then set `model_verified: true`, deliver the brief via `hc send`, and confirm `working`.
          - **Missing/unverifiable `model` label (on default or override launch) or still excluded family after override:** Stop and remove the terminal. If teardown is confirmed clean, release/close the unstarted bead, run scoped rollback if applicable, and exit `1` (`model_unverified` / `model_family_mismatch`); if stopping the terminal is uncertain, exit `3` (without rolling back scoped `[o]`).
     - **Pi reviewer with explicit `--model <id>`:** Validate `<id>` against `orch agent models pi` and `family(id) !== excluded` before provisioning; pass `--model <id>` natively (no brief in `argv`), run the exact same live `model`-label verification before setting `model_verified: true` and sending the brief.
     - **Verified per-harness launch flags:** `--model <id>` for `pi`, `claude`, `agy`; `-m <id>` for `codex`. **Delete** post-launch `/mode-model` keystroke retargeting.
     - **Multi-round positive verification (`reviewer round`):** Every new round bead explicitly sets **`model_verified: false`** on creation (overriding `...prev.bead.metadata`!).
       - Native resume path (live or resumed Pi terminal): read the terminal's live `model` label BEFORE sending round N's brief; if verified ≠ excluded family, update the new round bead to `model_verified: true` and send the brief. If the label is missing or equals excluded family (e.g. from a resumed profile override), stop the terminal and fall back to fresh launch with explicit `--model <persisted-model-id>` + pre-brief verification (failing closed exit 1 if still unverified, or exit 3 if stop/send is uncertain).
       - Fresh relaunch path: launch without brief in `argv` using persisted `--model <model_id>`, verify live `model` label, set `model_verified: true`, then send the brief.

4. **Single-level lock ordering, `agy` exclusion & scoped-session synchronization (`exec.ts`, `launch.ts`, `session.ts`, `reviewer.ts`):**
   - **Non-nesting ordered locks:** Because `withLocks` rejects nested calls (`exec.ts:115-128`), every mutating command acquires ALL required lock scopes in **one single top-level `withLocks(...)` call** (ordered canonically: `session` → `group` → `repo` → `exclusive`), calling internal `*Unlocked()` helpers inside:
     - `worker start`: acquires `{ session: owner, group: { kind: 'epic', id: epic.id }, repo: dbLock, ...(kind === 'agy' ? { exclusive: 'agy' } : {}) }` ONCE before `claimUnlocked()`, holding it through claim + provision + launch confirm/uncertain (so a losing concurrent `agy` start leaves zero claim or worktree side effects).
     - `reviewer start` / `reviewer round` / `reviewer close`: acquires `{ session: owner, ...(epic ? { group: { kind: 'epic', id: epic.id } } : {}), ...(needsAgy ? { exclusive: 'agy' } : {}) }` ONCE before worktree creation, bead creation/close, or claim — serializing cleanly with `session init` / `session off` (which also lock `session: owner` + `group: epic`).
     - `agent revive`, `agent new` (on relaunch), `task handoff` (when `--kind agy`): acquires `{ session: owner, ...(epic ? { group: { kind: 'epic', id: epic.id } } : {}), ...(needsAgy ? { exclusive: 'agy' } : {}) }` ONCE before terminal removal / peer claim / `herdr-app do tab.new`.
   - **Outside-Herdr `agy` probe distinction (`launch.ts`):** Inside the `exclusive: 'agy'` lock, check both `hc` fleet and outside-Herdr `pgrep`:
     - `pgrep` exit `1` → cleanly no outside `agy` process (allow).
     - `pgrep` exit `0` → live outside `agy` process found (refuse `agy_busy`, exit 1).
     - Any other exit code or spawn error (`ENOENT`, etc.) → fail closed (`agy_probe_failed`, exit 1; never conflate probe failure with "no process").
   - **Scoped orchestrator sessions (`session.ts`, `reviewer.ts`):**
     - `orch session init <slug> --scoped`: reuses an existing sticky session epic untouched; otherwise creates/reuses an epic with `metadata.scoped = true`, sets `[o] <title>`, `orch-context=orch:orchestrator`, and updates the active-session cache.
     - Scoped review beads remain parentless (no `--parent` epic, preserving `watch` and `herdr-app` task-row semantics) with `metadata.session = <owner>`, `metadata.scoped_epic = <epic-id>`, and `discovered-from:<epic-id>`. Task-linked reviews keep `metadata.review_task = <task>`.
     - On `reviewer close`, AND on **confirmed** pre-launch failure, confirmed pre-brief model-mismatch cleanup (exit 1), or exit 7 (`not_installed`, dead terminal removed, claim released) during `reviewer start`, query open/in-progress/blocked review beads with `metadata.scoped_epic = <epic-id>` inside the top-level session+epic lock: when zero remain on a `scoped: true` epic, clear `[o]` + `orch-context`, close the scoped epic, and preserve `session off`'s off-fence + active-session cache during a beads outage. **On exit 3 (`uncertain`), NEVER roll back `[o]` or close the scoped epic**, because a live reviewer terminal may still exist.

5. **Cursor-safe `watch` & confirmed explicit report-ID acknowledgement (`activity.ts`, `watch.ts`, `records.ts`, `agent.ts`):**
   - **Slice split for `watch.ts`:**
     - *Slice 1* delivers unified `activity.ts` `effectiveStatus()`, explicit report-ID acknowledgement, `--after`, `--once`, `--terminal`-to-bead resolution, and `AbortSignal` cancellation while **retaining** the temporary `pr-legacy.ts` PR/release wake lane so the active Slice 1 playbook continues receiving PR/release wakes.
     - *Slice 2* removes the `pr-legacy.ts` PR/release wake lane from `watch.ts` atomically when `orch pr wait` and the updated PR playbooks land.
   - `activity.ts` owns one `effectiveStatus(terminal)` function used by `status`, `agent info`, `watch`, `reviewer`, and `slot`: promotes a live `pi` terminal whose own status is `idle` or `done` and whose `labels.bg` is a positive safe integer (`/^[1-9]\d*$/` and `Number.isSafeInteger`) — or whose screen shows `◉ N bg tasks` when screen fallback applies — to `working`; never promotes `blocked`/`error`/finished/non-Pi.
   - **Single explicit report-ID acknowledgement protocol (zero write-ahead or inferred suppression!):** A watched non-closed task or review bead (including one resolved from `--terminal <name>` via `assignee`/`ORCH_BEAD`) has an **unhandled** report iff there exists an assigned-actor `event=report` comment `R` (with ID `R.id`) on that bead such that NONE of the following holds:
     1. The bead is `closed`, OR
     2. `R.id` is passed via invocation-local `--after <comment-id>`, OR
     3. A subsequent orchestrator comment **`event=acked report=<R.id>`** exists on that **same bead**.
   - **Two confirmed producers of `event=acked report=<R.id>` (both validate that `<R.id>` is an `event=report` comment on that exact bead before writing!):**
     - `orch task note <bead> acked report=<comment-id>` (used directly after handling a report, including after non-success `settle`).
     - `orch agent <name> steer --ack <comment-id> --file <instr.md>`: keeps write-ahead `event=re-instructed` **without** any `ack=` field, sends and confirms `working`, and appends `event=acked report=<comment-id>` **ONLY AFTER delivery is confirmed `working`**. If `steer` fails (exit 1) or returns `uncertain` (exit 3), NO `event=acked` is written, so a fresh `watch` still wakes on that report!
   - Each report wake prints `wake report <bead> comment=<id> kind=<kind> head=<sha>` (with `pr=<url>` if present). Durable `event=acked report=<id>` comments in `bd` survive supervisor restarts cleanly; `--after <id>` stays invocation-local.
   - **Slice 1 supervisor rule:** Update `orchestrate-mode/references/supervise.md` in Slice 1 so supervisors acknowledge handled reports via `orch agent <name> steer --ack <comment-id>` or `orch task note <bead> acked report=<comment-id>` (or `--after <comment-id>` while deferring).
   - Historically settled terminals remain ignored in session baseline; genuinely new idle/done/blocked/error transitions keep the 5s blocked/error recheck, 30s idle/done settle, and 15m quiet timer. `--once` checks immediately and exits `0` (with wake line) or `4` (quiet).

6. **Authoritative settlement provenance, non-success retention, batch recovery & safe reap (`settle.ts`, `git-repo.ts`):**
   - **Lock & reload:** `orch task settle` acquires one top-level lock `{ session: owner, group: { kind: 'epic', id: epic.id }, repo }` and re-reads the bead, events, and claimant inside the lock so concurrent retries cannot race.
   - **Active PR provenance (when `result === 'succeeded'`):** Preserve `taskFacts()` attributed active-PR resolution (all orchestrator-dispatched workers + current assignee, `replaces` exclusion, refusing `published` work with zero recorded PRs). Validate each PR URL against the task's authorized source repository (`sourceOrigins` + `githubRepoOf` in `git-repo.ts`) and expected target branch (`task.metadata.target` → legacy `orch_definition.landing.target` → `epic.metadata.target`; if none recorded, accept `gh pr view`'s `baseRefName` only after `git check-ref-format`).
   - **Authoritative live merge proof (immune to Git transport rewrites, disabling replace objects, no Actions YAML):** In the source checkout:
     1. Query `gh pr view <url> --json url,state,baseRefName,headRefOid,mergeCommit` (confirming canonical URL in `<authorized-repo>`, `state === 'MERGED'`, matching expected `baseRefName`, valid `mergeCommit.oid`).
     2. Query the **authoritative GitHub branch tip** directly from `<authorized-repo>` via `gh api repos/<authorized-repo>/git/ref/heads/<target> --jq .object.sha` (`<live-tip>`, matching existing `github-target.ts:15-29` — never trusting `git ls-remote origin`, which follows `insteadOf` transport rewrites!).
     3. Fetch `<live-tip>` (and `<mergeCommit.oid>` if absent locally) via `git --no-replace-objects fetch --no-tags origin <live-tip>` without moving any local ref, and prove `git --no-replace-objects merge-base --is-ancestor <mergeCommit.oid> <live-tip>` for EVERY active PR.
   - **Outcome-gated 5-step idempotent flow:**
     - **If `result === 'succeeded'`:**
       1. Verify all active PRs above and record any missing `event=merged sha=<mergeSha> merged_sha=<mergeSha> head=<head> target=<target> pr=<url>` per PR.
       2. Close task bead as claimant (`--actor <claimant>`) if `task.status !== 'closed'`.
       3. Reconcile batch parent: if `task`'s parent has `metadata.batch === true` and `status !== 'closed'`, and ALL children are `closed`, close the batch parent (runs independently of whether step 2 just closed the child or a prior interrupted run already closed it).
       4. Record `event=settled result=succeeded` if latest orchestrator `settled` event is not already `succeeded`.
       5. Close open review beads via direct `closeReview()` call; if `activePrUrls.length > 0`, run `--full` reap (deleting worktree/branches); if local-only (`activePrUrls.length === 0`), run `--keep-agent` resource-only cleanup (retaining branch & worktree as deliverable).
     - **If `result` is `failed`, `blocked`, or `uncertain`:**
       - Do **NOT** close the task bead or batch parent; preserve the assignee claim, worktree, and branch.
       - Record `event=settled result=<result>` (idempotently). Callers acknowledge any triggering report via `orch task note <task> acked report=<id>`.
       - Close open review beads directly and run `--keep-agent` resource-only cleanup (stopping browsers/daemons, keeping agent/worktree/branch intact).
   - **Safe reap (~180 LOC, keeping `worker reap` verb):**
     - Preserve owner/bead/root-or-home/worktree/branch/terminal binding checks, `resources.ts` (`ORCH_BEAD` `/proc` + `KERN_PROCARGS2`, browser, Compose), `--keep-remote` (clean pushed head), `--ported <checkout>` (patch/commit equivalence), and split-PR sibling branch proof.
     - **Linked-worktree checkout protection AND atomic expected-OID verification:** Remove the task's own registered worktree first (after verifying it is clean and on the expected branch/head and matches `task.metadata.worktree`). Then delete the local branch via `git branch -D <branch>` guarded by the compact (~30-line) expected-OID `reference-transaction` hook (`orch/src/commands/agent-reap.ts:214-248`) — preserving **BOTH** Git's native linked-worktree checkout refusal AND atomic compare-and-delete against an intervening ordinary Git ref move! If either guard fails (or a ref cannot be proved safe), refuse and keep the ref.
     - **Remote deletion:** Validate `git remote get-url --push origin` resolves to `<authorized-repo>`, then delete via `git push origin --force-with-lease=refs/heads/<branch>:<expected-sha> --delete <branch>` (treating already-deleted remote ref as success).
     - **Interrupted recovery without v3 journals:** If the recorded worktree path is already absent on rerun, allow resuming ref cleanup ONLY when `task.status === 'closed'`, an orchestrator `event=merged` receipt exists naming `<head>`/`<target>`, no replacement terminal/worktree now owns the branch, and the ref tip still matches the verified merged proof; otherwise refuse safely (`cleanup pending`).
     - **Legacy v2 journal drain:** Look up `${ORCH_STATE_DIR}/reap/${sha256(JSON.stringify([owner, bead, root, name]))}.json` (matching v2 `agent-reap.ts:314-338`, plus scanning `reap/*.json` by `bead` as safety fallback). If found, validate its pinned worktree/branch/head identity, finish draining or refuse with an actionable message, and unlink only after completion.

7. **TypeScript `orch pr wait` & dual-runtime lock/cache/timer parity (`pr-wait.ts`):**
   - **Shared state & lock paths (exact byte-level parity with Python `pr-wait:100,337-356,629-657,907-923`):**
     - `STATE_DIR = join(homedir(), '.local', 'state', 'pr-wait')` (honors `HOME` in tests, matching Python `Path.home() / ".local" / "state" / "pr-wait"`).
     - **Watcher lock file:** `${STATE_DIR}/${repo.replace('/', '__')}__${pr}.lock` (case-preserving `repo`). Acquired via a dedicated **nonblocking** `fcntl.flock(LOCK_EX | LOCK_NB)` helper (NOT `withLocks`, which hashes into `orch/locks` and blocks!), writing `process.pid` and exiting `2` immediately with the PID message on `BlockingIOError` / `EAGAIN`. Both Python `pr-wait` and `orch pr wait` lock the exact same inode!
       - *Documented casing limit:* Because Python `pr-wait` preserves `<owner>/<repo>` case in lock/cache filenames (`pr-wait:307-325,337-340`), shared dual-runtime locking holds for identical canonical repo spellings; both playbooks pass canonical lowercase `owner/name` URLs so both runtimes target the same inode.
     - **Event cache file:** `${STATE_DIR}/${repo.replace('/', '__')}__${pr}.json` (identical JSON `{ reported, summaries, base_oid, merge_state }`, 6h `STALE_STATE_SECONDS`, atomic `.tmp` replace) so stopping one runtime and starting the other never replays old events.
     - **Bot-window timer file:** `${process.env['PR_WAIT_STATE_DIR'] || STATE_DIR}/bot-windows/${repo.toLowerCase().replace('/', '#')}#${pr}#${sha256(head)}` (creation mtime = first green observation). Used by BOTH `orch pr wait --once --json` AND `orch pr wait` continuous mode (deliberate improvement over Python continuous mode's in-memory timer so mid-window restarts of `orch pr wait` preserve elapsed bot wait; Python fallback keeps its existing in-memory watch timer).
   - **Two-mode CLI parity:**
     - *Watch mode:* `orch pr wait <pr-or-task> [--repo owner/name] [--until green|ready|any-change] [--interval <sec>]` (default `ready`, default interval 20s, min 5s; rejects `--once`/`--json` mixed with `--until`/`--interval` with exit 2). Two-poll debounce, transient retry backoff (`MAX_FAILED_POLLS = 10`), `any-change` exit, and head-pinned check reads (deliberate improvement eliminating the `gh pr checks` head race).
     - *Single-shot mode:* `orch pr wait <pr-or-task> [--repo owner/name] --once --json` (requires both `--once` and `--json`, rejects `--until`/`--interval`, skips watcher lock, reads head-pinned checks, emits identical JSON schema & exit codes `0/1/2/3/4`).
   - **Task-bead target resolution:** If `<pr-or-task>` is a bead ID, resolves its single active PR URL from attributed worker reports / `prs` metadata (exits 2 if 0 or >1 active PRs, listing them).
   - **Positive capability probe (used identically in BOTH `babysit-pr/SKILL.md` AND `orchestrate-mode`):**
     - Preserve T3 Code `watch_pull_request` routing first.
     - Elsewhere: `if orch pr wait --help 2>/dev/null | grep -q -- '--until'; then orch pr wait ...; else <babysit-pr-dir>/scripts/pr-wait ...; fi` (guaranteed FALSE on v2 `orch`, which prints `usage: orch pr <task> ready|released` and exits 0; guaranteed TRUE on v3 `orch`).

8. **Complete merge & post-merge release policy in `orchestrate-mode` (Slice 2, release contract resolved pre-merge, paginated server-side checks):**
   - **Concurrent watching:** Run `orch session watch` for local agents/beads and one `orch pr wait <pr> --until ready` per open PR (canonical lowercase URL; single watcher per PR; re-arm cleanly on restart using shared state/bot-window files).
   - **Explicit release contract (resolved BEFORE `--auto` merges; empty history is NEVER no-deploy):**
     - **Post-merge verification source (highest priority first):**
       1. **`task.metadata.deploy_check`** (preserved v2 contract): non-empty argv array executed after merge with `cwd = source checkout`, env `ORCH_MERGE_SHA=<merge-sha>`, and 1-hour deadline from `mergedAt`; exit `0` = released, non-zero or timeout = hold/blocker.
       2. **Explicit `release: none`** declared in the task definition, repo `AGENTS.md`, or explicit user agreement → confirmed no-deploy.
       3. **Explicit `release: workflow=<name>`** declared in the task definition or repo `AGENTS.md` → GitHub Actions workflow `<name>` on `<authorized-repo>` `<base>` branch.
       4. **Explicit `release: environment=<name>`** declared in the task definition or repo `AGENTS.md` → GitHub Deployments environment `<name>` on `<authorized-repo>`.
       5. **Unconfigured (none of 1–4 declared):** infer the source from recent successful base-branch releases of the changed service and record it as an orchestrator decision. When that evidence names no candidate or several, **fail closed BEFORE merging under `--auto`!** Do NOT mutate the PR or settle `succeeded`; raise a blocking question asking the user to declare `release: none`, `release: workflow=<name>`, `release: environment=<name>`, or `deploy_check`.
     - **Pre-merge active-release window source for `deploy_check`:** Because `deploy_check` runs only *after* merge with `ORCH_MERGE_SHA`, a task using `deploy_check` MUST ALSO pair with an explicit pre-merge window declaration (`release: workflow=<name>`, `release: environment=<name>`, or explicit `release-window: none` when the target has no shared serial deploy queue); if no pre-merge window source can be established, **fail closed (hold auto-merge)**!
   - **All retained merge gates (under `--auto`, scoped to `<authorized-repo>`, failing closed on any uncertain/missing fact):**
     1. Mode is `--auto`; task has no open `blocked_reason` / unresolved blocking question; release contract above is resolved by declaration or deployment evidence (not unresolved after evidence lookup).
     2. All `blocks` prerequisites are settled `succeeded`.
     3. Latest worker `event=report` head SHA matches `orch pr wait --once --json` `head_sha`, and claims evidence is verified at that head.
     4. `orch pr wait --once --json` confirms `state === "OPEN"`, `unresolved_threads === 0`, `merge_state` in `CLEAN|HAS_HOOKS|UNSTABLE` (not `BEHIND`/`DIRTY`/`BLOCKED`), **every** check bucket on `head_sha` (required AND optional) is `pass`/`skipping`, and bot state is EITHER:
        - `status === "ready"` (at least one gating bot done, none pending), OR
        - documented local-review fallback (`event=ready head=<sha> fallback=local` recorded by orchestrator) when EITHER `status === "bot_timeout"` OR **no review bot appeared** (`status === "waiting"` with `bots` empty and `checks.status === "green"` after the 3-min `bot-active.sh` / 15-min bot window).
     5. Valid `gh pr view <url> --json state,isDraft,mergeable,reviewDecision,autoMergeRequest` confirms `state === "OPEN"`, `!isDraft`, `mergeable === "MERGEABLE"`, and acceptable `reviewDecision` (`APPROVED`, `""`, or `null`). (Queue-entry state comes from `orch pr wait --once --json` `merge_queue_state`.)
     6. **Infrastructure plan gate:** If the PR touches infrastructure/Terraform/migration definitions requiring a plan, a current-head (`head=<sha>`) nondestructive plan is verified in worker/CI evidence before merging.
     7. **Target-branch merge-queue policy:** Check `gh api repos/<authorized-repo>/rules/branches/<base>` for a `merge_queue` rule (in addition to `merge_queue_state` from `orch pr wait --once --json`): if the target branch requires a merge queue, run `GH_PROMPT_DISABLED=1 gh pr merge <url> --match-head-commit <head_sha>` (omitting `--squash`); otherwise include `--squash`.
     8. **Paginated active-release window check (scoped to `<authorized-repo>`, using the resolved pre-merge window source):**
        - If `release: workflow=<name>` (standalone or paired with `deploy_check`): query `gh api --paginate "repos/<authorized-repo>/actions/runs?branch=<base>&status=<state>&per_page=100"` for each active status (`in_progress`, `queued`, `waiting`, `pending`, `requested`), matching `name === <workflow>` — hold merge if any run is active or if any paginated API request fails/truncates!
        - If `release: environment=<name>` (standalone or paired with `deploy_check`): query `gh api --paginate "repos/<authorized-repo>/deployments?environment=<name>&per_page=100"` (recent active deployments on `<base>`), inspect latest status via `gh api "repos/<authorized-repo>/deployments/<id>/statuses?per_page=100"`, and hold merge if any deployment's latest state is `queued`, `in_progress`, or `pending` (or if API fails).
        - If `release: none` (or `deploy_check` paired with explicit `release-window: none`): no active-release block.
        - If `deploy_check` has no declared pre-merge window source: **fail closed (hold merge)**.
   - **Post-merge release verification (before `orch task settle --result succeeded`, scoped to `<authorized-repo>`):**
     - `deploy_check`: run the configured argv with `cwd = source checkout` and `ORCH_MERGE_SHA=<merge-sha>` (1-hour deadline from `mergedAt`).
     - `release: none`: confirmed no-deploy; proceed directly to `orch task settle --result succeeded`.
     - `release: workflow=<name>`: poll `gh api --paginate "repos/<authorized-repo>/actions/runs?head_sha=<merge-sha>&per_page=100"` matching exact `name === <workflow>` (ignoring unrelated CI runs!). Wait up to 2 minutes (every 20s) for delayed creation even when initial reads return `[]` on a first deployment; if still absent after 2m → **fail closed (hold)**. If already completed, verify `conclusion === "success"`; if active, wait with `gh run watch <id> --repo <authorized-repo>` (1-hour cap) and verify `conclusion === "success"`.
     - `release: environment=<name>`: poll `gh api --paginate "repos/<authorized-repo>/deployments?sha=<merge-sha>&environment=<name>&per_page=100"` up to 2 minutes (every 20s) for delayed creation (fail closed if absent after 2m). Then poll `gh api "repos/<authorized-repo>/deployments/<id>/statuses?per_page=100"` every 20s up to the 1-hour cap until the newest status's `state` is `success` (fail closed on `failure`, `error`, `inactive`, timeout, or API error — never invoking `gh run watch`, which only accepts Actions run IDs!).

### 4.3 Target Flat `orch/src/` Module Map

```text
orch/src/
├── cli.ts              # Argv router, --help, --skill (prints skill.md)
├── skill.md            # Built-in `orch --skill` manual + residual agent quirks (Slice 3)
├── exec.ts             # Argv subprocess runner, CommandError, withLocks (non-nesting ordered locks)
├── bd.ts               # Single Bead type & decoder, bd runner, atomic claim/comment helpers
├── hc.ts               # hc runner (ls/get/run/send/keys/kill/rm/events/label), single host & role guard
├── git-repo.ts         # Shared git helpers: sourceCheckout, sourceOrigins, githubRepoOf, worktrees
├── events.ts           # Single event parser & writer (matching herdr-app/mods/shared/events.js escaping)
├── activity.ts         # Single effectiveStatus() (Pi bg label/screen fallback) + fleet snapshot
├── models.ts           # `orch agent models [kind]`, Pi filtered listing & deterministic family classification
├── session.ts          # init (sticky + --scoped), off, off-fence, single-pass status, context, doctor
├── intake.ts           # Shared isSessionTask/isFirstDispatchReady, import (auto-lowercase --key), add, show, ready, handoff
├── records.ts          # note (incl. validated acked report=<id>), ask, answer, follow-up
├── launch.ts           # Shared launch, pre-brief Pi default/override verify, top-level agy lock + pgrep probe, context ops, revive
├── worker.ts           # worker start (Pi default model, same-claimant resume), report
├── reviewer.ts         # reviewer start, round (--repin via base ref, per-round model_verified), verbatim findings, close (+ scoped auto-off)
├── agent.ts            # agent <name> info/read/steer (post-confirm --ack)/compact/new/handoff/interrupt/stop/revive + models
├── settle.ts           # Authoritative GitHub tip merge proof, outcome-gated 5-step settle, checkout+OID-safe reap
├── resources.ts        # ORCH_BEAD /proc + KERN_PROCARGS2 process cleanup, browser & Compose teardown
├── watch.ts            # Cursor-safe watch (hc events + confirmed report-ID ack, --after, --once; drops PR lane in Slice 2)
└── pr-wait.ts          # TypeScript port of babysit-pr/scripts/pr-wait (`orch pr wait`, Slice 2)
```

---

## 5. Implementation Plan (3 Clean, Self-Consistent Vertical Slices)

Every slice leaves the CLI, playbooks, `flake.nix`, `orch/RULES.md`, and all tests **100% consistent and green** at its boundary.

### Slice 1 — Flat `orch/src/`, Core Correctness Fixes, Model Discovery & Scoped Sessions (Zero Playbook Breakage)

**Scope:** Flatten `src/nouns/` + `src/commands/` into the flat `orch/src/` layer and fix all core local-orchestration defects while keeping existing `orch pr ready|released` and `watch`'s PR/release wake lane working via a temporary isolated `orch/src/pr-legacy.ts` (removed atomically in Slice 2 alongside its playbook callers).

**Exact file changes:**
- Create flat `orch/src/{exec,bd,hc,git-repo,events,activity,models,session,intake,records,launch,worker,reviewer,agent,settle,resources,watch,cli}.ts` + temporary isolated `orch/src/pr-legacy.ts` (holding existing `pr ready|released`, `releaseStatus`, and `watch` PR/release wake lane untouched until Slice 2).
- Delete `orch/src/adapters/*`, `orch/src/commands/*`, `orch/src/nouns/*`, `orch/src/state/*` (moving `gates.ts` inline into `pr-legacy.ts` until Slice 2 deletes it). Delete dead v1 relics (`meta['gen']`, `orch.receipt`, dead `--reviewer` reap branch) while preserving `handoff_receipt`, `handoff_signature`, `orch_intent`, and read-only `orch_definition.landing.target`.
- Implement §4.2 items 1–4 and the Slice 1 half of item 5 (`intake.ts`, `worker.ts`, `reviewer.ts`, `models.ts`, `launch.ts`, `session.ts`, `activity.ts`, `records.ts`, `agent.ts`, `watch.ts` keeping `pr-legacy.ts` PR/release wakes).
- Update `skills/productivity/orchestrate-mode/references/supervise.md` (small Slice 1 update) so supervisors acknowledge handled report wakes with `orch agent <name> steer --ack <comment-id>` or `orch task note <bead> acked report=<comment-id>` (or `--after <comment-id>`).
- Update `orch/RULES.md`, `orch/AGENTS.md`, and `orch/test/**` in lockstep.

**Slice 1 acceptance criteria (all runnable from uncommitted working tree without a human):**
- `nix flake check path:.` and `nix build path:.#orch` both exit 0 (covers `tsc --noEmit`, `parity.test.ts`, and all integration tests including existing PR/release wakes in `watch.test.ts`).
- `ORCH_REQUIRE_MODS=1 HERDR_MODS_DIR="$HOME/personal/nix-config/modules/home-manager/services/herdr-app/mods" bun test orch/test/contracts/herdr-compat.test.ts orch/test/acceptance/herdr-compat.test.ts` exits 0.
- New tests in `orch/test/integration/{lifecycle,worker,reviewer,watch,session,agent}.test.ts` (tier 1: in-process orch, `FakeBd`, real Git) and `orch/test/acceptance/` (real `bd`) prove:
  - **Eligibility & resume:** Imported Linear `issue_type=bug` appears in `task ready` and succeeds in `worker start`; batch child succeeds; same-claimant `in_progress` resume succeeds without re-pull; `epic`, `closed`, `deferred`, `batch: true` parent, held (`blocked_reason`), foreign/multiply-parented bead, or open `blocks` prerequisite is refused by both. `--key A2A-911` normalizes to `a2a-911`; oversized/invalid key exits 2.
  - **Review findings, per-round `model_verified` & repin:** Archived `global-n1j5` layout (`## Findings\n## Code Review Summary\n...7 blockers`) returns all 7 blockers verbatim (exit 0); working exits 6; finished without report exits 1; empty notes + empty report refuses (exit 1); `any`-family review with `model_verified=false` OR unset/missing `model_verified` (including an interrupted round creation before verification) refuses (exit 1 `model_unverified`). Rebase onto newer remote `main` followed by `reviewer round --repin` computes `from=<new-merge-base>` without moving local `main`; explicit `--repin` on descendant head re-pins full range; legacy review recovers with `--base <ref>`; missing/invalid ref refuses; incremental round without `--repin` uses `prev.head..head`.
  - **Models, Pi verified-default & Copilot baseline refusal:** `orch agent models pi` reports `defaultFamily: "unknown"` and lists filtered models (excluding `opencode`/`opencode-go`/`llama-swap`); `orch agent models copilot` reports `modelLabelSupported: false` and `reviewer start --kind copilot` exits 1 (`model_unverified`) before claiming/worktree creation (and never auto-selects Copilot); `worker start` never passes `--model`; Pi reviewer with `--model` omitted launches default with NO `--model` flag and NO brief in `argv`, verifies live `model` label, and (a) sends brief directly when default family is allowed, or (b) stops without sending brief and relaunches with explicit `--model` when default family is excluded; missing label stops cleanly, rolls back scoped `[o]`, and exits 1 (exit 3 only on uncertain teardown without rollback); `reviewer round` initializes `model_verified: false` on the new round bead and detects a resumed profile override changing family, refusing reuse and falling back to verified fresh launch.
  - **Single-level `agy` lock:** Two simultaneous `agy` starts across different verbs (`worker start` + `reviewer start` / `revive` / `handoff`) acquire single-level locks (zero nested-lock errors) and yield 1 launch + 1 side-effect-free loser (including live-dialog and distinct `pgrep` exit-1 vs exit-0 vs `ENOENT` probe-failure paths).
  - **Scoped sessions:** Two concurrent scoped reviews under `session init --scoped` stay under `[o]`; closing first leaves `[o]` active; closing second clears `[o]` and closes epic; confirmed pre-launch/pre-brief-mismatch/exit-7 failed sole start rolls back `[o]`; exit-3 `uncertain` launch preserves `[o]` and epic; concurrent `reviewer close` + `session off` / `reviewer start` serialize cleanly on `session: owner`; compaction recovers active scoped reviews; sticky epic is reused untouched.
  - **Confirmed explicit report-ID watch acknowledgement:** Report written before `watch` wakes immediately with `comment=<id>`; interleaved same-head split PRs (`report head=A pr=X` + `claims head=A` + `report head=A pr=Y`) and a new report on an already-merged PR (`report pr=X kind=pushed` after `merged pr=X`) are NEVER swallowed; `orch task note <id> acked report=<cid>` validates `<cid>` belongs to a report on `<id>` and durably suppresses re-wake across restarts; `orch agent <name> steer --ack <cid>` appends `event=acked report=<cid>` ONLY after confirmed `working` — a failed or exit-3 `uncertain` steer writes NO `acked` event and a fresh `watch` still wakes on `<cid>`; `--after <cid>` suppresses only that invocation; subsequent report wakes; `--once` exits 0 when actionable and 4 when quiet; `--terminal <name>` resolves its assigned review bead; existing PR/release wakes remain verified green at Slice 1.

---

### Slice 2 — Atomic PR & Settlement Cutover (`orch pr wait`, Slim Safe `settle`/Reap, Delete Actions YAML & Update PR Playbooks Together)

**Scope:** Atomically replace `orch pr ready|released` and `watch`'s PR/release wake lane with TypeScript `orch pr wait`, slim `settle` + `reap` (preserving non-success claim retention, linked-worktree checkout + atomic expected-OID protection, trusted provenance, authoritative GitHub branch tip fetch, and 5-step batch recovery), drop `yq-go`/`ORCH_PR_WAIT` from `flake.nix` and `doctor`, and update `babysit-pr` + `orchestrate-mode`'s PR/merge/release playbooks in the **same slice** so CLI and callers never diverge.

**Exact file changes:**
- Add `orch/src/pr-wait.ts` implementing §4.2 item 7 (watch mode + `--once --json` mode, shared `pr-wait` lock inode & event cache & `bot-windows/` path, nonblocking `flock` with PID, head-pinned checks in both modes, task-bead PR resolution).
- Delete `orch/src/pr-legacy.ts` and remove the PR/release wake lane from `orch/src/watch.ts`.
- Implement §4.2 item 6 in `orch/src/settle.ts` (trusted active-PR resolution, repo/target validation, authoritative GitHub branch tip via `gh api repos/<authorized-repo>/git/ref/heads/<target>` + `git --no-replace-objects fetch`, outcome-gated 5-step idempotent settle, ~180-LOC `git branch -D` + expected-OID `reference-transaction` guard + `--force-with-lease` reap, `--keep-remote`/`--ported`/split-PR proof, and real v2 `reap/<sha256([owner,bead,root,name])>.json` drain/refusal).
- Update `orch/src/cli.ts` (`pr` noun → `wait`), `orch/src/session.ts` (`doctor` removes `ORCH_PR_WAIT` check), `flake.nix` (drop `yq-go` from `orchRuntimeInputs` and `export ORCH_PR_WAIT=...`), `orch/RULES.md`, `orch/AGENTS.md`.
- Delete `orch/test/state/gates.test.ts`, `orch/test/integration/{github-pr,pr-v2}.test.ts`, `orch/test/fixtures/merge-tools.mjs`; update `orch/test/integration/{cli-help,lifecycle,session,watch}.test.ts` and `orch/test/fixtures/session.ts`; add `orch/test/integration/pr-wait.test.ts` and offline merge/release policy tests (`orch/test/integration/pr-policy.test.ts` validating exact real-`gh` argv allowlists).
- Update `skills/productivity/babysit-pr/SKILL.md` (T3 `watch_pull_request` first; else positive capability probe `orch pr wait --help 2>/dev/null | grep -q -- '--until'` → `orch pr wait`, else Python `scripts/pr-wait`; keep Python `scripts/pr-wait` & `tests/check.py` intact).
- Update `skills/productivity/orchestrate-mode/references/{supervise,auto-merge,events,reap}.md` and `evals/evals.json` to implement §4.2 item 8 (same capability probe, valid paginated `gh` commands scoped to `<authorized-repo>`, pre-merge release-contract resolution, all retained merge gates incl. infra plan & target-branch merge-queue rule & no-bot local fallback, workflow vs. environment-only post-merge verification).

**Slice 2 acceptance criteria (all runnable from uncommitted working tree without a human):**
- `rg -n 'yq-go|pr-legacy|unreleasedPeers|ORCH_PR_WAIT' flake.nix orch/` returns zero matches.
- `nix flake check path:.` and `nix build path:.#orch` exit 0 without `yq-go`.
- Capability probe verified: `./result/bin/orch pr wait --help | grep -q -- '--until'` exits 0; `./result/bin/orch pr ready --help` exits 2; and a test asserts the exact probe returns false against v2's `usage: orch pr <task> ready|released` output.
- `orch/test/integration/pr-wait.test.ts` passes offline covering:
  - Every `babysit-pr/tests/check.py` single-shot scenario (`--once --json` exit codes `0/1/2/3/4`, Codex marker, CodeRabbit skip, 15m bot timeout, truncated threads, 403/404 errors).
  - Watch-mode scenarios: event lines, two-poll debounce, transient retry, `any-change` exit, event-cache handoff across restart, mid-window bot-timer restart continuity, malformed flag combinations (`--once` without `--json`, `--once --json --until ready` → exit 2), task-bead resolution (0 / 1 / >1 PRs).
  - **Dual-runtime contention & handoff tests:** With `HOME` and `PR_WAIT_STATE_DIR` set and canonical repo spelling, Python `scripts/pr-wait` holding the lock causes `orch pr wait` to exit 2 immediately (and vice versa), and handoff preserves event cache without replaying prior events.
- `orch/test/integration/pr-policy.test.ts` (strictly validating real `gh` argv/field allowlists so invalid flags/fields like `--json mergeQueueEntry` or `--status in_progress,queued` fail the fixture!) + `evals/evals.json` verify offline at Slice 2:
  - Merge gates: a release contract unresolved after evidence lookup blocks `--auto` merge before mutation; `deploy_check` paired with an active release blocks merge (and `deploy_check` without a pre-merge window source holds merge); active deploy on page 2+ (paginated server-side active-status query) blocks merge; target-branch merge queue vs `--squash`; new head mismatch; failed optional check (refused); missing approval; missing infra plan; no-bot local fallback (`status=waiting`, empty `bots`, green checks).
  - Release contract: `deploy_check` (argv, cwd, `ORCH_MERGE_SHA`, 1h timeout); explicit `release: none`; `release: workflow=<name>` first deployment with empty initial `[]` reads then delayed creation → success; unrelated CI run passing while named deploy is pending/missing (held); expected deploy never appearing after 2m (held); pre-completed success run; failed deploy run (held); and **`release: environment=<name>`** deployment creation + deployment-status polling (`queued`/`in_progress` → `success`, plus `failure`/timeout held, zero `gh run watch` calls).
- `orch/test/integration/{lifecycle,worker-reap}.test.ts` pass offline proving:
  - **Authoritative provenance & transport-rewrite protection:** Wrong repo, retargeted PR, **Git transport rewrite (`insteadOf`) where the rewritten `origin` advertises a different target tip than GitHub's authoritative `repos/<authorized-repo>/git/ref/heads/<target>`**: (a) refused when the GitHub-pinned tip object is absent locally and the rewritten remote cannot supply it (or the merge commit is not an ancestor of the GitHub-pinned tip), even if the merge commit IS an ancestor of the remote's advertised tip, and (b) succeeds when the rewritten remote does supply the exact GitHub-pinned object and the merge commit is its ancestor; fresh GitHub target tip absent locally while its ancestor merge commit IS already present locally (`--no-replace-objects`); split/replaced PRs; and published task with zero recorded PRs.
  - **All 4 settle outcomes + 5-step retry:** `succeeded` (merged) closes + full reap; `succeeded` (local-only) closes + retains branch/worktree; `failed`, `blocked`, and `uncertain` preserve claim, open status, and worktree; failure after child close still closes batch parent on retry; failure after `settled` receipt retries cleanup idempotently; concurrent retries under lock succeed cleanly.
  - **Checkout-safe + atomic OID-safe reap:** Late linked-worktree checkout of target or sibling branch refuses deletion; **intervening ordinary Git ref move** between verification and deletion refuses deletion (branch stays intact); clean branch with newer unmerged commits refuses; replacement worktree/ref/terminal refuses; mismatched push URL refuses; externally deleted remote ref succeeds; dirty worktree closes task and returns `cleanup pending` without deleting files; `--keep-remote` & `--ported` work; real v2 `reap/<sha256([owner,bead,root,name])>.json` journal drains/refuses safely; interruptions across resource and ref teardown resume cleanly.
- `python3 skills/productivity/babysit-pr/tests/check.py` exits 0.
- `ORCH_REQUIRE_MODS=1 HERDR_MODS_DIR="$HOME/personal/nix-config/modules/home-manager/services/herdr-app/mods" bun test orch/test/contracts/herdr-compat.test.ts orch/test/acceptance/herdr-compat.test.ts` exits 0.

---

### Slice 3 — Built-in `orch --skill`, Retire `orchestrate-host`, 3-Skill Cutover & `herdr-app` Parity

**Scope:** Ship `orch --skill`, retire `skills/productivity/orchestrate-host/`, collapse `orchestrate-mode`'s 11 tiny references into 4 cohesive files, update `swarm-mind` to use `orch --skill` + scoped orchestrator sessions, align `nix-config` `herdr-app/mods/fleet/model.js` Pi `bg` parity + `revive.js` missing-legacy-script refusal, and refresh DOX docs.

**Exact file changes (`agent-skills`):**
- Add `orch/src/skill.md` (~80–120 lines: command map, exit codes, sticky vs. scoped sessions, worker/reviewer rules, residual agent quirks) and wire `orch --skill` in `orch/src/cli.ts`. Include `orch/src/skill.md` in `flake.nix` `orchSource` fileset.
- Update `flake.nix` and `orch/src/session.ts` (`doctor`, `context orchestrator`): remove `ORCH_QUIRKS` and `ORCH_REVIEWERS` wrapper env vars; point compaction recovery to `orchestrate-mode/SKILL.md` + `orch --skill` + live status table.
- Delete `skills/productivity/orchestrate-host/`.
- Reorganize `skills/productivity/orchestrate-mode/`:
  - Update `SKILL.md` to call `orch --skill` once (drop `orchestrate-host` load and upfront `hc --skill`/`herdr-app --skill` preload).
  - Collapse references into 4 files (`intake-and-dispatch.md`, `supervise-and-merge.md`, `events.md`, `handoff.md`), preserving all Slice 2 merge/release policy rules and streamlining claims audit to once-per-head invalidated checks.
  - Refresh `evals/evals.json`.
- Update `skills/productivity/swarm-mind/`:
  - Update `SKILL.md` and `references/run-on-host.md` to run `orch --skill`, start/reuse a **Scoped orchestrator session** (`orch session init <slug> --scoped`), use `orch agent models` when `orch` is present (keeping `scripts/reviewers.sh` for non-host fallback), and rely on `orch reviewer close` for scoped teardown. Refresh `evals/evals.json`.
- Expand `orch/test/contracts/herdr-compat.test.ts` with two cleanly separated contract groups:
  - **Baseline compatibility (runs against pinned `nix-config` `d1b057c` AND staged `nix-config`):** modern `orch:orchestrator|worker` revive JSON parsing + compaction context output, distinct from legacy `orch-labels.golden.ts` classification.
  - **Staged `nix-config` parity (enabled when `HERDR_MODS_STAGE=v3` against staged `nix-config`):** `slotsOf` 5-case Pi-`bg` suite (live Pi `idle`/`done` with `bg="1"` promoted; `blocked`/`error` unchanged; finished ignored; malformed `bg="0"`/`"abc"`/`"-1"` not promoted; non-Pi with `bg="1"` not promoted) plus `revive.js` actionable refusal on missing legacy `start-worker.sh`.
- Refresh DOX & docs: `README.md`, `AGENTS.md`, `skills/AGENTS.md`, `orch/AGENTS.md`, `orch/RULES.md`, and mark `docs/specs/orch-cli.md` & `docs/specs/orchestrate-mode-and-host.md` superseded.

**Cross-repo file changes (`~/personal/nix-config`):**
- `modules/home-manager/services/herdr-app/mods/fleet/model.js` (`slotsOf`, lines 153–157): for a live `w-`/`r-` terminal owned by `orch`, count it as working iff `own(k) === "working"` OR (`(k.program === "pi" || k.program?.name === "pi" || k.kind === "pi")` AND `(own(k) === "idle" || own(k) === "done")` AND `/^[1-9]\d*$/.test(String(k.labels?.bg ?? ""))` AND `Number.isSafeInteger(Number(k.labels.bg))`). Keep `blocked`/`error`/finished/non-Pi/malformed unchanged (label-only parity where UI has no screen buffer).
- `modules/home-manager/services/herdr-app/mods/shared/revive.js`: check existence of legacy `start-worker.sh` before spawning; return an actionable refusal if missing.

**Slice 3 acceptance criteria (all runnable from uncommitted working tree without a human):**
- `nix flake check path:.` and `nix build path:.#orch` exit 0.
- `./result/bin/orch --skill` exits 0, performs no mutations, and prints all 6 nouns (`session`, `task`, `worker`, `reviewer`, `agent`, `pr`) plus residual agent quirks.
- `test ! -e skills/productivity/orchestrate-host` exits 0; `rg -n 'orchestrate-host' flake.nix orch/src/ skills/ README.md` returns zero matches (`orch/test/fixtures/orch-labels.golden.ts` stays intact).
- `nix eval --file tests/selector.nix` returns `true` and all checks in `tests/AGENTS.md` pass.
- **Gate A (`agent-skills` boundary vs pinned `nix-config` `d1b057c`):** `ORCH_REQUIRE_MODS=1 HERDR_MODS_DIR=<pinned-d1b057c-mods> bun test orch/test/contracts/herdr-compat.test.ts orch/test/acceptance/herdr-compat.test.ts` exits 0.
- **Gate B (`nix-config` staged boundary before switch):** `ORCH_REQUIRE_MODS=1 HERDR_MODS_STAGE=v3 HERDR_MODS_DIR="$HOME/personal/nix-config/modules/home-manager/services/herdr-app/mods" bun test orch/test/contracts/herdr-compat.test.ts orch/test/acceptance/herdr-compat.test.ts` exits 0.
- `bash skills/productivity/swarm-mind/tests/check.sh` and `python3 skills/productivity/babysit-pr/tests/check.py` both exit 0.
- Pinned offline end-to-end acceptance test in `orch/test/acceptance/lifecycle.test.ts` exercises the full v3 flow (local-only task, Linear `bug` task → review → `orch pr wait` → merge → `settle`, and standalone scoped review open → auto-close) with zero network or live-tracker access.

**Cutover & optional post-switch verification (separately authorized during `land-env-change`):**
1. Audit `hc ls --all` + `hc get` to drain live legacy terminals and strip/remove finished resumable legacy terminals (`orch-context` not starting with `orch:`).
2. Land `agent-skills` first (Gate A green), then bump `nix-config` input + `fleet/model.js` + `revive.js` (Gate B green) and switch.
3. Optional: run one live smoke on a dedicated disposable test PR verifying `[o]` scoped session open/close, `orch pr wait`, and `settle`.
