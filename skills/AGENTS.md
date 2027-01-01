# skills

## Purpose

- Canonical authored and adapted skill trees.

## Ownership

- [GLOSSARY.md](GLOSSARY.md) defines skill authoring and distribution terms. See the [glossary map](../GLOSSARY-MAP.md) for related vocabulary.
- Each direct child directory is a category grouping (`engineering/`, `tools/`, `productivity/`, `misc/`, `in-progress/`). Each skill's `SKILL.md` and files own that skill's behavior.
- Root `skill-harnesses.nix` owns sparse logical harness routing; root `skill-selection.nix` owns global selection exclusions.

## Local Contracts

- Current user instructions take precedence over skill defaults. Preserve required safety and authorization checks.
- Follow [ADR 0004](../docs/adr/0004-orchestration-responsibilities.md). Keep orchestration scenarios in the user-invoked `productivity/orchestrate-mode` skill. Mode defines supervision; the recorded finish line defines the delivery outcome and who may land. Default to returning verified results. Only explicit launch-only requests end at dispatch. The orchestrator selects one worker playbook or writes an assignment-specific one. See `../orch/AGENTS.md` for runtime instructions.
- [address-comments](engineering/address-comments/SKILL.md) owns worker responses to review findings. [Review before delivery](productivity/orchestrate-mode/references/review-before-delivery.md) owns preparation and relay.
- [Selection](productivity/orchestrate-mode/references/selection.md) owns reviewer preferences and family exceptions. Use configured reviewer order and author rules. Keep worker UI checks mandatory when disclosing an unavailable optional visual reviewer.
- Keep the User’s executive summary format in [Briefs](productivity/orchestrate-mode/references/brief.md) and cover it in the mode evals.
- Preserve each whole tree, including scripts, references, assets, licenses, fixtures, and test material.

## Verification

- `nix flake check path:.` runs `tests/repo-layout.sh` (leaf depth, no per-skill AGENTS.md or CLAUDE.md, `playbooks/` owners, `tdd` boundary, vendored provenance); also run `nix eval --file tests/selector.nix`.
- Skill-local checks live in `<skill>/tests/`; run the changed skill's scripts there.

## Child DOX Index

- Other nested AGENTS.md files under skill fixtures are test material unless indexed here.
