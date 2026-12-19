# Orchestration eval baseline

From the repository root, run `python3 tests/skill-evals.py --out <dir>`. Exit `0` means every expectation passed; `1` means at least one was scored as failed; `2` means invalid invocation or missing case input. Inspect per-case errors before treating a failed score as a behavioral miss.

## Accepted scores

Both accepted runs used `claude-sonnet-5-5` for executor and grader on `1cbbce6` with the worker task-type playbooks applied.

| Suite | Run 1 raw | Run 2 raw |
| --- | ---: | ---: |
| orchestrate-mode | 108/123 | 102/123 |
| orchestrate-worker | 38/40 | 37/40 |
| swarm-mind | 28/33 | 29/33 |
| **Total** | **174/196** | **168/196** |

Later changes must score at least **160/196** raw on the current cases: the lower accepted total minus the 8-point spread between runs (sum of per-suite differences). When cases change, record a new accepted pair and floor here.
