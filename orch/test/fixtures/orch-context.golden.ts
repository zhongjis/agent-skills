// Synthetic stdout shaped like legacy compact-context.sh and worker-context.sh.
// Tests pin the state-bearing sections, not the surrounding guidance prose.
export const orchestratorContext = `Orchestrator mode ON (orchestrate-mode). Latest mode event: event=mode flags=--watch --max 2 max=2
Read /skills/orchestrate-mode/SKILL.md and run orch --skill. Epic: golden-1

| Task | Worker | Event | Result | Evidence | Since | Mode | Active PRs | Live |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| golden-key | w-golden | re-instructed | in_progress | receipt=golden-2:1:send:w-golden:verify agent=w-golden | 2026-12-01T08:01:00Z |  |  | working |

0 notes (all).
`;

export const workerContext = `---
name: orchestrate-worker
---

# Orchestrated worker


◐ golden-2 · Verify the fix   [P2 · IN_PROGRESS]
Assignee: w-golden

DESCRIPTION

  Check the replacement PR.

event=re-instructed receipt=golden-2:1:send:w-golden:verify agent=w-golden

Verify the fix.
Keep the checkout.
`;
