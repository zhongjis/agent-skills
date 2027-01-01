const limited = {id:'quota', url:'u', body:'<!-- This is an auto-generated comment: summarize by coderabbit.ai -->\n<!-- rate_limit_status -->\n\n### Review limit reached\n', createdAt:'2026-12-01T00:00:00Z', author:{login:'coderabbitai[bot]', __typename:'Bot'}};
const active = {id:'running', url:'u', body:'Reviewing', author:{login:'chatgpt-codex-connector', __typename:'Bot'}};
const skipped = {name:'CodeRabbit', slug:'coderabbitai', status:'COMPLETED', conclusion:'SKIPPED'};
const pending = {...skipped, status:'IN_PROGRESS', conclusion:null};

export const botCases = [
  {name:'skipped', comments:[], checks:[skipped], code:0},
  {name:'limited', comments:[limited], checks:[], code:0},
  {name:'active after notice', comments:[limited], checks:[{...pending,name:'AI Review'}], code:4},
  {name:'usage notice', comments:[{...limited,author:active.author,body:"You've reached your Codex usage limits for code reviews."}], checks:[], code:0},
  {name:'completed after notice', comments:[limited], checks:[{...skipped,conclusion:'SUCCESS'}], code:0, bots:{coderabbit:'skipped'}},
  {name:'code review quota', checks:[], code:0, comments:[{
    ...limited, author:active.author,
    body:'Codex usage limits have been reached for code reviews. Please check with the admins of this repo to increase the limits by adding credits.',
  }]},
  {name:'security review quota', checks:[], code:0, comments:[{
    ...limited, author:active.author,
    body:'The account paying for this security review has reached its Codex usage limits. The payer can check the [Codex usage dashboard](...)',
  }]},
  {name:'review limit subject', comments:[{...limited,body:'<!-- summary -->\n### Review limit reached handling changes'}], checks:[], code:4},
  {name:'old limit', comments:[{...limited, createdAt:'2025-01-01T00:00:00Z'}], checks:[], code:4},
  {name:'silent', comments:[active], checks:[], code:3},
  {name:'mixed', comments:[limited,active], checks:[], code:4},
  {name:'required', comments:[limited], checks:[skipped], code:4, required:'CodeRabbit'},
  {name:'collision', comments:[], checks:[skipped, {...skipped,slug:'github-actions',conclusion:'FAILURE'}], required:'CodeRabbit', code:1},
  {name:'limit subject', comments:[{...limited,body:'Rate limit exceeded handling now retries failed API calls.'}], checks:[], code:4},
  {name:'walkthrough', comments:[{...limited,body:'Adds rate limiting middleware. Review in progress.\n> Rate limit exceeded'}], checks:[pending], code:4},
  ...['SKIPPED','NEUTRAL'].map(conclusion => ({name:'required CI ' + conclusion, comments:[],
    checks:[skipped,{...skipped,name:'docs-only',slug:'github-actions',conclusion}], code:0, required:'docs-only'})),
  {name:'approval', comments:[limited], checks:[], code:0},
];
