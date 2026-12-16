# Consult

Applies [SKILL.md](../SKILL.md) to an open question, such as a repo audit or a design question, rather than a change or a plan. Follow [Run consults](run-consults.md) for the `orch agent start council` loop.

- **Target:** the question plus the consult's pinned commit.
- **Authority:** the question's criteria, then the repo's own rules (`AGENTS.md`, ADRs).
- **Output:** findings ranked by impact, each with its location and evidence; no blocking verdict and no later rounds unless the caller asks.
