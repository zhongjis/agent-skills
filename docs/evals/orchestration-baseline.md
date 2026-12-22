# Orchestration eval baseline

From the repository root, run `python3 tests/skill-evals.py --out <dir>`. Exit `0` means every expectation passed; `1` means at least one was scored as failed; `2` means invalid invocation or missing case input. Inspect per-case errors before treating a failed score as a behavioral miss.

## Historical scores

Both accepted runs used `claude-sonnet-5-5` for executor and grader on `410e9d8` with the eval cleanup applied; the orchestrate-worker rows come from a later pair of suite runs after its last case change.

| Suite | Run 1 raw | Run 2 raw |
| --- | ---: | ---: |
| orchestrate-mode | 112/120 | 112/120 |
| orchestrate-worker | 40/40 | 39/40 |
| swarm-mind | 30/34 | 31/34 |
| **Total** | **182/194** | **182/194** |

The historical floor was **180/194**. The current suites include new delegation cases and run worker contracts as `--suite orch`. Establish a new accepted pair before comparing aggregate scores across versions.
