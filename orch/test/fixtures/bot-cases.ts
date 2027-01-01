const limited = {id:'quota', url:'u', body:'Rate limit reached', createdAt:'2026-12-01T00:00:00Z', author:{login:'coderabbitai[bot]', __typename:'Bot'}};
const active = {id:'running', url:'u', body:'Reviewing', author:{login:'chatgpt-codex-connector', __typename:'Bot'}};
const skipped = {name:'CodeRabbit', slug:'coderabbitai', status:'COMPLETED', conclusion:'SKIPPED'};
const pending = {...skipped, status:'IN_PROGRESS', conclusion:null};

export const botCases = [
  {name:'skipped', comments:[], checks:[skipped], code:0},
  {name:'limited', comments:[limited], checks:[{...pending,name:'AI Review'}], code:0},
  {name:'old limit', comments:[{...limited, createdAt:'2025-01-01T00:00:00Z'}], checks:[], code:4},
  {name:'silent', comments:[active], checks:[], code:3},
  {name:'mixed', comments:[limited,active], checks:[], code:4},
  {name:'required', comments:[limited], checks:[skipped], code:4},
  {name:'approval', comments:[limited], checks:[], code:0},
];
