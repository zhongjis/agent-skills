# Incremental re-review

For any review after the first one on the same change, local or PR. The first review covered the whole change; this one covers what changed since.

## Scope

- **New commits:** take the files and diff from `scripts/review-diff.sh <worktree> --last-reviewed <sha>`.
- **Rewritten branch** (the script exits 3 because `<sha>` is not an ancestor): compare the two versions with `git range-diff <old-base>..<sha> <new-base>..<head>`. Each base is that version's merge-base with the target branch. Review the patches marked `!`, `>` or `<`; a patch marked `=` is already reviewed. If `<sha>` is no longer available, say so and run a full review.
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
