# Code review rounds

The CLI enforces this rule for worker-requested reviews; the lead applies it to lead-run reviews using the same incremental range.

Review the whole branch first. Count all scopes at one commit as one round. Allow two follow-ups per task unless the User sets another limit. Opening a PR, changing the plan or replacing a reviewer never resets coverage or the count. Online bots do not count.

Request another round only if the last round reported a blocker, unseen changes exist and a round remains. Give every reviewer, including replacements, only unseen changes and original unresolved blockers. Use `axis-review` for severity and its `references/incremental-review.md` for the range. Keep blockers open when the range is empty. Tell the worker why no review started.

After a clean review, check later edits yourself. If the User adds work, tell them the new part lacks independent review and they can request one. At the limit the worker fixes remaining valid findings and proves each fix with a focused test. Check that evidence yourself and continue as the task permits.
