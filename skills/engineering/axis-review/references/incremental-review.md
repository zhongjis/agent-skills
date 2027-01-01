# Incremental re-review

For any review after the first one on the same change, local or PR. The first review covered the whole change; this one covers what changed since.

## Scope

Run `scripts/review-diff.sh <worktree> --base <target> --last-reviewed <sha> --reviewed-base <old-merge-base>`. Use the parent branch in a stack. The script replays the reviewed work on today's merge base. Review the patch and every path in `conflicts`, even with an empty patch. If either recorded commit is missing, report the reason and review in full. Save `head` and `merge_base` for next time. A revised partial landing can show one extra file.

- **Open priors:** check each earlier `[BLOCKER]` or `[MAJOR]` against the new head.

A scope pinned by the caller wins over this section, and over any brief that asks to reread the cumulative diff. Read full files and callers to judge the delta. They are context, not new review scope. Give every isolated pass this scope, and judge ticket and spec coverage only where the delta affects it.

## What can block

Only two things produce `REQUEST_CHANGES`:

1. an earlier `[BLOCKER]` or `[MAJOR]` that is still open;
2. a `[BLOCKER]` or `[MAJOR]` that the delta introduced, including through its effect on unchanged code.

Report anything else as `[SUGGESTION]` or `[NIT]`, even if the first review missed it. Before keeping a blocking severity, name the changed line that caused the problem.

## Output

Use the findings table, verdict and severity format from `SKILL.md` § Output, with these changes:

- Open with "Incremental review since `<sha>` — prior findings not repeated."
- List new findings only. With none, write "No new findings since `<sha>`."
- Leave out axes that found nothing, and the Strengths section. Every axis still runs.
- List each open prior by its ID on one line. Credit resolved priors on one line at most.
