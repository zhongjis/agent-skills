# 0002: Deliver role contracts and choose playbooks by event

This amends [ADR 0001](0001-orch-thin-host-wrapper.md) without reversing the thin-wrapper decision. The former instructions mixed delivery order, work methods, role authority and CLI mechanics. Narrow each document to one owner:

1. `orch agent context` delivers the shared bootstrap and one role contract with the live assignment. The launcher does not separately invoke the contract as a skill. Keep the text in the skill tree pinned by the package, not embedded in the binary. This assumes every dispatched worker or reviewer has `orch`.
2. The orchestrator selects a playbook from its mode's event table and current task facts. Never persist a current playbook: tasks interleave, and the same wake can need different judgment under different recorded task modes. Only `orchestrate-mode` and `orchestrate-worker` have event-keyed playbooks. Standalone methods keep shared steps in `SKILL.md` and disclose branch-specific material through `references/`. Only `orch` detects hosts.
3. `orch` exposes facts and refuses invalid operations. It does not schedule steps, choose playbooks or authorize delivery from a positive verdict.
4. Record a landing target separately from the checkout base. Use the authorized target for the gate and published settlement; the PR's current base is evidence to check, not permission to land there. Scope readiness to task, PR, target and head.
