# Handoff

**Entry:** The user asks for `--handoff`. Transfer only work this session will no longer touch.

1. With only `--handoff`, start a plain peer responsible for the work. With mode flags or tracking, start a peer in the requested mode: map `--watch` and `--auto` to `--mode watch` and `--mode auto`. Tracking alone means dispatch. Pass only flags the user gave on this invocation, minus handoff; do not carry this epic's defaults or create tickets here.
2. Draft a handoff starting with `# Title`: issue, why it matters, decisions in the user's words, unresolved questions, exclusions and work retained here, plus ticket, PR, file, log and findings links. Identify every retained worktree and branch. Use relevant task-definition fields from [Dispatch](dispatch.md).
3. Use your harness from `orch agent status self` unless the user picked another. Run `orch task handoff` with the file and exact transferred tasks. If an agent is still live, ask whether to wait, stop or reap; check reviewers as well as workers. On uncertainty inspect the peer's live state before any retry; supersede nothing and start no second peer until confirmed. On tracker outage retain work here.
4. After confirmed transfer, brief the peer tab and the tasks it took. It owns checkout, cleanup, delivery and user decisions. Do not watch, message, read the screen or reap its resources. Route later status questions to that tab.

**Stop:** Peer confirmed, transfer brief delivered, no further actions on transferred work.
