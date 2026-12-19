import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
const helpers=await import('./child-env.mjs').catch(error=>{if(error.code==='ERR_MODULE_NOT_FOUND')return {};throw error;});
const slices=process.env.DALAN_CHILD_ENV_EXACT_SLICES
  ? JSON.parse(fs.readFileSync(process.env.DALAN_CHILD_ENV_EXACT_SLICES,'utf8')) : null;
const cut=(p,start,end)=>{
 const s=slices?slices[p]:fs.readFileSync(new URL(p.replace('src/','./'),import.meta.url),'utf8');
 const i=s.indexOf(start);
 const j=s.indexOf(end,i);
 assert(i>=0);
 return s.slice(i,j>=0?j:undefined);
};
const inert={
 PATH:'/fixture/bin',HOME:'/fixture/home',LANG:'C',LC_ALL:'C',DALAN_TOOL_PATH:'/fixture/tool',
 MISE_TRUSTED_CONFIG_PATHS:'/fixture/pin',RUSTUP_HOME:'/fixture/rust',
 XDG_RUNTIME_DIR:'/fixture/runtime',DBUS_SESSION_BUS_ADDRESS:'fixture-bus',T3CODE_HOME:'/fixture/t3',
 DALAN_RUN_ID:'fixture-id',DALAN_RUN_OUT:'/fixture/out',OWNER_LENT:'fixture-value',
 UNRELATED_FIXTURE:'never-send',NODE_OPTIONS:'fixture-loader',LD_PRELOAD:'fixture-library',INVOCATION_ID:'fixture-unit',
};
const call=(code,scope)=>new Function(...Object.keys(scope),code)(...Object.values(scope));
const policy=Object.fromEntries(Object.entries(helpers).map(([key,f])=>[key,(...args)=>f(...(args.length?args:[inert]))]));
const clear=(env,allowed)=>{
 assert.equal(typeof env,'object','explicit child environment required');
 for(const key of ['UNRELATED_FIXTURE','NODE_OPTIONS','LD_PRELOAD','INVOCATION_ID','OWNER_LENT'])
   assert.equal(Object.hasOwn(env,key),allowed.includes(key),key);
};

test('lent command gets only runtime fields and the exact names explicitly lent, never manager-only fields',()=>{
 const run=cut('src/lent-run.mjs',"    fs.writeFileSync(path.join(dir, 'launch.json')","\n    // Both exist before");
 let launch;
 call(run,{fs:{writeFileSync:(_p,bytes)=>{launch=JSON.parse(bytes);}},path,dir:'/fixture/r',argv:[],env:{env:{OWNER_LENT:'fixture-value'}},expect:{}});
 assert.deepEqual(launch.command_env,['OWNER_LENT']);
 assert(!JSON.stringify(launch).includes('fixture-value'));
 const line=cut('src/lent-wrapper.mjs','    child = spawn(argv[0]','\n  } catch (error)');
 let actual;
 call('let child;'+line,{argv:['fixture'],launch,log:99,process:{env:inert},...policy,spawn:(_p,_args,opt)=>{actual=opt.env;}});
 clear(actual,['OWNER_LENT']);
 assert.deepEqual(actual,{PATH:inert.PATH,HOME:inert.HOME,LANG:'C',LC_ALL:'C',DALAN_RUN_OUT:inert.DALAN_RUN_OUT,
   DALAN_RUN_ID:inert.DALAN_RUN_ID,OWNER_LENT:'fixture-value'});
});

test('host manager, pinned toolchain lookup and storage use distinct service-role environments',()=>{
 const manager=cut('src/host-budget.mjs',"  const child = spawn('/usr/bin/systemd-run'","\n  onSpawned();");
 let actual;
 call(manager,{args:[],...policy,spawn:(_p,_a,opt)=>{actual=opt.env;}});
 clear(actual,[]);
 assert.equal(actual.XDG_RUNTIME_DIR,inert.XDG_RUNTIME_DIR);
 assert.equal(actual.DBUS_SESSION_BUS_ADDRESS,inert.DBUS_SESSION_BUS_ADDRESS);
 assert.equal(actual.T3CODE_HOME,undefined);
 const w=cut('src/workspace.mjs','function resolveBaseToolchain(','const gitCrlfToLf');
 const resolve=call(w+'\nreturn resolveBaseToolchain;',{
  TOOL_CONFIG_FILES:[],fs:{mkdtempSync:()=>'/fixture/pinned',realpathSync:x=>x,rmSync(){}},os,path,process:{env:inert},
  ...policy,resolveToolchain:(_commands,opt)=>opt.env});
 actual=resolve('dir','sha',[],false);
 clear(actual,[]);
 assert.equal(actual.MISE_TRUSTED_CONFIG_PATHS,'/fixture/pinned');
 assert.equal(actual.DALAN_TOOL_PATH,inert.DALAN_TOOL_PATH);
 const un=cut('src/prepared-env.mjs','function unwrap(','// A toolchain binary');
 const unwrap=call(un+'\nreturn unwrap;',{
  fs:{realpathSync:x=>x},path,searchDirs:()=>['/fixture/tool'],executable:()=>true,...policy,
  spawnSync:(_p,_a,opt)=>{actual=opt.env;return {status:0,stdout:'/fixture/tool/node'};}});
 assert.equal(unwrap('node','/fixture/mise','/fixture/pinned',inert),'/fixture/tool/node');
 clear(actual,[]);
 assert.equal(actual.PATH,'/fixture/tool');
 assert.equal(actual.DBUS_SESSION_BUS_ADDRESS,undefined);
 const python=cut('src/host-budget-service.mjs','  let guestLine=line','\n  child.stdio[3]').replace('import.meta.url','moduleUrl');
 let receipt;
 call('let child;'+python,{line:'{}',config:{receipts:{checkRunId:'fixture',receiptDir:'fixture'}},
  process:{env:inert,stdout:{write(){}}},validateReceiptIdentity(){},writeHostStart(value){receipt=value;},relative:'/fixture/cgroup',cgroup:'/fixture/cgroup',
  fs:{readFileSync:()=> 'fixture-boot'},fileURLToPath:u=>u.pathname,moduleUrl:'file:///fixture/service.mjs',...policy,
  spawn:(_p,_a,opt)=>{actual=opt.env;}});
 assert.equal(receipt.invocationId,'fixture-unit');
 clear(actual,[]);
 assert.equal(actual.DBUS_SESSION_BUS_ADDRESS,undefined);
});

test('authenticated T3 command, session operations and post pass only their own profile environment',async()=>{
 const outputs=[];
 const execFileAsync=(command,args,opt)=>{
  outputs.push(opt.env);
  const p=Promise.resolve({stdout:args[0]==='--version'?'fixture-version':JSON.stringify({sessionId:'fixture-session',token:'fixture-token'})});
  p.child={stdin:{on(){},end(){}}};
  return p;
 };
 let code=cut('src/t3-transport.mjs','export async function cliCommand(','\nexport async function authenticatedRequest(').replaceAll('export async','async');
 const transport=call(code+'\nreturn {cliCommand,issueSession,revokeSession};',{...policy,execFileAsync,readEnv:()=>undefined});
 const command=await transport.cliCommand('fixture-version');
 await transport.issueSession(command,'/fixture/t3');await transport.revokeSession(command,'/fixture/t3','fixture-session');
 code=cut('src/t3-cli.mjs','async function t3Json(','\nasync function readThread(');
 const t3Json=call(code+'\nreturn t3Json;',{...policy,execFileAsync});await t3Json(command,[],'fixture');
 code=cut('src/tool-registry.mjs','export function createT3PostCommand(','\nexport function createT3PostHandler(').replace('export function','function');
 const post=call(code+'\nreturn createT3PostCommand;',{
  ...policy,POST_TIMEOUT_MS:1,checkTimeout(){},senderName:x=>x,
  execFile:(_p,_a,opt,done)=>{outputs.push(opt.env);done(null);return {stdin:{on(){},end(){}}};}});
 await post()({threadId:'fixture-thread',label:'fixture',text:'fixture'});
 assert.equal(outputs.length,5);
 for(const env of outputs){clear(env,[]);assert.equal(env.T3CODE_HOME,inert.T3CODE_HOME);assert.equal(env.DBUS_SESSION_BUS_ADDRESS,undefined);}
});
