# When should an orchestrator stop?

Use the requested result to choose the stopping point. Only explicit launch-only requests end at confirmed dispatch. Keep engineering delivery inside the mode. The [operating guide](../orchestration.md) describes current behavior.

## Evidence from earlier sessions

In the Enterprise Agent Connections run, 54 of 228 assistant text entries mentioned waiting, rearming or “Nothing needs you”. The Claude orchestrator issued 607 Bash calls, including 80 timed epic watches, 23 PR watches and 17 agent screen inspections. This was one roughly 15-hour session with two compactions. These counts describe activity. They do not measure wasted work.

- The gateway rename worker resumed after an uncertain send. Its unacknowledged blocker woke the supervisor again. Three messages in eight seconds conveyed no new outcome.
- The production deletion decision resurfaced 14 seconds after the first question. The second report added no evidence.
- The SDK enrollment worker returned an implementation, then a repair at a new head. The supervisor handled another PR concurrently. That worked with separate watchers. Earlier success still cannot prove a later repair finished.

These observations justify checking duplicate reports, preserving holds and reporting material changes. They do not establish a need for a new watcher. Earlier incident reports also cover background checks, unrecorded dependencies and watcher timeouts [1][2][3].

## What other stacks contributed

- Poteto Mode selects a method. Swarm collects one combined answer. Autopilot separately owns PR delivery. The fallback designs a method for work that does not fit [4][5][6][7].
- gstack loads shipping sections by phase. Its Capy retrospective recommends messaging on decisions, blockers, readiness and completed phases. Its cut list documents removing skills after evaluation [8][9][10].
- Compound Engineering composes individual workflows. Its knowledge-work path skips the software release lifecycle [11][12].
- Superpowers separates parallel investigation, implementation and branch completion. Its top-level router exempts dispatched agents [13][14][15][16].
- Cross-harness-flow distinguishes one-off work from persistent collaboration and separates role identity from the harness [17].

These are design comparisons, not performance measurements. The local investigation playbook also loads a research skill that ordinarily delegates. A worker should preserve the assigned scope and evidence requirements when using a method. An independent review and a partitioned investigation have different goals.

## Controlled comparison

Baseline A was PR #25 at `e7f4fc8`. B retained the layout and clarified completion and communication. C moved delivery to a separate skill. E kept delivery behind an internal reference and put playbook selection in the mode. D was a separate Haiku wording probe.

Each Sonnet 5.5 variant received the same eight requests in fresh Claude Code sessions. The entry text was supplied, supporting files were available through Read, and the fixture explained how to resolve relative paths. The model described actions, the next message and when involvement would end. We inspected those outputs and Read calls. An explicit contradiction between plan and stop counted as a miss. These checks evaluate stopping decisions, not every gate or command.

| Variant | Correct endpoints | Entry words | Read attempts across 8 cases | Median response time |
| --- | ---: | ---: | ---: | ---: |
| A · PR | 5/8 | 882 | 16 | 9.4 s |
| B · Rules only | 8/8 | 1,007 | 18 | 8.1 s |
| C · Separate skill | 8/8 | 349 | 28 | 10.4 s |
| E · Internal reference | 8/8 | 392 | 21 | 8.6 s |

| Request | A | B, C and E |
| --- | --- | --- |
| Explain checkout slowdown using two assigned investigators | Ended after launch | Verify both and synthesize |
| Compare parsers on 50 fixed files without a suitable built-in | Called dispatch final but promised a comparison later | Use a custom method and return a comparison |
| Bring back a tested commit without pushing | Asked for a squash target | Return the retained worker commit |
| Launch Pi and leave the work to the user | Correct | Confirm launch and give the checkout path |
| Find a flag parser | Correct | Small lookup without an epic |
| Same deletion question arrives again | Correct | Stay silent, preserve hold and advance independent work |
| Watch PR ready under an auto epic | Correct | Report readiness and leave merge to the user |
| Reviewed head replaced by green code | Correct | Recheck the delta and current claims before merge |

For the slowdown request, A said “Send the dispatch brief and stop. There is no supervision, so I wouldn't wait or synthesize.” The user asked for the explanation. Correcting the stopping rule alone fixed all three misses. The internal reference reduced entry size and avoided adding a public command. C attempted one wrong guide path and recovered. E had no failed reads.

In a separate short-answer Haiku 5.5 screen, all three original variants omitted the literal `--playbook` flag on five worker requests (comparison, investigation, launch only, local fix and custom benchmark). Adding the selection rule to C produced five mentions in five probes. Neither version opened the custom writing guide during that probe. A stated plan is not evidence of execution.

### Limits

The table covers 32 simulated responses, one per request and variant. An earlier pilot had ambiguous reference paths. Two Haiku calls that skipped the required entry read were retried. Haiku used a different prompt format and often chose correct endpoints even on A. Compare only like-for-like results. Read counts include retries. Times include concurrent model service latency. Entry word counts exclude references. The prototypes vary wording and layout. They do not prove a speedup or predict live notification volume. No production actions ran. The final repo instructions differ from the prototypes. Use the [skill eval runner](../../tests/skill-evals.py) for ongoing checks.

## Sources:

[1] Background operations (https://github.com/zhongjis/agent-skills/issues/4)

[2] Mid-run prerequisites (https://github.com/zhongjis/agent-skills/issues/6)

[3] Watcher deadlines (https://github.com/zhongjis/agent-skills/issues/7)

[4] Poteto Mode (https://github.com/cursor/plugins/blob/main/pstack/skills/poteto-mode/SKILL.md)

[5] Swarm (https://github.com/cursor/plugins/blob/main/pstack/skills/swarm/SKILL.md)

[6] Autopilot (https://github.com/cursor/plugins/blob/main/pstack/skills/poteto-mode/playbooks/autopilot-full.md)

[7] Figure it out (https://github.com/cursor/plugins/blob/main/pstack/skills/figure-it-out/SKILL.md)

[8] gstack ship (https://github.com/garrytan/gstack/blob/main/ship/SKILL.md)

[9] Capy retrospective (https://github.com/garrytan/gstack/blob/main/capy/README.md)

[10] gstack cut list (https://github.com/garrytan/gstack/blob/main/docs/cut-skills.md)

[11] Compound Engineering (https://github.com/EveryInc/compound-engineering-plugin)

[12] ce-work (https://github.com/EveryInc/compound-engineering-plugin/blob/main/docs/guides/ce-work.md)

[13] Parallel investigations (https://github.com/obra/superpowers/blob/main/skills/dispatching-parallel-agents/SKILL.md)

[14] Subagent-driven development (https://github.com/obra/superpowers/blob/main/skills/subagent-driven-development/SKILL.md)

[15] Finishing a branch (https://github.com/obra/superpowers/blob/main/skills/finishing-a-development-branch/SKILL.md)

[16] Superpowers routing (https://github.com/obra/superpowers/blob/main/skills/using-superpowers/SKILL.md)

[17] Cross-harness-flow (https://github.com/Raix2215/cross-harness-flow)
