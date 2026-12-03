import assert from "node:assert/strict";
import { resolve } from "node:path";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { orchestratorContext, workerContext } from "../fixtures/orch-context.golden.ts";
import { legacyDispatch, reinstruction, replacementReport } from "../fixtures/orch-events.golden.ts";
import { terminalLabels } from "../fixtures/orch-labels.golden.ts";
import { bead, comment, fixture, terminal } from "../fixtures/session.ts";

test("offline orchestrator context renders the golden compatibility table", (t) => {
  const epic = bead("golden-1", { issue_type: "epic", metadata: { session: terminal } });
  const task = bead("golden-2", { parent: epic.id, status: "in_progress", metadata: { key: "golden-key" } });
  const f = fixture(t, { beads: [epic, task], comments: {
    [epic.id]: [comment("mode", "event=mode flags=--watch --max 2 max=2")],
    [task.id]: [legacyDispatch, reinstruction],
  } });
  const out = f.run(["session", "context", "orchestrator"]);
  assert.equal(out.status, 0, out.stderr);
  const rows = (text: string) => text.split("\n").filter((line) => line.startsWith("|"));
  assert.deepEqual(rows(out.stdout), rows(orchestratorContext));
});

test("offline worker context carries the golden bead and instruction", (t) => {
  const task = bead("golden-2", { status: "in_progress", assignee: "w-golden", notes: "fixture notepad" });
  const f = fixture(t, { beads: [task], comments: { [task.id]: [reinstruction] } });
  const skillPath = f.env["ORCH_WORKER_SKILL"];
  assert.ok(skillPath);
  writeFileSync(skillPath, "---\nname: orchestrate-worker\n---\n");
  const out = f.run(["session", "context", "worker"], { BEADS_ACTOR: "w-golden", HC_TERMINAL_ID: undefined });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /^name: orchestrate-worker$/m);
  assert.match(out.stdout, /^golden-2: /m);
  const instruction = (text: string) => text.slice(text.indexOf("event=re-instructed")).trimEnd();
  assert.equal(instruction(out.stdout), instruction(workerContext));
});

const modsDir = process.env["HERDR_MODS_DIR"];
const required = process.env["ORCH_REQUIRE_MODS"] === "1";

test("installed herdr-app consumers read both wire layouts", {
  skip: !required && !modsDir && "set HERDR_MODS_DIR to run the installed-consumer checks",
}, async (t) => {
  assert.ok(modsDir, "HERDR_MODS_DIR must point to herdr-app/mods when ORCH_REQUIRE_MODS=1");
  const mods = (file: string) => pathToFileURL(resolve(modsDir, file)).href;
  const [{ parseEvent: realParseEvent }, { buildTasks }, { buildRoots, orchIn }] = await Promise.all([
    import(mods("shared/events.js")),
    import(mods("shared/tasks.js")),
    import(mods("fleet/model.js")),
  ]);

  const parseEvent: (comment: { readonly text: string }) => { readonly fields: unknown } | null = realParseEvent;
  await t.test("event parser preserves known and rollout fields and the multiline instruction", () => {
    assert.deepEqual(parseEvent(legacyDispatch)?.fields, {
      agent: "w-golden", terminal: "t-worker", worktree: "/tmp/golden checkout", kind: "pi", result: "working",
    });
    assert.deepEqual(parseEvent(reinstruction), {
      id: "c-2", name: "re-instructed", actor: "orch", author: "o-golden", at: 1796112060000,
      fields: { receipt: "golden-2:1:send:w-golden:verify", agent: "w-golden" },
      line: "event=re-instructed receipt=golden-2:1:send:w-golden:verify agent=w-golden",
      body: "Verify the fix.\nKeep the checkout.",
    });
    assert.deepEqual(parseEvent(replacementReport)?.fields, {
      replaces: "https://example.test/demo/pull/1", kind: "pr-opened", head: "bbb333",
      pr: "https://example.test/demo/pull/2",
    });
  });

  await t.test("task rows prefer the replacement report over stale PR metadata", () => {
    const rows: readonly { readonly life: { readonly pr: string | null; readonly head: string | null }; readonly turn: string }[] = buildTasks({
      beads: [{ id: "golden-2", metadata: { pr_url: "https://example.test/demo/pull/1" } }],
      comments: { "golden-2": [replacementReport, legacyDispatch, reinstruction] },
    });
    assert.deepEqual(rows.map(({ life, turn }) => ({ pr: life.pr, head: life.head, turn })), [
      { pr: "https://example.test/demo/pull/2", head: "bbb333", turn: "orch" },
    ]);
  });

  for (const { layout, orchestrator, worker } of terminalLabels) {
    await t.test(`fleet role classification and pulse: ${layout}`, () => {
      const terminal = { address: "t-orchestrator", name: "plain-name", labels: orchestrator };
      // No child terminal or orchestrator-prefixed name can mask loss of label-based detection.
      const roots: readonly { readonly orch: boolean }[] = buildRoots({
        agents: [{ address: terminal.address }], terminals: [terminal], nameOf: () => terminal.name,
      });
      assert.deepEqual(roots.map(({ orch }) => orch), [true]);
      assert.deepEqual(orchIn(worker["orch.in"]), { at: 1796112060000, kind: "re-instructed" });
    });
  }
});
