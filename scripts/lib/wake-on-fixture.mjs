// Turns wake on for a scratch bridge through its real owner routes, the way an owner does (docs/clients/claude-code.md "Wake on
// result"): a Claude Code session record whose settings allow the recover tool (what the SessionStart hook writes), a sealed policy
// with the caps the test needs (`dalan wake policy`), a same-UID pairing (`dalan wake pair`; the runner is the real
// src/w2-wake-runner.mjs), a W2.4 pass recorded for each part (`dalan wake w24 record`) and `dalan wake on`. A T3 result or question
// starts a turn in the requester's thread, so it is a wake (v3:61, 64) and needs all of this before T3 sees it.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { adminSocketPath } from '../../src/admin-socket.mjs';
import { defaultPath } from '../../src/paths.mjs';
import { recordSession } from '../../src/wake.mjs';
import { W24_PARTS } from '../../src/w2-route-qualification.mjs';

const RECOVER_RULE='mcp__plugin_dalan_dalan__dalan_work_recover';

function post(socketPath,route,payload,headers) {
  return new Promise((resolve,reject)=>{
    const body=JSON.stringify(payload);
    const req=http.request({socketPath,path:route,method:'POST',headers:{...headers,'content-type':'application/json','content-length':Buffer.byteLength(body)}},res=>{
      let text=''; res.on('data',b=>text+=b);
      res.on('end',()=>{ try { resolve({status:res.statusCode,body:JSON.parse(text)}); } catch(error) { reject(error); } });
    });
    req.setTimeout(30000,()=>req.destroy(new Error('wake fixture admin timeout'))); req.on('error',reject); req.end(body);
  });
}

/** `home` is the bridge's HOME (legacy dot-bridge layout). `caps` is the policy's {chain,binding24h,owner24h}: set them to fit
 *  how many sends the test makes. `clarify` also turns on wakes for questions. Resolves the `dalan wake on` answer. */
export async function turnWakeOn({home,caps,clarify=false,timeZone='UTC'}) {
  const operatorKey=fs.readFileSync(defaultPath(home,'.config/dot-bridge','operator.key'),'utf8').trim();
  const dataDir=defaultPath(home,'.local/share/dot-bridge');
  const socketPath=adminSocketPath(dataDir);
  const configDir=path.join(home,'wake-claude-config');
  fs.mkdirSync(configDir,{recursive:true});
  fs.writeFileSync(path.join(configDir,'settings.json'),JSON.stringify({enabledPlugins:{'dalan@dalan-local':true},permissions:{allow:[RECOVER_RULE]}}));
  recordSession(dataDir,{pid:process.pid,sessionId:randomUUID(),configDir,env:{HOME:home}});
  const step=async(name,payload)=>{
    const response=await post(socketPath,`/w2/wake/${name}`,payload,{'x-operator-key':operatorKey});
    if(response.status!==200||response.body?.ok!==true) throw new Error(`wake ${name} refused: ${JSON.stringify(response)}`);
    return response.body;
  };
  await step('policy',{time_zone:timeZone,quiet:[],...(caps?{caps}:{})});
  await step('pair',{isolation:'same-uid'});
  for(const route of ['harness:claude','harness:claude:clarify']) for(const part of W24_PARTS) await step('w24',{route,part,evidence_ref:`fixture-w24-${route}-${part}`});
  return step('on',{clarify});
}
