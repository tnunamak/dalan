import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configuredStandingWorkerPrompt, pickupAppFor, pickupLines, pickupPrompt, standingWorkerPrompt } from './worker-prompt.mjs';
import { displayFor } from './client-convenience.mjs';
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
    const pasted=run('ordinary','--for','muse');
    assert.equal(pasted.status,0,pasted.stderr);
    assert.equal(pasted.stdout.trimEnd(),pickupLines('muse'));
    const pastedJson=run('ordinary','--for','muse','--json');
    assert.deepEqual(JSON.parse(pastedJson.stdout),{worker:'ordinary',...pickupPrompt('muse')});
    // In a trial the connector has another name, and somebody can have both.
    writeFileSync(join(dir,'.dalan-trial'),'');
    assert.match(run('ordinary','--for','muse').stdout,/use the Dalan Trial connector and do this/);
    assert.match(JSON.parse(run('ordinary','--for','muse','--json').stdout).prompt,/use the Dalan Trial connector and do this/);
    for(const bad of [['ordinary','--for'],['ordinary','--for','other'],['unknown','--for','muse']]) assert.notEqual(run(...bad).status,0,bad.join(' '));
    const missing=run('unknown');
    assert.notEqual(missing.status,0);
    assert.equal(missing.stdout,'');
    assert.match(missing.stderr,/unknown worker/);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('the text to paste once says how often it checks, takes one job and says how to stop; an app that cannot gets one sentence', () => {
  const { prompt, every_minutes: every }=pickupPrompt('muse');
  assert.equal(every,15);
  let at=0;
  for(const term of ['Every 15 minutes','list_pending','If no job is ready, stop there','claim one job','get','progress','finish','one job in each run','Stop checking for Dalan jobs']) {
    const next=prompt.indexOf(term,at);
    assert.ok(next>=at,term);
    at=next+term.length;
  }
  const muse=pickupLines('muse');
  assert.match(muse,/use the Dalan connector and do this/);
  assert.match(muse,/^To have Muse look for Dalan jobs every 15 minutes, paste/);
  assert.match(muse,/To start a job at once, tell Muse: "Take the next Dalan job\."/);
  assert.doesNotMatch(muse,/by itself/);
  assert.match(muse,/time of the first check in that chat/);
  assert.match(muse,/uses some of your Muse allowance even when there is no job/);
  assert.match(muse,/To stop the checks, tell Muse/);
  assert.equal(pickupPrompt('chatgpt').prompt,null);
  assert.doesNotMatch(pickupLines('chatgpt'),/\n|minutes/);
  assert.match(pickupLines('chatgpt'),/tell ChatGPT: "Take the next Dalan job\."/);
  assert.throws(()=>pickupPrompt('constructor'),/unknown app/);
});

test('the app is recognised by its exact redirect origin, not by the name it gives itself', () => {
  assert.equal(pickupAppFor(displayFor('https://agent.meta.ai/api/hatch/oauth/callback')?.name),'muse');
  assert.equal(pickupAppFor(displayFor('https://chatgpt.com/connector_platform_oauth_redirect')?.name),'chatgpt');
  assert.equal(pickupAppFor(displayFor('https://agent.meta.ai.example/cb')?.name),null);
  assert.equal(pickupAppFor(null),null);
});
