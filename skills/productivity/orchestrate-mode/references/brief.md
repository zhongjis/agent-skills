# Executive brief

Write directly in chat in the User’s language. Keep one line per item. Put impact in Outcome and evidence only in Checked. Link ticket keys and PRs when URLs are known. Keep logs, internal IDs and SHAs in Beads unless needed.

## Template

**Need You**
- <User-only action or recorded question, recommendation first. Name affected tasks.>

**Outcome**
- <Ticket or task> — <User-visible result and delivery state. Include blocker impact and response.>

**Risks**
- <Material decision, trade-off, coverage gap, known limit or deferred follow-up. State consequence and response.>

**Checked**
- <Actual check and result. Never invent facts.>

## Rules

- Keep this order. Omit empty sections. Group shared asks once.
- A User-reserved check stays under **Need You** even while independent work proceeds. Only when no action is due during work, write “Nothing. Next update when <milestone>.” under **Need You**.
- Distinguish ready, merged, deployed and verified. A worker report alone proves none of these.
- Never announce completion for a partial result, pending check, failed task or handoff.

## Completion

Only after verifying all agreed work, start the final brief with this exact standalone heading:

# ALL WORK DONE

Skip **Need You**. Give **Outcome**, then any remaining **Risks**, then **Checked**. Without risks, go directly from **Outcome** to **Checked**. Never print “Risks: None”.
