# DOX framework

- DOX is highly performant AGENTS.md hierarchy installed here
- Agent must follow DOX instructions across any edits

## Core Contract

- AGENTS.md files are binding work contracts for their subtrees
- Work products, source materials, instructions, records, assets, and durable docs must stay understandable from the nearest applicable AGENTS.md plus every parent AGENTS.md above it
- Encode before documenting: turn a rule a check can enforce into a test, type or lint whose error names the fix, then delete the prose it replaces
- AGENTS.md keeps only judgment calls, operational, security and policy guardrails, and pointers to owning files and checks

## Read Before Editing

1. Read the root AGENTS.md
2. Identify every file or folder you expect to touch
3. Walk from the repository root to each target path
4. Read every AGENTS.md found along each route
5. If a parent AGENTS.md lists a child AGENTS.md whose scope contains the path, read that child and continue from there
6. Use the nearest AGENTS.md as the local contract and parent docs for repo-wide rules
7. If docs conflict, the closer doc controls local work details, but no child doc may weaken DOX

Do not rely on memory. Re-read the applicable DOX chain in the current session before editing.

## Update After Editing

Every meaningful change requires a DOX pass before the task is done.

Update the closest owning AGENTS.md when a change affects any of the following and no check enforces it:

- purpose, scope, ownership, or responsibilities
- durable structure, contracts, workflows, or operating rules
- required inputs, outputs, permissions, constraints, side effects, or artifacts
- user preferences about behavior, communication, process, organization, or quality
- AGENTS.md creation, deletion, move, rename, or index contents

Update parent docs when parent-level structure, ownership, workflow, or child index changes. Update child docs when parent changes alter local rules. Remove stale or contradictory text immediately. Small edits that do not change behavior or contracts may leave docs unchanged, but the DOX pass still must happen.

## Hierarchy

- Root AGENTS.md is the DOX rail: project-wide instructions, global preferences, durable workflow rules, and the top-level Child DOX Index
- Child AGENTS.md files own domain-specific instructions and their own Child DOX Index
- Each parent explains what its direct children cover and what stays owned by the parent
- The closer a doc is to the work, the more specific and practical it must be

## Child Doc Shape

- Create a child AGENTS.md when a folder becomes a durable boundary with its own purpose, rules, responsibilities, workflow, materials, or quality standards
- Work Guidance must reflect the current standards of the project or user instructions; if there are no specific standards or instructions yet, leave it empty
- Verification must reflect an existing check; if no verification framework exists yet, leave it empty and update it when one exists

Default section order:

- Purpose
- Ownership
- Local Contracts
- Work Guidance
- Verification
- Child DOX Index

## Style

- Keep docs concise, current, and operational
- Document stable contracts, not diary entries
- Do not restate code, types, scripts, tests, or files that another doc or skill owns
- Put broad rules in parent docs and concrete details in child docs
- Prefer direct bullets with explicit names
- Do not duplicate rules across many files unless each scope needs a local version
- Delete stale notes instead of explaining history
- Trim obvious statements, repeated rules, misplaced detail, and warnings for risks that no longer exist

## Closeout

1. Re-check changed paths against the DOX chain
2. Update nearest owning docs and any affected parents or children
3. Refresh every affected Child DOX Index
4. Remove stale or contradictory text
5. Run existing verification when relevant
6. Report any docs intentionally left unchanged and why

## User Preferences

When the user requests a durable behavior change, record it here or in the relevant child AGENTS.md

- Retro fixes to this repo, `nix-config`, `nix-config-private` and `pi-config` are made on `main` and left uncommitted until the user accepts landing them; then land them with the `land-env-change` skill.

- For orchestration changes, read [ADR 0004](docs/adr/0004-orchestration-responsibilities.md), [ADR 0005](docs/adr/0005-conversation-ownership.md) and the [orchestration glossary](orch/GLOSSARY.md).

## Skill catalog

- **Whole-dir/source fidelity**: preserve complete skill directories and instructional content; only repository-owned provenance metadata may differ; reject unsuitable sources rather than rewriting them
- **Scoped CLI projection**: add and refresh exactly one skill for one harness with `--copy`; never use wildcard selectors or broad `skills update`

## Child DOX Index

- `lib/AGENTS.md` — Nix selection API (`lib.skillsFor`)
- `packs/AGENTS.md` — bootstrap pack manifests and the root `packs.sh` runner contracts
- `orch/AGENTS.md` — standalone `orch` CLI (Bun + Stricli), agent contracts, assignment playbooks, built-in tool guide, compatibility tests, and its Nix derivations (`orch/nix/`)
- `tests/AGENTS.md` — repository checks, instruction budgets and skill evals
- `skills/AGENTS.md` — authored/adapted skill ownership and whole-tree contracts
- Root-owned files: [GLOSSARY-MAP.md](GLOSSARY-MAP.md) (context index and shared terminology links), `README.md`, `CONTRIBUTING.md` (dev environment and `orch` dev mode), `LICENSE` (MIT), `flake.nix`, `.envrc`, `skill-selection.nix`, `packs.sh`, `check-updates.sh` (read-only update check), `.gitignore`, `docs/specs/` (design specs, one Markdown file per spec), `docs/orchestration.md` (human-facing overview of the orchestration flow; update it when `orchestrate-mode`, the worker contracts or the `orch` surface changes the flow), `docs/evals/` (orchestration baseline and outcome comparisons), `docs/adr/`, `docs/diagrams/` (Archify diagrams: rendered HTML beside its JSON source, plus an SVG export when a doc embeds it), and any other root-level project documentation or runner.
