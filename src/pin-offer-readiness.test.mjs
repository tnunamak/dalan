import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as yieldToWorker } from 'node:timers/promises';
import { test } from 'node:test';
import { createPinOfferReadiness } from './pin-offer-readiness.mjs';
import { mirrorPath } from './projects.mjs';

test('offers warm off-thread; a fresh grant still requires the exact worker mirror', async () => {
  const root = mkdtempSync(join(homedir(), '.tmp', 'dalan-pin-offer-'));
  const original = process.env.DALAN_WORKSPACE_ROOT;
  process.env.DALAN_WORKSPACE_ROOT = root;
  const offers = createPinOfferReadiness();
  try {
    const source = join(root, 'source');
    mkdirSync(source);
    const git = (...args) => execFileSync('git', ['-C', source, ...args], { encoding: 'utf8', stdio: ['ignore','pipe','pipe'] }).trim();
    git('init','-q');
    writeFileSync(join(source,'readme.txt'),'Synthetic fixture\n');
    git('add','readme.txt');
    git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','Set up fixture');
    const pin = git('rev-parse','HEAD');
    const repository = 'fixture/project';
    const mirror = mirrorPath(repository,{worker:'dot'});
    mkdirSync(join(mirror,'..'),{recursive:true});
    git('clone','--bare','--no-local',source,mirror);
    const assignment = { execution_scope:'read-only', inputs:[{github_repo:repository,base_sha:pin}] };
    assert.equal(offers.ready(assignment,'dot'),false);
    const deadline = performance.now()+5000;
    while (!offers.ready(assignment,'dot') && performance.now()<deadline) await yieldToWorker();
    assert.equal(offers.ready(assignment,'dot'),true);
    assert.equal(offers.ready(assignment,'muse'),false);
    renameSync(mirror,join(root,'removed-mirror'));
    assert.equal(offers.verify(assignment,'dot'),false);
    assert.equal(offers.ready(assignment,'dot'),false);
  } finally {
    await offers.close();
    if (original === undefined) delete process.env.DALAN_WORKSPACE_ROOT;
    else process.env.DALAN_WORKSPACE_ROOT = original;
    rmSync(root,{recursive:true,force:true});
  }
});
