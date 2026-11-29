#!/usr/bin/env bash
# Usage: status.sh [<epic>] [--live | --summary]
# Read one row per child task bead. Default to ORCH_EPIC or this terminal's epic.
# --live adds hc state from the latest worker dispatch, not a reviewer dispatch.
# --summary prints the final-brief line instead (status-summary.jq): units, time from
# the epic's first event=mode comment to the latest event, results from each unit's
# latest settled event, distinct merged PRs since that first mode event against
# prs_agreed, and max <N> working when the latest mode set --max. A unit is a child
# task bead, or each of its batch targets (children with key metadata) when it has any.
# Only orchestrator (o-) events count, including for the latest-event time.
# Exit nonzero on bd errors or hc errors other than missing terminals (gone).
set -euo pipefail

epic=
live=
summary=
usage() { printf 'usage: status.sh [<epic>] [--live | --summary]\n' >&2; exit 1; }
for arg in "$@"; do
	case "$arg" in
		--live) live=--live ;;
		--summary) summary=1 ;;
		-*) usage ;;
		*) [ -z "$epic" ] || usage; epic="$arg" ;;
	esac
done
[ -z "$live" ] || [ -z "$summary" ] || usage
epic="${epic:-${ORCH_EPIC:-}}"
if [ -z "$epic" ]; then
	[ -n "${HC_TERMINAL_ID:-}" ] || { printf 'no session epic: set ORCH_EPIC or HC_TERMINAL_ID\n' >&2; exit 1; }
	epics=$(bd list --type epic --metadata-field "session=$HC_TERMINAL_ID" --status open,in_progress,blocked,deferred --limit 0 --json)
	epic=$(jq -r '.[0].id // empty' <<<"$epics")
fi
[ -n "$epic" ] || { printf 'no session epic\n' >&2; exit 1; }
bd show "$epic" --json >/dev/null
children=$(bd list --parent "$epic" --all --limit 0 --json)
comments=$(bd comments "$epic" --json)
if [ -n "$summary" ]; then
	# Files, not arguments: long comment histories exceed the argument limit.
	work=$(mktemp -d)
	trap 'rm -rf -- "$work"' EXIT
	printf '%s' "$comments" > "$work/epic.json"
	: > "$work/tasks.jsonl"
	ids=$(jq -r 'sort_by(.created_at, .id)[].id' <<<"$children")
	while IFS= read -r id; do
		[ -n "$id" ] || continue
		bd comments "$id" --json > "$work/c.json"
		# Batch targets carry key metadata; review beads, also children of a task, do not.
		targets=$(bd list --parent "$id" --all --limit 0 --json | jq -r 'map(select(.metadata.key != null)) | sort_by(.created_at, .id)[].id')
		: > "$work/k.jsonl"
		while IFS= read -r target; do
			[ -z "$target" ] || bd comments "$target" --json >> "$work/k.jsonl"
		done <<<"$targets"
		jq -cn --slurpfile c "$work/c.json" --slurpfile k "$work/k.jsonl" '{c: $c[0], k: $k}' >> "$work/tasks.jsonl"
	done <<<"$ids"
	jq -rn --slurpfile epic "$work/epic.json" --slurpfile tasks "$work/tasks.jsonl" -f "$(dirname -- "${BASH_SOURCE[0]}")/status-summary.jq"
	exit
fi
notes=$(jq '[.[] | select(.text | test("^event=note( |$)"))] | length' <<<"$comments")
printf '| Task | Worker | Event | Result | Evidence | Since |'
[ -z "$live" ] || printf ' Live |'
printf '\n| --- | --- | --- | --- | --- | --- |'
[ -z "$live" ] || printf ' --- |'
printf '\n'
while IFS= read -r task; do
	id=$(jq -r '.id' <<<"$task")
	comments=$(bd comments "$id" --json)
	# Comments through a pipe: a long history exceeds the per-argument limit, and -e fails on empty input.
	row=$(printf '%s' "$comments" | jq -ce --argjson task "$task" '. as $comments |
		def field($key): [scan("(?:^| )" + $key + "=([^ ]+)") | .[0]] | first;
		($comments | map(select(.text | test("^event=[a-z-]+( |$)")))) as $events |
		($events | last // {}) as $latest |
		([$events[] | select(.text | test("^event=dispatched ")) |
			{agent: (.text | field("agent")), terminal: (.text | field("terminal"))} |
			select(.agent // "" | startswith("w-"))] | last // {}) as $worker |
		{task: ($task.metadata.key // $task.id), worker: ($worker.agent // ""), terminal: $worker.terminal,
		 event: ($latest.text // "" | split("\n")[0] // "" | field("event") // ""),
		 result: $task.status, ts: ($latest.created_at // $task.created_at),
		 evidence: ([($latest.text // "" | split("\n")[0] // "" | sub("^event=[^ ]+ ?"; ""))] +
			[["pr_url", "head_sha", "merged_sha", "review_round", "blocked_reason"][] as $key |
			select($task.metadata[$key] != null) | $key + "=" + ($task.metadata[$key] | tostring)] |
			map(select(. != "")) | join(" "))}
	')
	state=
	if [ -n "$live" ]; then
		terminal=$(printf '%s' "$row" | jq -r '.terminal // empty')
		if [ -n "$terminal" ]; then
			code=0
			snapshot=$(hc get "$terminal" --json 2>&1) || code=$?
			if [ "$code" -eq 3 ]; then
				state=gone
			elif [ "$code" -ne 0 ]; then
				printf '%s\n' "$snapshot" >&2
				exit "$code"
			else
				state=$(jq -r '.status.state // .state' <<<"$snapshot")
			fi
		fi
	fi
	printf '%s' "$row" | jq -r --arg live "$live" --arg state "$state" '
		[.task, (.worker + (if .terminal == null then "" else " (" + .terminal + ")" end)),
			.event, .result, .evidence, .ts] + (if $live == "" then [] else [$state] end) |
		"| " + (map(gsub("[\\r\\n\\t]"; " ") | gsub("\\|"; "&#124;")) | join(" | ")) + " |"
	'
done < <(jq -c 'sort_by(.created_at, .id)[]' <<<"$children")
printf '\n%s notes (all).\n' "$notes"
