# Orchestration eval baseline

From the repository root, run `python3 tests/skill-evals.py --out <dir>`. Exit `0` means every expectation passed; `1` means at least one was scored as failed; `2` means invalid invocation or missing case input. Inspect per-case errors before treating a failed score as a behavioral miss.

## Accepted scores

Both accepted runs used `claude-sonnet-5-5` for executor and grader at `67c99d216b04f1f29ea1f94ce0f46728342499c2`.

| Suite | Run 1 raw | Run 2 raw | Run 1 comparable | Run 2 comparable |
| --- | ---: | ---: | ---: | ---: |
| orchestrate-mode | 103/123 | 105/123 | 100/119 | 101/119 |
| orchestrate-worker | 25/28 | 24/28 | 23/26 | 22/26 |
| swarm-mind | 31/33 | 28/33 | 29/31 | 26/31 |
| **Total** | **159/184** | **157/184** | **152/176** | **149/176** |

Comparable totals exclude criteria now covered by tool tests.

Later changes must score at least **151/184** raw on the current cases: the lower accepted total minus the 6-point spread between runs. When cases change, record a new accepted pair and floor here.
