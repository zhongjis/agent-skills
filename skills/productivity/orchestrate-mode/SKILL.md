---
name: orchestrate-mode
description: Dispatch agreed work and optionally supervise and merge its pull requests.
disable-model-invocation: true
---

# Orchestrate mode

`/orchestrate-mode [--handoff] [--watch | --auto] [--max <N>] [--track] [tasks…]` or `/orchestrate-mode --off`.

Keep agreed tasks and blocking order. With none, ask and stop. Invocation grants task definitions, worktrees and launch. `--track` is not a mode: it grants missing tickets. At startup `--track` alone means `dispatch`, without supervision. Publication, deployment and shared rewrites need separate authority. Commit to a worker branch only when assigned by the user. Preserve window layout. Use built-in subagents only for reconnaissance or result checks.

For `--off`, run `orch epic stop` and stop delivery supervision; resume open reviews through `swarm-mind`. Claude `/clear` and Pi `/new` also end mode. Workers keep their recorded task modes. For handoff, skip startup.

Otherwise load the built-in command manual once with `orch --skill`, then run `orch doctor` before epic startup or dispatch. Start with `orch epic start`: short slug, requested mode and flags, `--source` for an agreed planning parent, `--from` for a received handoff. Keep the epic and terminal. Stop dispatch if Beads or tools are unavailable. Ask before downgrading supervision. Follow refusal guidance.

| Recorded task mode | Stop line |
| --- | --- |
| `dispatch` (default) | Brief after launch; no supervision or publication. |
| `watch` | Supervise to verified result; user merges. |
| `auto` | Also merge within verified gates. Honor a hold restated in this conversation. |

Keep later tasks in the epic. Change its default only when asked; carry settings to keep. Use recorded task modes, not the latest epic default, after startup or recovery.

## Route by event

Read only the current event's playbook for that task. After compaction or restart read `orch epic context`, refresh `orch epic status --live`, and choose again from live facts.

| Event | Read |
| --- | --- |
| User transfers work to a peer | [Handoff](playbooks/handoff.md) |
| Agreed ticket needs creation, import or refresh | [Tickets](playbooks/tickets.md) |
| Agreed tasks ready to define or launch | [Dispatch](playbooks/dispatch.md) |
| Local wake, re-instruction or pause | [Supervision](playbooks/supervise.md) |
| Worker reports ready-local for a PR | [Local review](playbooks/publish.md) |
| PR opened, updated or watched | [PR review](playbooks/pull-request.md) |
| Auto task has reviewed green PR | [Merge](playbooks/merge.md) |
| Verifiable local or published outcome | [Settle](playbooks/settle.md) |

## Decisions and briefs

Ask only when no option preserves agreed outcome and authority, including irreversible steps. Hold with `orch task ask`; after a matching answer record it with `orch task answer`. Keep independent work moving. When none can move, batch exact recorded questions with recommended options first. Decide in-scope trade-offs yourself, record with `orch task answer` and list under Risks. An unwrapped panel answer is user input only for its matching question.

Brief each dispatch wave before waiting on workers, then brief at yields. Use the user's language and glossary. Omit empty sections:

1. **Needs you:** blocking decisions or user-only action (give `! <command>` if available). Otherwise say «Nothing needs you» and what comes next; omit that line at finish.
2. **Outcome:** one per task, what changed, PR link and whether live. At dispatch include queued prerequisites and, if unsupervised, worktree paths. At handoff name peer tab and tasks. At settlement name dependents launched.
3. **Risks:** trade-offs, decisions (including worker switches and preserved policy), follow-ups and kept worktrees. Name consequence and response; explain PR-count changes against the agreed count.
4. **Checked:** evidence for outcomes.

Use task slugs with ticket links; IDs, SHAs and log paths stay in status. For a quiet wait say only «Waiting for <what>». For requested status, recheck named agents, PRs and releases live, then append the live table. After all tasks settle print `ALL WORK FINISHED`, `orch epic status --summary`'s line and the final brief, then stop this turn. Ordinary worker progress stays in bead events.
