# 0001: Keep `orch` a Thin Host & Agent-Quirks Wrapper

[ADR 0003](0003-orch-assignment-playbooks.md) supersedes the skill layout and method selection described here.

`orch` exists to hide `hc`, `herdr-app`, coding-agent, worktree, and `bd` mechanics behind a small, reliable CLI — not to police workflow policy, parse GitHub Actions YAML, or scrape Markdown prose. We slim `orch` into a single-layer TypeScript CLI shipping its own `orch --skill` manual, replace `orch pr ready|released` with a TypeScript `orch gh watch pr` translated from `babysit-pr/scripts/pr-wait`, and keep workflow judgment in three non-overlapping skills (`orchestrate-mode`, `swarm-mind`, `orchestrate-worker`).

[ADR 0002](0002-role-contracts-and-event-playbooks.md) amends the instruction layout and landing-target contract while retaining this boundary.

## Considered Options

- **Stabilize v2 in place (~4,500+ LOC):** Keeping `src/nouns/` over `src/commands/`, the 581-LOC GitHub Actions YAML / Go `yq` release checker, 454-LOC journaled git-hook cleanup, and a separate `orchestrate-host` skill produced 6 fix commits in 4 days and 3 new blocking defects within 24 hours of a major fix round.
- **Keep `pr-wait` Python-only with no `orch gh` command:** Avoids translating `pr-wait`, but splits PR waiting out of the `orch` CLI. Translating `pr-wait` into `orch gh watch pr` while keeping the Python `pr-wait` script as fallback in `babysit-pr` gives one unified CLI on `orch`-equipped hosts without breaking standalone `babysit-pr` users.
- **Merge `orchestrate-mode` into `orch --skill`:** Rejected because `/orchestrate-mode` must remain a user-invoked slash command to turn on orchestrator mode, whereas `orch --skill` is a neutral tool manual shared by both `orchestrate-mode` and `swarm-mind` (eliminating `orchestrate-host` and its hypothetical T3 Code seam).

## Consequences

- `orch` drops Go `yq`, GitHub Actions YAML parsing, `findingsOf()` Markdown heading slicing, `issue_type=task` dispatch policing, `reap/*.json` journals, and the v1 `src/nouns/` → `src/commands/` double layer (retaining the compact expected-OID `reference-transaction` guard on `git branch -D` so local ref deletion keeps both linked-worktree checkout protection and atomic tip checks).
- `orch task settle` verifies the [settlement proof](../specs/orch-manual-mode-and-review-scope.md#2-modes), including trusted PR provenance and merge onto the authorized target when required. It requires release evidence or a User exclusion in `auto`; project skills decide whether that evidence proves deployment. `orch task gate` verifies task and PR facts before merge, not whether the user authorized the outcome. `orch gh status pr` and `orch gh watch pr` observe PRs; `orch gh status commit` and `orch gh watch commit` observe Actions at a specified commit.
- Standalone `/swarm-mind` starts reviewers through `orch`. Reviewer start joins the caller's open session epic or creates one with orchestrator mode off, gaining `[o]` status and compaction recovery until the last review closes.
- Workers use the agent's default model unless `orch agent start worker` is given `--model`; planned reviewers use the lead’s stored selection; other reviewers and consults take `--harness --model` from the orchestrator, who chooses them with `orch agent models`.
