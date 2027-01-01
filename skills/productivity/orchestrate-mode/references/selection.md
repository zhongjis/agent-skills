# Select collaborators

Read `orch --skill` and `orch config show`. A successful `orch agent start reviewer` or `council` launches the agent. Never probe with start. Only if orch is absent or refuses the host, use native harnesses without a fallback epic.

- For self-authored work check `orch agent status self`. Discover candidates with `orch agent models`. Use `/model` for unlistable IDs. Pass configured aliases with `--model` or exact IDs with `--harness`. Honor harness overrides but still apply family rules to the selected model. Ask before substituting refused user choices.
- Follow each configured review order. Skip disabled aliases, outages, exhausted quotas and denied models first. Use the recorded task author or pass known `--author` agent or family. Never guess.
- Main (including module scopes): unless `allow_author`, exclude the author family when another remains. Otherwise confirm the sole available family without asking via `--confirm-same-model-family` or plan `confirmSameModelFamily: true`. When requesting multiple opinions on one scope, send everyone the same brief. Count eligible families before picking. Launch at most one per family. Report shortfalls.
- UI: also launch `--scope visual` at the same head. Allow author matches per settings. If optional and no visual candidate qualifies, disclose the skip before intake, omit that scope and retain worker QA. Never borrow main candidates or drop recorded scopes. Require independent screenshots, live interaction, representative data, viewport checks and target comparison. Report blocked if inspection fails.
- Reuse sessions across rounds. Inspect uncertain launches before retrying. Councils exclude the investigator's family. Without an investigator mix your family and another, confirming deliberate matches.
