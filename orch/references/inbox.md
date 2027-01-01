# Inbox adapter contract

Start one waiter per lead or planned worker terminal. Preserve `BEADS_ACTOR`, `ORCH_BEAD`, `PATH`, `HOME`, Beads configuration, `HC_TERMINAL_ID`, and its one harness ID: `CLAUDE_CODE_SESSION_ID`, `PI_SESSION_ID`, `CODEX_THREAD_ID`, or `ANTIGRAVITY_CONVERSATION_ID`.

After live verification, set `ORCH_INBOX_VERIFIED=1` in the lead harness so `orch epic context` inherits it. Setting it only in child processes cannot verify the lead. Status separately reports listener health, including “between waits or stopped”. Keep manual `orch epic watch` for unverified or persistently unhealthy adapters. Workers own planned PR watches.

## Waiter protocol

Always set `ORCH_INBOX_PID` to the harness PID. Read exit status separately from the single stdout pointer `task=<id> agent=<name> report=<URL-encoded-id> kind=<kind>`. Never include report text. Only `kind=terminal_error` appends `count=<n>`, starting at one and increasing on status or normalized screen changes before delivery. Exit codes exclude `--help`.

| Exit | Meaning and action |
| --- | --- |
| 0 | One-shot: a pointer on stdout. Wake the recipient and rearm. |
| 0 | Empty stdout: the harness ended or the conversation moved. Do not wake or restart here. |
| 1 | Failed; report stderr and restart after a delay while still assigned. Stop on `role_denied`. |
| 2 | Usage error (including invalid `ORCH_INBOX_PID`); fix the invocation. Not a wake. |
| 4 | One-shot only: no mode or work to keep waiting for. Stay quiet; rearm on activity or after a delay. |
| 5 | Duplicate waiter after a brief lock retry. Leave delivery to the existing waiter; do not start a competing loop. |
| 129, 130, 131 | SIGHUP, SIGINT, SIGQUIT respectively. Interrupted, not a wake. |
| 143 | SIGTERM, including when a hook timeout terminates the waiter. Not a wake. |

Run planned workers’ waiters outside their background jobs. Launch reviews after worker idle; deliver after reviewer idle and slot availability. Both waiters retry temporary read failures and 30-second read/delivery timeouts with backoff. Log first and changed failures to stderr and listener status. After interruption restart with delay if still owned. Never wake on failure.

`orch inbox wait --deliver <command>` stays running even without mode or work. It invokes one executable directly (no shell) with one pointer argument and the waiter's inherited environment. Use the inherited harness ID. Exit 0 **from the executable** confirms delivery; other results retry with backoff. Never fall back to typing into terminals.

## Harness recipes

| Agent | Start / resume | Skill | Inbox | Worker review plan | After compaction |
| --- | --- | --- | --- | --- | --- |
| claude | claude / --resume | `/name` | Stop hook | Herdr | agent context |
| codex | codex / resume | `$name` | queue | Herdr | agent context |
| pi | pi / --session | `$skill:name` | extension | Herdr | agent context |
| grok | grok / --resume | `/name` | manual | unsupported | agent context |
| agy | agy / --conversation (untested) | `/name` | untested | unsupported | untested |
| copilot | copilot / --resume (untested) | `/name` | manual | unsupported | untested |

Supervise detached waiters too. Report failures and restart after a delay.

- **Claude Code:** Run one-shot waits in `SessionStart` and `Stop` hooks with `asyncRewake: true`. Only exit 0 with a pointer warrants hook output and hook exit **2**. Otherwise follow the table, retry failures inside the hook and exit 0. Never propagate usage exit 2. Set a long hook timeout; Claude discards expired output. If idle expiry strands the waiter, cancel before expiry and wake explicitly without items to rearm on `Stop`.
- **Pi:** On a pointer call `pi.sendMessage` with `triggerTurn: true` and `deliverAs: "followUp"`. Repeat one-shot waits per table until teardown or empty success.
- **Codex:** Start a detached `--deliver` waiter from the session hook. The executable calls `codex queue --thread "$CODEX_THREAD_ID" --message "$1"` and returns that command's status. Start and resume Codex with `--no-daemon`.
- **agy:** Start a detached `--deliver` waiter from the session hook. The executable calls `agy agentapi send-message "$ANTIGRAVITY_CONVERSATION_ID" "$1"` and returns that command's status. This path is unverified; keep manual watch until live verification shows it reaches the open lead session.

On lead resume or compaction run `orch mode resume` to replay unacknowledged reports. Delivery is not acknowledgement: for `report=-`, inspect status. Otherwise decode the ID, read `orch agent result <name> --report <id>`, and acknowledge with `orch task ack <task> --report <id>` or `orch agent send --ack <id>`. Workers acknowledge only their own review beads, never steer. The inbox delivers a terminal error once, when the lead is idle and the agent is still blocked or in error. Recovery resets the count. Other idle reminders repeat after 15 minutes.
