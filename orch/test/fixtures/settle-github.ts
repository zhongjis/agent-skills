import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { agentFixture } from './agent.ts';

export const url = 'https://github.com/fixture/target/pull/7';

/** Seed the persisted dispatch binding for fixtures that start from a claimed task. */
export function bindFixtureCheckout(f: ReturnType<typeof agentFixture>, bead: string) {
  const identity = randomUUID();
  writeFileSync(join(f.git(f.wt, 'rev-parse', '--absolute-git-dir'), 'orch-checkout-identity'), `${bead} ${identity}`);
  f.bd(['update', bead, '--set-metadata', `checkout_identity=${identity}`]);
}

export function github(f: ReturnType<typeof agentFixture>) {
  const remote = join(f.dir,'origin.git'); mkdirSync(remote); f.git(remote,'init','--bare','-q');
  const source = 'git@github.com:fixture/target.git';
  f.git(f.repo,'remote','add','origin',source);
  // Real upload/receive-pack against a bare repo; keep the origin identity and push URL intact.
  const ssh = join(f.bin,'fixture-ssh');
  writeFileSync(ssh, `#!${process.execPath}
const {spawnSync}=require('node:child_process');
const command=process.argv.at(-1);
if(!["git-upload-pack 'fixture/target.git'", "git-receive-pack 'fixture/target.git'"].includes(command))process.exit(1);
process.exit(spawnSync(command.split(' ')[0],[${JSON.stringify(remote)}],{stdio:'inherit'}).status ?? 1);
`,{mode:0o755});
  f.git(f.repo,'config','core.sshCommand',`'${ssh}'`);
  const db: { prs: Record<string, {url:string;state:string;baseRefName:string;headRefOid:string;mergeCommit:{oid:string} | null}>; tip?: string } = {prs:{}};
  const file = join(f.dir,'github.json');
  const save = () => writeFileSync(file,JSON.stringify(db)); save();
  writeFileSync(join(f.bin,'gh'),`#!${process.execPath}
const {readFileSync}=require('node:fs'), {execFileSync}=require('node:child_process');
const a=process.argv.slice(2), db=JSON.parse(readFileSync(${JSON.stringify(file)}));
if(process.cwd()!==${JSON.stringify(realpathSync(f.repo))}) process.exit(67);
if(a.length===5 && a[0]==='pr' && a[1]==='view' && a[3]==='--json' && a[4]==='url,state,baseRefName,headRefOid,mergeCommit' && db.prs[a[2]]) {
  if (process.env.SETTLE_INTERRUPT === '1') process.kill(process.ppid, 'SIGTERM');
  console.log(JSON.stringify(db.prs[a[2]]));
}
else if(a[0]==='api' && a[1]==='graphql') {
  const pr=db.prs["https://github.com/fixture/target/pull/7"];
  if(!pr || !a.includes('owner=fixture') || !a.includes('name=target')) process.exit(68);
  if(a.includes('number=7')) {
    const detail={...pr,mergeStateStatus:'CLEAN',mergeQueueEntry:null,author:{login:'mine'},comments:{nodes:[]},reviews:{nodes:[]},reviewThreads:{pageInfo:{hasPreviousPage:false},nodes:[]}};
    console.log(JSON.stringify({data:{viewer:{login:'fixture'},repository:{pullRequest:detail}}}));
  } else if(a.includes('--paginate') && a.includes('--slurp') && a.includes('head='+pr.headRefOid)) {
    const node=(name,slug)=>({__typename:'CheckRun',name,status:'COMPLETED',conclusion:'SUCCESS',startedAt:'2026-01-01T00:00:00Z',detailsUrl:'',checkSuite:{app:{slug}}});
    console.log(JSON.stringify([{data:{repository:{object:{oid:pr.headRefOid,statusCheckRollup:{contexts:{pageInfo:{hasNextPage:false},nodes:[node('test','github-actions'),node('Codex','chatgpt-codex-connector')]}}}}}}]));
  } else process.exit(68);
}
else if(a[0]==='api' && a[1]==='repos/fixture/target/rules/branches/main' && a[2]==='--jq') console.log('test');
else if(a[0]==='api' && a[1]==='repos/fixture/target/branches/main/protection/required_status_checks') { console.error('HTTP 404'); process.exit(1); }
else if(a.length===4 && a[0]==='api' && a[1].startsWith('repos/fixture/target/git/ref/heads/') && a[2]==='--jq' && a[3]==='.object.sha') {
  const segments = a[1].slice('repos/fixture/target/git/ref/heads/'.length).split('/').map(decodeURIComponent);
  if (segments.some(segment => segment.includes('/'))) { console.error('HTTP 404'); process.exit(1); }
  console.log(db.tip ?? execFileSync('git',['--git-dir',${JSON.stringify(remote)},'rev-parse','--verify','refs/heads/'+segments.join('/')],{encoding:'utf8'}).trim());
}
else {console.error('unexpected gh: '+JSON.stringify(a));process.exit(68)}
`,{mode:0o755});
  return {remote,source,db,save};
}
