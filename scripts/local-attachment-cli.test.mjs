import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { localAttachmentCommand } from '../src/local-attachment-cli.mjs';

const tree='a'.repeat(40), manifestHash='b'.repeat(64);
test('explicit preview captures once; a send is typed unavailable without touching capture or policy',async()=>{
  let reads=0,captures=0;
  const deps={cwd:'/fixture',readPolicy(){reads++;return {paths:['local-config']};},capture(options){
    captures++;assert.deepEqual(options,{checkout:'/fixture',repo:'example/repo',publishedBase:tree,
      paths:['note.txt','local-config/settings.json'],policy:{excludedPaths:['local-config'],credentialPathTerms:[]}});
    return {patch:Buffer.from('ordinary fixture bytes never to print'),manifest_sha256:manifestHash,
      manifest:{entries:[{path:'note.txt',disposition:'modified'}],omissions:[{path:'local-config/settings.json',reason:'withheld_path'}]}};
  }};
  const preview=localAttachmentCommand(['preview','--repo','example/repo','--base',tree,
    '--path','note.txt','--path','local-config/settings.json'],deps);
  assert.equal(preview.manifest_sha256,manifestHash);assert.equal(preview.sent,false);assert.equal(preview.send_available,false);
  assert.deepEqual(preview.selected,[{path:'note.txt',disposition:'modified'}]);
  assert.deepEqual(preview.omitted,[{path:'local-config/settings.json',reason:'withheld_path'}]);
  assert.doesNotMatch(JSON.stringify(preview),/ordinary fixture bytes/);
  const fullSend=['send','--work','req_fixture','--file','job.json','--worker','dot','--repo','example/repo','--base',tree,
    '--path','note.txt','--confirm-manifest',manifestHash,'--confirm-recipient','principal-0'];
  await assert.rejects(localAttachmentCommand(fullSend,deps),
    error=>error.local_code==='local_attachment_send_unavailable'&&
      /Nothing was read or sent\. No fallback was attempted\./.test(error.message)&&
      /published commit and worker you have explicitly approved/.test(error.message));
  assert.throws(()=>localAttachmentCommand(['send','--work','req_fixture'],deps),{local_code:'invalid_attachment_arguments'});
  assert.throws(()=>localAttachmentCommand(['send','--work','req_fixture','--confirm-manifest',manifestHash],deps),{local_code:'invalid_attachment_arguments'});
  assert.throws(()=>localAttachmentCommand(['revoke','--work','req_fixture'],deps),{local_code:'local_attachment_send_unavailable'});
  assert.throws(()=>localAttachmentCommand(['preview','--repo','example/repo','--base',tree],deps),{local_code:'invalid_attachment_arguments'});
  assert.equal(reads,1);assert.equal(captures,1);
});
test('CLI preview produces only metadata from a real inert Git fixture',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'attachment-cli-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const home=path.join(dir,'home'),repo=path.join(dir,'repo');
  fs.mkdirSync(path.join(home,'.config','dot-bridge'),{recursive:true});
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(home,'.config','dot-bridge','submission-policy.json'),JSON.stringify({version:1,sensitive_paths:['local-config']}),{mode:0o600});
  const git=(...args)=>{
    const r=spawnSync('git',['-C',repo,...args],{encoding:'utf8'});assert.equal(r.status,0,r.stderr);return r.stdout.trim();
  };
  git('init','-q');git('config','user.name','Fixture');git('config','user.email','fixture@example.invalid');
  fs.writeFileSync(path.join(repo,'note.txt'),'before\n');git('add','.');git('commit','-qm','base');
  const base=git('rev-parse','HEAD');
  fs.writeFileSync(path.join(repo,'note.txt'),'ordinary line to keep local\n');
  fs.mkdirSync(path.join(repo,'local-config'));
  fs.writeFileSync(path.join(repo,'local-config','settings.json'),'{"theme":"stone"}');
  const cli=(...argv)=>spawnSync(process.execPath,[new URL('../bin/dalan.mjs',import.meta.url).pathname,'attachment',...argv],
    {cwd:repo,encoding:'utf8',env:{PATH:process.env.PATH,HOME:home,DALAN_HOME:home}});
  const preview=cli('preview','--repo','example/repo','--base',base,'--path','note.txt','--path','local-config/settings.json','--json');
  assert.equal(preview.status,0,preview.stderr);
  const p=JSON.parse(preview.stdout);
  assert.deepEqual(p.omitted,[{path:'local-config/settings.json',reason:'withheld_path'}]);
  assert.deepEqual(p.selected,[{path:'note.txt',disposition:'modified'}]);
  assert.equal(p.guidance.status,'partial_selection');
  assert.equal(p.guidance.selected_count,1);assert.equal(p.guidance.omitted_count,1);
  assert.doesNotMatch(preview.stdout,/ordinary line to keep local|stone/);
  assert.equal(preview.stdout.includes(repo),false);
  const empty=cli('preview','--repo','example/repo','--base',base,'--path','local-config/settings.json','--json');
  assert.equal(empty.status,0,empty.stderr);
  const emptyOutcome=JSON.parse(empty.stdout);
  assert.equal(emptyOutcome.guidance.status,'empty_selection');
  assert.equal(emptyOutcome.guidance.selected_count,0);assert.equal(emptyOutcome.guidance.omitted_count,1);
  assert.deepEqual(emptyOutcome.selected,[]);
  assert.doesNotMatch(empty.stdout,/stone/);
  assert.equal(empty.stdout.includes(repo),false);
  const send=cli('send','--work','req_fixture','--confirm-manifest',p.manifest_sha256,'--json');
  assert.equal(send.status,1);assert.equal(JSON.parse(send.stderr).code,'invalid_attachment_arguments');
  assert.equal(git('rev-parse','HEAD'),base);
});


test('preview guidance counts only kept manifest rows and never turns them into authority',()=>{
  const changed={path:'note.txt',disposition:'modified',get before_sha256(){assert.fail('guidance read entry provenance');}};
  const withheld={path:'local-settings.txt',reason:'withheld_path',get original(){assert.fail('guidance read omission contents');}};
  const baseArg=['preview','--repo','example/repo','--base',tree,'--path','note.txt','--path','local-settings.txt'];
  for(const [entries,omissions,status] of [
    [[changed],[],'preview_only'],
    [[],[],'empty_selection'],
    [[],[withheld],'empty_selection'],
    [[changed],[withheld],'partial_selection'],
  ]){
    let reads=0,captures=0;
    const outcome=localAttachmentCommand(baseArg,{
      cwd:'/private-fixture-checkout',
      readPolicy(){reads++;return {paths:['local-settings.txt']};},
      capture({checkout,paths}){
        captures++;
        assert.equal(checkout,'/private-fixture-checkout');
        assert.deepEqual(paths,['note.txt','local-settings.txt']);
        return {patch:Buffer.from('fixture text kept local'),manifest_sha256:manifestHash,
          manifest:{entries,omissions,approved:true,get authorization(){assert.fail('guidance read alleged authority');}}};
      },
      get upload(){assert.fail('preview tried to open an upload route');},
      get submit(){assert.fail('preview tried to use ordinary submit');},
    });
    assert.equal(reads,1);assert.equal(captures,1);
    assert.equal(outcome.status,'preview');assert.equal(outcome.sent,false);assert.equal(outcome.send_available,false);
    assert.deepEqual(Object.keys(outcome.guidance).sort(),['next_step','omitted_count','selected_count','status']);
    assert.equal(outcome.guidance.status,status);
    assert.equal(outcome.guidance.selected_count,entries.length);
    assert.equal(outcome.guidance.omitted_count,omissions.length);
    assert.match(outcome.guidance.next_step,/Nothing was sent\. This preview gives no worker access\./);
    assert.match(outcome.guidance.next_step,/A manifest is not permission to share/);
    assert.match(outcome.guidance.next_step,/published commit and worker you have explicitly approved.*text context that policy allows and you explicitly approve/);
    assert.doesNotMatch(JSON.stringify(outcome),/fixture text kept local|private-fixture-checkout|authorization/);
    assert.doesNotMatch(JSON.stringify(outcome.guidance),/note\.txt|local-settings\.txt|example\/repo/);
  }
});

test('send captures twice around the recipient lookup and submits only the confirmed snapshot',async()=>{
  const job={schema_version:1,request_id:'req_fixture',brief:'b',expected_output:'e',execution_scope:'read-only',inputs:[{github_repo:'example/repo',base_sha:tree}]};
  const snapshots=[];
  const deps=(manifests,principal='principal-1')=>{
    const calls=[];
    return {calls,cwd:'/private-fixture-checkout',now:()=>1_000,readPolicy:()=>({paths:[]}),readFile:()=>Buffer.from(JSON.stringify(job)),
      capture(){const m=manifests.shift();snapshots.push(m);return {patch:Buffer.from('fixture patch bytes'),manifest_sha256:m,
        manifest:{patch_sha256:'c'.repeat(64),entries:[{path:'note.txt',disposition:'modified'}],omissions:[]}};},
      bridge:{request:async(route,method,payload)=>{calls.push({route,method,payload});
        if(route.startsWith('/local-attachments/recipient'))return {recipient:{principal,route:'bridge-workspace'},max_expires_in_ms:48*3600000};
        return {request_id:'req_fixture',local_attachment:{binding_sha256:'d'.repeat(64),expires_at:1_000+3600000}};},
        ownerToken:async()=>'owner-token'}};
  };
  const argv=hours=>['send','--work','req_fixture','--file','job.json','--worker','dot','--repo','example/repo','--base',tree,
    '--path','note.txt','--confirm-manifest',manifestHash,'--confirm-recipient','principal-1',...(hours?['--expires-in-hours',hours]:[])];
  const ok=deps([manifestHash,manifestHash]);
  const sent=await localAttachmentCommand(argv('1'),ok);
  assert.equal(sent.sent,true);assert.equal(sent.binding_sha256,'d'.repeat(64));
  const submit=ok.calls.find(c=>c.route==='/local-attachments/submit').payload;
  assert.equal(submit.execution,'host');assert.equal(submit.approval.expires_at,1_000+3600000);
  assert.equal(Buffer.from(submit.patch_base64,'base64').toString(),'fixture patch bytes');
  assert.doesNotMatch(JSON.stringify(sent),/fixture patch bytes|private-fixture-checkout/);
  const changed=deps([manifestHash,'e'.repeat(64)]);
  await assert.rejects(localAttachmentCommand(argv(),changed),{local_code:'attachment_snapshot_changed'});
  assert.equal(changed.calls.some(c=>c.route==='/local-attachments/submit'),false);
  const stranger=deps([manifestHash,manifestHash],'principal-2');
  await assert.rejects(localAttachmentCommand(argv(),stranger),{local_code:'attachment_recipient_mismatch'});
  assert.equal(stranger.calls.some(c=>c.route==='/local-attachments/submit'),false);
  const tooLong=deps([manifestHash,manifestHash]);
  await assert.rejects(localAttachmentCommand(argv('49'),tooLong),{local_code:'attachment_invalid_expiry'});
  assert.equal(tooLong.calls.some(c=>c.route==='/local-attachments/submit'),false);
});
