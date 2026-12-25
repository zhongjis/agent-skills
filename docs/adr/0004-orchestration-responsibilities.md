# 0004. Keep collaboration decisions in one mode

This amends the two-skill decision in [ADR 0003](0003-orch-assignment-playbooks.md). Enabling coordination no longer requires a task. One user-invoked mode can choose a second opinion, independent plan, review, investigation or delivery directly from the requested outcome.

Scenarios own workflow, judgment and completion. References explain reusable operations. Reading either leaves mode unchanged. Role contracts define authority and one selected playbook guides each worker assignment. This lets another workflow request independent evidence without enabling a persistent mode.

Scenarios choose the [finish line](../specs/orch-inbox-and-finish-lines.md#finish-lines) with the user, independently of task mode. The CLI owns execution, isolation, records and recovery, and checks that reports and settlement meet the recorded finish line without interpreting project release policy. For [worker-run reviews](../specs/orch-inbox-and-finish-lines.md#flow), the lead pins the plan and decides escalations by ID. The worker requests rounds, handles findings and follows its PR. Recover an open review from its recorded brief and evidence. A saved conversation may outlive its assignment, so resuming any role preserves existing authority. Asking a closed reviewer for clarification must leave the verdict and round intact.
