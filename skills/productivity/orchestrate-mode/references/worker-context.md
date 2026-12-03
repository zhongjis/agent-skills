# Worker context

Applies in every mode, including later instructions after plain dispatch.

`orch session context worker` restores the standing contract, newest in_progress bead assigned to BEADS_ACTOR (else ORCH_BEAD), notes and latest agent-specific re-instruction. The terminal label is `orch-context=orch:worker`; Pi and Claude integrations inject recovery after compaction. Codex lacks a hook (wf-494).

Send task work to its worker. Before each instruction choose without asking unless specified:

- **Keep** when it builds directly on prior work.
- **Compact** for a long but relevant session: `orch agent <name> compact [--file <keep.md>]`.
- **Handoff** for a new phase with mostly irrelevant history: `orch agent <name> handoff --file <h.md>`.
- **New** when history misleads: correct the task definition, then `orch agent <name> new`.

Keep active work until a safe transition boundary; context changes refuse a working agent unless interrupted first. Read [agent-quirks.md](../../orchestrate-host/references/agent-quirks.md). Complete and confirm the transition before instruction; idle alone proves no context change.

Send every later work instruction with `orch agent <name> steer --file <instr.md>`, adding `--new-context` after new. It records the full instruction and delivers a pointer, reviving a resumable finished agent first. Review rounds instead use `orch reviewer round <review> --target <commit>`.

Done when the intended session received the instruction and started or reported a blocker. Exit 3 requires inspection, never blind retry.
