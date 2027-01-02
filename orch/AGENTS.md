# orch

## Purpose

- Standalone orchestration CLI: guarded building blocks for cross-harness work. [ADR 0004](../docs/adr/0004-orchestration-responsibilities.md) defines the boundary between recovery and workflow policy. `docs/specs/orch-epic-and-entity-naming.md` owns the command contract (names and syntax); `docs/specs/orch-epic-modes.md` owns epic and task modes; [inbox](../docs/specs/orch-inbox-and-finish-lines.md#inbox) defines recipient delivery and the [inbox reference](references/inbox.md) owns the adapter contract; [permissions](../docs/specs/orch-manual-mode-and-review-scope.md#24-migration) govern old task records; `docs/specs/orch-agent-consolidation.md` keeps the history of role lifecycles and safety rules; `RULES.md` maps each legacy rule and behavior fix to its owner.

## Ownership

- [GLOSSARY.md](GLOSSARY.md) defines orchestration, work records and delivery terms. See the [glossary map](../GLOSSARY-MAP.md) for related vocabulary.
- This tree owns the CLI, external-tool adapters, tests and its Nix derivations (`nix/orch.nix` compiled binary, `nix/node-modules.nix` + `nix/hashes.json` fixed-output deps). The root flake wires them into `packages`/`checks`, and its dev shell provides a dev-mode `orch` that runs `src/cli.ts` from the checkout named by `ORCH_DEV_ROOT` (see `CONTRIBUTING.md`); `nix-config` owns the herdr-app consumers; the skills own delegation and supervision. This tree ships `contracts/` for role rules, `playbooks/` for worker assignments and `references/` for verification, authorized publication and inbox adapters. `evals/` exercises these instructions through `tests/skill-evals.py`.

## Local Contracts

- Skills own workflow policy and project skills own delivery policy. `orch` reports facts, including Actions outcomes, without interpreting deployment policy, and holds on uncertain evidence.
- `orch` never merges or posts comments. It pushes only for guarded deletion of a task's own branch. Settlement and `task reap` are the only paths for removing delivery branches.
- Define one direct sibling task per target under the work epic. Use native `blocks` edges for dependencies.
- [Task endings](../skills/productivity/orchestrate-mode/references/task-endings.md) govern closure and dependent readiness. Keep the [ending spec](../docs/specs/orch-task-endings.md) for discard safeguards; the direct sibling rule above supersedes its group rules. Beads status is authoritative: read `ending` only on closed tasks. Under the task lock, finish dependency rewiring before the ordered ending and close writes.
- Task intake owns mode, ordered User limits, legacy permission reads and reasoned amendments to the [review plan](../docs/specs/orch-inbox-and-finish-lines.md#flow). `src/findings.ts` checks worker-requested rounds and findings. The lead applies [the same policy](../skills/productivity/orchestrate-mode/references/review-policy.md) to lead-run reviews. Tracker refresh preserves task permissions and plans. Local squash never touches a remote. Only the lead may squash, with explicit User words and a clear manual `task gate --local`. Unlanded success retains the branch and releases dependents. Only settlement, after an owner-authored `landed` receipt, fully reaps a local squash.
- No step scheduler and no judgment requests: each command rebuilds what it needs from `bd`, `hc`, `git` and `gh`. For verified conversations, `src/conversation.ts` owns local bindings and mode. Legacy session files remain outage fallbacks and supply the council max.
- `orch` reads no epic, max or source environment variables; use [ADR 0005](../docs/adr/0005-conversation-ownership.md) for ownership, recovery and legacy callers. The orchestrator chooses reviewer models and scopes. [Routing](../docs/specs/orch-epic-and-entity-naming.md#model-routing-and-review) owns worker defaults, alias resolution and overrides. Pin concrete review settings at intake and amendment. Keep discovery live. Never auto-accept persistent folder trust.
- Never retry exit 3 (uncertain) automatically. Use the [takeover contract](../docs/specs/orch-conversation-epics.md#4-takeover) for transfers.
- `gh status` and `gh watch` keep Python-compatible text errors.
- Runtime: Bun, shipped as a `bun build --compile` binary. Outside the binary it needs `bd` (at least 1.3.4, with 1.4.2 required for takeover) and `hc` from the caller's `PATH`, `/bin/sh` for the reap `reference-transaction` hook (`src/settle.ts`), and `python3` for marked-process scanning (`src/resources.ts`) and uncommon HTML entity decoding (`src/gh-pr.ts`).

## CLI output

- Use shared `outputFlags` and `emit` for structured results. [Output rules](../docs/specs/orch-epic-and-entity-naming.md#output-formats) govern overrides, errors and raw interfaces.
- Choose the format centrally in `src/app.ts`. Treat harness markers as presentation hints only. Never use them to authorize actions.
- Require explicit formats in scripts and migrate parsers before changing defaults. Cover both renderings and preserve exit codes and side effects. [CLI contract tests](test/integration/cli-help.test.ts) check all routes.

## Work Guidance

- Never write to the live beads database or the real home in verification.

## Verification

- `test/integration/cli-help.test.ts` checks harness coverage in both capability tables.

- Run `nix flake check path:.` and `nix build path:.#orch` from the repository root. The check typechecks, runs both test tiers, smoke-tests the compiled binary, and runs two reap tests through the unwrapped compiled binary (`ORCH_TEST_BIN`) to prove the Git hook does not need Bun.
- After a dependency change: `bun install` in `orch/`, then `nix build path:.#orch-node-modules-updater` and copy the reported hash into `orch/nix/hashes.json`.
- Outside the sandbox, from `orch/`: `bun install --frozen-lockfile`, `bun run typecheck`, `bun run test` and `bun run test:real`. `ORCH_TEST_TIMEOUT_MS` raises the per-test timeout (default 180000). Put GNU coreutils first on PATH on macOS (reviewer tests use `realpath -m`).
- The conformance suite compares exact output with the flake's pinned `beads`. Use `nix flake check path:.` for that comparison when the host `bd` differs. Keep the host client for the shared database.
- Run `ORCH_REQUIRE_MODS=1 HERDR_MODS_DIR=<mods-dir> bun test --timeout 180000 test/contracts/herdr-compat.test.ts test/acceptance/herdr-compat.test.ts` against `nix-config` at `cc5c6d0c`, the first consumer with the current context and revive commands. Repeat with `HERDR_MODS_STAGE=v3` against the current consumer for slot counting and legacy revive refusal.

## Child DOX Index

- No child AGENTS.md files.
