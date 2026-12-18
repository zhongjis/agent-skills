# Consolidate `orch` agent commands and rename consultant to council

The [epic and entity naming contract](orch-epic-and-entity-naming.md) supersedes this spec’s command names and syntax only.

**Command contract** — [Issue #19](https://github.com/zhongjis/agent-skills/issues/19). This spec governs command names, flags and role lifecycles. Retain the [v3 safety constraints](orch-v3-simplification.md), [thin host wrapper](../adr/0001-orch-thin-host-wrapper.md) and [orchestration glossary](../../skills/productivity/orchestrate-mode/GLOSSARY.md).

## Problem Statement

An orchestrator has to choose among four command groups to launch, contact and clean up three agent roles. Reviewers report through `worker`, follow-ups depend on the role, and terminal commands reverse the usual argument order. A review round can change its bead while the reviewer keeps its name. Agents need to know which identity a command targets and which resources it may change.

## Solution

Use four top-level resources. `session` coordinates work, `task` owns delivery, `agent` manages agents, and `gh` observes GitHub. Launch with `orch agent start worker`, `orch agent start reviewer` or `orch agent start council`. Council is the new name for one agent giving a second opinion on a pinned snapshot.

Give each role its own launch help. Use the same verbs for discovery, communication and control afterward. Remove the old routes when consumers switch.

## User Stories

1. As an orchestrator, I want launch help to list three roles so that I can choose a valid operation before supplying flags.
2. As an orchestrator, I want worker launch to accept a named task bead so that I can dispatch the intended work.
3. As an orchestrator, I want to select a harness separately from a model so that the role stays unambiguous.
4. As a worker, I want to report against my current assignment so that evidence reaches the correct task bead.
5. As a reviewer, I want to use the same report command so that I can report findings against the pinned head.
6. As a review caller, I want task and standalone reviews so that I can review either delivery work or a specific commit.
7. As a review caller, I want the same reviewer to inspect the next delta so that earlier reasoning survives a new review bead.
8. As a review caller, I want an explicit repin after a rewrite so that the reviewed range remains trustworthy.
9. As a council caller, I want a second opinion without starting a delivery session so that I can ask a standalone question.
10. As a council caller, I want numbered follow-ups in the same context so that I can recover every answer.
11. As an orchestrator, I want a role-filtered list that survives compaction so that I can recover agents whose terminals disappeared.
12. As an orchestrator, I want to send instructions by name so that I can reuse the same syntax across roles.
13. As an orchestrator, I want bounded waits so that I can distinguish pending work, a blocked turn and a completed result.
14. As an orchestrator, I want results tied to the current assignment or question so that stale evidence cannot satisfy new work.
15. As an orchestrator, I want to inspect results without consuming notifications so that I can acknowledge only handled reports.
16. As an orchestrator, I want to distinguish interruption, terminal removal and resource cleanup so that I can preserve unfinished work.
17. As a task owner, I want cleanup proof and previews so that closing an agent cannot erase a deliverable branch.
18. As an automation author, I want structured successes and failures so that recovery never depends on parsing prose.
19. As an existing caller, I want obsolete syntax to fail before mutation so that a stale command cannot act on another agent.
20. As a maintainer, I want one current command reference so that skills, terminal hooks and examples teach the same grammar.

## Implementation Decisions

### Command contract

Use resource, action, optional variant, then an existing subject. Use named flags for creation parameters, secondary references and filters. Keep required role-specific inputs visible in leaf help. Retain existing options and defaults unless changed below.

| Surface | Contract |
| --- | --- |
| `agent start worker` | Require `--task`. Keep optional task definition via `--file`, base, name, resume, harness and model. Default harness remains Pi. |
| `agent start reviewer` | Require `--task` with optional brief, or `--target` with required brief and optional base. Use `--file` for the brief. Keep scope. Family selection follows the [shared command contract](orch-epic-and-entity-naming.md#implementation-decisions). |
| `agent start council` | Require `--file`. Use `--target` for the pinned commit, defaulting to caller HEAD. Use the same family selection flags as reviewer start. Keep the `c-` prefix. |
| `agent list`, `agent models` | Filter by `--role` with worker, reviewer or council and `--harness` respectively. List owner-visible agents, including recoverable records without live terminals. |
| `agent status`, `read`, `send`, `watch`, `result` | Put the agent name after the verb. Reserve `self` for status. Host addresses are machine data, including Herdr revival. Use `send --file` for steering and council follow-ups. Only idle Pi and Claude workers and reviewers support `--fresh` or `--handoff`. Support bounded waits via `--timeout`. |
| `agent report`, `agent round` | Reports use the caller’s assignment, `--kind`, `--head`, `--file` and existing PR evidence flags. Round takes the reviewer name and `--target`, preserving repin, base and relaunch options. |
| `agent compact`, `interrupt`, `stop`, `revive`, `close` | Take the name after the verb. Use `compact --file` for optional keep instructions. Enforce existing role and harness capabilities. |
| `session` | Use `init --name` and `context orchestrator` or `context agent`. Keep off, status, doctor and watch. Accept `watch --agent` for named agents. Retain bead filters and report cursors. Init and task handoff share `--watch` or `--auto`, `--max` and `--track`. |
| `task` | Keep import, add, show, ready, ask, answer, gate, settle and follow-up. Use `log <task> --event <event>` with repeatable `--field key=value`, `ack <task> --report <id>`, and `handoff --harness` with repeatable `--task`. Move worker reap to `task reap <task>`. |
| `gh status`, `gh watch` | Require exactly one of `--pr`, `--task` or `--commit`. Status reads once. Watch PRs until `checks`, `ready` (all checks, bots and threads), `merged` or `next-event`. Return the exact merge SHA. Watch Actions separately with `--commit` and optional `--workflow`. All watcher deadlines exit 6 with `timeout`. |

### Migration map

| Current invocation | Replacement |
| --- | --- |
| `worker start <task>` | `agent start worker --task <task>` |
| `reviewer start` | `agent start reviewer` |
| `consult start --brief-file <path> --at <ref>` | `agent start council --file <path> --target <ref>` |
| `agent <name> steer`, `consult ask <name>` | `agent send <name>` |
| `agent <name> <verb>` for other terminal commands | `agent <verb> <name>` |
| `agent models <kind>` | `agent models --harness <harness>` |
| `worker report` | `agent report` |
| `worker reap <task>` | `task reap <task>` |
| `reviewer round <review>` | `agent round <name>` |
| `reviewer findings <review>` | `agent result <name>`, then `task ack <review> --report <id>` for each handled report |
| `consult wait <name>` | `agent watch <name>`, then `agent result <name>` |
| `consult list` | `agent list --role council` |
| `reviewer close <review>`, `consult close <name>` | `agent close <name>` |

### Host and fallback

- Use `orch` first for second opinions. The calling harness can take over only if the CLI is absent or the initial launch or scoped init refuses the host. Tool failures, missing programs, capacity and uncertain effects keep their existing recovery paths.
- Require a supported Herdr terminal and reject T3 Code for orchestration. Only an orchestrator can launch or manage agents. Keep host detection in the CLI and workflow policy in the skills.
- Run standalone reviews under a scoped session epic, reusing a sticky one when present. A council uses the caller’s checkout to pin a committed snapshot without creating a session. Retain the owner-scoped answer directory and terminal labels for existing records.

### Lifecycle and safety

- Use `--harness` everywhere a runtime is selected. Reviewer and council launches require explicit harness and model. Keep `--kind` for report kinds. Preserve stdin via `--file -`.
- Share launch, ownership, capacity checks and terminal observation. Represent role explicitly. Never infer authority from a name prefix or the presence of a bead. Keep workflow judgment in the skills, consistent with ADR 0001.
- Resolve names within the caller’s ownership. Return role, name, terminal address and applicable assignment, pinned head or question identity. Refuse ambiguous, stale or foreign targets before writing. Preserve existing records across the rename.
- For workers and reviewers, identify the exact recorded instruction on send. Preserve acknowledgement only after confirmed delivery. Council follow-ups require an idle agent and an existing answer. Preserve prior answers and return the new question identity.
- Check for the current report or answer first, then watch for it. Terminal activity alone cannot prove completion. Distinguish pending (exit 6), refusal, blocked state and uncertain delivery. Keep multi-agent observation in session watch.
- Return worker report evidence, pinned review findings or council answer text and artifact location through result. Include the bead and report IDs needed for acknowledgement. Reads leave reports pending. Use explicit task acknowledgement on the relevant bead. Update callers that currently rely on findings automatically acknowledging reports.
- A review round returns the new review bead ID, keeps the same reviewer and model for incremental review, and preserves scoped session teardown rules. A council remains standalone and recoverable without a Beads service for this migration.
- Interrupt ends a turn. Stop removes a terminal. Close releases role-owned resources. Review close releases only the review checkout and its resources. Council close retains answers. Worker close must preserve the task claim, delivery checkout and branches. Keep guarded cleanup under task settle and task reap.
- Accept `--json` consistently. Emit a single structured result on stdout and structured errors on stderr, including usage failures. Preserve raw text defaults where hooks consume them. Help must never mutate state. Preview retries must retain preview semantics. Coordinate shared acceptance criteria with [issue #18](https://github.com/zhongjis/agent-skills/issues/18).

### Cutover and documentation

- Remove top-level worker, reviewer and consult routes, subject-first agent routing and replaced flags. Ship no deprecated aliases. Reject obsolete forms with exit 2 and actionable help before dispatch. Test ambiguous verb/name inputs.
- Migrate the embedded guide, glossary, orchestration skills, generated prompts, recovery hints, examples, evaluations, DOX, shell hooks and Herdr consumers together. Preserve stored identities and outstanding reports. Coordinate the host rollout before removing the old invocation paths.
- Retire the old consult command specification after carrying forward its still-valid host and fallback contracts. Reconcile the active v3 specification with this design and retain its unrelated safety guarantees.

## Testing Decisions

Use the public CLI as the primary test boundary. Assert observable outputs, exit status and durable effects. Avoid assertions about router internals or subprocess call order.

- Extend existing help and refusal tests across all four resources. Cover required flags, invalid combinations, retired syntax, JSON errors, ambiguous names and help without side effects.
- Reuse isolated CLI fixtures for three complete role flows through launch, discovery, send, watch, result and close. Cover missing terminals, stale results, compaction recovery, blocked dialogs, uncertain delivery, foreign ownership and capacity limits.
- Exercise real Beads and Git lifecycle tests for assignment, acknowledgement, review round continuity, scoped teardown and cleanup proof. Verify standalone council operation with Beads unavailable. Verify retained answers after close.
- Verify preview replay leaves claims, worktrees and refs unchanged. Check GitHub selector exclusivity and merge-SHA continuity using existing watcher fixtures.
- Run compiled CLI smoke tests, Herdr compatibility checks, skill evaluations, the repository flake checks and the orch build. Verify current guides and generated prompts use only supported syntax. Retired forms belong only in rejection tests.

## Out of Scope

Mandatory council beads, multiple agents per council, automatic model selection, new workflow scheduling, deployment policy changes and weaker ownership or deletion checks. No deletion of user data or historical answers.

## Further Notes

This is a breaking CLI migration. [issue #18](https://github.com/zhongjis/agent-skills/issues/18) tracks the earlier safety and usability audit. Keep those fixes independently deliverable. This specification governs overlapping naming decisions.
