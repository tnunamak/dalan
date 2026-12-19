import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { readJsonPrivate, writeJsonPrivate } from '../integrations/t3/acp-kit/src/session-store.mjs';
import { withPrivateStateLock } from './private-state-transaction.mjs';

const key = value => createHash('sha256').update(value).digest('hex');
const operationOf = intent => intent.operation ?? intent.bridge ?? 'legacy';
const identity = (a,b) => !!a&&!!b&&a.intent.rid===b.intent.rid&&a.operation===b.operation;

// The legacy name remains usable and takes the first record. Other jobs in
// the same session use a separate slot; neither a late reply nor a remove
// can operate on a slot without matching both the job and operation.
export function createCancellationLocator(file) {
  const lock=`${file}.lock`;
  const slot=rid=>`${file}.${key(rid)}`;
  const marker=handle=>`${file}.legacy-${key(JSON.stringify([handle.intent.rid,handle.operation]))}`;
  function read(rid) {
    const primary=readJsonPrivate(file);
    if(typeof rid!=='string')return null;
    const found=primary?.rid===rid?{file,intent:primary}:{file:slot(rid),intent:readJsonPrivate(slot(rid))};
    if(!found.intent)return null;
    if(found.intent.rid!==rid)throw new Error('saved cancellation does not name the requested job');
    const handle={...found,operation:operationOf(found.intent)};
    return {...handle,legacy:readJsonPrivate(marker(handle))?.operation===handle.operation};
  }
  function persist(target,rid,intent) {
    if(!intent||intent.rid!==rid)throw new Error('cancellation update changed its job');
    try { writeJsonPrivate(target,intent); }
    catch(error) { error.fromIntentWrite=true; throw error; }
    return read(rid);
  }
  function current(expected) {
    const found=read(expected.intent.rid);
    return identity(found,expected)?found:null;
  }
  return {
    read,
    begin(rid,select,check=()=>true) { return withPrivateStateLock(lock,()=>{
      if(!check())return null;
      const found=read(rid),next=select(found?.intent??null);
      if(found&&next===found.intent)return found;
      const target=found?.file??(readJsonPrivate(file)?slot(rid):file);
      return persist(target,rid,{...next,operation:randomUUID()});
    }); },
    replace(expected,change,{newOperation=false}={}) { return withPrivateStateLock(lock,()=>{
      const found=current(expected);
      if(!found)return null;
      const next=change(found.intent);
      return persist(found.file,found.intent.rid,{...next,operation:newOperation?randomUUID():found.operation});
    }); },
    markLegacy(expected) { return withPrivateStateLock(lock,()=>{
      const found=current(expected);
      if(!found)return null;
      // This independent marker can succeed even if rewriting the locator is
      // blocked. Never serialize an old in-memory session into the session file.
      writeJsonPrivate(marker(found),{operation:found.operation});
      return {...found,legacy:true};
    }); },
    remove(expected,check=()=>true) { return withPrivateStateLock(lock,()=>{
      const found=check()&&expected&&current(expected);
      if(!found)return false;
      fs.rmSync(found.file,{force:true});
      fs.rmSync(marker(found),{force:true});
      return true;
    }); },
  };
}
