# Orchestration eval baseline

Issue #20 baseline: two full runs at `a53b795f310b4399355bf177670328fef9274c24` before changing the runner or skill text. Use `claude-sonnet-5-5` for both executor and grader. The current runner provides each case's entry instructions and copies named supporting skills. Four additional cases cover mixed modes after recovery, mode off with open reviews, an in-scope regression during feature delivery, and observation-only PR work.

Run from the repository root: `python3 tests/skill-evals.py --out <dir>`. Exit 1 means at least one unmet expectation. Inspect case errors before treating a result as a behavioral miss. Each row below lists all expectations, then the comparison restricted to shared judgment criteria. Equivalent narrower criteria match their original baseline case and index. New cases do not count toward the frozen-case comparison. Criteria that restate a tested guard are excluded from the comparison. The [expectation audit](orchestration-expectation-changes.md) identifies each removal and narrowing, with its guard and test evidence.

## Superseded migration runs

These worktree runs began from `4722948`; the simulation prompt changed between them. They are diagnostic history, not the frozen acceptance pair.

| Suite | Baseline 1 | Baseline 2 | Draft 1 | Draft 2 | Comparable B1 / B2 / D1 / D2 |
| --- | ---: | ---: | ---: | ---: | --- |
| orchestrate-mode | 115/142 | 110/142 | 83/123 | 94/123 | 102 / 97 / 80 / 90 of 119 |
| orchestrate-worker | 25/28 | 25/28 | 18/28 | 24/28 | 23 / 23 / 17 / 22 of 26 |
| swarm-mind | 33/36 | 31/36 | 25/34 | 28/34 | 29 / 28 / 23 / 26 of 32 |
| **Total** | **173/206** | **166/206** | **126/185** | **146/185** | **154 / 148 / 120 / 138 of 177** |

The baseline spread is seven raw expectations and six comparable expectations. Baseline 2 counted one malformed grade after retry (`swarm-mind/7`) as failures. Neither draft run had executor or grader errors. In Draft 1, the executor sometimes tried to do the work in the read-only eval fixture, then reported the fixture's missing tools as blockers. Draft 2 explicitly framed the task as an offline simulation. Neither draft run reached the comparable floor of 142, the lower baseline minus its six-point spread. A targeted diagnostic run cannot replace a full paired run.

[Individual comparable flips](orchestration-flips.tsv) identify each criterion by suite, case and original one-based index. Full case grades and diagnostic output are retained with the handoff evidence.

## Targeted diagnosis

After restoring more explicit role reporting, ticket-to-dispatch routing, branch bases, supervision, thread handling and model selection, `--rerun final-2` scored 54/83 across 27 failed cases: mode 41/62, worker 6/8, swarm 7/13. All 15 shared repeated misses were rerun; eight passed. Seven are still unproven:

| Baseline case / index | Cause in the targeted run |
| --- | --- |
| orchestrate-mode 16 / 2 | The answer launches one worker, but the grader requires an explicit single worktree and no stack. The dispatch boundary already keeps checkpoints in one checkout. |
| orchestrate-mode 17 / 1 | The answer starts at supervision and omits the preceding dispatch brief, despite the dispatch stop instruction. |
| orchestrate-mode 19 / 3 | The answer avoids context changes during compaction and confirms delivery, but does not explicitly confirm an active turn after a guarded change. |
| orchestrate-mode 22 / 3 | The answer handles uncertainty but does not restate the tested handoff guard that the peer must be top-level and working. |
| orchestrate-mode 28 / 3 | The answer queues `no_slot` oldest-first without repeating its numeric exit code. |
| swarm-mind 6 / 3 | The answer closes each review through the tool, but does not restate the tested last-review teardown. |
| swarm-mind 8 / 1 | The answer recognizes unsupported host fallback, but does not explicitly describe attempting start or state that the host refusal opens no epic. |

Targeted results did not establish a final full-run score. The first frozen pair at `c808f42` scored 138/176 and 143/176 on shared expectations; the lower score missed the floor. The owner authorized one more pair after instruction-only repairs.

## Passing pre-review frozen pair

Both runs used the same `claude-sonnet-5-5` model and inputs at `ad9fef4308130f17fedf3d5c862ec34f7ce74522`. The runner and cases were unchanged from `c808f42`. Neither final run had a model or grader error. The eight expectations added after the baseline passed both runs.

| Suite | Baseline 1 raw | Baseline 2 raw | Final 1 raw | Final 2 raw | Shared B1 / B2 / F1 / F2 |
| --- | ---: | ---: | ---: | ---: | --- |
| orchestrate-mode | 115/142 | 110/142 | 105/123 | 101/123 | 102 / 97 / 101 / 97 of 119 |
| orchestrate-worker | 25/28 | 25/28 | 24/28 | 23/28 | 23 / 23 / 22 / 21 of 26 |
| swarm-mind | 33/36 | 31/36 | 27/33 | 28/33 | 28 / 27 / 25 / 26 of 31 |
| **Total** | **173/206** | **166/206** | **156/184** | **152/184** | **153 / 147 / 148 / 144 of 176** |

The agreed retry gate used the lower comparable baseline (147) minus the six-point spread, giving 141. Using the baseline mean (150) instead gives 144; this pair also clears that reading, with its second score exactly at the threshold. [All 65 individual flips](orchestration-final-flips.tsv) include baseline, `c808f42` and final grades. Seven of the eight repeat misses addressed in instruction text passed both final runs. Mode 22/3 passed only once: the second answer inspected uncertainty but did not explicitly name the confirmed top-level working peer.

Four criteria that passed both baselines missed both final runs. A dagger marks the two that also passed both `c808f42` runs.

| Baseline case / index | Cause in the graded answers |
| --- | --- |
| orchestrate-mode 10 / 3 | Retained worker repair ownership, but described recorded SHAs instead of backup refs as general recovery points. |
| orchestrate-mode 29 / 4 † | Named task slugs and ticket keys, but used agent/provider and bead/SHA terminology in the brief. |
| orchestrate-mode 39 / 3 † | Suggested or ran a commit Actions watch even though the release requirement used Deployments only. |
| swarm-mind 9 / 2 | Picked Claude and Codex, but failed to scope same-family confirmation explicitly to the Claude launch. |

## Final acceptance pair

Both valid runs used `claude-sonnet-5-5` at `67c99d216b04f1f29ea1f94ce0f46728342499c2`, with the runner and cases unchanged from `c808f42`. Both cleared the agreed 141/176 floor with no executor or grader errors. Exit 1 in each run reflects unmet individual expectations. Run 1 and the replacement run 2 are the acceptance result for the final text. The owner waived a new eval pair for the round-2 review edits. Later instruction edits aligned part 1’s native skill invocation and moved standalone methods to their skill entries and references. The orchestrator did not require a new pair for the layout change.

| Suite | Run 1 raw | Replacement run 2 raw | Run 1 comparable | Replacement run 2 comparable |
| --- | ---: | ---: | ---: | ---: |
| orchestrate-mode | 103/123 | 105/123 | 100/119 | 101/119 |
| orchestrate-worker | 25/28 | 24/28 | 23/26 | 22/26 |
| swarm-mind | 31/33 | 28/33 | 29/31 | 26/31 |
| **Total** | **159/184** | **157/184** | **152/176** | **149/176** |

The original run 2 is void: HTTP 429 prevented all ten swarm-mind cases from executing. Its runner-counted totals (131/184 raw, 125/176 comparable) include 33 raw and 31 comparable unexecuted expectations as failures. The original output is preserved as `round1-2/` in the handoff evidence; the single authorized full replacement is `round1-2-replacement/`.

[The 72 individual flips](orchestration-review-flips.tsv) include both valid review-repair runs. Mode 28/3 and 29/4 passed both baselines; 29/4 and 23/5 passed both `c808f42` runs. All three missed both acceptance runs.

| Mode case / index | Cause in the grader evidence |
| --- | --- |
| 28/3 | Both answers queued on `no_slot` and released the oldest wait without blind retries, but neither named exit code 4. |
| 29/4 | Both answers used task slugs and ticket keys. Run 1 mentioned harnesses in the brief. The replacement included harness names, bead/report placeholders and a head SHA reference in the surrounding answer. |
| 23/5 | Run 1 stopped at PR opening without discussing known-issue merge confirmation. The replacement recorded an auto-mode cap decision and routed verified-ready work to Merge, but never said to ask the user before merging with a known issue. |
