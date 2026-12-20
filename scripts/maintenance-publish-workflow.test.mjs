// Copyright The Dalan Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {test} from 'node:test';

const load = name => fs.readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8');
// These workflows use flow-list branches and indentation-delimited named steps.
const step = (doc, name) => {
  const lines=doc.split(/\r?\n/u);
  const first=lines.indexOf('      - name: '+name);
  assert.ok(first>=0,'missing workflow step '+name);
  const next=lines.findIndex((line,index)=>index>first&&line.startsWith('      - '));
  return lines.slice(first,next<0?undefined:next).join('\n');
};

test('maintenance branch pushes start the full Tests workflow',()=>{
  const dispatch=load('test').match(/^  push:\s*\n    branches:\s*\[([^\]]+)\]/mu);
  assert.ok(dispatch);
  assert.deepEqual(dispatch[1].split(',').map(branch=>branch.trim()),['main','v3-all','maint/0.9.x']);
});

test('tag publication keeps the exact push Tests and release gates on both eligible branches',()=>{
  const workflow=load('publish');
  assert.match(step(workflow,'Fetch the maintenance release branch'),/git fetch --no-tags origin '\+refs\/heads\/maint\/0\.9\.x:refs\/remotes\/origin\/maint\/0\.9\.x'/u);
  const gate=step(workflow,'Tagged commit is eligible and passed Tests');
  assert.match(gate,/if git merge-base --is-ancestor "\$GITHUB_SHA" origin\/main; then\n\s+node scripts\/check-release-keeps-main\.mjs origin\/main "\$GITHUB_SHA"\n\s+elif git merge-base --is-ancestor "\$GITHUB_SHA" origin\/maint\/0\.9\.x; then\n\s+echo [^\n]+\n\s+else\n\s+echo [^\n]+\n\s+exit 1\n\s+fi\n\s+for /u);
  assert.equal(gate.match(/node scripts\/check-release-keeps-main\.mjs/gu)?.length,1);
  assert.match(gate,/gh run list[^\n]+--workflow test\.yml --commit "\$GITHUB_SHA" --event push/u);
  assert.match(gate,/\.status=="completed"/u);
  assert.match(gate,/if \[ "\$conclusion" = "success" \]; then[^\n]+exit 0/u);
  assert.match(step(workflow,'Tag must equal v + package.json version'),/require\('\.\/package\.json'\)\.version/u);
  for(const check of ['scan:public','package-contents-test.mjs','release-metadata-test.mjs','check-release-crosswalk.mjs','check-release-route-claims.mjs','maintenance-publish-workflow.test.mjs']){
    assert.ok(workflow.includes(check),'missing release gate '+check);
  }
  assert.match(step(workflow,'Publish'),/if: github\.ref_type == 'tag'\n\s+run: npm publish --provenance --access public --tag latest/u);
});
