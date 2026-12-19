# Evaluating agent instructions

Start with the decision the eval must settle. Skip model calls for mechanical edits when a file or link check settles it.

## Model choice

Choose the executor and judge independently. For each role, use the least expensive model that can reliably answer the question. Honor required models and existing acceptance baselines. Briefly explain any higher-cost choice.

- **Executor.** Prefer Haiku in Claude Code or `gpt-6-luna` in Codex for routine checks. Use a representative target model for complex workflows or claims about model behavior. For production acceptance, run the production model.
- **Judge.** Use deterministic checks wherever they settle the question. For subjective criteria, choose a capable judge and check its verdicts against human-graded examples before relying on its scores.

## Compare behavior

1. **Define success first.** Pick realistic requests and observable pass conditions. Cover the changed branch and what must stay unchanged. For a trigger change, include a nearby request that should leave the skill unloaded.
2. **Vary only the instructions.** Run the original and revised versions in fresh, isolated sessions with the same prompt, fixtures, tools and model. Keep grading criteria and other variants out of view. For discovery tests, let the agent find the skill naturally.
3. **Check evidence.** Inspect artifacts and tool calls directly. For example, verify that the agent opened a reference from the read log. Use a judge only for subjective criteria. Give it anonymous outputs and one shared rubric, with model and version labels hidden.
4. **Resolve uncertainty.** Repeat paired runs only when variance could change the decision. Treat differences within the observed spread as inconclusive. Separate execution errors from behavioral misses.

Report the models used, which cases improved or regressed, and what remains uncertain. Compare scores only within the same task set and executor–grader pairing.
