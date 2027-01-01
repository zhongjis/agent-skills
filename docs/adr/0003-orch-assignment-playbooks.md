# 0003. Select one worker playbook at dispatch

[ADR 0004](0004-orchestration-responsibilities.md) supersedes the two-skill layout. This amends [ADR 0002](0002-role-contracts-and-event-playbooks.md). A single assignment may span several supervisor events. Keep the worker's method with its task while the supervisor consults different references as events arrive.

The orchestrator chooses one built-in playbook or writes a custom one. Save the text at launch so a new harness can recover the assignment without the original file. Never open a file named by tracker metadata. The playbook or review brief names the engineering methods. Do not infer skill invocations from that text.

**Amendment:** Agents cannot start user-only skills such as `axis-review` themselves. Translate one caller-selected skill into the harness’s native form in the instruction message. Keep the saved playbook, not a separate skill list.

Ship contracts, worker playbooks and shared references with the CLI. Keep both public skills user-invoked. The mode reads swarm-mind by its installed path for independent judgment. The CLI supplies facts and guardrails. The orchestrator owns decisions.
