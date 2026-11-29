---
name: orchestrate-host
description: Run other agents on the current orchestration host (herdr today) - detect the host, then start, message, watch, inspect, stop and reap agents on beads. Use when another skill, such as orchestrate-mode or swarm-mind, needs other agents run.
---

# Orchestrate host

This skill owns how agents run on the host. What to decide stays with the calling skill: `orchestrate-mode` for orchestration, `swarm-mind` for reviews. Every agent you start loads the `orchestrate-worker` standing contract.

## Detect

Run `scripts/detect-host.sh` first. It prints `herdr`, or exits 1 with the reason:

- T3 Code (`T3_MCP_URL` set) is refused as not supported yet. It is checked first, because a T3 Code server started from a herdr pane can pass `HC_TERMINAL_ID` to its agents.
- herdr: `HC_TERMINAL_ID` is set and `hc` is on PATH.
- Anything else is refused.

On herdr, read `hc --skill` and `herdr-app --skill` once: `hc` owns command syntax, terminal and agent primitives and lifecycle states; `herdr-app` owns only what the user sees. Then read the Every kind section and your agent kind's section of [agent-quirks.md](references/agent-quirks.md).

## Operations

Run the scripts directly by absolute path, never through a command string stored in a zsh variable. zsh does not word-split unquoted variables, so iterate over lists as arrays: `for a in "${list[@]}"`. Stop a watcher by its process ID; `pkill -f <pattern>` can match its own shell.

| Operation | herdr |
| --- | --- |
| Start or end an orchestrator session | `scripts/orchestrate-init.sh` |
| Record a bead event | `scripts/event.sh` |
| Import a ticket, re-pull, claim | `scripts/import-ticket.sh` |
| Task table; final-brief line; compaction context | `scripts/status.sh`, `scripts/status.sh --summary`, `scripts/compact-context.sh` |
| List dispatchable task beads | `scripts/ready.sh` |
| Launch an agent on a claimed bead | `scripts/start-worker.sh <name> <worktree> <bead> [--kind <kind>]` |
| Read an agent's model family | `scripts/model-family.sh <terminal>` |
| Send a later instruction; revive a finished agent | `scripts/send-reinstruction.sh` |
| Type a slash command | `scripts/type-command.sh` |
| Wait for an agent to settle | `scripts/watch-agent.sh` |
| Check for a free slot under `--max` | `scripts/slot-free.sh` |
| Clean up a settled worker | `scripts/reap-worker.sh` |
| Wait for a check with a deadline | `scripts/wait-until.sh` |
| Read a screen, answer a dialog, interrupt, stop a reviewer | `hc read`, `hc keys`, `hc interrupt`, `hc kill` then `hc rm` |

Each script's header states its arguments and exit codes. `start-worker.sh` names the role by prefix: `w-` worker, `r-` reviewer. A reviewer needs an in-progress review bead assigned to its name, and it refuses a worktree where a non-reviewer is working. Non-Pi reviewers are told to load the skills the review bead's design names as `$skill:<name>` tokens; Pi takes the tokens directly.

## Contracts

- `start-worker.sh` labels each agent `orch-context=<path>/worker-context.sh`, and `orchestrate-init.sh` labels the orchestrator `orch-context=<path>/compact-context.sh`. herdr-app runs them after compaction, and its revive derives `start-worker.sh` from the `worker-context.sh` path, so the two scripts stay in one folder.
- `worker-context.sh` and `compact-context.sh` find the sibling `orchestrate-worker` and `orchestrate-mode` skills lexically, because each installed skill is its own store path.
