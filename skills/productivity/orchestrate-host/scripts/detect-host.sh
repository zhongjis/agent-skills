#!/usr/bin/env bash
# Print the orchestration host this agent runs in, or refuse.
# T3 Code is checked first: a T3 server started from a herdr pane can pass
# HC_TERMINAL_ID to its agents. It is recognized but not supported yet.
set -euo pipefail
if [ -n "${T3_MCP_URL:-}" ]; then
	printf 'T3 Code detected: not supported yet (supported hosts: herdr)\n' >&2
	exit 1
fi
if [ -n "${HC_TERMINAL_ID:-}" ] && command -v hc >/dev/null; then
	printf 'herdr\n'
	exit 0
fi
printf 'no supported orchestration host (supported hosts: herdr, inside a herdr-core terminal)\n' >&2
exit 1
