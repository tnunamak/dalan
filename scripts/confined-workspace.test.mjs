import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test,after} from 'node:test';
import {createHash} from 'node:crypto';

// macOS: the temporary folder is behind the /var symlink, and a confined path has none.
const scratch=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'confined-workspace-')));
process.env.DALAN_WORKSPACE_ROOT=path.join(scratch,'workspace');
after(()=>fs.rmSync(scratch,{recursive:true,force:true}));
const {Workspace,guardedFiles}=await import('../src/workspace.mjs');
const confined=await import('../src/confined-descriptor.mjs');
const {descriptorPath,holdsDirectories,openAnchoredDirectory,openAnchoredChild}=confined;
const {Store}=await import('../src/store.mjs');

test('directory list keeps using the opened directory across a benign pathname replacement', {skip:!holdsDirectories()},()=>{
  const dir=path.join(scratch,'listed'), previous=dir+'.previous';
  fs.mkdirSync(dir);fs.writeFileSync(path.join(dir,'original.txt'),'original');
  const read=fs.readdirSync, held=fs.statSync(dir).ino;
  let moved=false;
  fs.readdirSync=(name,...options)=>{
    if(!moved&&(name===dir||typeof name==='string'&&/^\/(proc\/self\/fd|\.vol)\//.test(name)&&fs.statSync(name).ino===held)) {
      fs.renameSync(dir,previous);fs.mkdirSync(dir);fs.writeFileSync(path.join(dir,'replacement.txt'),'replacement');
      moved=true;
    }
    return read(name,...options);
  };
  try {assert.deepEqual(guardedFiles(dir).files,['original.txt']);assert.equal(moved,true);}
  finally {fs.readdirSync=read;}
});

test('workspace read gets the approved bytes from a single inspected descriptor', {skip:!holdsDirectories()},()=>{
  const dir=path.join(scratch,'readable'),file=path.join(dir,'example.txt');
  fs.mkdirSync(dir);fs.writeFileSync(file,'one\ntwo\n');
  const fake={ensure:()=>({dir,a:{assignment:{scope_paths:['example.txt']}}})};
  const read=fs.readFileSync;
  fs.readFileSync=(name,...args)=>{if(name===file)assert.fail('workspace file was reopened by name after inspection');return read(name,...args);};
  try {
    const result=Workspace.prototype.read.call(fake,'fixture','claim','subject','example.txt',2,1);
    assert.equal(result.content??result.text,'two');
  } finally {fs.readFileSync=read;}
});

function fixture(t,name) {
  const s=new Store(path.join(scratch,name+'.db'));
  t.after(()=>s.db.close());
  const payload={schema_version:1,request_id:name,brief:'synthetic artifact',inputs:[],expected_output:'report',execution_scope:'read-only'};
  s.submit(payload,{mode:'none'},null,'owner',null,{consumer:'owner-digest'});
  const grant=s.claim(name,'dot','subject',6);
  const ws=new Workspace(s,false);
  const chunk=(offset,text,final=false,expected)=>ws.chunk(name,grant.claim_id,'subject','art_fixture001',offset,Buffer.from(text).toString('base64'),final,expected);
  const row=()=>s.db.prepare("SELECT * FROM artifacts WHERE request_id=? AND kind='upload'").get(name);
  return {s,ws,row,chunk};
}
test('an upload stage remains bound to its original regular-file inode between chunks', {skip:!holdsDirectories()},t=>{
  const f=fixture(t,'fixture-stage');
  f.chunk(0,'first');
  const filename=f.row().path, previous=filename+'.preserved';
  fs.renameSync(filename,previous);
  fs.writeFileSync(filename,'first',{mode:0o600});
  assert.throws(()=>f.chunk(5,' more'),/artifact generation changed/);
  assert.equal(fs.readFileSync(filename,'utf8'),'first');
  assert.equal(fs.readFileSync(previous,'utf8'),'first');
  assert.equal(f.row().size,5);
});
test('an in-place edit of committed stage bytes is not a retryable chunk', {skip:!holdsDirectories()},t=>{
  const f=fixture(t,'fixture-stage-edit');
  f.chunk(0,'first');
  fs.writeFileSync(f.row().path,'other');
  assert.throws(()=>f.chunk(5,' more'),/artifact generation changed/);
  assert.equal(fs.readFileSync(f.row().path,'utf8'),'other');
});

test('ordinary staged append, retry and sealing preserve integrity', {skip:!holdsDirectories()},t=>{
  const f=fixture(t,'fixture-stage-normal');
  assert.equal(f.chunk(0,'alpha').offset,5);
  assert.equal(f.chunk(0,'alpha').offset,5);
  const digest=createHash('sha256').update('alpha beta').digest('hex');
  assert.equal(f.chunk(5,' beta',true,digest).sealed,true);
  assert.equal(f.chunk(5,' beta',true,digest).sealed,true);
  assert.equal(f.ws.artifact(f.row().id,'fixture-stage-normal').bytes.toString(),'alpha beta');
});

test('sealed reread checks bounded metadata before touching file bytes', {skip:!holdsDirectories()},t=>{
  const f=fixture(t,'fixture-sealed');
  const text='sealed note', digest=createHash('sha256').update(text).digest('hex');
  f.chunk(0,text,true,digest);
  const row=f.row();
  assert.equal(f.ws.artifact(row.id,row.request_id).bytes.toString(),text);
  const read=fs.readFileSync;
  fs.readFileSync=(name,...args)=>{if(name===row.path)assert.fail('do not read artifact by its unchecked pathname');return read(name,...args);};
  try {assert.equal(f.ws.artifact(row.id,row.request_id).bytes.toString(),text);}
  finally {fs.readFileSync=read;}
});

test('a held directory stays the same directory after another one takes its name, and never leads through a symlink', {skip:!holdsDirectories()},()=>{
  const dir=path.join(scratch,'held'),outside=path.join(scratch,'outside');
  fs.mkdirSync(path.join(dir,'inner'),{recursive:true});fs.mkdirSync(outside);
  fs.writeFileSync(path.join(dir,'note.txt'),'mine');fs.writeFileSync(path.join(outside,'note.txt'),'not mine');
  fs.symlinkSync(path.join(outside,'note.txt'),path.join(dir,'link'));fs.symlinkSync(outside,path.join(dir,'folder-link'));
  const fd=openAnchoredDirectory(dir);
  try {
    fs.renameSync(dir,dir+'.moved');fs.symlinkSync(outside,dir);
    const file=openAnchoredChild(fd,'note.txt');
    try {assert.equal(fs.readFileSync(file,'utf8'),'mine');} finally {fs.closeSync(file);}
    assert.throws(()=>openAnchoredChild(fd,'link'),{code:'ELOOP',message:'symlink traversal denied'});
    assert.throws(()=>openAnchoredChild(fd,'folder-link',{directory:true}),{code:'ELOOP',message:'symlink traversal denied'});
    assert.throws(()=>openAnchoredDirectory(dir),error=>['ELOOP','ENOTDIR'].includes(error.code));
    for(const name of ['..','.','a/b'])assert.throws(()=>openAnchoredChild(fd,name),/unsafe path component/);
  } finally {fs.closeSync(fd);}
});

test('macOS names a held directory by its device and inode, and is refused when that is another object',()=>{
  const {confinedDescriptorCapability}=confined;
  const io=(ino=4n)=>({
    openSync(name){if(name==='/')return 10;assert.equal(name,'/.vol/2/4');return 11;},
    fstatSync:fd=>({isDirectory:()=>true,dev:2n,ino:fd===11?ino:4n}),closeSync(){},
  });
  assert.equal(descriptorPath(10,'a.txt',{platform:'darwin',io:io()}),'/.vol/2/4/a.txt');
  assert.deepEqual(confinedDescriptorCapability({platform:'darwin',io:io()}),{available:true});
  assert.equal(confinedDescriptorCapability({platform:'darwin',io:io(5n)}).available,false);
  assert.throws(()=>descriptorPath(10,'',{platform:'win32',io:io()}),/cannot name a held directory/);
});

test('pre-tool descriptor qualification rejects missing or unowned proc-fd observations',async()=>{
  const {confinedDescriptorCapability,confinedWorkspaceTools}=await import('../src/confined-descriptor.mjs');
  const tools=[{name:'get'},{name:'read_file'},{name:'artifact_chunk'}];
  const workspaceNames=new Set(['read_file','artifact_chunk']);
  const fake=(mode)=>{
    const closed=[];
    const stat=(ino=4n)=>({isDirectory:()=>true,dev:2n,ino});
    return {closed,io:{
      openSync(name) {
        if(name==='/')return 10;
        assert.equal(name,'/proc/self/fd/10');
        if(mode==='unavailable')throw Error('synthetic probe denied');
        return 11;
      },
      fstatSync(fd){return stat(fd===11&&mode==='mismatch'?5n:4n);},
      closeSync:fd=>closed.push(fd),
    }};
  };
  const noIo={openSync:()=>assert.fail('unsupported platform must not touch the filesystem')};
  assert.deepEqual(confinedDescriptorCapability({platform:'win32',io:noIo}),{available:false,reason:'confined_host_unsupported'});
  const unknown=fake('unavailable');
  const result=confinedDescriptorCapability({platform:'linux',io:unknown.io});
  assert.deepEqual(result,{available:false,reason:'confined_proc_fd_unavailable'});
  assert.deepEqual(unknown.closed,[10]);
  const mismatched=fake('mismatch');
  assert.equal(confinedDescriptorCapability({platform:'linux',io:mismatched.io}).available,false);
  assert.deepEqual(mismatched.closed,[11,10]);
  const good=fake('matched'),qualified=confinedDescriptorCapability({platform:'linux',io:good.io});
  assert.deepEqual(qualified,{available:true});
  assert.deepEqual(good.closed,[11,10]);
  assert.deepEqual(confinedWorkspaceTools(tools,workspaceNames,result),[{name:'get'}]);
  assert.deepEqual(confinedWorkspaceTools(tools,workspaceNames,qualified),tools);
});

test('unqualified local attachment status preserves receipt metadata but not byte availability',async()=>{
  const {createLocalAttachmentRoute}=await import('../src/local-attachment-route.mjs');
  const db={prepare:sql=>({get:work=>{
    assert.equal(work,'fixture-attachment');
    if(sql.includes('FROM assignments'))return {request_id:work,target_worker:'dot'};
    if(sql.includes('FROM local_attachment_bindings'))return {identity:'saved-binding',binding:JSON.stringify({expires_at:999,recipient:{},manifest_sha256:'saved-manifest'})};
    assert.fail('unqualified metadata looked up bytes');
  }})};
  const route=createLocalAttachmentRoute({store:{db},workerWorkspaceAllowed:()=>true,now:()=>100,retentionMs:500,
    descriptorCapability:()=>({available:false,reason:'confined_proc_fd_unavailable'})});
  assert.deepEqual(route.qualifiesClaim('fixture-attachment',{worker:'dot'}),{qualified:false,code:'attachment_host_unqualified'});
  const status=route.status('fixture-attachment');
  assert.equal(status.binding_sha256,'saved-binding');
  assert.equal(status.bytes_available,false);
  assert.equal(status.bytes_unavailable_reason,'attachment_host_unqualified');
  assert.equal(Object.hasOwn(status,'bytes'),false);
  assert.throws(()=>route.validateSubmission({}),{code:'attachment_host_unqualified'});
});

test('a sealed file counts as changed only when its own bytes differ, not when Dalan\'s folder moved', t => {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sealed-artifact-'))); t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const id = 'art_fixture_1', file = path.join(directory, id), bytes = Buffer.from('a patch\n');
  fs.writeFileSync(file, bytes);
  const row = { id, path: file, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  assert.deepEqual(confined.readSealedArtifact(directory, row, 100), bytes);
  const code = changed => { try { confined.readSealedArtifact(directory, { ...row, ...changed }, 100); } catch (error) { return [error.message, error.code]; } };
  assert.notEqual(code({ path: path.join('/moved', id) })[1], 'artifact_integrity_failure');
  assert.equal(code({ sha256: '0'.repeat(64) })[1], 'artifact_integrity_failure');
  fs.writeFileSync(file, 'another\n');
  assert.equal(code({})[1], 'artifact_integrity_failure');
});
