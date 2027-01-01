# Operate councils

Pin a committed snapshot. The caller's uncommitted changes are invisible.

1. Start with `orch agent start council --harness <harness> --model <id> --file <question.md>`; a council needs no bead or epic. Keep the returned name, head and answer path. If launch is uncertain, inspect the existing council before retrying. Use eligible harness fallback only when this host is unsupported; a missing program or slot is a different refusal.
2. Wait with `orch agent watch <name>` and read `orch agent result <name>` when answered. A deadline is pending work, not a failed answer. Inspect a missing answer or dialog on the screen. Recover the current name and answer path with `orch agent ls --role council`.
3. Ask follow-ups only when needed, with `orch agent send <name> --file <question.md>` after the current answer. A council follows the current private question pointer after context loss, not its previous answer. Close with `orch agent close <name>` when done.

After close, `orch agent send` can resume a saved session for another question. Answers survive close.
