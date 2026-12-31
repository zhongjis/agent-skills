# Take over an epic

Resume the original conversation for ordinary recovery. Use takeover only when the User wants a different conversation to own unfinished work. The same epic moves with its tasks, checkouts, branches and history. Paused worker tasks move too.

1. Refuse while any agent is attached, even an idle one and even with approval. The old conversation does this through [Handoff](handoff.md#whole-epic). Only the old conversation can close its agents. If it has ended, ask the User to resume it, run the closes the refusal lists, then `orch mode off`. Ask before stopping any leftover process it reports. Never clear a hold or settle a task to make a transfer eligible.
2. Turn mode on in the destination without starting an epic. Run `orch epic takeover <epic> --json`. Show the User the source, destination, remaining work, paused workers with their checkout paths, task authority and destination settings. Explain that the source loses control but retains history.
3. Wait for explicit approval of that preview. Only then run `orch epic takeover <epic> --approve <digest>` using that preview’s approval value. Never change owner metadata directly.
4. A changed preview requires renewed approval. If the write is uncertain, inspect history and ownership before doing anything else. Verify with `orch epic status --live` and preserve recorded task modes.
5. Read each paused task and its checkout before continuing. Resume its worker with `orch agent send <name> --file <instructions>`, or start a fresh one in the same checkout with `orch agent start worker --task <task>`.
6. If a handoff bead started this conversation, close it now with `bd close <bead> --actor <its assignee>`. The transferred epic does not close it.
