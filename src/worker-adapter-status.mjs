import {ADAPTER_QUALIFICATIONS} from './execution.mjs';

// Owner by-worker status projection only. The calling registry supplies
// observed metadata from its qualified side. This never grants a capability.
export function workerAdapterStatus({adapter,registration,known=ADAPTER_QUALIFICATIONS}={}){
  const name=typeof adapter==='string'&&Object.hasOwn(known,adapter)?adapter:null;
  const registered=name!==null&&registration?.adapter===name&&registration.registered===true;
  const version=registered&&typeof registration?.negotiated_version==='string'&&
    /^[0-9]+(?:\.[0-9]+){1,2}$/.test(registration.negotiated_version)?registration.negotiated_version:null;
  const readiness=registered&&version&&registration.qualification_readiness==='ready'?'ready':
    registered&&registration.qualification_readiness==='unqualified'?'unqualified':'unknown';
  return {adapter:name,registered,negotiated_version:version,qualification_readiness:readiness};
}
