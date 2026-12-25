# Inbox adapter contract

Start one waiter per lead or planned worker terminal. Preserve `BEADS_ACTOR`, `ORCH_BEAD`, `PATH`, `HOME`, Beads configuration, `HC_TERMINAL_ID`, and its one harness ID: `CLAUDE_CODE_SESSION_ID`, `PI_SESSION_ID`, `CODEX_THREAD_ID`, or `ANTIGRAVITY_CONVERSATION_ID`.

Set `ORCH_INBOX_VERIFIED=1` only after live verification, in the **lead harness process's environment** (inherited by its `orch epic context` calls). Setting it only in the hook, extension subprocess, waiter, or delivery executable does not verify the lead. The declaration chooses inbox versus manual watch; status reports listener health separately. A verified adapter without a live waiter is “between waits or stopped”. Keep manual `orch epic watch` on unverified harnesses or when the adapter cannot be made healthy. Workers own planned PR watches.

## Waiter protocol

For every wait, set `ORCH_INBOX_PID` to the harness PID, not the hook, waiter, or delivery executable PID. `orch inbox wait` writes one stdout line on delivery: `task=<id> agent=<name> report=<URL-encoded-id> kind=<kind>`. The pointer never contains report text. Read stdout and exit status separately. The statuses below apply to waiting, not `--help`.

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

For a planned worker, keep the waiter outside the worker’s background jobs. It launches the requested review after worker idle and delivers only after reviewer idle and slot availability. Both waiter shapes retry temporary read failures with backoff. Each child read and delivery command has a 30-second timeout; timeouts are retried. The first failure and changes go to stderr and listener status shows the failure. Apply the exit actions above rather than silently stopping. After an unexpected interruption, restart after a delay if the lead still owns this terminal. Never turn a failure into a report wake.

`orch inbox wait --deliver <command>` stays running even without mode or work. It invokes one executable directly (no shell) with one pointer argument and the waiter's inherited environment. Use the inherited harness ID. Exit 0 **from the executable** confirms delivery; other results retry with backoff. Never fall back to typing into terminals.

## Harness recipes

All recipes pass the harness PID as `ORCH_INBOX_PID` on every wait, including restarts. Supervise detached waiters too: report failures and restart after a delay per the protocol.

- **Claude Code:** Use `SessionStart` and `Stop` hooks with `asyncRewake: true` to run `orch inbox wait`. Only on waiter exit 0 **with a pointer**, emit the pointer as hook output and exit **2** to wake Claude. On empty success, 4, or 5, exit 0 without a wake. Restart failed waits after a delay inside the hook per the protocol, without waiting for another turn. Never pass the waiter's usage exit 2 through as a hook wake. `Stop` starts the next wait after a turn. Set a long explicit hook timeout; Claude discards timed-out hook output. Test idle expiry: if it strands the listener, cancel the waiter just before expiry and emit an intentional no-items wake so the next `Stop` rearms it.
- **Pi:** The extension runs one-shot waits for the recipient. On a pointer, call `pi.sendMessage` with `triggerTurn: true` and `deliverAs: "followUp"`, then wait again. On 4, delay before trying again while the session lives (or rearm on mode/work activity); neither stop permanently nor spin. On 5, defer to the existing waiter. Restart failed waits after a delay per the protocol; stop on teardown or empty success.
- **Codex:** Start a detached `--deliver` waiter from the session hook. The executable calls `codex queue --thread "$CODEX_THREAD_ID" --message "$1"` and returns that command's status. Start and resume Codex with `--no-daemon`.
- **agy:** Start a detached `--deliver` waiter from the session hook. The executable calls `agy agentapi send-message "$ANTIGRAVITY_CONVERSATION_ID" "$1"` and returns that command's status. This path is unverified; keep manual watch until live verification shows it reaches the open lead session.

On lead resume or compaction run `orch mode resume` to replay unacknowledged reports. Delivery is not acknowledgement: for `report=-`, inspect status. Otherwise decode the ID, read `orch agent result <name> --report <id>`, and acknowledge with `orch task ack <task> --report <id>` or `orch agent send --ack <id>`. Workers acknowledge only their own review beads, never steer. Idle reminders repeat after 15 minutes.
