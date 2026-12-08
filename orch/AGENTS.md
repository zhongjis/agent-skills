# orch

## Purpose

- Standalone orchestration CLI: guarded building blocks for the `orchestrate-*` and `swarm-mind` skills. `docs/specs/orch-v3-simplification.md` is the v3 contract; `RULES.md` maps each legacy rule and behavior fix to its owner.

## Ownership

- This tree owns the CLI, external-tool adapters, and tests. The root flake owns packaging; `nix-config` owns the herdr-app consumers; the skills own the workflow order.

## Local Contracts

- Surface: `orch <noun> <verb>` with nouns `session`, `task`, `worker`, `reviewer`, `agent <name>`, `pr wait`. `src/cli.ts` routes into the flat `src/` layer. `orch --skill` prints the packaged command guide. Skills own workflow policy.
- No step scheduler, judgment requests or intent receipts. Each command rebuilds what it needs from `bd`, `hc`, `git` and `gh`.
- `orch` writes only beads, worktrees and agent terminals. It never merges or comments, and pushes only to delete a settled task's own merged branches during cleanup; `pr wait` reads a head-pinned GitHub snapshot; it does not merge or post comments.
- Test fakes of `bd`, `hc` and `gh` must enforce the real tool's guards (claim ownership on close, output shape); lifecycle behaviour gets an acceptance test through the real verbs with a real `bd` and Git (`test/integration/lifecycle.test.ts`).
- Exit codes: 1 refused, 2 usage (also a disagreeing GitHub snapshot), 3 uncertain (never retried automatically), 4 no free slot, 6 review findings pending, 7 launched program not installed. Intake keeps two codes: 5 for a duplicate `external_ref`, 13 when a bead changed identity or was claimed under it (race).
- Supervised session init (`--watch` or `--auto`) requires one supported `github.com` origin. Standalone reviews can activate a scoped epic without closing unresolved task children on teardown. Watch reports stay actionable by comment ID until the owner acknowledges them on the same bead; a local cursor defers them for one invocation.
- Worker dispatch persists the base pin and binds the checkout identity for reap. Reviewer base `HEAD` means the source checkout's `HEAD`, not the detached review checkout. Pi reviewers must use `reviewer round` for a fresh verified context; Copilot is not supported for reviews.
- Long text arrives by `--file`, `--<flag>-file <path|->`, or stdin. A plain flag value with a newline or over 200 characters is refused.
- Worker- and reviewer-labelled terminals (`orch=<owner>`) may run only `worker report`, `task follow-up`, and read-only commands.
- Run TypeScript directly with Node 24 type stripping; no runtime npm dependencies. Execute external tools with argv arrays, never through a shell.
- Keep state under `$HOME/.local/state/orch` (`ORCH_STATE_DIR` for tests): `locks/`, `sessions/active-*.json` (mode recovery during a beads outage), `sessions/off-*` (the off-fence), and `reap/*.json` (any leftover v2 journal refuses cleanup until inspected and removed manually). `pr wait` shares the fallback watcher’s state under `$HOME/.local/state/pr-wait`.
- Use `bd` (at least 1.3.4) and `hc` from the caller's `PATH`. Keep event comments and context labels readable by herdr-app.
- `hc ls` returns only a summary (no labels, argv or status app); read terminal facts from `hc get`, as `fleet()` does. The fake `hc ls` in `test/fixtures/agent-tools.mjs` mirrors that shape.

## Work Guidance

- Use isolated fixtures for CLI tests; never write to the live beads database in verification.
- In `RULES.md`, link each `orch`-owned row to an existing `test/*.test.ts` case by its literal top-level `test()` title.

## Verification

- Run `nix flake check path:.` and `nix build path:.#orch` from the repository root.
- Outside the sandbox: typecheck by copying `orch/` next to `@types/node` and running `tsc --noEmit -p orch` (the flake check does this with fetched type packages), then `node --test --test-concurrency=1 'orch/test/**/*.test.ts'`; set `ORCH_TEST_TIMEOUT_MS` higher on a loaded host.
- Run `ORCH_REQUIRE_MODS=1 HERDR_MODS_DIR=<mods-dir> node --test 'orch/test/contracts/*.test.ts'` against the pinned baseline consumer. Repeat with `HERDR_MODS_STAGE=v3` against the staged consumer for slot counting and legacy revive refusal.

## Child DOX Index

- No child AGENTS.md files.
