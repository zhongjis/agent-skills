#!/usr/bin/env bash
# Usage: ready.sh [<epic>]
# Print each dispatchable task bead ID, one per line, in creation order: a child of
# the epic that is not closed and whose `blocks` prerequisites are all closed.
# Any pulled status (open, in_progress, blocked, deferred) counts as not closed, so
# this reads `bd list --all --limit 0` instead of `bd ready` (which skips non-open
# beads) and its default limit of 50. Default epic: ORCH_EPIC, else this terminal's.
# Exit nonzero on usage or bd errors.
set -euo pipefail

[ $# -le 1 ] && [[ ${1:-} != -* ]] || { printf 'usage: ready.sh [<epic>]\n' >&2; exit 1; }
epic="${1:-${ORCH_EPIC:-}}"
if [ -z "$epic" ]; then
	[ -n "${HC_TERMINAL_ID:-}" ] || { printf 'no session epic: set ORCH_EPIC or HC_TERMINAL_ID\n' >&2; exit 1; }
	epics=$(bd list --type epic --metadata-field "session=$HC_TERMINAL_ID" --status open,in_progress,blocked,deferred --limit 0 --json)
	epic=$(jq -r '.[0].id // empty' <<<"$epics")
fi
[ -n "$epic" ] || { printf 'no session epic\n' >&2; exit 1; }
bd show "$epic" --json >/dev/null
children=$(bd list --parent "$epic" --all --limit 0 --json)
# A prerequisite outside the epic is read with bd show; the list carries no status for it.
statuses=$(jq -c 'map({(.id): .status}) | add // {}' <<<"$children")
outside=$(jq -r --argjson s "$statuses" '[.[] | select(.status != "closed") | .dependencies[]? | select(.type == "blocks") | .depends_on_id] | unique[] | select($s[.] == null)' <<<"$children")
while IFS= read -r dep; do
	[ -n "$dep" ] || continue
	status=$(bd show "$dep" --json | jq -r '.[0].status')
	statuses=$(jq -c --arg id "$dep" --arg s "$status" '. + {($id): $s}' <<<"$statuses")
done <<<"$outside"
jq -r --argjson s "$statuses" '
	sort_by(.created_at, .id)[] | select(.status != "closed") |
	select(all(.dependencies[]? | select(.type == "blocks"); $s[.depends_on_id] == "closed")) | .id
' <<<"$children"
