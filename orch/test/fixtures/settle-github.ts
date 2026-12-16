import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterAll } from 'bun:test';
import type { ToolFake } from '../../src/exec.ts';
import { ghTool, type Github } from './settle-gh-tool.ts';
import { actor, type agentFixture, type agentHarness } from './agent.ts';

export const url = 'https://github.com/fixture/target/pull/7';

// Either tier's agent fixture; `tools` (agentHarness) also gets the in-process gh.
type Host = Pick<ReturnType<typeof agentFixture>, 'dir' | 'bin' | 'repo' | 'wt' | 'git' | 'bd'> & { readonly tools?: Map<string, ToolFake> };

/** Seed the persisted dispatch binding for fixtures that start from a claimed task. */
export function bindFixtureCheckout(f: Host, bead: string) {
  const identity = randomUUID();
  const gitFile = readFileSync(join(f.wt, '.git'), 'utf8').trim();
  const admin = gitFile.startsWith('gitdir: ') ? gitFile.slice(8).trim() : f.git(f.wt, 'rev-parse', '--absolute-git-dir');
  writeFileSync(join(admin, 'orch-checkout-identity'), `${bead} ${identity}`);
  f.bd(['update', bead, '--set-metadata', `checkout_identity=${identity}`]);
}

let seededOrigin: string | undefined;
afterAll(() => {
  if (seededOrigin) rmSync(seededOrigin, { recursive: true, force: true });
  seededOrigin = undefined;
});

function wireOrigin(f: Host, remote: string, configPrefix?: string) {
  const source = 'git@github.com:fixture/target.git';
  // Real upload/receive-pack against a bare repo; inline /bin/sh avoids fresh executable scan overhead per test.
  const sq = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
  const script = `r=$1; shift; for c do :; done; case "$c" in "git-upload-pack 'fixture/target.git'") exec git-upload-pack "$r" ;; "git-receive-pack 'fixture/target.git'") exec git-receive-pack "$r" ;; *) exit 1 ;; esac`;
  const ssh = `/bin/sh -c ${sq(script)} _ ${sq(remote)}`;
  const section = `[remote "origin"]\n\turl = ${source}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[core]\n\tsshCommand = "${ssh.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"\n`;
  if (configPrefix !== undefined) writeFileSync(join(f.repo, '.git', 'config'), `${configPrefix}${section}`);
  else appendFileSync(join(f.repo, '.git', 'config'), section);
  return source;
}

function wireGh(f: Host, remote: string) {
  const db: Github = { prs: {} };
  const file = join(f.dir, 'github.json');
  const save = () => writeFileSync(file, JSON.stringify(db)); save();
  if (f.tools && !process.env['ORCH_TEST_BIN']) {
    f.tools.set('gh', ghTool(file, realpathSync(f.repo), remote));
  } else {
    writeFileSync(join(f.bin, 'gh'), `#!${process.execPath}
import { ghTool } from ${JSON.stringify(new URL('./settle-gh-tool.ts', import.meta.url).href)};
const args = process.argv.slice(2);
const { code, stdout, stderr } = ghTool(${JSON.stringify(file)}, ${JSON.stringify(realpathSync(f.repo))}, ${JSON.stringify(remote)})(args, { cwd: process.cwd(), env: process.env });
if (code === 0 && args[0] === 'pr' && args[1] === 'view' && process.env.SETTLE_INTERRUPT === '1') {
  process.kill(process.ppid, 'SIGTERM');
  // Keep the request in flight until the CLI drains the cancelled process group.
  setInterval(() => {}, 60_000);
} else {
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  process.exitCode = code;
}
`, { mode: 0o755 });
  }
  return { db, save };
}

export function github(f: Host, seed = false) {
  const remote = join(f.dir,'origin.git');
  if (seed && seededOrigin) cpSync(join(seededOrigin, 'remote'), remote, { recursive: true });
  else {
    mkdirSync(remote);
    f.git(remote,'init','--bare','-q');
    f.git(remote,'config','core.fsync','none');
    f.git(remote,'config','gc.auto','0');
  }
  const source = wireOrigin(f, remote);
  if (seed) {
    // Reap starts every case with the same published main and feature, copied before any case mutates them.
    const tracking = join(f.repo, '.git', 'refs', 'remotes');
    if (seededOrigin) cpSync(join(seededOrigin, 'tracking'), tracking, { recursive: true });
    else {
      f.git(f.repo, 'push', '-q', 'origin', 'main', 'feature');
      seededOrigin = mkdtempSync(join(tmpdir(), 'orch-seeded-origin-'));
      cpSync(remote, join(seededOrigin, 'remote'), { recursive: true });
      cpSync(tracking, join(seededOrigin, 'tracking'), { recursive: true });
    }
  }
  return { remote, source, ...wireGh(f, remote) };
}

let seededSettlement: { readonly dir: string; readonly tip: string; readonly wtName: string } | undefined;
afterAll(() => {
  if (seededSettlement) rmSync(seededSettlement.dir, { recursive: true, force: true });
  seededSettlement = undefined;
});

function hasRef(gitDir: string, branch: string): boolean {
  if (existsSync(join(gitDir, 'refs', 'heads', branch))) return true;
  const packed = join(gitDir, 'packed-refs');
  return existsSync(packed) && readFileSync(packed, 'utf8').includes(` refs/heads/${branch}\n`);
}

/** `release` is the task definition's `release:` line value; pass `false` for a task that declares no release contract. */
export async function setupSettlement<F extends ReturnType<typeof agentFixture> | ReturnType<typeof agentHarness>>(f: F, { pr = true, release = 'none' as string | false } = {}) {
  const name = 'w-topic', bead = f.create(name);
  if (release !== false) f.bd(['update', bead, '--description', `release: ${release}`]);
  let tip: string;
  let host: ReturnType<typeof github>;
  if (seededSettlement) {
    // Copy pre-committed and pre-pushed repo/worktree/remote state, then rewrite absolute worktree links.
    rmSync(join(f.repo, '.git'), { recursive: true, force: true });
    rmSync(f.wt, { recursive: true, force: true });
    cpSync(join(seededSettlement.dir, 'repo-git'), join(f.repo, '.git'), { recursive: true });
    cpSync(join(seededSettlement.dir, 'wt'), f.wt, { recursive: true });
    const realRepo = realpathSync(f.repo), realWt = realpathSync(f.wt);
    const wtAdmin = join(realRepo, '.git', 'worktrees', seededSettlement.wtName);
    writeFileSync(join(realWt, '.git'), `gitdir: ${wtAdmin}\n`);
    writeFileSync(join(wtAdmin, 'gitdir'), `${join(realWt, '.git')}\n`);
    const remote = join(f.dir, 'origin.git');
    cpSync(join(seededSettlement.dir, 'remote'), remote, { recursive: true });
    const baseConfig = readFileSync(join(f.repo, '.git', 'config'), 'utf8').replace(/\n\[remote "origin"\][\s\S]*$/, '\n');
    const source = wireOrigin(f, remote, baseConfig);
    host = { remote, source, ...wireGh(f, remote) };
    tip = seededSettlement.tip;
    bindFixtureCheckout(f, bead);
  } else {
    host = github(f);
    f.git(f.repo, 'push', '-q', 'origin', 'main');
    writeFileSync(join(f.wt, 'feature.txt'), 'feature');
    f.git(f.wt, 'add', 'feature.txt'); f.git(f.wt, 'commit', '-qm', 'feature');
    tip = f.git(f.wt, 'rev-parse', 'HEAD');
    f.git(f.wt, 'push', '-q', 'origin', 'feature');
    const wtName = basename(readFileSync(join(f.wt, '.git'), 'utf8').trim().slice(8));
    const cacheDir = mkdtempSync(join(tmpdir(), 'orch-seeded-settlement-'));
    cpSync(join(f.repo, '.git'), join(cacheDir, 'repo-git'), { recursive: true });
    cpSync(f.wt, join(cacheDir, 'wt'), { recursive: true });
    cpSync(host.remote, join(cacheDir, 'remote'), { recursive: true });
    seededSettlement = { dir: cacheDir, tip, wtName };
    bindFixtureCheckout(f, bead);
  }
  f.bd(['comments', 'add', bead, `event=dispatched agent=${name} terminal=addr-${name} kind=pi result=working`, '--actor', actor]);
  const term = f.terminal(name, bead); f.save(term);
  const prState = {url,state:'OPEN',headRefOid:tip,baseRefName:'main',mergeCommit:{oid:tip}};
  host.db.prs[url] = prState; host.save();
  const report = f.input('Opened the PR; checks passed.');
  const worker = { HC_TERMINAL_ID: term.address, BEADS_ACTOR: name, ORCH_BEAD: bead };
  await f.run(['worker', 'report', ...(pr ? ['--kind', 'pr-opened', '--pr', url] : ['--kind', 'done']), '--head', tip, '--file', report], worker);
  const squash = () => {
    f.git(f.repo, 'merge', '-q', '--squash', 'feature'); f.git(f.repo, 'commit', '-qm', 'feature (#7)');
    const sha = f.git(f.repo, 'rev-parse', 'HEAD'); f.git(f.repo, 'push', '-q', 'origin', 'main');
    Object.assign(prState, { state: 'MERGED', mergeCommit:{oid:sha}, mergedAt: new Date().toISOString() }); host.save();
    return sha;
  };
  const status = () => (JSON.parse(f.bd(['show', bead, '--json'])) as { status: string }[])[0]?.status;
  const upstream = (branch: string) => hasRef(host.remote, branch);
  return { ...f, host, prState, name, bead, tip, squash, status, upstream };
}
