#!/usr/bin/env bash
# Sourced by check.sh after DB isolation: ready.sh and status.sh --summary on real bd.
# shellcheck disable=SC2154 # check.sh owns tmp, scripts, checks and check().
ev() { env HC_TERMINAL_ID=sum-orch "$scripts/event.sh" "$@" >/dev/null; }
sha=$(printf 'a%.0s' {1..40})

# ready.sh: not closed, and every blocks prerequisite closed, whatever the pulled status.
ready_epic=$(bd create 'Ready fixtures' --type epic --silent)
r_a=$(bd create A --parent "$ready_epic" --silent)
r_b=$(bd create B --parent "$ready_epic" --silent)
r_c=$(bd create C --parent "$ready_epic" --silent)
r_out=$(bd create 'Outside prerequisite' --silent)
bd dep add "$r_b" "$r_a" >/dev/null
bd dep add "$r_c" "$r_out" >/dev/null
[[ $("$scripts/ready.sh" "$ready_epic") == "$r_a" ]]
bd update "$r_a" --status in_progress >/dev/null
[[ $("$scripts/ready.sh" "$ready_epic") == "$r_a" ]]
bd close "$r_a" >/dev/null
bd close "$r_out" >/dev/null
[[ $("$scripts/ready.sh" "$ready_epic") == "$r_b"$'\n'"$r_c" ]]
[[ $(ORCH_EPIC="$ready_epic" "$scripts/ready.sh") == "$r_b"$'\n'"$r_c" ]]
check 1 usage "$scripts/ready.sh" --all
check 1 usage "$scripts/ready.sh" "$ready_epic" extra
check 1 '' "$scripts/ready.sh" orch-nonexistent

# status.sh --summary on real bd: batch targets replace their parent, review beads never count.
sum_epic=$(bd create 'Summary fixtures' --type epic --silent)
s_a=$(bd create A --parent "$sum_epic" --silent)
s_review=$(bd create 'Review A round 1' --parent "$s_a" --silent)
s_batch=$(bd create Batch --parent "$sum_epic" --silent)
s_t1=$(bd create T1 --parent "$s_batch" --metadata '{"key":"batch-t1"}' --silent)
s_t2=$(bd create T2 --parent "$s_batch" --metadata '{"key":"batch-t2"}' --silent)
# An unsettled batch target still counts.
bd create T3 --parent "$s_batch" --metadata '{"key":"batch-t3"}' --silent >/dev/null
bd create Open --parent "$sum_epic" --silent >/dev/null
check 1 'no event=mode' "$scripts/status.sh" "$sum_epic" --summary
ev "$sum_epic" mode 'flags=--auto' max=none
ev "$sum_epic" note prs_agreed=2
ev "$s_a" merged "merged_sha=$sha" pr=https://example.invalid/pr/1
ev "$s_a" merged "merged_sha=$sha" pr=https://example.invalid/pr/1
ev "$s_a" settled result=succeeded
ev "$s_review" merged "merged_sha=$sha" pr=https://example.invalid/pr/9
ev "$s_review" settled result=failed
ev "$s_t1" merged "merged_sha=$sha" pr=https://example.invalid/pr/2
ev "$s_t1" settled result=succeeded
ev "$s_t2" settled result=blocked
# A worker's settled comment is not the orchestrator's result.
bd comments add "$s_t1" 'event=settled result=failed' --actor w-t1 >/dev/null
out=$("$scripts/status.sh" "$sum_epic" --summary)
[[ $out =~ ^5\ tasks,\ [0-9]+h[0-9]{2}m,\ 2\ succeeded,\ 0\ failed,\ 1\ blocked,\ 2\ unsettled,\ PRs\ merged\ 2\ of\ 2\ agreed$ ]] ||
	{ printf 'FAIL: summary %s\n' "$out" >&2; exit 1; }
ev "$sum_epic" mode 'flags=--auto --max 3' max=3
[[ $("$scripts/status.sh" "$sum_epic" --summary) == *', PRs merged 2 of 2 agreed, max 3 working' ]]
check 1 usage "$scripts/status.sh" "$sum_epic" --live --summary
checks=$((checks + 1))

# A comment history past the 128 KiB per-argument limit still renders its row and summary.
long_epic=$(bd create 'Long history' --type epic --silent)
long_task=$(bd create Long --parent "$long_epic" --metadata '{"key":"long"}' --silent)
ev "$long_epic" mode 'flags=--watch' max=none
long_body=$(head -c 4096 /dev/zero | tr '\0' x)
for _ in $(seq 40); do bd comments add "$long_task" "event=note detail=x"$'\n\n'"$long_body" --actor o-sum-orch >/dev/null; done
out=$("$scripts/status.sh" "$long_epic")
[[ $out == *'| long |  | note | open | detail=x |'* ]]
[[ $("$scripts/status.sh" "$long_epic" --summary) == '1 tasks, '* ]]
checks=$((checks + 1))

# status-summary.jq on fixed timestamps: full-precision order, the first mode event
# starts the clock, quoted values hide their key= text, and only o- events count.
sumjq() {
	printf '%s' "$1" > "$tmp/sum-epic.json"
	printf '%s' "$2" > "$tmp/sum-tasks.jsonl"
	jq -rn --slurpfile epic "$tmp/sum-epic.json" --slurpfile tasks "$tmp/sum-tasks.jsonl" -f "$scripts/status-summary.jq"
}
c() { jq -cn --arg a "$1" --arg t "$2" --arg x "$3" '{author: $a, created_at: $t, text: $x}'; }
o='o-sum'
epic_json="[$(c $o 2026-01-01T00:00:00.900Z 'event=mode flags=--watch max=2'),$(c $o 2026-01-01T00:30:00Z 'event=mode flags=--watch max=none'),$(c $o 2026-01-01T00:30:00.5Z 'event=mode flags=--watch max=3'),$(c $o 2026-01-01T00:00:01Z 'event=note note="old prs_agreed=70 before review" prs_agreed=1'),$(c w-x 2026-01-01T00:00:02Z 'event=note prs_agreed=50')]"
task_json="{\"c\":[$(c $o 2026-01-01T00:00:00.100Z 'event=merged merged_sha=x pr=https://example.invalid/pr/early'),$(c $o 2026-01-01T01:15:00Z 'event=settled note="was result=failed before retry" result=succeeded'),$(c w-x 2026-01-01T01:16:00Z 'event=settled result=failed'),$(c w-x 2026-01-01T01:16:30Z 'event=merged merged_sha=x pr=https://example.invalid/pr/worker')],\"k\":[]}"
[[ $(sumjq "$epic_json" "$task_json") == '1 tasks, 1h15m, 1 succeeded, 0 failed, 0 blocked, PRs merged 0 of 1 agreed, max 3 working' ]] ||
	{ printf 'FAIL: summary jq %s\n' "$(sumjq "$epic_json" "$task_json")" >&2; exit 1; }
checks=$((checks + 1))
