import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { writeFileSync } from "node:fs";
import { testContext } from "../fixtures/context.ts";
import { test } from "bun:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { orchestratorContext, workerContext } from "../fixtures/orch-context.golden.ts";
import { legacyDispatch, reinstruction, replacementReport } from "../fixtures/orch-events.golden.ts";
import { terminalLabels } from "../fixtures/orch-labels.golden.ts";
import { bead, comment, fixture, terminal } from "../fixtures/session.ts";

test("offline orchestrator context renders the golden compatibility table", () => {
  const ctx = testContext();
  const epic = bead("golden-1", { issue_type: "epic", metadata: { session: terminal } });
  const task = bead("golden-2", { parent: epic.id, status: "in_progress", metadata: { key: "golden-key" } });
  const f = fixture(ctx, { beads: [epic, task], terminals: [
    { address: "t-worker", name: "w-golden", labels: { orch: terminal }, state: "live", status: "working" },
  ], comments: {
    [epic.id]: [comment("mode", "event=mode flags=--watch --max 2 max=2")],
    [task.id]: [legacyDispatch, reinstruction],
  } });
  const out = f.run(["session", "context", "orchestrator"]);
  assert.equal(out.status, 0, out.stderr);
  const rows = (text: string) => text.split("\n").filter((line) => line.startsWith("|"));
  assert.deepEqual(rows(out.stdout), rows(orchestratorContext));
});

test("offline worker context carries the golden bead and instruction", () => {
  const ctx = testContext();
  const task = bead("golden-2", { status: "in_progress", assignee: "w-golden", notes: "fixture notepad" });
  const f = fixture(ctx, { beads: [task], comments: { [task.id]: [reinstruction] } });
  const skillPath = f.env["ORCH_WORKER_SKILL"];
  assert.ok(skillPath);
  writeFileSync(skillPath, "---\nname: orchestrate-worker\n---\n");
  const out = f.run(["session", "context", "agent"], { BEADS_ACTOR: "w-golden", HC_TERMINAL_ID: undefined });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /^name: orchestrate-worker$/m);
  assert.match(out.stdout, /^golden-2: /m);
  const instruction = (text: string) => text.slice(text.indexOf("event=re-instructed")).trimEnd();
  assert.equal(instruction(out.stdout), instruction(workerContext));
});

const modsDir = process.env["HERDR_MODS_DIR"];
const required = process.env["ORCH_REQUIRE_MODS"] === "1";

const modsUrl = (file: string) => {
  assert.ok(modsDir, "HERDR_MODS_DIR must point to herdr-app/mods when ORCH_REQUIRE_MODS=1");
  return pathToFileURL(resolve(modsDir, file)).href;
};
const consumerSkip = !required && !modsDir;

test.skipIf(consumerSkip)("installed herdr-app consumers read both wire layouts", async () => {
  await Promise.all([
    import(modsUrl("shared/events.js")),
    import(modsUrl("shared/tasks.js")),
    import(modsUrl("fleet/model.js")),
  ]);
});

test.skipIf(consumerSkip)("event parser preserves known and rollout fields and the multiline instruction", async () => {
  const { parseEvent: realParseEvent } = await import(modsUrl("shared/events.js"));
  const parseEvent: (comment: { readonly text: string }) => { readonly fields: unknown } | null = realParseEvent;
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

test.skipIf(consumerSkip)("task rows prefer the replacement report over stale PR metadata", async () => {
  const { buildTasks } = await import(modsUrl("shared/tasks.js"));
  const rows: readonly { readonly life: { readonly pr: string | null; readonly head: string | null }; readonly turn: string }[] = buildTasks({
    beads: [{ id: "golden-2", metadata: { pr_url: "https://example.test/demo/pull/1" } }],
    comments: { "golden-2": [replacementReport, legacyDispatch, reinstruction] },
  });
  assert.deepEqual(rows.map(({ life, turn }) => ({ pr: life.pr, head: life.head, turn })), [
    { pr: "https://example.test/demo/pull/2", head: "bbb333", turn: "orch" },
  ]);
});

async function assertFleetLayout({ orchestrator, worker }: typeof terminalLabels[number]) {
  const { buildRoots, orchIn } = await import(modsUrl("fleet/model.js"));
  const terminal = { address: "t-orchestrator", name: "plain-name", labels: orchestrator };
  // No child terminal or orchestrator-prefixed name can mask loss of label-based detection.
  const roots: readonly { readonly orch: boolean }[] = buildRoots({
    agents: [{ address: terminal.address }], terminals: [terminal], nameOf: () => terminal.name,
  });
  assert.deepEqual(roots.map(({ orch }) => orch), [true]);
  assert.deepEqual(orchIn(worker["orch.in"]), { at: 1796112060000, kind: "re-instructed" });
}

test.skipIf(consumerSkip)("fleet role classification and pulse: legacy script paths", () => assertFleetLayout(terminalLabels[0]));
test.skipIf(consumerSkip)("fleet role classification and pulse: orch role markers", () => assertFleetLayout(terminalLabels[1]));

const cliPath = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));

test.skipIf(consumerSkip)("Pi compaction hook reloads modern orchestrator and worker context", () => {
  const ctx = testContext();
  const task = bead("golden-2", { parent: "golden-1", status: "in_progress", assignee: "w-golden", notes: "fixture notepad" });
  const epic = bead("golden-1", { issue_type: "epic", metadata: { session: terminal } });
  const f = fixture(ctx, { beads: [epic, task], comments: {
    [epic.id]: [comment("mode", "event=mode flags=--watch max=none")], [task.id]: [reinstruction],
  } });
  const orch = join(f.bin, "orch");
  writeFileSync(orch, `#!${process.execPath}\nconst { spawnSync } = require('node:child_process');\nconst r = spawnSync(process.execPath, [${JSON.stringify(cliPath)}, ...process.argv.slice(2)], { stdio: 'inherit' });\nprocess.exit(r.status ?? 1);\n`, { mode: 0o755 });
  const script = `import activate from ${JSON.stringify(modsUrl("panda-focus/integrations/pi.ts"))};
const handlers = new Map();
activate({ on: (event, fn) => handlers.set(event, fn) });
handlers.get('session_compact')();
console.log(JSON.stringify(await handlers.get('before_agent_start')()));`;
  for (const role of ["orchestrator", "worker"]) {
    f.save({ ...f.read(), terminalLabels: { "orch-context": `orch:${role}` } });
    const out = spawnSync(process.execPath, ["-e", script], {
      cwd: f.repo, env: { ...f.env, BEADS_ACTOR: "w-golden", ORCH_BEAD: task.id }, encoding: "utf8", timeout: 15_000,
    });
    assert.ifError(out.error);
    assert.equal(out.status, 0, out.stderr);
    const direct = f.run(["session", "context", role === "worker" ? "agent" : role], { BEADS_ACTOR: "w-golden", ORCH_BEAD: task.id });
    assert.equal(direct.status, 0, direct.stderr);
    assert.ok(direct.stdout.trim());
    assert.deepEqual(JSON.parse(out.stdout), {
      message: { customType: "herdr-orchestrator-state", content: direct.stdout.trim(), display: false },
    });
  }
});

const stagedOnly = process.env["HERDR_MODS_STAGE"] !== "v3";
const label = { orch: "t-orch", bg: "1" };
const entry = { name: "w-task", state: "live", program: "pi", status: "idle", labels: label };

async function assertSlots(terms: readonly unknown[], count: number) {
  const { slotsOf } = await import(modsUrl("fleet/model.js"));
  assert.equal(slotsOf(terms, "t-orch"), count);
}

test.skipIf(stagedOnly)("fleet slots count Pi background activity only on live idle or done agents", async () => {
  const { slotsOf } = await import(modsUrl("fleet/model.js"));
  assert.equal(typeof slotsOf, "function");
});

test.skipIf(stagedOnly)("live Pi idle and done", () =>
  assertSlots([entry, { ...entry, program: { name: "pi" }, status: { state: "done" } }], 2));
test.skipIf(stagedOnly)("Pi identified by status app", () =>
  assertSlots([{ ...entry, program: "shell", status: { state: "idle", app: "pi" } }], 1));
test.skipIf(stagedOnly)("blocked or error", () =>
  assertSlots(["blocked", "error"].map(state => ({ ...entry, status: { state } })), 0));
test.skipIf(stagedOnly)("finished", () =>
  assertSlots([{ ...entry, state: "finished" }], 0));
test.skipIf(stagedOnly)("nonpositive, malformed or unsafe", () =>
  assertSlots(["0", "abc", "-1", "01", "9007199254740992"].map(bg => ({ ...entry, labels: { ...label, bg } })), 0));
test.skipIf(stagedOnly)("non-Pi", () =>
  assertSlots([{ ...entry, program: "codex" }], 0));

test.skipIf(stagedOnly)("legacy revive refuses a missing worker script before spawning", async () => {
  const { revive } = await import(modsUrl("shared/revive.js"));
  const label = "/missing/worker-context.sh";
  const snapshot = { name: "w-legacy", state: "finished", cwd: "/checkout", labels: { "orch-context": label, resume: "pi --session fixture" }, argv: ["env", "ORCH_BEAD=legacy-1", "pi"] };
  const result: unknown = await revive("t-legacy", {
    hc: async (args: readonly string[]) => {
      assert.deepEqual(args, ["get", "t-legacy", "--json"]);
      return { code: 0, stdout: JSON.stringify(snapshot) };
    },
    exec: async (file: string, args: readonly string[]) => {
      assert.deepEqual([file, ...args], ["test", "-f", "/missing/start-worker.sh"]);
      return { code: 1 };
    },
    parentLive: () => false,
  });
  assert.deepEqual(result, { ok: false, error: "legacy worker script missing; start a fresh worker with orch" });
});
