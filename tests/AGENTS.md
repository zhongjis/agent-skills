# tests

## Purpose

- Repository verification for the Nix selection API and pack runner, plus orchestration instruction budgets and the skill eval runner.

## Ownership

- `selector.nix` — asserts root/vendored/physical discovery, configuration-derived sparse routing, profile outputs, overrides, argument validation, and path validity.
- `assembly.nix` — asserts layer collision rejection and stale/unsupported route rejection.
- `exclusion.nix` — asserts root-only global exclusion, stale-name rejection, source preservation, and valid excluded project projections.
- `check-updates.sh` — exercises root `check-updates.sh` through a synthetic lock root with a fake Skills CLI.
- `packs.sh` — exercises the root pack runner through synthetic fixtures and every repository manifest with a fake Skills CLI.
- `skill-evals.py` — runs the three orchestration eval suites with each case's starting instructions and referenced skills; baseline in `docs/evals/orchestration-baseline.md`.
- `instruction-budget.sh` verifies shipped instruction files against `instruction-budgets.txt`. `instruction-budget-test.sh` exercises missing files and an unterminated final row with a synthetic table. The flake’s instruction-budget check runs both.

## Local Contracts

- `selector.nix` imports `assembly.nix` and `exclusion.nix`, derives selection and routing expectations from discovered layers and configuration, and preserves profile, path, override, argument, and profile-reference checks.
- `packs.sh` invokes root `packs.sh` from an arbitrary temp cwd with synthetic or repository `PACKS_DIR` catalogs and a `PACKS_SKILLS_BIN` fake. It verifies default `universal` and explicit agent targets, dependency-first closure resolution, cycle/missing/malformed preflight rejection, full HTTPS sources and shorthand rejection, dynamic repository-manifest success, ordered grouping and deduplication, exact synthetic CLI arguments/cwd/status, and exclusive fake-CLI ownership of lock bytes without any real remote install.
- `check-updates.sh` invokes root `check-updates.sh` with `CHECK_UPDATES_ROOT` and `CHECK_UPDATES_SKILLS_BIN` fakes and a test-owned `TMPDIR`. It verifies sorted status lines, failure reasons, summary, exit codes, exact `add` arguments (including `ref`, nested and root skill paths), CLI cwd outside the root, refresh commands only for outdated skills, `--diff` output, named filtering, unknown skill/option and missing-lock rejection before any CLI call, unchanged fixture bytes, and temp cleanup.

## Verification

- Full suite:
  - `nix flake check path:.`
  - `nix eval --file tests/selector.nix`
  - `bash tests/packs.sh`
  - `bash tests/check-updates.sh`
  - `bash tests/instruction-budget-test.sh`

- Skill evals (manual; calls a model): `python3 tests/skill-evals.py --out <dir>`, optional `--suite`, `--model`, `--jobs`, `--rerun <prev dir>`. It copies the three suites and named supporting skills without `evals/`, plus `orch/src/skill.md` as `orch-skill.md`, into a temp cwd, runs the executor with `--tools Read,Glob,Grep --strict-mcp-config --setting-sources ""` and a tool-less grader (retry once on bad JSON), and writes per-eval JSON and `summary.txt`. Only `apiKeyHelper` and `ANTHROPIC_*` env are carried over from user settings; timeouts and errors count as failed expectations.

## Child DOX Index

- No child AGENTS.md files.
