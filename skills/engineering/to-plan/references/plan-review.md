# Plan review

Review a draft spec and its tickets before anyone implements them. Edit nothing. Judge the plan against the user's decisions and the code, not against the plan you would have written.

Answer two questions.

## 1. Is anything missing or added?

- Every requirement and user decision is covered by a ticket. Name the ones that are not.
- Every ticket traces back to a requirement. Name work nobody asked for: new services, stores, permissions or public APIs, removals, and rewrites. Necessary work the user has not approved is a finding for the user to decide.
- The spec and tickets themselves state the decisions, exclusions and constraints. An implementer who never saw the discussion or your brief needs nothing more.
- The spec, the tickets and the user's decisions do not contradict each other.
- Claims about the current system match the code.
- Acceptance criteria can be checked by an agent, and cover the main failure as well as the success case.
- Each blocking link is real: the later ticket cannot start without the earlier one.

## 2. Are the tickets the right size?

Check the **largest** ticket and the **last** ticket, because leftover work collects there. Count in the code: list the callers, routes, modules and tests each one must change, including the ones it removes. Do not rely on the ticket's own estimate.

- **Too big**: it needs several PRs, holds two results that could be checked separately, or its affected places cannot be listed. Propose the split.
- **One layer only**: it delivers just a schema, API or UI with no result a user or caller can check. Merge it into a ticket that delivers the whole path. An expand, migrate or contract step of a wide refactor is allowed.
- **Too small**: it only makes sense together with a neighbor, or changes only a few lines. Propose the merge; unrelated small fixes share one maintenance ticket, which may hold separate results. Urgent fixes and risky live operations may stand alone.

Then scan the remaining tickets for the same signs.

## Result

Return `approved`, `changes_requested`, or `inconclusive` with the missing evidence. For each finding give the ticket or spec section, the evidence (a `file:line`, count or command output), and what must change. Every failed check above blocks approval. A different approach that would also work is a note, not a finding. No findings is a valid result.

In a later round, check only the changes and the findings still open.
