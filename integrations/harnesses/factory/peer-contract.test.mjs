import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFileSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
const root=join(import.meta.dirname,'..');
const shared=process.env.DALAN_HARNESS_SHARED_FIXTURE??join(root,'shared');
const contract=JSON.parse(readFileSync(join(shared,'contract.json')));
assert.match(readFileSync(join(shared,'SKILL.md'),'utf8'),/^name: dalan$/m);
for(const [kind,profile,mcp] of [
  ['factory','.factory/droids/dalan.md','.factory/mcp.json'],
  ['cursor','.cursor/agents/dalan.md','.cursor/mcp.json'],
  ['copilot','.github/agents/dalan.agent.md','config/mcp-config.json'],
])test(kind+' local profile and approved Dalan-only MCP entry',()=>{
  const path=join(root,kind,profile), body=readFileSync(path,'utf8');
  assert.deepEqual(readdirSync(join(path,'..')),[profile.split('/').at(-1)]);
  assert.match(body,/^name: dalan$/m);
  assert.match(body,/shared Dalan skill/);
  assert.match(body,/approved|authorized/i);
  assert.match(body,/report\.result/);
  assert.doesNotMatch(body.split('---')[1],/hooks|command:|permissionMode/);
  const cfg=JSON.parse(readFileSync(join(root,kind,mcp)));
  assert.deepEqual(Object.keys(cfg.mcpServers),[contract.type]);
  const server=cfg.mcpServers.dalan;
  assert.equal(server.command,'dalan');assert.deepEqual(server.args,['mcp']);
  assert.equal(server.url,undefined);
  // The packaged agent uses tools that the short list hides, so its entry asks for the full list, and sets nothing else.
  assert.deepEqual(server.env,{DALAN_TOOLS:'full'});
  if(kind==='factory'){assert.deepEqual(server.enabledTools,contract.tools);assert.match(body,/Task\.resume/);}
  if(kind==='copilot')assert.deepEqual(server.tools,contract.tools);
  const readme=readFileSync(join(root,kind,'README.md'),'utf8');
  assert.match(readme,/\.\.\/shared\/SKILL\.md/);
  assert.match(readme,/qualif|measured/i);
});
