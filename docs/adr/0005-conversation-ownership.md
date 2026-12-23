# 0005. Keep conversation settings independent of work

A conversation can outlive a terminal and finish several pieces of work. [ADR 0004](0004-orchestration-responsibilities.md) gives scenarios responsibility for deciding which tasks the user agreed to. Record those tasks before the last current task settles. The CLI can then close an epic from durable evidence without guessing whether an idle agent has finished.

A verified harness identity selects a stable owner. Its private local record holds the current terminal and settings. Rebinding changes the terminal while preserving worker ownership, receipt authors, locks and council paths. Beads holds the work and its history. One open epic avoids ambiguous intake. Later outcomes can link to a completed predecessor without reopening it.

Herdr displays those records and hosts agents. Retiring a pane does not certify completion. A second live copy cannot take over, and an unavailable owner is insufficient evidence for adoption. Terminal-owned work stays on its legacy path. See the [lifecycle and rollout contract](../specs/orch-conversation-epics.md).
