# orch

## Purpose

- Standalone orchestration CLI: guarded building blocks for the `orchestrate-*` and `swarm-mind` skills. `docs/specs/orch-cli.md` is the contract; `RULES.md` maps each legacy rule and behavior fix to its owner.

## Ownership

- This tree owns the CLI, external-tool adapters, and tests. The root flake owns packaging; `nix-config` owns the herdr-app consumers; the skills own the workflow order.

## Local Contracts

- Surface: `orch <noun> <verb>` with nouns `session`, `task`, `worker`, `reviewer`, `agent <name>`, `pr <task>`. `src/cli.ts` dispatches to `src/nouns/<noun>.ts`; `src/nouns/` also holds noun-level shared code (`common.ts` for exit codes, host and role guards and long input; `agents.ts`, `settle.ts`). `src/commands/` holds the bd, Git and GitHub logic the nouns call; it never imports from `src/nouns/`.
- No step scheduler, judgment requests or intent receipts. Each command rebuilds what it needs from `bd`, `hc`, `git` and `gh`.
- `orch` writes only beads, worktrees and agent terminals. It never merges or comments, and pushes only to delete a settled task's own merged branches during cleanup; `pr ready|released` are read only.
- Test fakes of `bd`, `hc` and `gh` must enforce the real tool's guards (claim ownership on close, output shape); lifecycle behaviour gets an acceptance test through the real verbs with a real `bd` and Git (`test/integration/lifecycle.test.ts`).
- Exit codes: 1 refused, 2 usage (also a disagreeing GitHub snapshot), 3 uncertain (never retried automatically), 4 no free slot, 6 review findings pending, 7 launched program not installed. Intake keeps two codes: 5 for a duplicate `external_ref`, 13 when a bead changed identity or was claimed under it (race).
- Supervised session init (`--watch` or `--auto`) requires one supported `github.com` origin. Parentless review-bead wakes come from status changes or report events, not notes or ordinary comments.
- Long text arrives by `--file`, `--<flag>-file <path|->`, or stdin. A plain flag value with a newline or over 200 characters is refused.
- Worker- and reviewer-labelled terminals (`orch=<owner>`) may run only `worker report`, `task follow-up`, and read-only commands.
- Run TypeScript directly with Node 24 type stripping; no runtime npm dependencies. Execute external tools with argv arrays, never through a shell.
- Keep state under `$HOME/.local/state/orch` (`ORCH_STATE_DIR` for tests): `locks/`, `sessions/active-*.json` (mode recovery during a beads outage), `sessions/off-*` (the off-fence), and `reap/*.json` (a full reap's saved plan, so an interrupted reap resumes without redoing deletions).
- Use `bd` (at least 1.3.4) and `hc` from the caller's `PATH`. Keep event comments and context labels readable by herdr-app.
- `hc ls` returns only a summary (no labels, argv or status app); read terminal facts from `hc get`, as `fleet()` does. The fake `hc ls` in `test/fixtures/agent-tools.mjs` mirrors that shape.

## Work Guidance

- Keep `src/state/` free of I/O.
- Use isolated fixtures for CLI tests; never write to the live beads database in verification.
- In `RULES.md`, link each `orch`-owned row to an existing `test/*.test.ts` case by its literal top-level `test()` title.

## Verification

- Run `nix flake check path:.` and `nix build .#orch` from the repository root.
- Outside the sandbox: typecheck by copying `orch/` next to `@types/node` and running `tsc --noEmit -p orch` (the flake check does this with fetched type packages), then `node --test --test-concurrency=1 'orch/test/**/*.test.ts'` with Go `yq` on `PATH`; set `ORCH_TEST_TIMEOUT_MS` higher on a loaded host.
- Run `ORCH_REQUIRE_MODS=1 HERDR_MODS_DIR="$HOME/personal/nix-config/modules/home-manager/services/herdr-app/mods" node --test 'orch/test/contracts/*.test.ts'` for consumer compatibility.

## Child DOX Index

- No child AGENTS.md files.
