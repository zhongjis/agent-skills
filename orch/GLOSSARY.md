# Orchestration

Agents coordinate work across harnesses and verify agreed outcomes. The [skills glossary](../skills/GLOSSARY.md) defines the shared vocabulary.

## Language

### Coordination

**Conversation**:
A continuing exchange with an agent in a **Harness**. A conversation can resume in a different terminal.

**Conversation recovery**:
Continuation of a saved **Conversation** under its existing authority. An inactive assignment stays inactive.
_Avoid_: Reopening a task, starting another review round.

**Orchestrator session**:
A period of coordination by one **Orchestrator** within a **Conversation**. It can span requests, terminal changes and successive **Work epics**.
_Avoid_: Run, invocation, or bare session when referring to the whole period.

**Orchestrator mode**:
The **Mode** for cross-harness coordination. It can remain active before, between and after **Work epics**.

**Invocation**:
One request to the orchestration skill, with its agreed work and flags, within or starting an orchestrator session.
_Avoid_: Run, session when referring to a single request.

**Scenario**:
A complete collaboration workflow for one requested outcome, including decisions, evidence and stopping conditions.
_Avoid_: Playbook for the orchestrator’s workflow.

### Roles and authority

**Orchestrator**:
The lead agent accountable for choosing a **Scenario**, coordinating collaborators and verifying the outcome.
_Avoid_: Worker, peer when referring to the dispatching agent.

**Takeover**:
A user-approved change of the **Conversation** responsible for an inactive **Work epic**. Existing **Task modes** and evidence stay with the work.
_Avoid_: Conversation recovery, handoff of a side issue.

**Worker**:
An agent dispatched to deliver the outcome of an assigned bead.
_Avoid_: Orchestrator when referring to a delivery agent.

**Reviewer**:
An agent assigned a **Review bead** to assess a pinned plan or code change.
_Avoid_: Repair worker when referring to the reviewing role.

**Council**:
An independent collaborator answering an open question or proposing a solution from a fixed snapshot, without a **Bead** of its own.
_Avoid_: Review bead, review-only epic.

**Role contract**:
The fixed authority, tripwires and handoff obligations of a **Worker**, **Reviewer** or **Council**, independent of the assignment's outcome.
_Avoid_: Task definition, shared standing contract.

**Playbook**:
A built-in or custom method selected by the orchestrator for a worker assignment, with a defined stopping point.
_Avoid_: Scheduler, task mode.

**Task mode**:
The responsibility granted at intake for following a **Task bead** to its **Finish line**. In `dispatch` the worker proceeds independently; in `watch` the orchestrator supervises and the user normally lands; in `auto` the orchestrator also lands and releases within the agreed authority and project gates.
_Avoid_: Epic default when referring to an existing task’s authority.

**Actor**:
The identity attributed to an agent's bead operations and ownership.
_Avoid_: User when referring to an agent identity.

**Claim**:
The exclusive assignment of an available bead to an actor for work in progress.
_Avoid_: Adoption when referring to ordinary assignment.

### Work records

**Ticket**:
A planning item in an external planning source (remote tracker, Lark document, or spec) that is authoritative for the work it describes.
_Avoid_: Bead when referring to the planning source.

**Bead**:
A local work record with its own identity, definition, ownership, state, and history.
_Avoid_: Ticket when referring to the local record.

**Work epic**:
A root **Bead** grouping tasks and reviews for one or more outcomes, including work added while earlier tasks remain open. A **Conversation** can own one open work epic and many completed ones.
_Avoid_: Session epic, run, remote planning parent.

**Task bead**:
A **Bead** in the delivery role defining one agreed unit of work, whether imported from a **Ticket** (of any tracker type such as task, bug, or feature) or defined locally.
_Avoid_: Bare task, brief, or restricting delivery to one tracker issue type.

**Batch target bead**:
A local child of a batch ticket's task bead, defining the work for one target in that batch.
_Avoid_: Duplicate ticket, batch task.

**Task definition**:
The bead's agreed outcome, acceptance criteria, decisions, context, boundaries, prerequisites, and deliverables.
_Avoid_: Brief, standing contract.

**Review-only epic**:
A **Work epic** with **Orchestrator mode** off, opened for standalone review and closed when its last review closes.
_Avoid_: Parentless review when referring to the epic.

**Review plan**:
The lead’s per-scope selection of model, optional harness, effort and focus, with a round limit at task intake, amendable by the lead between reviews with a recorded reason. Its presence selects worker-run review and completion reporting.

**Review round**:
An assessment of one pinned version by a **Reviewer**. Later rounds of the same scope stay with that reviewer and normally cover only the changes since its last submitted review. A clarification about a previous verdict belongs to the existing conversation.
_Avoid_: Follow-up question.

**Review bead**:
A **Bead** holding the assignment, findings and **Report** for one **Review round** of a **Task bead** or standalone work in a **Work epic**.
_Avoid_: Finding bead, review file, review-only epic.

**Follow-up bead**:
A deferred local record of discovered out-of-scope work, distinct from repairs needed for the current outcome.
_Avoid_: Repair bead, re-instruction.

**Handoff bead**:
A record transferring a side issue, its decisions, and its context to a peer session.
_Avoid_: Handoff file, task bead when referring to the transfer record.

### Communication

**Notepad**:
The single living Plan, Now, and Findings document of an owned bead.
_Avoid_: Diary, event log, private scratchpad.

**Event**:
An attributed milestone in a bead's append-only comment history.
_Avoid_: Notepad entry, current state.

**Report**:
A **Worker** or **Reviewer** result or blocker recorded as an **Event** with supporting evidence.
_Avoid_: Screen scrape, notification.

**Inbox**:
One recipient’s view of unacknowledged **Reports** and current problems. Planned review reports belong to the requesting **Worker**. A waiter delivers pointers, not evidence. Delivery does not acknowledge a report.

**Brief**:
A user-facing decision, material update or result.
_Avoid_: Report, status table; brief for agent input, which is a task definition or handoff bead; bare brief for a reviewer’s instructions.

**Re-instruction**:
A later direction to an existing worker, including repairs, review findings, and context after a restart.
_Avoid_: Follow-up, new task.

### Planning and delivery

**Import**:
The initial incorporation of agreed planning work into its local bead, reusing that bead when it already exists.
_Avoid_: Push, bidirectional sync.

**Re-pull**:
The refresh of an imported ticket's bead from its planning source immediately before first dispatch.
_Avoid_: Sync, re-instruction.

**Design deliverable**:
The evidence and destination agreed in the **Task definition**, including the **Finish line**, target and any review or release requirements.

**Finish line**:
The recorded `--delivery` value that defines how far work goes: `local`, `local-squash`, `pushed`, `pr-open`, `pr-ready`, `merged` or `released`. It is set independently of **Task mode**. A worker’s `done` report can precede **Settlement**, such as when a `pr-ready` PR is still open.

**Landing target**:
The recorded branch that receives a change. It can differ from the checkout base.

**Local landing**:
The user in watch or the supervisor in auto squashes the reviewed head into the local landing target without pushing.

**Landed**:
The recorded local squash on the agreed target, identified by the reviewed head, pre-squash parent and resulting commit. The receipt still requires settlement.
_Avoid_: Published or settled.

**Settlement**:
The **Orchestrator**’s confirmation of a task’s delivery outcome, including any required landing or release evidence.

**Settled**:
Describes a task whose delivery outcome the **Orchestrator** has confirmed through **Settlement**.
_Avoid_: Idle, committed, merged or put away in Herdr as proof of settlement.
