import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { orchestratorContext, workerContext } from "../fixtures/orch-context.golden.ts";
import { legacyDispatch, reinstruction, replacementReport } from "../fixtures/orch-events.golden.ts";
import { terminalLabels } from "../fixtures/orch-labels.golden.ts";
import { agentFixture } from "../fixtures/agent.ts";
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

const modsUrl = (file: string) => {
  assert.ok(modsDir, "HERDR_MODS_DIR must point to herdr-app/mods when ORCH_REQUIRE_MODS=1");
  return pathToFileURL(resolve(modsDir, file)).href;
};
const consumerSkip = !required && !modsDir && "set HERDR_MODS_DIR to run the installed-consumer checks";
const cliPath = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));

test("modern revive consumes the replacement address returned by the CLI", { skip: consumerSkip }, async (t) => {
  const { revive } = await import(modsUrl("shared/revive.js"));
  const f = agentFixture(t), name = "w-modern", task = f.create(name);
  const term = f.terminal(name, task, { state: "finished" });
  f.save({ ...term, labels: { ...term.labels, resume: "pi --session fixture" } });
  const calls: Array<readonly string[]> = [];
  const result: unknown = await revive(term.address, {
    hc: async (args: readonly string[]) => {
      calls.push(args);
      return { code: 0, stdout: JSON.stringify(term), stderr: "" };
    },
    exec: async (file: string, args: readonly string[]) => {
      if (file === "/usr/bin/env") return { code: 0, stdout: "PATH=/fixture/bin\nHOME=/fixture\nUSER=fixture\n" };
      if (file === "test") return { code: args[1] === "/fixture/bin/orch" ? 0 : 1 };
      assert.equal(file, "/fixture/bin/orch");
      assert.deepEqual(args, ["agent", term.address, "revive"]);
      const out = f.run(args);
      return { code: out.status, stdout: out.stdout, stderr: out.stderr };
    },
    parentLive: () => true,
  });
  const next = f.state().find((item) => item.name === name);
  assert.ok(next && next.address !== term.address && next.state === "live");
  assert.deepEqual(result, { ok: true, address: next.address });
  assert.deepEqual(calls, [["get", term.address, "--json"]]);
});

test("Pi compaction hook reloads modern orchestrator and worker context", { skip: consumerSkip }, (t) => {
  const task = bead("golden-2", { parent: "golden-1", status: "in_progress", assignee: "w-golden", notes: "fixture notepad" });
  const epic = bead("golden-1", { issue_type: "epic", metadata: { session: terminal } });
  const f = fixture(t, { beads: [epic, task], comments: {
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
    const out = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: f.repo, env: { ...f.env, BEADS_ACTOR: "w-golden", ORCH_BEAD: task.id }, encoding: "utf8", timeout: 15_000,
    });
    assert.ifError(out.error);
    assert.equal(out.status, 0, out.stderr);
    const direct = f.run(["session", "context", role], { BEADS_ACTOR: "w-golden", ORCH_BEAD: task.id });
    assert.equal(direct.status, 0, direct.stderr);
    assert.ok(direct.stdout.trim());
    assert.deepEqual(JSON.parse(out.stdout), {
      message: { customType: "herdr-orchestrator-state", content: direct.stdout.trim(), display: false },
    });
  }
});

const stagedOnly = process.env["HERDR_MODS_STAGE"] !== "v3" && "set HERDR_MODS_STAGE=v3 for staged consumer checks";

test("fleet slots count Pi background activity only on live idle or done agents", { skip: stagedOnly }, async (t) => {
  const { slotsOf } = await import(modsUrl("fleet/model.js"));
  const label = { orch: "t-orch", bg: "1" };
  const entry = { name: "w-task", state: "live", program: "pi", status: "idle", labels: label };
  const cases = [
    { name: "live Pi idle and done", terms: [entry, { ...entry, program: { name: "pi" }, status: { state: "done" } }], count: 2 },
    { name: "Pi identified by status app", terms: [{ ...entry, program: "shell", status: { state: "idle", app: "pi" } }], count: 1 },
    { name: "blocked or error", terms: ["blocked", "error"].map(state => ({ ...entry, status: { state } })), count: 0 },
    { name: "finished", terms: [{ ...entry, state: "finished" }], count: 0 },
    { name: "nonpositive, malformed or unsafe", terms: ["0", "abc", "-1", "01", "9007199254740992"].map(bg => ({ ...entry, labels: { ...label, bg } })), count: 0 },
    { name: "non-Pi", terms: [{ ...entry, program: "codex" }], count: 0 },
  ];
  for (const { name, terms, count } of cases) await t.test(name, () => assert.equal(slotsOf(terms, "t-orch"), count));
});

test("legacy revive refuses a missing worker script before spawning", { skip: stagedOnly }, async () => {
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
