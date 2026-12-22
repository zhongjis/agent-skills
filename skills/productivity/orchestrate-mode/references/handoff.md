# Handoff

**Entry:** The user asks for `--handoff`. Transfer only work this session will no longer touch.

1. With only `--handoff`, start a plain peer. In a normal session with no source task, omit `--task`; invent no source link. Map `--watch` or `--auto` to `--mode watch` or `--mode auto`. With tracking or a cap alone, pass `--mode watch`. Pass only this invocation's flags, minus handoff. Do not inherit epic defaults or create tickets here.
2. Draft a handoff starting with `# Title`: issue, why it matters, decisions in the user's words, unresolved questions, exclusions and work retained here, plus ticket, PR, file, log and findings links. Identify every retained worktree and branch. Use relevant task-definition fields from [Delegate](delegate.md).
3. Use your harness from `orch agent status self` unless the user picked another. Run `orch task handoff` with the file and exact transferred tasks. If an agent is still live, ask whether to wait, stop or reap; check reviewers as well as workers. On exit 3 inspect the peer's live state before retry.
4. Transfer only to a confirmed working top-level peer. Until then supersede nothing and start no second peer. On tracker outage keep work here.
5. After confirmed transfer, brief the peer tab and the tasks it took. It owns checkout, cleanup, delivery and user decisions. Do not watch, message, read the screen or reap its resources. Route later status questions to that tab.

**Stop:** Peer confirmed, transfer brief delivered, no further actions on transferred work.
