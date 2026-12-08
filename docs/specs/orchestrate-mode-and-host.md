# Spec: orchestration mode and host skills

> Superseded by the [orch v3 simplification spec](orch-v3-simplification.md). This document records the earlier design.

## Problem Statement

One skill, `orchestrate-using-herdr`, mixed the orchestration method (flags, authority, the task model, beads records, briefs, and review, merge and reap rules) with herdr mechanics (`hc` terminals, the scripts, per-agent quirks). Another host such as T3 Code would need a copy of the whole skill; the last copy, `orchestrate-using-t3code`, fell behind and was deleted. `swarm-mind` could not launch its own reviewers outside an orchestrator session, and Claude Code's built-in subagents offer only Claude models. The standing contract's name, `orchestrated-worker`, did not group with the other orchestration skills.

## Solution

- `orchestrate-mode` (user-invoked) keeps the orchestration method. Its Start step loads the host skill and runs host detection first.
- `orchestrate-host` (model-invoked) is the host "router". It detects the host, holds every orchestration script with its tests and the per-agent quirks, and maps operations to herdr. It recognizes T3 Code and refuses it until a T3 Code mapping exists.
- `orchestrate-worker` is the standing contract, renamed from `orchestrated-worker`.
- `swarm-mind` gains a short run-on-host reference. It lets a caller launch reviewers through `orchestrate-host` on review beads when no calling skill does.
- The old skills are removed in the same change, with no aliases or copies.

## User Stories

1. As a user, I want `/orchestrate-mode` with today's flags, so that only the name changes.
2. As a user, I want a clear refusal outside herdr, and inside T3 Code even when a herdr terminal variable leaked in, so that nothing is dispatched to the wrong host.
3. As a user, I want swarm-mind reviewers to run as herdr agents under my session, so that I can watch them like workers.
4. As an orchestrator, I want my rules, beads records, briefs and merge gates unchanged, so that existing sessions stay valid.
5. As an orchestrator after compaction, I want the recovery text to name the mode and host files by paths that exist in my harness, so that I reread the right files.
6. As a plan reviewer on a non-Pi agent, I want to load only the skills my review bead names, so that I am never told to run a code-diff review on a plan.
7. As a worker after compaction, I want my recovery context to print the renamed standing contract, so that I keep my rules.
8. As a maintainer, I want all scripts in one skill with one suite, so that scripts that call each other keep their relative paths.
9. As a maintainer, I want T3 Code to need only a new host reference later, so that it never needs another fork.

## Implementation Decisions

- **Layout:** `orchestrate-mode` holds SKILL.md, GLOSSARY.md, the method references and the evals. `orchestrate-host` holds SKILL.md, `references/agent-quirks.md`, all 14 previous scripts plus `detect-host.sh`, and the tests. In mode docs, `scripts/<name>` means the host skill's script.
- **Dependencies:** the mode uses the host and swarm-mind; swarm-mind uses the host; every launched agent loads `orchestrate-worker`. Nothing loads the mode, so there is no cycle.
- **Detection (`detect-host.sh`):** the checks run in order:
  1. `T3_MCP_URL` set: refuse T3 Code as not supported yet.
  2. `HC_TERMINAL_ID` set and `hc` on PATH: print `herdr`.
  3. Otherwise: refuse.
  `orchestrate-init.sh` calls it first. `--handoff` still starts no session.
- **Script changes:**
  - Bootstraps name `orchestrate-worker`, and the compaction header names `orchestrate-mode`.
  - `compact-context.sh` resolves paths lexically and lists the mode files plus the host skill and agent quirks.
  - Non-Pi reviewers load the skills named by the review bead's `$skill:` tokens, instead of always loading `axis-review`.
- **Contracts kept:**
  - The `orch-context` labels.
  - `worker-context.sh` beside `start-worker.sh`, which herdr-app revive relies on.
  - Agent name prefixes and event formats.
- **Worker contract:** a reviewer may work in a detached checkout at its pinned target.
- **swarm-mind run on host:** the caller runs these steps:
  - Pin the target in a detached worktree; plans and uncommitted work are committed there.
  - Per reviewer:
    - name it `r-<kind>-<session>-<n>`;
    - create a review bead with the brief in its design and claim it;
    - start the reviewer with `start-worker.sh`.
  - Count only a `kind=done` report at the round's head.
  - For later rounds, use a new bead and `send-reinstruction.sh --last-reviewed`.
  - If there is no host, beads is down, or the caller is a dispatched agent, fall back to the caller or harness.
- **Cutover:** commit and push agent-skills, update nix-config's input, then switch when no orchestrator session, worker or review is live. Terminals started before the switch lose compaction recovery and panel revive, because their labels name the old paths.

## Testing Decisions

- Command-line checks only, run through the existing `hc` fixture and throwaway beads database. The moved suite covers:
  - detection: herdr, refused outside herdr, and T3 Code refused even with `HC_TERMINAL_ID`;
  - init refusing when detection fails;
  - the installed layout with symlinked skill folders;
  - compaction paths across the sibling skills;
  - the plan-review prompt not naming `axis-review`.
- The swarm-mind suite stays unchanged. Repository checks: `nix flake check path:.`, `nix eval --file tests/selector.nix`, `bash tests/packs.sh`, `bash tests/check-updates.sh`.
- After landing, a retro-style evaluation runs the new skills for real in `hc` terminals.

## Out of Scope

- The T3 Code mapping.
- Choosing an `any`-kind reviewer's model at launch. Today Pi and Copilot start on their default model and switch right after start.
- Codex, agy and Copilot as orchestrator or handoff peer.
- Reviving a finished Codex session.
- Rewriting design records under `docs/`.

## Further Notes

- Name map for older records: the `orchestrate-using-herdr` method moved to `orchestrate-mode`; its scripts and agent quirks moved to `orchestrate-host`; `orchestrated-worker` became `orchestrate-worker`.
- The mode's references still describe herdr mechanics in places, such as worktree paths and `hc` reads. Moving them all into the host skill waits for a second host to show what is truly shared.
