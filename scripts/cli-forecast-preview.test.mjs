import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { adminSocketPath, ensureAdminSocketDir } from '../src/admin-socket.mjs';
import { defaultPath, ownerReceiptFile } from '../src/paths.mjs';
import { VERDICT_EXIT } from '../src/work-order.mjs';

test('fresh CLI forecast uses preview, reports refusal and saves no local job', {timeout:30_000}, async () => {
  const home = await mkdtemp(join(tmpdir(), 'df-'));
  const data = defaultPath(home, '.local/share/dot-bridge');
  const socket = adminSocketPath(data);
  const credential = join(home, 'acp-fixture');
  const id = 'fixture_forecast_fresh';
  const deniedId = 'fixture_forecast_denied';
  const paths = [];
  const accepted = {verdict:'admissible',reasons:[]};
  const denied = {verdict:'reject',reasons:[{code:'fixture_refusal'}]};
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
    paths.push({url:req.url,method:req.method,id:body?.assignment?.request_id,dryRun:body?.dry_run,...(body?.worker_push?{workerPush:true}:{})});
    const preview = req.url === '/submit-preview' && req.method === 'POST';
    const ownerStates = req.url === '/owner-states' && req.method === 'POST';
    if (ownerStates) {
      // A fresh home must have no owner receipts, and the current CLI still
      // sends one empty page to distinguish a functioning inbox from a legacy bridge.
      if (!Array.isArray(body?.items) || body.items.length !== 0) {
        res.writeHead(400, {'content-type':'application/json'});
        return res.end(JSON.stringify({error:'forecast unexpectedly produced an inbox receipt'}));
      }
    }
    res.writeHead(preview || ownerStates ? 200 : 404, {'content-type':'application/json'});
    res.end(JSON.stringify(preview ? (body.assignment.request_id === deniedId ? denied : accepted)
      : ownerStates ? {states:[]} : {error:'fixture has no saved request'}));
  });
  const env = {PATH:process.env.PATH, HOME:home, DALAN_HOME:home, DOT_ACP_SECRET_FILE:credential};
  const cli = (...args) => promisify(execFile)(process.execPath,['bin/dalan.mjs',...args,'--json'],{env,timeout:6000});
  try {
    await mkdir(data,{recursive:true,mode:0o700});
    await writeFile(credential, 'local deterministic preview fixture, not a real credential', {mode:0o600});
    ensureAdminSocketDir(socket);
    server.listen(socket);
    await once(server,'listening');
    const file = join(home,'offer.json');
    const write = request_id => writeFile(file, JSON.stringify({schema_version:1,request_id,brief:'Forecast the fixture.',expected_output:'One result',inputs:[],execution_scope:'read-only'}));
    await write(id);
    for (const command of [['forecast'],['submit','--dry-run']]) {
      const {stdout,stderr} = await cli(...command,'--worker','muse','--execution','worker','--deliver','none','--file',file);
      assert.equal(stdout, JSON.stringify(accepted)+'\n');
      assert.equal(stderr, '');
    }
    await write(deniedId);
    await assert.rejects(cli('forecast','--worker','muse','--execution','worker','--deliver','none','--file',file), e => {
      assert.equal(e.code, VERDICT_EXIT.reject);
      assert.equal(e.stdout, JSON.stringify(denied)+'\n');
      assert.equal(e.stderr, '');
      return true;
    });
    assert.deepEqual(paths, [id,id,deniedId].map(id => ({url:'/submit-preview',method:'POST',id,dryRun:true})));
    assert.deepEqual(await readdir(join(data,'receipts')).catch(error => {if(error.code === 'ENOENT') return []; throw error;}), []);
    await assert.rejects(cli('get', id, '--peek'), e => e.code === 1 && !e.stdout.includes(id));
    const inbox = await cli('inbox','--all');
    const inboxValue = JSON.parse(inbox.stdout);
    assert.equal(inboxValue.scope, 'all');
    assert.equal(inboxValue.total, 0);
    assert.deepEqual(inboxValue.items, []);
    assert.equal(inboxValue.partial_read, undefined);
    assert.equal(inbox.stderr, '');
    assert.equal(paths.filter(x=>x.url==='/owner-states' && x.method==='POST').length, 1);
    assert.ok(!inbox.stdout.includes(id) && !inbox.stdout.includes(deniedId));
    // The preview may try a different push preference without changing the saved request.
    await write(id);
    const receipts = join(data,'receipts');
    await mkdir(receipts,{recursive:true,mode:0o700});
    const savedPath = ownerReceiptFile(receipts,id);
    const saved = JSON.stringify({request_id:id,body:await readFile(file,'utf8'),delivery:'none',token:'fixture-only'});
    await writeFile(savedPath,saved,{mode:0o600});
    const replay = await cli('submit','--dry-run','--worker-push','--worker','muse','--execution','worker','--deliver','none','--file',file);
    assert.equal(replay.stdout,JSON.stringify(accepted)+'\n');
    assert.equal(replay.stderr,'');
    assert.deepEqual(paths.at(-1),{url:'/submit-preview',method:'POST',id,dryRun:true,workerPush:true});
    assert.equal(await readFile(savedPath,'utf8'),saved);
    assert.ok(!paths.some(x=>x.url==='/submit'));
  } finally {
    if(server.listening) await new Promise(resolve => server.close(resolve));
    await rm(home,{recursive:true,force:true});
  }
});
