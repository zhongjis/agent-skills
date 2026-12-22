# skills

## Purpose

- Canonical authored and adapted skill trees.

## Ownership

- Each direct child directory is a category grouping (`engineering/`, `tools/`, `productivity/`, `misc/`, `in-progress/`). Each skill's `SKILL.md` and files own that skill's behavior.
- Root `skill-harnesses.nix` owns sparse logical harness routing; root `skill-selection.nix` owns global selection exclusions.

## Local Contracts

- Current user instructions take precedence over skill defaults. Preserve required safety and authorization checks.
- Keep the user-invoked orchestration skills in `productivity/`. Use `references/` for conditional guidance. The orchestrator selects one worker playbook or writes an assignment-specific one. See `../orch/AGENTS.md` for runtime instructions.
- Preserve each whole tree, including scripts, references, assets, licenses, fixtures, and test material.

## Verification

- `nix flake check path:.` runs `tests/repo-layout.sh` (leaf depth, no per-skill AGENTS.md or CLAUDE.md, `playbooks/` owners, `tdd` boundary, vendored provenance); also run `nix eval --file tests/selector.nix`.
- Skill-local checks live in `<skill>/tests/`; run the changed skill's scripts there.

## Child DOX Index

- Other nested AGENTS.md files under skill fixtures are test material unless indexed here.
