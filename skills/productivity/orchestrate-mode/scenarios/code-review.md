# Review code

Use for a verdict on a branch, commit range or PR. [Operate reviewers](../references/reviewer.md) covers the brief, collection, judgment and verdict.

Instruct the reviewer to use `axis-review` in the brief. Pin the branch range and head; for a later round pin the last reviewed head. For UI changes launch eligible main and visual reviewers together. Supply captures, target and reproducible UI setup. Require `file:line` evidence in the brief. Reviewers must not edit project files or post comments. Keep the same eligible reviewer per scope.

## Rounds

Before push, run one whole-branch review and at most two incremental rounds, unless the User sets another cap. Valid findings from every round get fixed; whoever asked for the review decides how. The cap only decides whether another review follows. `axis-review` defines what an incremental round covers and what can block. After push follow [Pull request](../references/pull-request.md).

## Blockers

Block on correctness, real runtime/data-loss/security risk, conflict with authority, broken existing flows, earlier unresolved blockers, or unauthorized weakening of authority, ownership or isolation. Other findings are notes.
