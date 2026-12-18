# Code review

**Entry:** A code change needs review.

Name `axis-review` in the caller's required skills. Pin the branch range and head; the first round covers the whole branch, later rounds the delta from the last reviewed head. Supply before/after captures and the target for visual work. Findings use file:line locations. Reviewers write no tracked files and post nothing remotely. Keep the same eligible reviewer per scope.

**Stop:** Whole-branch review plus at most one incremental round, unless the user sets another cap. Later findings can block only on unfinished earlier blockers or new regressions in the delta.
