import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { field, json, object, type Bead } from './bd.ts';
import { CommandError, git, run, usage } from './exec.ts';
import { assertValidRef } from './git-repo.ts';
import { refused } from './launch.ts';

export const sha = /^[0-9a-f]{40}$/;

export async function commit(cwd: string, ref: string): Promise<string> {
  if (!ref || ref.startsWith('-')) usage(`not a commit: ${ref}`);
  try { return (await git(['--no-replace-objects', 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], { cwd })).trim(); }
  catch (error) { if (error instanceof CommandError) refused(`not a commit: ${ref}`, { error: 'invalid_commit' }); throw error; }
}

/** HEAD refers to the source checkout, not the worker or detached reviewer. */
export async function sourceRef(repo: string, ref: string): Promise<string> {
  if (ref !== 'HEAD') return ref;
  try { return (await git(['symbolic-ref', '--quiet', 'HEAD'], { cwd: repo })).trim(); }
  catch (error) {
    if (error instanceof CommandError && error.code === 1) return commit(repo, ref);
    throw error;
  }
}

export async function reviewBase(cwd: string, ref: string, head: string): Promise<string> {
  if (!ref || ref.startsWith('-')) refused(`invalid review base ref: ${ref}`, { error: 'invalid_review_base' });
  const tracking = ref.replace(/^refs\/remotes\//, '');
  const remotes = tracking.includes('/') ? (await git(['remote'], { cwd })).trim().split('\n') : [];
  const remote = remotes.find((name) => name && tracking.startsWith(`${name}/`));
  let tip: string;
  if (remote) {
    const branch = `refs/heads/${tracking.slice(remote.length + 1)}`;
    try {
      // Validate a source ref, not a refspec: a colon could supply a destination.
      assertValidRef(branch);
      await git(['fetch', '--no-tags', '--no-prune', '--no-prune-tags', '--no-recurse-submodules', '--refmap=', '--', remote, branch], { cwd });
    } catch (error) {
      if (error instanceof CommandError) refused(`cannot fetch review base ${ref}: ${error.message}`, { error: 'review_base_fetch_failed' });
      throw error;
    }
    tip = await commit(cwd, 'FETCH_HEAD');
  } else {
    tip = await commit(cwd, ref);
  }
  try { return (await git(['--no-replace-objects', 'merge-base', tip, head], { cwd })).trim(); }
  catch (error) {
    if (error instanceof CommandError && error.code === 1) refused(`no merge base between ${ref} and ${head}`, { error: 'no_merge_base' });
    throw error;
  }
}

export type Landing = { readonly head: string; readonly sha: string; readonly target: string; readonly baseOid: string };
export type ReviewProof = { readonly env: () => Promise<NodeJS.ProcessEnv>; readonly landing?: Landing };

function preLandingRef(ref: string, { head, sha: merge, target, baseOid }: Landing) {
  if (![target, 'origin/' + target, 'refs/heads/' + target, 'refs/remotes/origin/' + target].includes(ref)) return ref;
  if (merge !== head) return merge + '^1';
  if (!sha.test(baseOid) || baseOid === head) refused('missing pre-landing base', { error: 'review_held' });
  return baseOid;
}

export async function unseen(repo: string, head: string, previous: Bead, proof?: ReviewProof) {
  const ref = field(previous.metadata, 'review_base_ref');
  const covered = field(previous.metadata, 'review_head');
  const oldBase = field(previous.metadata, 'review_base');
  if (!ref && !previous.metadata['review_task'] && sha.test(covered)) {
    return { from: covered, base: '', changed: covered !== head, conflicts: [], reason: 'No recorded target; compare against the last reviewed commit.', covered };
  }
  if (!ref) return { from: '', base: '', changed: true, conflicts: [], reason: 'No recorded target; review in full.', covered };
  if (ref.startsWith('-')) refused('invalid review base ref', { error: 'invalid_review_base' });
  const env = await proof?.env();
  const target = proof?.landing ? preLandingRef(ref, proof.landing) : ref;
  const base = env ? (await git(['--no-replace-objects', 'merge-base', target, head], { cwd: repo, env })).trim()
    : await reviewBase(repo, await sourceRef(repo, ref), head);
  if (proof?.landing?.sha === head && target === proof.landing.baseOid && base !== target) {
    refused('fast-forward base is not an ancestor of the PR head', { error: 'review_held' });
  }
  const out = await mkdtemp(join(tmpdir(), 'orch-review-'));
  try {
    const scope = json(await run(process.env['ORCH_REVIEW_DIFF'] ?? 'review-diff.sh', [repo, '--base', base, '--compare', head, '--out', out,
      ...(covered ? ['--last-reviewed', covered] : []), ...(oldBase ? ['--reviewed-base', oldBase] : [])], env ? { env } : {}), 'review-diff');
    if (!object(scope) || typeof scope['from'] !== 'string' || !sha.test(scope['from']) || !Array.isArray(scope['conflicts']) || !scope['conflicts'].every((path: unknown) => typeof path === 'string') || !Array.isArray(scope['files'])) {
      refused('review-diff returned no range', { error: 'review_range_missing' });
    }
    return { from: scope['from'], base, conflicts: scope['conflicts'], changed: scope['files'].length > 0, reason: typeof scope['reason'] === 'string' ? scope['reason'] : '', covered };
  } finally { await rm(out, { recursive: true, force: true }); }
}
