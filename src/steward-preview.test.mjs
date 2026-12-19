import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as steward from './steward-git.mjs';

const repo='example/fixture', url='https://github.com/example/fixture.git';
const clone='/fixture/owner-checkout', base='a'.repeat(40), head='b'.repeat(40), tree='c'.repeat(40);
function fixture({urls=[url],auth=false,missing=false}={}) {
  const calls=[];
  let hydrated=!missing;
  const run=(cwd,args,{env})=>{
    calls.push({cwd,args,env});
    const output=stdout=>({status:0,stdout});
    if(args[0]==='config') {
      if(args.includes('--name-only')) return output('remote.origin.url\n');
      return output(urls.join('\0')+'\0');
    }
    if(args.includes('ls-remote')) return auth?{status:128,stderr:'fatal: could not read Username'}:output(base+'\trefs/heads/main\n');
    if(args.includes('--git-common-dir')) return output(clone+'/.git');
    if(args[0]==='init') {fs.mkdirSync(path.join(cwd,'objects/info'),{recursive:true});return output('');}
    if(args[0]==='cat-file')return output('');
    if(args[0]==='rev-list')return output(hydrated?'':('?'+tree+'\n'));
    if(args.includes('fetch')) { hydrated=true;return output(''); }
    if(args[0]==='merge-tree')return output(tree+'\n');
    if(args[0]==='rev-parse')return output(tree);
    return {status:128,stderr:'unexpected inert command'};
  };
  return {calls,run};
}

test('preview reads exact enrolled literal HTTPS only from private scratch',()=>{
  const f=fixture();
  assert.equal(steward.fetchBranchTip({clone,repo,remote:'origin',branch:'main'},f),base);
  const call=f.calls.find(x=>x.args.includes('ls-remote'));
  assert.ok(call);
  assert.notEqual(call.cwd,clone);
  assert.equal(call.args[0],'--git-dir='+call.cwd,'parent checkout config must not control the transport');
  assert.equal(fs.existsSync(call.cwd),false,'private scratch was cleaned');
  for(const required of [url,'protocol.allow=never','protocol.https.allow=always','http.followRedirects=false','credential.helper='])
    assert.ok(call.args.includes(required),required);
  assert.equal(call.env.GIT_TERMINAL_PROMPT,'0');
  assert.equal(Object.hasOwn(call.env,'GIT_ASKPASS'),false);
  assert.equal(Object.hasOwn(call.env,'SSH_AUTH_SOCK'),false);
});

test('preview refuses unknown, ambiguous or credential-dependent routes without any operator secrets',()=>{
  for(const [urls,code] of [
    [['https://github.com/example/other.git'],'steward_preview_route_unqualified'],
    [['unsupported-helper:opaque'],'steward_preview_route_unqualified'],
    [[url,url],'steward_preview_route_unqualified'],
    [['ssh://git@github.com/example/fixture.git'],'steward_preview_credentials_unavailable'],
    [['https://fixture-user@github.com/example/fixture.git'],'steward_preview_credentials_unavailable'],
  ]) {
    const f=fixture({urls});
    assert.throws(()=>steward.baseTipOrNull({clone,repo,remote:'origin',base:'main'},f),{local_code:code});
    assert.ok(f.calls.every(x=>x.args[0]==='config'),'only literal local metadata was requested');
  }
  const f=fixture({auth:true});
  assert.throws(()=>steward.baseTipOrNull({clone,repo,remote:'origin',base:'main'},f),{local_code:'steward_preview_credentials_unavailable'});
});

test('a partial local cache fetches the exact base ref before testing the sealed commits',()=>{
  const f=fixture({missing:true});
  assert.equal(steward.changesOnBase({clone,repo,remote:'origin',base:'main',baseTip:base,number:7,headSha:head},f),true);
  const history=f.calls.map(x=>x.args);
  const index=history.findIndex(args=>args.includes('fetch'));
  assert.ok(index>0);
  assert.ok(history[index].includes('refs/heads/main'));
  assert.ok(!history[index].includes(base),'do not ask the server for a raw SHA');
  assert.ok(history.slice(0,index).some(args=>args[0]==='rev-list'));
  assert.ok(history.slice(index+1).some(args=>args[0]==='rev-list'));
  assert.ok(f.calls.filter(x=>x.args.includes('fetch')||x.args[0]==='merge-tree').every(x=>x.cwd!==clone));
});
