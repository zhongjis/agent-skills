# tests

## Purpose

- Repository verification for the Nix selection API, pack runner, update check, skill tree layout, orchestration instruction budgets, and the skill eval runner.

## Ownership

- `selector.nix` (imports `assembly.nix`, `exclusion.nix`) — selection API.
- `packs.sh`, `check-updates.sh` — root runners through fake Skills CLIs; never a real remote install.
- `repo-layout.sh` — skill leaf depth, no per-skill AGENTS.md or CLAUDE.md, `playbooks/` owners, `tdd` boundary, vendored provenance against `skills-lock.json`.
- `instruction-budget.sh` + `instruction-budgets.txt`, `instruction-budget-test.sh` — shipped instruction file budgets.
- `skill-evals.py` — orchestration skill and worker contract eval suites; baseline in `docs/evals/orchestration-baseline.md`.

## Verification

- Full suite:
  - `nix flake check path:.` (runs instruction budgets, `repo-layout.sh`, and orch checks)
  - `nix eval --file tests/selector.nix`
  - `bash tests/packs.sh`
  - `bash tests/check-updates.sh`
- Skill evals (manual; calls a model): `python3 tests/skill-evals.py --out <dir>`; see `--help`. Timeouts and errors count as failed expectations.

## Child DOX Index

- No child AGENTS.md files.
