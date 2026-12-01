# orch

## Purpose

- Standalone orchestration CLI. Follow `docs/specs/orch-cli.md` for rollout and `RULES.md` for parity before replacing a legacy surface.

## Ownership

- This tree owns the CLI, external-tool adapters, and compatibility tests. The root flake owns packaging; `nix-config` owns the herdr-app consumers.

## Local Contracts

- Run TypeScript directly with Node 24 type stripping; do not add runtime npm dependencies.
- Execute external tools with argv arrays, never through a shell. Pass long input by stdin or file.
- Keep state under `$HOME/.local/state/orch` (`ORCH_STATE_DIR` for tests). Acquire locks in target, terminal session, epic or bead, then repo order.
- Use `bd` (at least 1.3.4) and `hc` from the caller's `PATH`. Keep event comments and context labels readable by herdr-app during rollout.
- Worker- and reviewer-labelled terminals cannot run `init` or `off`. Local recovery state keeps active mode visible to `context orchestrator` during a beads outage without showing a stale task table. A pending `off` takes precedence; a healthy context read discards cached mode once the session is off.
- `status --all-sessions` shows sessions with an active mode event. Inspect an off session by epic ID. `status --ready` lists nonclosed children whose blocking prerequisites are all closed.
- Agent lifecycle commands persist terminal-effect receipts and hold ambiguous retries. Reuse `--op <id>` to retry the same `start`, `send`, or `type` effect; choose a new ID for a new effect. `report` uses the newest active assignment before `ORCH_BEAD`. Reviewer reap touches only the latest confirmed round's terminal and browser namespace, including after a revived reviewer exits. Full reap pins identities and lease tips, uses the named Git remote, and revalidates eligibility and scans resources while the checkout exists. Reap reports verified removals and flags potential orphaned Compose resources without deleting them by project name alone.
- Intake pulls only the selected tracker issue and claims only through the first-dispatch helper. Under the dispatch locks, bind the canonical tracker ref to the session's batch parent before pulling it. Keep the pending/pulled refresh receipt on the session epic so `next` can rediscover targets if the pull removes batch metadata or changes relations. Restore session placement and record `orch_batch_refreshed` only after a successful refresh of an eligible parent. If only the pending receipt survives, return `unknown-state` without another pull. Recovery discovery does not authorize close; recheck direct session placement under lock. Never claim the parent. `task add` caps acceptance at 32 KiB because beads only accepts it as an argument. Handoff launches a top-level peer and confirms it is working before superseding source tasks.
- `event` and `decide` serialize holds and answers under the owning session's lock. An in-terminal writer must match the bead's owning session when identified. User answers must name the current `question=` or `request=` explicitly. Only a user answer bound to the open question releases a needs-user hold. Every decision includes `by`, `q`, and `a`. Chat decisions require the owning terminal and a current request recorded as `request=<bead>:<kind>:<gen>:<n>` on an orchestrator `note` or `blocked` event. Panel decisions require no `HC_TERMINAL_ID`, resolve the session through the bead ancestry, and answer only the open needs-user question.

## Work Guidance

- Keep `src/state/` free of I/O. `orch next` reconciles against live evidence; `--dry-run` does not write decisions, receipts, reservations, or the cursor. `orch watch` only reads the cursor.
- Track or publish PRs only for an explicit merge delivery. Bind each PR to the recorded source checkout’s GitHub origin and the task’s target branch, then recheck under the target lock before PR mutations. Exact-head merge requires all eleven gates, including readiness for the observed bot convergence hash. Track review evidence per PR head so sibling changes cannot invalidate or substitute it.
- Retry disagreeing GitHub snapshots once; persistent disagreement is pending for that PR, not merge evidence. Watch target-gate clearance in both watch and auto modes.
- Run off-HEAD PR reviews from a pinned detached checkout; keep the worker checkout unchanged. Record an agreed published PR-body edit as applied only after checking the exact requested block in GitHub.
- Retain the cross-session target reservation until verified release or an explicit decision for that PR and merge SHA. Pause bound running dependents while the release is held. Run task-defined deploy checks as argv, never shell text.

- Use isolated fixtures for CLI tests; never write to the live beads database in verification.
- In `RULES.md`, link each `orch`-owned row to an existing `test/*.test.ts` case (nested paths allowed); use its literal top-level `test()` title as the link label. Keep evidence gaps visible. The reference check does not certify behavioral parity.

## Verification

- Run `nix flake check path:.` and `nix build .#orch` from the repository root.
- Run `ORCH_REQUIRE_MODS=1 HERDR_MODS_DIR="$HOME/personal/nix-config/modules/home-manager/services/herdr-app/mods" node --test 'orch/test/contracts/*.test.ts'` for consumer compatibility.

## Child DOX Index

- No child AGENTS.md files.
