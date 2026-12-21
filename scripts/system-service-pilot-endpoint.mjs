// Copyright The Dalan Contributors
// SPDX-License-Identifier: Apache-2.0
// Opt-in pilot fixture; no product entry point imports this module.
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {lstatSync,realpathSync} from 'node:fs';
import {createConnection,createServer} from 'node:net';
import {dirname,isAbsolute} from 'node:path';

const PY='/usr/bin/python3';
const CHECK=`import socket,struct,sys
try:
    with socket.socket(fileno=3) as s:
        if s.family != socket.AF_UNIX:
            sys.exit(2)
        cred=s.getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,12)
        uid=struct.unpack('=iII',cred)[1]
        sys.exit(0 if uid==int(sys.argv[1]) else 1)
except (OSError,ValueError,AttributeError,struct.error):
    sys.exit(2)
`;
const MAX_FRAME=2048;
const credentials={match:'match',wrong:'wrong',unreadable:'unreadable'};
const bad=reason=>({ok:false,reason});

function trustedInterpreter() {
  if(process.platform!=='linux')return false;
  try {
    const target=realpathSync(PY),st=lstatSync(target);
    if(!st.isFile()||st.uid!==0||(st.mode&0o022)!==0)return false;
    for(let dir=dirname(target);;dir=dirname(dir)) {
      const parent=lstatSync(dir);
      if(!parent.isDirectory()||parent.uid!==0||(parent.mode&0o022)!==0)return false;
      if(dir===dirname(dir))return true;
    }
  } catch {return false;}
}

/** The paused accepted socket is duplicated to fd 3 by public Node stdio Stream passing. */
export function checkKernelUid(socket,uid) {
  if(!Number.isSafeInteger(uid)||uid<0||!trustedInterpreter())return Promise.resolve(credentials.unreadable);
  return new Promise(resolve=>{
    let child;
    try {
      child=spawn(PY,['-I','-S','-c',CHECK,String(uid)],{
        stdio:['ignore','ignore','ignore',socket],env:{},timeout:1000,killSignal:'SIGKILL',
      });
    } catch {resolve(credentials.unreadable);return;}
    child.once('error',()=>resolve(credentials.unreadable));
    child.once('close',(code,signal)=>resolve(signal===null?
      code===0?credentials.match:code===1?credentials.wrong:credentials.unreadable:credentials.unreadable));
  });
}

export function decideAdmission(role,request,selection,peer) {
  // An identity is an enrollment label, not caller-supplied evidence of UID.
  if(peer===credentials.wrong)return bad('peer_uid_mismatch');
  if(peer!==credentials.match)return bad('peer_credentials_unreadable');
  if(!request||request.role!==role)return bad('wrong_role_socket');
  if(typeof selection?.identity!=='string'||typeof request.identity!=='string'||request.identity!==selection.identity)
    return bad('enrolled_identity_mismatch');
  if(!Number.isSafeInteger(selection.epoch)||!Number.isSafeInteger(request.epoch)||request.epoch!==selection.epoch)
    return bad('stale_selection_epoch');
  const grant=selection.grants?.[role];
  if(!grant||typeof grant.id!=='string'||typeof request.grant!=='string'||request.grant!==grant.id)
    return bad('role_grant_mismatch');
  return {ok:true};
}

function frame(socket) {
  return new Promise((resolve,reject)=>{
    let chunks=[],length=0;
    const fail=()=>{cleanup();reject(new Error('private endpoint frame unavailable'));};
    const cleanup=()=>{socket.off('data',read);socket.off('end',fail);socket.off('timeout',fail);socket.off('close',fail);socket.pause();};
    const read=chunk=>{
      length+=chunk.length;
      if(length>MAX_FRAME){fail();return;}
      chunks.push(chunk);
      const whole=Buffer.concat(chunks);
      const end=whole.indexOf(10);
      if(end===-1)return;
      cleanup();
      try {
        if(end!==whole.length-1)throw new Error();
        resolve(JSON.parse(whole.subarray(0,end).toString('utf8')));
      } catch {reject(new Error('private endpoint frame invalid'));}
    };
    socket.on('data',read);
    socket.once('end',fail);socket.once('timeout',fail);socket.once('close',fail);
    socket.resume();
  });
}

/** A single request per socket. No cached admission and no filesystem or Store write. */
export function listenPilot({role,path,readSelection,readPeer=checkKernelUid}) {
  if(!['owner','t3'].includes(role)||!isAbsolute(path))throw new Error('invalid pilot endpoint');
  let inFlight=0;
  const server=createServer({pauseOnConnect:true},socket=>{
    socket.on('error',()=>socket.destroy());
    socket.setTimeout(2500,()=>socket.destroy());
    if(inFlight>=8){socket.destroy();return;}
    inFlight++;
    void (async()=>{
      let result;
      try {
        const before=readSelection();
        const uid=before?.grants?.[role]?.uid;
        const peer=await readPeer(socket,uid);
        if(socket.destroyed)return;
        if(peer!==credentials.match) {
          result=decideAdmission(role,null,null,peer);
        } else {
          const request=await frame(socket);
          const after=readSelection();
          // The fd decision cannot speak for an enrollment that changed while the request was in flight.
          result=before?.identity!==after?.identity?bad('enrolled_identity_mismatch'):
            before?.epoch!==after?.epoch?bad('stale_selection_epoch'):
            uid!==after?.grants?.[role]?.uid?bad('peer_uid_mismatch'):
            decideAdmission(role,request,after,peer);
        }
      } catch {result=bad('peer_credentials_unreadable');}
      finally {
        inFlight--;
        if(result&&!socket.destroyed)socket.end(JSON.stringify(result)+'\n');
      }
    })();
  });
  server.listen({path,readableAll:false,writableAll:false});
  return server;
}

/** There is deliberately no alternative address, and fixed path/identity/role beat caller options. */
export async function requestPilot({path,identity,role,epoch,grant,serverUid},readServer=checkKernelUid) {
  if(typeof identity!=='string'||typeof path!=='string'||!isAbsolute(path)||!['owner','t3'].includes(role)||
    !Number.isSafeInteger(serverUid)||serverUid<0)return bad('invalid_pinned_endpoint');
  const socket=createConnection({path});
  socket.pause();
  socket.on('error',()=>socket.destroy());
  socket.setTimeout(2500,()=>socket.destroy());
  try {
    await once(socket,'connect',{signal:AbortSignal.timeout(2500)});
    // Production enrollment must independently protect the pinned path against same-UID replacement.
    // Even in the fixture, prove the connected peer's UID before disclosing the grant.
    if(await readServer(socket,serverUid)!==credentials.match)return bad('server_peer_unverified');
    const reply=frame(socket);
    socket.write(JSON.stringify({identity,role,epoch,grant})+'\n');
    return await reply;
  } catch {return bad('pinned_endpoint_unavailable');}
  finally {socket.destroy();}
}
