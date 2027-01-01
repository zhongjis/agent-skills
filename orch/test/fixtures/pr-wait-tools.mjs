import * as fs from 'node:fs';
import { basename, dirname, join } from 'node:path';
import assert from 'node:assert/strict';

// Same behavioral fake for in-process orch and the Python parity subprocesses.
export function prWaitTool(tool, a, dir) {
  const fixture = JSON.parse(fs.readFileSync(join(dir, 'github.json'), 'utf8'));
  let stdout = '';
  const print = value => { stdout += `${value}\n`; };
  const out = value => print(JSON.stringify(value));
  const done = (code = 0, stderr = '') => ({ code, stdout, stderr: stderr ? `${stderr}\n` : '' });
  if (tool === 'bd') {
    if (a[0] === 'show') { assert.deepEqual(a, ['show', 'task-1', '--json']); out([fixture.task]); }
    else { assert.deepEqual(a, ['comments', '--json', '--', 'task-1']); out(fixture.reports); }
    return done();
  }
  const log = join(dir, 'calls'), read = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line)) : [];
  const earlier = read();
  fs.appendFileSync(log, JSON.stringify(a) + '\n');
  const prQuery = args => args[0] === 'api' && args[1] === 'graphql' && args.some(arg => arg.startsWith('number='));
  const prCalls = earlier.filter(prQuery).length;
  const steps = fixture.steps || [fixture];
  const i = prCalls - (prQuery(a) ? 0 : 1) - (fixture.retryPr ? 1 : 0);
  const f = steps[Math.max(0, Math.min(i, steps.length - 1))];
  const encoded = encodeURIComponent(f.base);
  const repo = fixture.repo || 'o/r';
  if (a[0] === 'api' && a[1] === 'graphql') {
    const [owner, name] = repo.split('/');
    const args = prQuery(a) ? a.slice(2) : a.slice(4);
    assert.deepEqual(args.slice(2, 6), ['-f', 'owner=' + owner, '-f', 'name=' + name]);
    if (prQuery(a)) {
      assert.deepEqual(args.slice(6), ['-F', 'number=1']);
      if ((fixture.retryPr && prCalls === 0) || f.transientPr) { return done(1, 'gh: Something went wrong (HTTP 503)'); }
      if (f.badPr) { out({}); return done(); }
      const watch = earlier.some(v => v[0] === 'pr' && v[1] === 'view' && v[2] === '1');
      assert.equal(args[1].includes('mergeQueueEntry { state }'), !watch);
      const reviewThreads = { nodes: f.threads.map(thread => ({ ...thread, comments: { nodes: thread.comments } })),
        ...(f.missingPageInfo ? {} : { pageInfo: { hasPreviousPage: f.truncated } }) };
      out({data:{viewer:{login:'me'},repository:{pullRequest:{state:f.state,headRefOid:f.head,url:f.url,
        baseRefName:f.base,baseRef:f.baseOid ? {target:{oid:f.baseOid}} : null,
        author:{login:'mine'},mergeCommit:f.merge ? {oid:f.merge} : null,mergeQueueEntry:f.queue ? {state:f.queue} : null,
        mergeStateStatus:f.mergeState,comments:{nodes:f.comments},reviews:{nodes:f.reviews},reviewThreads}}}});
    } else {
      assert.deepEqual(a.slice(2, 4), ['--paginate', '--slurp']);
      assert.match(args[1], /object\(oid: \$head\)/);
      assert.deepEqual(args.slice(6), ['-f', 'head=' + f.head]);
      const page = (nodes, more) => ({data:{repository:{object:{oid:f.checkHead || f.head,
        statusCheckRollup:{contexts:{nodes, pageInfo:{hasNextPage:f.badCheckPage ? null : more,endCursor:'cursor'}}}}}}});
      out(f.pages.map((rows, i) => page(rows, i + 1 < f.pages.length || f.incomplete === true)));
    }
  } else if (a[0] === 'pr' && a[1] === 'view') {
    if (a[2] === f.url) {
      out({url:f.url,state:f.state,headRefOid:f.head,baseRefName:f.base,isDraft:false,mergeable:'MERGEABLE',reviewDecision:'',autoMergeRequest:null,latestReviews:[]});
      return done();
    }
    assert.deepEqual(a, ['pr','view','1','-R',repo,'--json','number']); out({number:1});
  } else if (a[0] === 'pr' && a[1] === 'checks') {
    assert.deepEqual(a, ['pr','checks','1','-R',repo,'--json','name,bucket,link,description,startedAt']);
    out(f.legacyChecks || f.pages.flat().map(row => ({name: row.name, startedAt: row.startedAt, bucket: row.conclusion === 'SUCCESS' ? 'pass' : 'pending', link: row.detailsUrl, description: ''})));
  } else if (a[0] === 'repo' && a[1] === 'view') {
    assert.deepEqual(a, ['repo','view','--json','nameWithOwner','--jq','.nameWithOwner']); print(repo);
  } else if (a[0] === 'pr' && a[1] === 'diff') {
    assert.deepEqual(a, ['pr','diff','1','-R',repo,'--name-only']); print('src/main.ts');
  } else if (a[0] === 'api' && a[1] === 'repos/' + repo + '/rules/branches/' + encoded) {
    if (a.length === 2) {
      if (f.forbidden) return done(1, 'gh: Forbidden (HTTP 403)');
      out([{type:'required_status_checks', parameters:{required_status_checks:f.required.map(context => ({context}))}}]);
      return done();
    }
    assert.deepEqual(a.slice(2), ['--jq', '.[] | select(.type == "required_status_checks") | .parameters.required_status_checks[].context']);
    if (f.forbidden) { return done(1, 'gh: Forbidden (HTTP 403)'); }
    for (const name of f.required) print(name);
  } else if (a[0] === 'api' && a[1] === 'repos/' + repo + '/branches/' + encoded + '/protection/required_status_checks') {
    assert.deepEqual(a.slice(2), ['--jq', '.contexts[]?, .checks[]?.context']);
    return done(1, 'gh: Not Found (HTTP 404)');
  } else if (a[0] === 'api' && a[1] === 'repos/' + repo + '/branches/' + encoded + '/protection/required_pull_request_reviews') {
    return done(1, 'gh: Not Found (HTTP 404)');
  } else if (a[0] === 'api' && a[1] === '--paginate') {
    assert.deepEqual(a.slice(1,3), ['--paginate','--slurp']);
    const path = 'repos/' + repo + '/actions/' + (f.workflow ? 'workflows/' + f.workflow + '/' : '') + 'runs?head_sha=' + f.merge + '&per_page=100';
    assert.equal(a[3], path);
    const reads = earlier.filter(call => call[3] === path).length;
    out(f.runPages?.[Math.min(reads, f.runPages.length - 1)] ?? [{total_count:0,workflow_runs:[]}]);
  } else if (a[0] === 'api' && a[1].startsWith('repos/' + repo + '/compare/')) {
    assert.equal(a[2], '--jq');
    if (a[3] === '.behind_by') print('1');
    else { assert.equal(a[3], '.files[].filename'); print('src/main.ts\nother.ts'); }
  } else assert.fail('unexpected invocation: ' + JSON.stringify(a));
  return done();
}

export function main(script, args) {
  const { code, stdout, stderr } = prWaitTool(basename(script), args, process.env.ORCH_PR_WAIT_DIR || dirname(script));
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  process.exitCode = code;
}
