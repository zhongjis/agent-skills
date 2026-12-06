---
name: orchestrate-host
description: Run other agents on the current orchestration host (herdr today) - detect the host, then start, message, watch, inspect, stop and reap agents on beads. Use when another skill, such as orchestrate-mode or swarm-mind, needs other agents run.
---

# Orchestrate host

This skill owns host mechanics through `orch`. Decisions stay with the caller: `orchestrate-mode` for orchestration, `swarm-mind` for reviews. Every dispatched agent loads `orchestrate-worker`.

## Detect

Run `orch session doctor`. Session initialization, worker/reviewer launch and task handoff refuse non-herdr hosts: `T3_MCP_URL` is refused first; otherwise `HC_TERMINAL_ID` and `hc` on PATH are required. T3 Code support is deferred. Doctor and context recovery need only `hc` on PATH for host access.

Read `hc --skill` and `herdr-app --skill` once for terminal primitives and the visible UI, then [agent-quirks.md](references/agent-quirks.md) for Every kind and the selected kind.

## Operations

| Operation | Command |
| --- | --- |
| Start/end a session | `orch session init <slug> --mode "<flags>" [--from <handoff>]` / `orch session off` |
| Inspect tasks; final summary | `orch session status --live` / `orch session status --summary` |
| Recover context | `orch session context orchestrator` / `orch session context worker` |
| Import / define / inspect / list ready tasks | `orch task import <url> --key <key>`, `orch task add --file <task.md>`, `orch task show <task>`, `orch task ready` |
| Record / ask / answer / settle and clean up | `orch task note <task> <event> [k=v…] --file <body.md>`, `orch task ask <task> --file <q.md>`, `orch task answer <task> --question <id> --file <a.md>`, `orch task settle <task> --result <result> --file <evidence.md>` (rerun it on `cleanup pending`) |
| Launch a worker | `orch worker start <task> [--task-file <task.md>] [--kind <kind>] [--base <ref>] [--name <name>]` |
| Launch/repeat/collect/close review | `orch reviewer start --task <task>`, `orch reviewer round <review> --target <commit>`, `orch reviewer findings <review>`, `orch reviewer close <review>` |
| Inspect family / screen | `orch agent <name> info` / `orch agent <name> read` |
| Re-instruct / change context | `orch agent <name> steer --file <instr.md> [--new-context]`, `compact [--file <keep.md>]`, `new`, `handoff --file <h.md>` |
| Interrupt / stop / revive / switch family | `orch agent <name> interrupt`, `stop`, `revive`, `model <model-id>` |
| Wait for agents, tasks, PRs or release | `orch session watch [--terminal <name>] [--bead <id>] [--timeout <dur>]` |
| Retry cleanup by hand | `orch worker reap <task> --keep-agent` or `orch worker reap <task> --full <branch> [--keep-remote \| --ported <checkout>]` |
| Transfer to a peer | `orch task handoff --file <h.md> [--task <task>…] [--kind <kind>] [--flags "<flags>"]` |
| Check merge/release gates | `orch pr <task> ready` / `orch pr <task> released` |

## Contracts

- Exit 1: refused; inspect the named guard. Exit 2: usage. Exit 3: uncertain effect; inspect, never retry blindly. Exit 4: no free slot; queue until capacity frees. Launch commands enforce slots themselves.
- Workers and reviewers have `orch=<owner>` and `orch-context=orch:worker`; the orchestrator has `orch-context=orch:orchestrator`. herdr-app injects `orch session context <role>` after compaction and revives workers through `orch agent <address> revive`.
- Worker/reviewer terminals may run only `orch worker report`, `orch task follow-up` and read-only commands. Other mutations are refused.
- `orch` never comments remotely or merges, and pushes only to delete a settled task's own merged branches. The caller retains publication and merge authority.
