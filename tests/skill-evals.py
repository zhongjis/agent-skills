#!/usr/bin/env python3
"""Run the orchestration skill evals.json suites with headless `claude -p`.

Executor sees an evals-free copy of the skills (read-only tools, no MCP, no user
settings/hooks/CLAUDE.md); a second tool-less call grades the answer.
Usage: tests/skill-evals.py [--src DIR] [--suite NAME ...] [--out DIR]
       [--model M] [--jobs N] [--timeout S] [--rerun PREV_OUT]
"""
import argparse, json, os, shutil, subprocess, sys, tempfile, time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

SUITES = ["orchestrate-mode", "orch"]
SKILL_DIR = "skills/productivity"
REFERENCED_SKILLS = (
    "skills/engineering/address-comments",
    "skills/engineering/axis-review",
    "skills/engineering/programming",
    "skills/engineering/refactor",
    "skills/engineering/research",
    "skills/engineering/retro",
    "skills/engineering/tdd",
    "skills/engineering/to-plan",
    "skills/productivity/babysit-pr",
    "skills/productivity/land-pr-change",
    "skills/tools/gh",
    "skills/tools/git-master",
    ".agents/skills/before-and-after",
    ".agents/skills/codebase-design",
    ".agents/skills/diagnosing-bugs",
    ".agents/skills/linear",
    ".agents/skills/prototype",
    ".agents/skills/writing-clearly-and-concisely",
)
CALLS = 0


def auth_settings():
    # --setting-sources "" also drops the user's apiKeyHelper/base URL; carry only those over.
    try:
        s = json.loads((Path.home() / ".claude/settings.json").read_text())
    except (OSError, ValueError):
        return "{}"
    out = {k: s[k] for k in ("apiKeyHelper",) if k in s}
    env = {k: v for k, v in s.get("env", {}).items() if k.startswith("ANTHROPIC_")}
    if env:
        out["env"] = env
    return json.dumps(out)


def claude(prompt, cwd, model, tools, timeout, settings):
    global CALLS
    CALLS += 1
    cmd = ["claude", "-p", "--model", model, "--output-format", "json",
           "--no-session-persistence", "--setting-sources", "", "--settings", settings,
           "--strict-mcp-config", "--disable-slash-commands", "--tools", tools, "--", prompt]
    try:
        r = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, timeout=timeout,
                           stdin=subprocess.DEVNULL)
        j = json.loads(r.stdout)
    except subprocess.TimeoutExpired:
        raise RuntimeError(f"timeout after {timeout}s")
    except ValueError:
        raise RuntimeError(f"bad claude output: {(r.stdout or r.stderr)[:200]}")
    if j.get("is_error"):
        raise RuntimeError(f"claude error: {str(j.get('result'))[:200]}")
    return j["result"]


def parse_grade(text, n):
    j = json.loads(text[text.index("{"):text.rindex("}") + 1])
    ex = j["expectations"]
    assert len(ex) == n, f"expected {n} grades, got {len(ex)}"
    for e in ex:
        assert isinstance(e["passed"], bool) and isinstance(e["evidence"], str)
    return ex


def run_eval(suite, ev, work, a, settings):
    res = {"suite": suite, "id": ev["id"], "name": ev["name"], "error": None}
    exps = ev["expectations"]
    entries = ", ".join(f"./{path}" for path in ev["entry"])
    try:
        ans = claude(
            "Answer the task using the instruction paths selected by its starting event. "
            f"Start by reading {entries}, in order. Other named skills are in the working directory; "
            "the output of `orch --skill` is ./orch-skill.md. Read additional instructions "
            "only when a later event or named procedure requires them. This is an offline simulation: "
            "describe exactly what you would do in the scenario with its stated tools and facts. "
            "Do not execute commands, inspect the simulated repository, or treat fixture tool limits as blockers.\n\n"
            f"TASK:\n{ev['prompt']}", work, a.model, "Read,Glob,Grep", a.timeout, settings)
        res["answer"] = ans
        gp = ("Grade an offline simulation. Evaluate the described actions. Execution is prohibited. For each expectation decide passed "
              "(true only with clear support in the answer) and quote evidence. Reply with ONLY JSON: "
              '{"expectations":[{"text":"...","passed":true,"evidence":"..."}]} in the same order, '
              f"exactly {len(exps)} entries.\n\nEXPECTATIONS:\n" +
              "\n".join(f"{i+1}. {t}" for i, t in enumerate(exps)) + f"\n\nANSWER:\n{ans}")
        for attempt in (1, 2):
            try:
                g = parse_grade(claude(gp, work, a.model, "", a.timeout, settings), len(exps))
                break
            except (ValueError, KeyError, AssertionError, TypeError) as e:
                if attempt == 2:
                    raise RuntimeError(f"grader output invalid twice: {e}")
        res["expectations"] = [{"text": t, "passed": x["passed"], "evidence": x["evidence"]}
                               for t, x in zip(exps, g)]
    except RuntimeError as e:
        res["error"] = str(e)
        res["expectations"] = [{"text": t, "passed": False, "evidence": f"ERROR: {e}"} for t in exps]
    (a.out / suite / f"{ev['id']:02d}-{ev['name']}.json").write_text(json.dumps(res, indent=2))
    return res


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--src", default=str(Path(__file__).resolve().parent.parent))
    p.add_argument("--suite", action="append", choices=SUITES)
    p.add_argument("--out", default="skill-evals-out")
    p.add_argument("--model", default="claude-sonnet-5-5")
    p.add_argument("--jobs", type=int, default=6)
    p.add_argument("--timeout", type=int, default=600)
    p.add_argument("--rerun", help="previous --out dir; rerun only evals with failed expectations")
    a = p.parse_args()
    a.out, src = Path(a.out).resolve(), Path(a.src).resolve()
    suites = a.suite or SUITES
    only = None
    if a.rerun:
        only = {(r["suite"], r["id"]) for f in Path(a.rerun).glob("*/*.json")
                for r in [json.loads(f.read_text())] if not all(e["passed"] for e in r["expectations"])}
    t0 = time.time()
    with tempfile.TemporaryDirectory(prefix="skill-evals-") as work:
        for folder in ("contracts", "playbooks", "references"):
            shutil.copytree(src / "orch" / folder, Path(work) / "orch" / folder)
        for path in (*[f"{SKILL_DIR}/{s}" for s in SUITES if s != "orch"], *REFERENCED_SKILLS):
            skill = src / path
            shutil.copytree(skill, Path(work) / skill.name, ignore=shutil.ignore_patterns("evals"))
        guide = (src / "orch/src/skill.md").read_text()
        (Path(work) / "orch-skill.md").write_text(guide)
        jobs, settings = [], auth_settings()
        for s in suites:
            (a.out / s).mkdir(parents=True, exist_ok=True)
            root = src / s if s == "orch" else src / SKILL_DIR / s
            for ev in json.loads((root / "evals/evals.json").read_text())["evals"]:
                if only is None or (s, ev["id"]) in only:
                    for entry in ev["entry"]:
                        if not (Path(work) / entry).is_file():
                            p.error(f"{s}/{ev['id']}: missing entry {entry}")
                    jobs.append((s, ev))
        with ThreadPoolExecutor(a.jobs) as ex:
            results = list(ex.map(lambda j: run_eval(*j, work, a, settings), jobs))
    lines = [f"model: {a.model}  evals: {len(results)}  claude calls: {CALLS}  wall: {time.time()-t0:.0f}s"]
    tp = tt = 0
    for s in suites:
        rs = [r for r in results if r["suite"] == s]
        pp, tt_s = sum(e["passed"] for r in rs for e in r["expectations"]), sum(len(r["expectations"]) for r in rs)
        tp, tt = tp + pp, tt + tt_s
        lines.append(f"{s}: {pp}/{tt_s}")
    lines.append(f"TOTAL: {tp}/{tt}")
    lines.append("failed expectations:")
    for r in results:
        for e in r["expectations"]:
            if not e["passed"]:
                lines.append(f"- {r['suite']}/{r['id']} {r['name']}: {e['text']}"
                             + (f"  [ERROR: {r['error']}]" if r["error"] else ""))
    (a.out / "summary.txt").write_text("\n".join(lines) + "\n")
    print("\n".join(lines))
    sys.exit(0 if tp == tt else 1)


if __name__ == "__main__":
    main()
