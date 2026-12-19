// R-082: a thread wait draws its session setup, wait, cleanup and partial read on one end-to-end deadline.
// R-083: a network failure on the pre-dispatch thread read or ticket request is typed T3_PRE_DISPATCH, so a wake retry can tell it
// from an unknown acceptance (nothing had been dispatched yet).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { runT3Tool } from './t3-control.mjs';
import { T3PreDispatchError, authenticatedRequest } from './t3-transport.mjs';
import { preDispatchFailure } from './t3.mjs';

function waitFixture({ spent, failWith = Object.assign(new Error('still running'), { t3ErrorCode: 'THREAD_WAIT_TIMEOUT' }) }) {
  let clock = 1_000_000;
  const calls = [];
  const callT3 = async (args, input, options) => {
    calls.push({ verb: args[1], timeoutMs: options.timeoutMs });
    if (args[1] === 'wait') { clock += spent; throw failWith; }
    return { thread: { id: 'thread-1', messages: [] } };
  };
  return { calls, deps: { callT3, monotonicMs: () => clock } };
}

test('R-082: the partial read gets only the budget the wait left, never a fresh 20 s', async () => {
  const f = waitFixture({ spent: 20_000 });
  const out = await runT3Tool('t3_thread_wait', { threadId: 'thread-1', timeoutMs: 30_000 }, {}, f.deps);
  assert.deepEqual(f.calls.map(c => [c.verb, c.timeoutMs]), [['wait', 30_000], ['read', 10_000]]);
  assert.equal(out.still_running, true); assert.ok(out.partial);
});

test('R-082: a wait that used the whole budget starts no partial read', async () => {
  const f = waitFixture({ spent: 29_500 });
  const out = await runT3Tool('t3_thread_wait', { threadId: 'thread-1', timeoutMs: 30_000 }, {}, f.deps);
  assert.deepEqual(f.calls.map(c => c.verb), ['wait'], 'only 500 ms were left');
  assert.equal(out.partial, null); assert.match(out.partial_error, /no time was left/);
});

test('R-082: with plenty left the partial read is still capped at 20 s', async () => {
  const f = waitFixture({ spent: 5_000 });
  await runT3Tool('t3_thread_wait', { threadId: 'thread-1', timeoutMs: 115_000 }, {}, f.deps);
  assert.deepEqual(f.calls.map(c => [c.verb, c.timeoutMs]), [['wait', 115_000], ['read', 20_000]]);
});

async function serve(handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return { origin: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); } };
}

test('R-083: a disconnect before any response is typed as a pre-dispatch failure', async () => {
  const s = await serve((req) => req.socket.destroy());
  try {
    for (const [pathname, method] of [['/api/orchestration/threads/t', 'GET'], ['/api/auth/websocket-ticket', 'POST']]) {
      const error = await authenticatedRequest(s.origin, 'tok', pathname, method).then(() => null, e => e);
      assert.ok(error instanceof T3PreDispatchError, String(error));
      assert.equal(error.code, 'T3_PRE_DISPATCH');
      assert.equal(preDispatchFailure(error), true);
    }
  } finally { await s.close(); }
});

test('R-083: a connection refused and a body cut short are typed too', async () => {
  const closed = await serve(() => {}); const origin = closed.origin; await closed.close();
  const refused = await authenticatedRequest(origin, 'tok', '/x').then(() => null, e => e);
  assert.equal(refused?.code, 'T3_PRE_DISPATCH');
  const cut = await serve((req, res) => { res.writeHead(200, { 'content-type': 'application/json', 'content-length': '500' }); res.write('{"ticket":'); setTimeout(() => res.destroy(), 20); });
  try {
    const error = await authenticatedRequest(cut.origin, 'tok', '/api/auth/websocket-ticket', 'POST').then(() => null, e => e);
    assert.equal(error?.code, 'T3_PRE_DISPATCH', String(error));
  } finally { await cut.close(); }
});

test('T3 wait honors fractional-second caller budgets',async()=>{
  for(const timeoutMs of [100,1500]){
    const calls=[];
    const result=await runT3Tool('t3_thread_wait',{threadId:'thread-1',timeoutMs},{},{
      monotonicMs:()=>0,
      callT3:async(args,_message,options)=>{calls.push({args,options});return {status:'idle'};},
    });
    assert.equal(result.status,'idle');
    assert.equal(calls[0].options.timeoutMs,timeoutMs);
  }
});
test('T3 read routes through the injected transport',async()=>{
  let sent;
  await runT3Tool('t3_thread_read',{threadId:'thread-1'},{},{callT3:async args=>{sent=args;return {};}});
  assert.ok(sent.includes('thread-1'));
});

test('ordinary T3 cleanup preserves an accepted command or the original failure; stable dispatch remains strict', async () => {
  const {readFileSync}=await import('node:fs');
  const {withT3SessionCleanup,t3CleanupOutcome}=await import('./t3-transport.mjs');
  const fragment=(file,first,last)=>{
    const source=readFileSync(new URL(file,import.meta.url),'utf8');
    const a=source.indexOf(first),b=source.indexOf(last,a);
    assert(a>=0&&b>a);
    return source.slice(a,b);
  };
  const rawFixture='synthetic cleanup detail to omit';
  let cleanupCalls=0, commandCalls=0;
  const revoke=new Function('execFileAsync',fragment('./t3-transport.mjs','export async function revokeSession','export async function authenticatedRequest')
    .replace('export async','async')+'\nreturn revokeSession;')(async()=>{cleanupCalls++;throw new Error(rawFixture);});
  const session=new Function('runtime','t3Home','assertT3Environment','cliCommand','issueSession','revokeSession',
    fragment('./t3-cli.mjs','async function withSession','const get =')+'\nreturn withSession;')(
    async()=>({environmentId:'fixture-env',serverVersion:'fixture',baseDir:'/fixture'}),()=>'/fixture-home',
    (received,expected)=>assert.equal(received,expected),async()=>'/fixture-command',
    async()=>({sessionId:'fixture-session',token:'fixture-value'}),revoke);
  for(const value of [{message:{messageId:'fixture-message'},receipt:{commandId:'fixture-command-id'}},
    {thread:{id:'fixture-thread'}},{threads:[{id:'fixture-thread'}]}]) {
    assert.equal(await session(()=>{commandCalls++;return value;},'fixture-env'),value);
  }
  const original=new Error('fixture operation result unknown');
  await assert.rejects(session(()=>{commandCalls++;throw original;},'fixture-env'),error=>error===original);
  assert.equal(commandCalls,4,'never retry an operation as part of cleanup');
  const strict=()=>revoke('/fixture-command','/fixture','fixture-session',{strict:true});
  await assert.rejects(withT3SessionCleanup(()=>({accepted:true}),strict),error=>
    t3CleanupOutcome(error)==='accepted'&&error.code==='T3_CREDENTIAL_REVOCATION_UNCONFIRMED'&&!error.message.includes(rawFixture));
  assert.equal(cleanupCalls,5);
  assert.match(readFileSync(new URL('./t3-transport.mjs',import.meta.url),'utf8'),/session\.sessionId,\{strict:true\}\)/);
});
