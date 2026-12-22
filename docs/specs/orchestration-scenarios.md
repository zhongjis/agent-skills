# One orchestration mode and recoverable conversations

## Problem Statement

Asking for independent advice requires knowing which skill owns the question. Review recovery points at that skill even when coordination is off. Asking a closed reviewer for clarification costs another round.

## Solution

Enable one persistent mode, then name the outcome in ordinary language. Keep each workflow together. Preserve the ability to ask a former collaborator a question without authorizing more work.

## User Stories

1. As a lead, I want to enable coordination before assigning work so that I can defer setup.
2. As a lead, I want small checks to stay local so that quick questions stay cheap.
3. As a lead, I want another opinion without tracking a task so that I can resolve uncertainty.
4. As a planner, I want independent proposals before sharing drafts so that alternatives stay independent.
5. As an author, I want critique of a fixed plan or code snapshot so that findings match the version I supplied.
6. As an investigator, I want comparable evidence from separate workers so that I can reproduce conclusions.
7. As a maintainer, I want implementation to stop at the agreed destination so that a local fix stays local.
8. As an orchestrator, I want to choose a built-in or custom playbook so that each worker has an appropriate method.
9. As a retro author, I want independent regression evidence without enabling orchestration so that I can assess local skill edits.
10. As a returning caller, I want to recover review instructions and findings after compaction so that I can finish without switching modes.
11. As a caller, I want to question a closed worker, reviewer or council so that I can understand earlier decisions.
12. As a reviewer, I want a clarification to leave the reviewed head and round intact so that a later repair gets a distinct review.
13. As an owner, I want missing or ambiguous sessions to fail clearly so that a fresh answer never masquerades as a continuation.

## Implementation Decisions

- Route to ask, plan, review, investigate or deliver. Scenarios own judgment and stopping conditions. References supply operations. Reading either leaves mode unchanged.
- Keep role contracts, saved worker playbooks, delivery gates and recorded task authority. Retire the separate opinion skill and its installation dependencies.
- Preserve retro's cross-family evaluation against scoped snapshots. Recover standalone reviews from recorded state even with mode off.
- Use agent send for saved conversations and agent round for new review work. Reuse the latest unambiguous owner-closed review. Restore only the original empty directory for conversation. Preserve closed records, refuse stale ownership and never remove user files.

## Testing Decisions

Exercise the public CLI through existing integration fixtures. Check follow-ups, close, repeated recovery, a later round, missing sessions, altered directories and mode-off context. Evaluate natural requests using the existing skill cases, including independent planning and explicit publication boundaries. Check packaging, installed instructions and budgets through Nix.

## Out of Scope

New orchestration commands, a scenario parser, automatic task reopening, new publication authority and guarantees that external harnesses retain sessions forever.

## Further Notes

A user may ask why a reviewer blocked a change without asking for a new verdict. Only a new review advances the round.
