---
name: swarm-mind
description: Get and judge an independent second opinion on a code change, plan, or open question.
---

# Swarm mind

For code or a plan, read [Review loop](playbooks/review.md) and [Code](playbooks/code.md) or [Plan](playbooks/plan.md). For an open question, read [Consult](playbooks/consult.md). Use your harness instead if `orch` is absent or the first start refuses the host. A tool check is not a host check. A calling workflow sets the reviewer count and disposes of findings.

## Pick independent minds

- Honor user-selected models or harnesses; ask before substituting a refused choice. Prefer a different family from the author for review. For a council avoid the investigator's family; if nobody investigated, mix yours and another.
- Look up actual models with `orch agent models`; follow its hint for a non-listable harness. Use `orch agent status self` for your family. For an independently known author or investigator, pass `--author` by agent or known family; do not guess. A task review uses its recorded author.
- Prefer Claude, Codex, Pi, then Agy, with Agy first for visual review. Skip families already picked and harnesses with a known outage or quota. In harness fallback classify IDs containing `gpt` as GPT, IDs containing `gemini` or providers starting with `google` as Gemini, otherwise Claude.
- Deliberately confirm same-family picks with `--confirm-same-model-family` when no other family qualifies or the user chose that model. Keep eligible reviewers across rounds. If none qualify, ask; if fewer qualify than requested, use them and report the shortfall.

## Frame, judge, report

Pin the target. Send each reviewer the same self-contained authority: agreed spec, user decisions, current behavior and exclusions. Ask for every evidence-backed issue and a verdict; no findings is valid. Require locations and command output for runtime claims. Keep reviews independent: share neither your conclusions nor peers' answers during a round. Freeze the target until collection ends; report dropouts and treat late answers as feedback only.

Check each cited location and rerun each cited command before accepting findings. Pool common causes and note which reviewers found them or had findings dropped. Agreement is not proof. Block on correctness, real runtime/data-loss/security risk, conflict with authority, broken existing flows, earlier unresolved blockers, or unauthorized weakening of authority, ownership or isolation. Other findings are notes. Work no requirement needs is scope creep; necessary work outside scope requires approval, not an automatic blocker. If findings disagree on intended behavior, clarify the authority, never average them.

The caller decides. Report reviewers and models, rounds, blockers, drops with reasons and open questions. Stop rounds that close no blocker and discover none.
