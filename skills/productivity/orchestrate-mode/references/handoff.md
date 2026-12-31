# Handoff

**Entry:** The user asks for `--handoff`. Transfer only work this session will no longer touch. When it is everything left in the epic, use [Whole epic](#whole-epic).

1. With only `--handoff`, start a plain peer. In a normal session with no source task, omit `--task`; invent no source link. Map `--watch` or `--auto` to `--mode watch` or `--mode auto`. With tracking or a cap alone, pass `--mode watch`. Pass only this invocation's flags, minus handoff. Do not inherit epic defaults or create tickets here.
2. Draft a handoff starting with `# Title`: issue, why it matters, decisions in the user's words, unresolved questions, exclusions and work retained here, plus ticket, PR, file, log and findings links. Identify every retained worktree and branch. Use relevant task-definition fields from [Worker](worker.md).
3. Use your harness from `orch agent status self` unless the user picked another. Run `orch task handoff` with the file and exact transferred tasks. If an agent is still live, ask whether to wait, stop or reap; check reviewers as well as workers. On exit 3 inspect the peer's live state before retry.
4. Transfer only to a confirmed working top-level peer. Until then supersede nothing and start no second peer. On tracker outage keep work here.
5. After confirmed transfer, brief the peer tab and the tasks it took. It owns checkout, cleanup, delivery and user decisions. Do not watch, message, read the screen or reap its resources. Route later status questions to that tab.

**Stop:** Peer confirmed, transfer brief delivered, no further actions on transferred work.

## Whole epic

The peer takes over this epic itself instead of importing its tickets into a new one.

1. Answer or ask open questions, acknowledge reports and close open reviews. Have each worker save its notes and commit or describe unfinished edits. Then stop it with `orch agent close <name>`, which keeps the task, checkout and saved conversation. Reap nothing.
2. Draft the file as in step 2 above. State the epic ID, each paused task's position and next step, and this first instruction: “Turn mode on without starting an epic, then follow the takeover reference for `<epic>`.”
3. Run `orch task handoff` with this epic’s `--mode` and without `--task`. Once the peer is confirmed, run `orch mode off` and end your turn; the peer’s preview is refused as “still supervising” until then, so tell it in the file to wait and retry. Tell the User to approve the preview in the peer tab.
