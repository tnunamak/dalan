import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configuredStandingWorkerPrompt, standingWorkerPrompt } from './worker-prompt.mjs';
import { WORKER_QUESTION_GUIDANCE } from './worker-instructions.mjs';

test('standing prompt keeps the work loop short and ordered with bounded grants', () => {
  const prompt=standingWorkerPrompt({maxConcurrent:3});
  assert.ok(prompt.split('\n').length<15);
  let at=0;
  for(const term of ['list_pending','claim with','Call get','list_files','read_file','apply_patch','workspace_result','Send progress','call_tool_write','ask_question','release the claim at once and pick other work','consume_answer','Call finish','repeat from list_pending']) {
    const next=prompt.indexOf(term,at);
    assert.ok(next>=at,term);
    at=next+term.length;
  }
  assert.match(prompt,/at most 3 concurrent jobs/);
  // R-041: a worker with spare capacity takes one eligible batch and starts every grant; it is not told to claim one at a time.
  assert.match(prompt,/take one eligible batch/);
  assert.match(prompt,/start every grant at once/);
  assert.match(prompt,/before you claim more, post progress on each job you hold with no work on it yet, finish it or release it/i);
  assert.match(prompt,/claim a listed job by its exact request_id/);
  assert.doesNotMatch(prompt,/Claim only the job you start now/);
  assert.match(prompt,/get and acknowledge them with ack_message/);
  assert.match(prompt,/after real work/);
  // M-268: the stable catalog hides direct ask_question, so the prompt must carry the
  // shared call_tool_write guidance verbatim, with its one after-asking wording.
  assert.ok(prompt.includes(WORKER_QUESTION_GUIDANCE));
  assert.doesNotMatch(prompt,/release the claim and stop/);
  assert.match(standingWorkerPrompt(),/at most 1 concurrent jobs/);
  assert.throws(()=>standingWorkerPrompt({maxConcurrent:0}),/integer from 1 to 8/);
});

test('the CLI prompt handler resolves configured capacity and rejects unknown workers', () => {
  const profile={workers:new Map([['ordinary',{}],['hosted',{maxConcurrent:4}]])};
  const actual=configuredStandingWorkerPrompt(profile,'hosted');
  assert.deepEqual(actual,{worker:'hosted',max_concurrent:4,prompt:standingWorkerPrompt({maxConcurrent:4})});
  assert.equal(configuredStandingWorkerPrompt(profile,'ordinary').max_concurrent,1);
  assert.throws(()=>configuredStandingWorkerPrompt(profile,'unknown'),/unknown worker/);
});

test('dalan worker prompt prints a configured worker and rejects an unknown one', () => {
  const dir=mkdtempSync(join(tmpdir(),'dalan-prompt-'));
  try {
    const file=join(dir,'workers.json');
    writeFileSync(file,JSON.stringify({workers:{hosted:{max_concurrent:4},ordinary:{}}}),{mode:0o600});
    const env={PATH:process.env.PATH,HOME:dir,DALAN_HOME:dir,DALAN_WORKERS_FILE:file};
    const cli=fileURLToPath(new URL('../bin/dalan.mjs',import.meta.url));
    const run=(...args)=>spawnSync(process.execPath,[cli,'worker','prompt',...args],{env,encoding:'utf8'});
    const plain=run('hosted');
    assert.equal(plain.status,0,plain.stderr);
    assert.equal(plain.stdout.trimEnd(),standingWorkerPrompt({maxConcurrent:4}));
    const structured=run('ordinary','--json');
    assert.equal(structured.status,0,structured.stderr);
    assert.deepEqual(JSON.parse(structured.stdout),{worker:'ordinary',max_concurrent:1,prompt:standingWorkerPrompt()});
    const missing=run('unknown');
    assert.notEqual(missing.status,0);
    assert.equal(missing.stdout,'');
    assert.match(missing.stderr,/unknown worker/);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
