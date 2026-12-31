import { randomUUID } from 'node:crypto';
import fs, { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { json, object } from './bd.ts';
import type { BeadId } from './bd.ts';
import { CommandError, executable, home, git } from './exec.ts';
import { refuse as refused } from './activity.ts';
import { run } from './exec.ts';

export async function present(path: string) {
  try { return await fs.lstat(path); }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Pure JS equivalent of `git check-ref-format <ref>` (git-check-ref-format(1)). */
export function assertValidRef(ref: string): void {
  if (!ref || ref.startsWith('/') || ref.endsWith('/') || ref.endsWith('.') || ref === '@'
    || /[\x00-\x1f\x7f ~^:?*[\\]|\/\/|\.\.|@\{/.test(ref)) refused(`invalid ref format: ${ref}`, 1, { error: 'invalid_git_ref' });
  const parts = ref.split('/');
  if (parts.length < 2 || parts.some((p) => !p || p.startsWith('.') || p.endsWith('.lock'))) {
    refused(`invalid ref format: ${ref}`, 1, { error: 'invalid_git_ref' });
  }
}

/** The main checkout behind any linked worktree. */
export async function sourceCheckout(cwd: string): Promise<string> {
  const [common, top] = (await git(['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel'], { cwd })).trimEnd().split('\n');
  if (!common || !top) refused('cannot resolve source checkout', 1, { error: 'source_checkout_unresolved' });
  const repo = await realpath(dirname(common));
  if (await realpath(top) === repo) return repo;
  if (await realpath((await git(['rev-parse', '--show-toplevel'], { cwd: repo })).trimEnd()) !== repo) refused('cannot resolve source checkout', 1, { error: 'source_checkout_unresolved' });
  return repo;
}

/** `~/.herdr/worktrees/<repo>`, outside the source checkout. */
export async function worktreeRoot(repo: string): Promise<string> {
  const root = join(await realpath(home()), '.herdr', 'worktrees', basename(repo));
  const rel = relative(repo, root);
  if (!rel || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))) refused('worktree must be outside the source checkout', 1, { error: 'worktree_inside_source' });
  for (const path of [dirname(dirname(root)), dirname(root), root]) {
    const entry = await present(path);
    if (entry && !entry.isDirectory()) refused(`not a worktree directory: ${path}`, 1, { error: 'invalid_worktree_directory' });
  }
  return root;
}

export async function worktrees(repo: string) {
  const output = await git(['worktree', 'list', '--porcelain', '-z'], { cwd: repo });
  return output.split('\0\0').flatMap((entry) => {
    const [path, ...fields] = entry.split('\0');
    if (!path?.startsWith('worktree ')) return [];
    return [{ path: path.slice(9), branch: fields.find((item) => item.startsWith('branch '))?.slice(7), detached: fields.includes('detached') }];
  });
}

/** Checks out `head` without a branch, repository hooks or replacement objects. */
export async function addDetachedCheckout(repo: string, path: string, head: string): Promise<void> {
  await git(['--no-replace-objects', '-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '-q', '--detach', '--', path, head], { cwd: repo });
}

async function checkoutMarker(cwd: string) {
  return join((await git(['rev-parse', '--absolute-git-dir'], { cwd })).trimEnd(), 'orch-checkout-identity');
}

async function readCheckoutIdentity(marker: string, bead: BeadId) {
  const entry = await present(marker);
  if (!entry) return undefined;
  if (!entry.isFile()) refused('invalid checkout identity marker', 1, { error: 'invalid_checkout_marker' });
  const [owner, identity, ...extra] = (await readFile(marker, 'utf8')).split(' ');
  if (owner !== bead || !identity || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(identity) || extra.length) {
    refused('checkout identity marker does not belong to this bead', 1, { error: 'checkout_marker_mismatch' });
  }
  return identity;
}

export async function checkoutIdentity(cwd: string, bead: BeadId) {
  return readCheckoutIdentity(await checkoutMarker(cwd), bead);
}

/** Bind a registered checkout once; never rebind a persisted identity on retry. */
export async function bindCheckoutIdentity(cwd: string, bead: BeadId, expected: unknown): Promise<string> {
  const marker = await checkoutMarker(cwd);
  const existing = await readCheckoutIdentity(marker, bead);
  if (expected !== undefined && (existing === undefined || expected !== existing)) refused('replacement worktree: checkout identity changed', 1, { error: 'checkout_identity_changed' });
  if (existing !== undefined) return existing;
  const identity = randomUUID();
  await writeFile(marker, `${bead} ${identity}`, { flag: 'wx', mode: 0o600 });
  return identity;
}

export async function checkCheckout(repo: string, worktree: string, branch: string): Promise<void> {
  const registered = (await worktrees(repo)).find(({ path }) => path === worktree);
  if (registered?.branch !== `refs/heads/${branch}` || !(await present(worktree))?.isDirectory() || await realpath(worktree) !== worktree
    || await sourceCheckout(worktree) !== repo || (await git(['symbolic-ref', 'HEAD'], { cwd: worktree })).trimEnd() !== registered.branch) {
    refused(`worktree ${worktree} is not bound to ${branch} in ${repo}`, 1, { error: 'worktree_mismatch' });
  }
}

async function allowed(path: string): Promise<boolean> {
  if (!executable('direnv')) return false;
  const status = json(await run('direnv', ['status', '--json'], { cwd: dirname(path) }), 'direnv status');
  const state = object(status) ? status['state'] : undefined;
  const rc = object(state) ? state['foundRC'] : undefined;
  return object(rc) && rc['path'] === path && rc['allowed'] === 0;
}

/** `direnv allow` only when the source `.envrc` is allowed and byte-identical. */
export async function prepareDirenv(repo: string, worktree: string): Promise<void> {
  const target = join(worktree, '.envrc'), original = join(repo, '.envrc');
  const entry = await present(target);
  if (!entry || await allowed(target)) return;
  if (entry.isFile() && (await present(original))?.isFile() && await allowed(original)
    && (await readFile(original)).equals(await readFile(target))) {
    await run('direnv', ['allow', worktree], { cwd: worktree });
    return;
  }
  refused(`direnv approval required for ${worktree}; only the operator may approve it`, 1, { error: 'direnv_approval_required' });
}

export async function provision(repo: string, path: string, plan: { readonly branch: string; readonly base: string }): Promise<void> {
  const { branch, base } = plan, ref = `refs/heads/${branch}`;
  if (!branch || branch.startsWith('-') || branch === 'HEAD' || !base || base.startsWith('-')) refused('worktree needs a branch and base', 1, { error: 'worktree_plan_invalid' });
  assertValidRef(ref);
  const registered = (await worktrees(repo)).find(({ path: existing }) => existing === path);
  if (registered) return checkCheckout(repo, path, branch);
  if (await present(path)) refused(`unregistered path already exists: ${path}`, 1, { error: 'worktree_path_occupied' });
  const baseHead = (await git(['rev-parse', '--verify', '--end-of-options', `${base}^{commit}`], { cwd: repo })
    .catch((error: unknown) => { if (error instanceof CommandError) refused(`base ${base} is not a commit`, 1, { error: 'base_not_commit' }); throw error; })).trimEnd();
  const existing = (await git(['for-each-ref', '--format=%(refname)', ref], { cwd: repo })).split('\n').includes(ref);
  await mkdir(dirname(path), { recursive: true });
  await git(['worktree', 'add', ...(existing ? ['--', path, branch] : ['-b', branch, '--', path, baseHead])], { cwd: repo });
  await checkCheckout(repo, path, branch);
}

export async function sourceOrigins(source: string): Promise<readonly string[]> {
  // Use the source checkout's recorded identity. Transport rewrites (insteadOf) do not authorize another GitHub repository.
  try {
    const raw = await git(['config', '--local', '--null', '--get-all', 'remote.origin.url'], { cwd: source });
    return raw.endsWith('\0') ? raw.slice(0, -1).split('\0') : [];
  } catch (error) {
    if (error instanceof CommandError && (error.code === 1 || error.code === 128)) return [];
    throw error;
  }
}

export function githubRepoOf(origins: readonly string[]): string | undefined {
  const [origin] = origins;
  if (origins.length !== 1 || !origin) return;
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([a-z0-9-]+)\/([a-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(origin);
  if (match?.[1] && match[2] && !['.', '..'].includes(match[2])) return `${match[1]}/${match[2]}`.toLowerCase();
}
