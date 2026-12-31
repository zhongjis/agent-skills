# Review a plan

Use when the User asks for an outside opinion on a plan, spec or tickets, when `to-plan` needs its fresh agent while this mode is on, or when a task needs a [big change](../references/supervise.md#decisions). [Operate reviewers](../references/reviewer.md) covers the brief, collection, judgment and verdict.

1. Commit the drafts as a local snapshot and pin it. For tickets already in a tracker, export them first.
2. Choose one reviewer from a different model family than the planner. Honor another count or model the User asks for.
3. Put the full text of `references/plan-review.md` from the `to-plan` skill in the brief, read from your harness's skills folder. It holds the questions, evidence and verdicts. Add the User's decisions, exclusions and constraints.
4. Block only on findings that checklist defines. An alternative approach or taste is a note. A wider mechanism or ticket requires User approval by name.

## Rounds

Commit each revision and send it to the same reviewer with `orch agent round`. Run at most three rounds in total. Without approval after the third, show the User what is still open and ask whether to continue.

Hand off only the reviewed version. An edit made after approval, even a title, takes a remaining round. With none left, say the edit is unreviewed and ask.
