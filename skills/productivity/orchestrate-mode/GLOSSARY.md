# Beads-backed orchestration

Local orchestration connects agreed planning work to workers, reviews, and delivery. This vocabulary distinguishes the work record, its owners, and its history.

## Language

**Ticket**:
A planning item in an external planning source (remote tracker, Lark document, or spec) that is authoritative for the work it describes.
_Avoid_: Bead when referring to the planning source.

**Bead**:
A local work record with its own identity, definition, ownership, state, and history.
_Avoid_: Ticket when referring to the local record.

**Task bead**:
A **Bead** in the delivery role defining one agreed unit of work, whether imported from a **Ticket** (of any tracker type such as task, bug, or feature) or defined locally.
_Avoid_: Bare task, brief, or restricting delivery to one tracker issue type.

**Batch target bead**:
A local child of a batch ticket's task bead, defining the work for one target in that batch.
_Avoid_: Duplicate ticket, batch task.

**Session epic**:
The root bead grouping tasks and reviews for one caller terminal.
_Avoid_: Run, remote planning parent.

**Orchestrator session**:
One **Orchestrator**'s period of ownership grouped under a **Session epic**, spanning agent turns across compaction and restart.
_Avoid_: Run, invocation, or bare session when referring to the whole period.

**Mode**:
A user-invoked session instruction layer with shared authority and references for specific situations.
_Avoid_: Task mode when referring to the instruction layer.

**Orchestrator mode**:
The delivery **Mode** for an **Orchestrator session**. It stays active across requests until ended.
_Avoid_: Task mode when referring to whether delivery mode is active.

**Task mode**:
The authority recorded for a **Task bead**. `dispatch` stops after launch. `watch` adds supervision and leaves landing to the user. `auto` also lets the orchestrator land after the applicable gates clear.
_Avoid_: Epic default when referring to a started task's authority.

**Playbook**:
A built-in or custom method selected by the orchestrator for a worker assignment, with a defined stopping point.
_Avoid_: Scheduler, task mode.

**Review-only epic**:
A **Session epic** with **Orchestrator mode** off, opened for standalone review and closed when its last review closes.
_Avoid_: Parentless review when referring to the epic.

**Council**:
A lightweight second opinion on an open question at a pinned commit, without a **Session epic** or **Bead** of its own.
_Avoid_: Review bead, review-only epic.

**Orchestrator**:
The agent that turns agreed tasks into beads, dispatches workers, and settles their results.
_Avoid_: Worker, peer when referring to the dispatching agent.

**Invocation**:
One request to the orchestration skill, with its agreed work and flags, within or starting an orchestrator session.
_Avoid_: Run, session when referring to a single request.

**Review bead**:
A **Bead** defining one local review round — associated either with a **Task bead** or with a **Session epic** — and holding its findings and report.
_Avoid_: Finding bead, review file, review-only epic.

**Follow-up bead**:
A deferred local record of discovered out-of-scope work, distinct from repairs needed for the current outcome.
_Avoid_: Repair bead, re-instruction.

**Handoff bead**:
A record transferring a side issue, its decisions, and its context to a peer session.
_Avoid_: Handoff file, task bead when referring to the transfer record.

**Worker**:
An agent dispatched to deliver the outcome of an assigned bead.
_Avoid_: Orchestrator when referring to a delivery agent.

**Reviewer**:
A worker assigned a review bead to assess a defined change range.
_Avoid_: Repair worker when referring to the reviewing role.

**Actor**:
The identity attributed to an agent's bead operations and ownership.
_Avoid_: User when referring to an agent identity.

**Claim**:
The exclusive assignment of an available bead to an actor for work in progress.
_Avoid_: Adoption when referring to ordinary assignment.

**Notepad**:
The single living Plan, Now, and Findings document of an owned bead.
_Avoid_: Diary, event log, private scratchpad.

**Event**:
An attributed milestone in a bead's append-only comment history.
_Avoid_: Notepad entry, current state.

**Report**:
A worker's result event containing its result or blocker and supporting evidence.
_Avoid_: Screen scrape, notification.

**Brief**:
A user-facing decision, material update or result. Lead with decisions that need the user.
_Avoid_: Report, status table; brief for agent input, which is a task definition or handoff bead; bare brief for `swarm-mind`'s reviewer prompt, which is a reviewer brief.

**Import**:
The initial incorporation of agreed planning work into its local bead, reusing that bead when it already exists.
_Avoid_: Push, bidirectional sync.

**Re-pull**:
The refresh of an imported ticket's bead from its planning source immediately before first dispatch.
_Avoid_: Sync, re-instruction.

**Re-instruction**:
A later direction to an existing worker, including repairs, review findings, and context after a restart.
_Avoid_: Follow-up, new task.

**Design deliverable**:
The agreed destination for supervised work. `PR` requires reviewed publication. `None` retains the local branch. `Squash into local <target> after review` requires reviewed local delivery without a push.

**Landing target**:
The recorded branch that receives a change. It can differ from the checkout base.

**Local landing**:
The user in watch or the supervisor in auto squashes the reviewed head into the local landing target without pushing.

**Landed**:
The recorded local squash on the agreed target, identified by the reviewed head, pre-squash parent and resulting commit. The receipt still requires settlement.
_Avoid_: Published or settled.

**Settled**:
The final delivery outcome confirmed by the orchestrator, including any required landing or release result.
_Avoid_: Idle, committed, merged when used alone as proof of settlement.

**Task definition**:
The bead's agreed outcome, acceptance criteria, decisions, context, boundaries, prerequisites, and deliverables.
_Avoid_: Brief, standing contract.

**Role contract**:
The fixed authority, tripwires and handoff obligations of a **Worker** or **Reviewer**, independent of the assignment's outcome.
_Avoid_: Task definition, shared standing contract.
