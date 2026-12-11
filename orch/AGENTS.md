# orch

## Purpose

- Standalone orchestration CLI: guarded building blocks for the `orchestrate-*` and `swarm-mind` skills. `docs/specs/orch-v3-simplification.md` is the v3 contract; `RULES.md` maps each legacy rule and behavior fix to its owner.

## Ownership

- This tree owns the CLI, external-tool adapters, tests and its Nix derivations (`nix/orch.nix` compiled binary, `nix/node-modules.nix` + `nix/hashes.json` fixed-output deps). The root flake wires them into `packages`/`checks`, and its dev shell provides a dev-mode `orch` that runs `src/cli.ts` from the checkout named by `ORCH_DEV_ROOT` (see `CONTRIBUTING.md`); `nix-config` owns the herdr-app consumers; the skills own the workflow order.

## Local Contracts

- Surface: `orch <noun> <verb>` with nouns `session`, `task`, `worker`, `reviewer`, `consult`, `agent <name>`, `pr wait`. The reserved name `self` is for `agent info` only. Consultant names start with `c-`; `agent info|read|interrupt|stop` accept them, and `consult ask` delivers follow-ups. `src/app.ts` builds the `@stricli/core` application from the route maps each noun module exports (`routes`; `pr wait` from `pr-wait.ts`). `src/cli.ts` handles no-args (root help, exit 2), `orch --skill` (the embedded guide), the subject-first `agent <name> <verb>` argv rewrite, and `--mode`/`--flags` values that start with `--`. Stricli generates help from command and flag specs. Declare required positionals as such, use boolean specs for switches, and reserve variadic flags for repeated inputs. Repeating a scalar or switch is a usage error. The CLI does not support a standalone `--` argument escape. Scanner errors print one line plus `run: orch <route> --help` and exit 2. Handlers keep their own validation messages; usage errors exit 2. Skills own workflow policy.
- No step scheduler, judgment requests or intent receipts. Each command rebuilds what it needs from `bd`, `hc`, `git` and `gh`.
- `orch` writes beads, worktrees, agent terminals and their local orchestration state. It never merges or comments, and pushes only to delete a settled task's own merged branches during cleanup; `pr wait` reads a head-pinned GitHub snapshot; it does not merge or post comments.
- Test fakes of `bd`, `hc` and `gh` must enforce the real tool's guards (claim ownership on close, output shape); lifecycle behaviour gets an acceptance test through the real verbs with a real `bd` and Git (`test/acceptance/lifecycle.test.ts`).
- Exit codes: 1 refused, 2 usage (also a disagreeing GitHub snapshot), 3 uncertain (never retried automatically), 4 no free slot, 6 review findings or consult answer pending, 7 launched program not installed. Intake keeps two codes: 5 for a duplicate `external_ref`, 13 when a bead changed identity or was claimed under it (race).
- Supervised session init (`--watch` or `--auto`) requires one supported `github.com` origin. Standalone reviews can activate a scoped epic without closing unresolved task children on teardown. Watch reports stay actionable by comment ID until the owner acknowledges them on the same bead; a local cursor defers them for one invocation.
- Worker dispatch persists the base pin and binds the checkout identity for reap. Reviewer base `HEAD` means the source checkout's `HEAD`, not the detached review checkout. Pi reviewers must use `reviewer round` for a fresh verified context; Copilot is not supported for reviews.
- Long text arrives by `--file`, `--<flag>-file <path|->`, or stdin. A plain flag value with a newline or over 200 characters is refused. Use the builders in `src/flags.ts` for Stricli text flags and resolve inline/file pairs with `readTextFlag`.
- Child terminals (`orch=<owner>`) cannot manage orchestration; consults have no assignment for `worker report` or `task follow-up` and use only read-only commands.
- Consults use the caller's host terminal and Git checkout, never beads. They share working-agent slots with workers and reviewers; `consult start|ask` read the cap from `ORCH_MAX` only. `consult close` removes its detached checkout but retains answers.
- Run on Bun (≥1.4.0: detached child process groups). Runtime npm dependencies are allowed through `package.json` + `bun.lock`; ship as a `bun build --compile` binary. Execute external tools with argv arrays, never through a shell; never re-launch the JS runtime via `process.execPath` (in the compiled binary it is `orch` itself). Advisory locks (`src/lock.ts`) use native libc `flock(2)` via `bun:ffi`; the reap `reference-transaction` hook (`src/settle.ts`) runs on `/bin/sh`; `python3` from PATH is used for marked-process scanning (`src/resources.ts`) and uncommon HTML entity decoding (`src/pr-wait.ts`).
- Beads mutations go through the typed helpers in `src/bd.ts` (`update`, `close`, `dep`, `supersede`, `create`; metadata keys are the `MetaKey` union). Raw `bd()` outside `bd.ts` is only for `ping`, `--version`, `where`, `config get` and `pull`. The role guard is `callerTerminal()` in `src/hc.ts`.
- Keep state under `$HOME/.local/state/orch` (`ORCH_STATE_DIR` for tests): `locks/`, `sessions/active-*.json` (mode recovery during a beads outage), `sessions/off-*` (the off-fence), and `reap/*.json` (any leftover v2 journal refuses cleanup until inspected and removed manually). `consults/` holds owner-scoped consult state, detached checkouts and answers. `pr wait` shares the fallback watcher’s state under `$HOME/.local/state/pr-wait`.
- Use `bd` (at least 1.3.4) and `hc` from the caller's `PATH`. Keep event comments and context labels readable by herdr-app.
- `hc ls` returns only a summary (no labels, argv or status app); read terminal facts from `hc get`, as `fleet()` does. The fake `hc ls` in `test/fixtures/agent-tools.ts` mirrors that shape.

## Work Guidance

- Use isolated fixtures for CLI tests; never write to the live beads database or the real home in verification.
- Test in two tiers:
  - Tier 1 (`bun run test`) runs orch in-process concurrently (`--parallel=8 --concurrent --max-concurrency 8`): `runInProcess` in `test/fixtures/orch-driver.ts` isolates cwd/env/fakes per async call via `AsyncLocalStorage` (`runWithExecutionContext` in `src/exec.ts`) and needs an isolated `HOME`. `bd` is the in-memory `FakeBd` (`test/fixtures/fake-bd.ts`); `hc`, `gh` and other tools are in-process fakes registered through `setToolFakes` in `src/exec.ts`; git runs for real in temp repos. Tier 1 never runs real `bd`: `bun run test` sets `ORCH_TEST_TIER=1`, and the real-`bd` template refuses to start under it.
  - Tier 2 (`bun run test:real`) holds the `bd` conformance suite, which runs the same scenarios against `FakeBd` and real `bd`; the `bd` schema contract; and `test/acceptance/`, the end-to-end runs with real `bd`, real git and the CLI process. Real-process claims (signals, cross-process locks, races) belong here or stay subprocess-based.
  - When a test needs `bd` argv that `FakeBd` lacks, add it to `FakeBd` and add a step to `test/contracts/bd-conformance.test.ts`. `FakeBd` throws on argv it does not model.
- Read the home directory through `home()` in `src/exec.ts`, never `os.homedir()`: Bun caches `HOME` at startup.
- In `RULES.md`, link each `orch`-owned row to an existing `test/*.test.ts` case by its literal top-level `test()` title.
- Write tests with `bun:test`: zero-parameter callbacks (a parameter makes Bun wait for `done`), per-test cleanup, signal and polling via `testContext()` in `test/fixtures/context.ts`, options as the third argument, `test.skipIf` for conditional skips. Patch clocks and `fs` through the module default export (`timers.setTimeout`, `fs.lstat`): Bun's preload stubs do not reach named imports.

## Verification

- Run `nix flake check path:.` and `nix build path:.#orch` from the repository root. The check typechecks, runs `bun run test` and `bun run test:real`, smoke-tests the compiled binary (`--help`, `--skill`, a usage error exits 2), and runs two reap tests through the unwrapped compiled binary (`ORCH_TEST_BIN`) to prove the Git hook does not need Bun.
- After a dependency change: `bun install` in `orch/`, then `nix build path:.#orch-node-modules-updater` and copy the reported hash into `orch/nix/hashes.json` (fixed-output `node_modules`, after opencode's flake).
- Outside the sandbox, from `orch/`: `bun install --frozen-lockfile`, `bun run typecheck`, `bun run test` (tier 1, in-process, ~13s) and `bun run test:real` (tier 2: real `bd`, concurrent file and test workers; each real `bd` test copies an initialized database template). `ORCH_TEST_TIMEOUT_MS` raises the per-test timeout (default 180000). Put GNU coreutils first on PATH on macOS (reviewer tests use `realpath -m`).
- Typecheck app and tests with `exactOptionalPropertyTypes`; `skipLibCheck` bypasses incompatible Stricli 1.3 dependency declarations. `allowArbitraryExtensions` resolves the declaration for Bun's Markdown text import.
- Run `ORCH_REQUIRE_MODS=1 HERDR_MODS_DIR=<mods-dir> bun test test/contracts/herdr-compat.test.ts test/acceptance/herdr-compat.test.ts` against the pinned baseline consumer. Repeat with `HERDR_MODS_STAGE=v3` against the staged consumer for slot counting and legacy revive refusal.

## Child DOX Index

- No child AGENTS.md files.
