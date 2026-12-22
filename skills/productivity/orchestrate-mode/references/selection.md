# Select independent collaborators

Read `orch --skill` once. Try `orch agent start reviewer` (or `council` for consults), not doctor, to establish eligibility. Use harness fallback only if `orch` is absent or start refuses the host. Open no fallback epic.

- Honor user-selected models or harnesses; ask before substituting a refused choice. Prefer a different family from the author for review. For a council avoid the investigator's family; if nobody investigated, mix yours and another.
- Look up models with `orch agent models`; use `/model` when the hint says the harness cannot list IDs. Pass the exact selected ID and harness, preserving author exclusion even for a user pick. Use `orch agent status self` for your family. For an independently known author or investigator, pass `--author` by agent or known family; do not guess. A task review uses its recorded author.
- Prefer Claude, Codex, Pi, then Agy, with Agy first for visual review. Skip families already picked and harnesses with a known outage or quota. Use exact lowercase family IDs `claude`, `gpt` and `gemini` for `--author`. In harness fallback classify IDs containing `gpt` as GPT, IDs containing `gemini` or providers starting with `google` as Gemini, otherwise Claude.
- Deliberately confirm same-family picks with `--confirm-same-model-family` when no other family qualifies, the user chose that model, or a council with no investigator deliberately includes the caller’s family. Keep eligible reviewers across rounds. If none qualify, ask; if fewer qualify than requested, use them and report the shortfall.
