# orch

## Purpose

- Standalone orchestration CLI. Follow `docs/specs/orch-cli.md` for rollout and `RULES.md` for parity before replacing a legacy surface.

## Ownership

- This tree owns the CLI, external-tool adapters, and compatibility tests. The root flake owns packaging; `nix-config` owns the herdr-app consumers.

## Local Contracts

- Run TypeScript directly with Node 24 type stripping; do not add runtime npm dependencies.
- Execute external tools with argv arrays, never through a shell. Pass long input by stdin or file.
- Keep state under `$HOME/.local/state/orch` (`ORCH_STATE_DIR` for tests). Acquire locks in target, epic or bead, then repo order.
- Use `bd` (at least 1.3.4) and `hc` from the caller's `PATH`. Keep event comments and context labels readable by herdr-app during rollout.
- Worker- and reviewer-labelled terminals cannot run `init` or `off`. Local recovery state keeps active mode visible to `context orchestrator` during a beads outage without showing a stale task table. A pending `off` takes precedence; a healthy context read discards cached mode once the session is off.
- `status --all-sessions` shows sessions with an active mode event. Inspect an off session by epic ID. `status --ready` lists nonclosed children whose blocking prerequisites are all closed.

## Work Guidance

- Use isolated fixtures for CLI tests; never write to the live beads database in verification.

## Verification

- Run `nix flake check path:.` and `nix build .#orch` from the repository root.
- Run `ORCH_REQUIRE_MODS=1 HERDR_MODS_DIR="$HOME/personal/nix-config/modules/home-manager/services/herdr-app/mods" node --test 'orch/test/contracts/*.test.ts'` for consumer compatibility.

## Child DOX Index

- No child AGENTS.md files.
