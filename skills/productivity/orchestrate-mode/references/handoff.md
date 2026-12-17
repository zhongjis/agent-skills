# Handoff (`--handoff`)

Transfer work out of this session to one peer, a new top-level conversation that owns it end to end, through one handoff bead. Two cases:

- **A small task the user supervises in person:** `--handoff` alone starts a normal-agent peer that does the work itself, on its own branch, apart from this session's work.
- **A side conversation in its own thread:** `--handoff` with flags starts a peer orchestrator, which may plan again (`--track` files tickets), create its own session epic, and dispatch its own workers.

The flags the user typed on this invocation, minus `--handoff`, belong to the peer's session; act on none of them here, and do not carry the current epic's defaults into the peer. Under `--track` the peer files the tickets; file none yourself.

## Handoff contract

Hand off only work this session will no longer touch. Start the handoff file with `# Title`, then describe the side issue, why it matters, agreed decisions in the user's words, unresolved user questions, exclusions (including work retained here), and ticket/PR/file/log/findings pointers. Name every kept worktree and branch. Use the relevant [task-definition fields](intake-and-dispatch.md#define-and-audit-tasks).

Read your own harness from `orch agent status self` unless the user names another. Run `orch task handoff --file <h.md> [--task <task>…] --harness <harness> [--mode plain|dispatch|watch|auto] [--max <N>] [--track]`. The default `plain` mode launches a plain agent. Map `--watch` and `--auto` to `--mode watch` and `--mode auto`; for `--track` alone use `--mode dispatch --track`. `--track` requires a non-plain mode, and `--max` requires watch or auto. In non-plain modes the launch prompt invokes `orchestrate-mode` on the user's behalf and the peer initializes with `orch epic start --name <slug> [--mode watch | auto] [--max <N>] [--track] --from <handoff>`. Those settings belong to the peer's epic; its tasks inherit its default at worker start unless they have an override.

The command creates one parentless handoff bead claimed for h-<slug>, links sources, launches a visible top-level tab and confirms working with no parent before superseding named tasks. It refuses live w- or r- agents on named tasks. Ask the user to let them settle, stop or reap them; a finished worker does not prove its reviewer finished. On exit 3 supersede nothing and launch no second peer. A beads outage keeps the work here.

After confirmed transfer the peer owns workers, worktrees, reaping, merge authority and user questions, reporting in its own tab. Brief the tab and tasks as final here, then have no further contact: no watcher, screen read or messages. Never reap transferred resources. Later status questions go to the peer's tab.
