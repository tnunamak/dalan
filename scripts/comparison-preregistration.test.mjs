import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {canonicalDigest} from './comparison-freeze.mjs';
import {comparisonProblem} from './lib/release-capacity-claims.mjs';

test('a claimed progress verdict plus a matching manifest checksum is not comparison evidence',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'comparison-preregistered-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const dir=path.join(root,'qualification/comparison');
  fs.mkdirSync(dir,{recursive:true});
  const manifest={sample_size:12};
  fs.writeFileSync(path.join(dir,'manifest.json'),JSON.stringify(manifest));
  fs.writeFileSync(path.join(dir,'result.json'),JSON.stringify({manifest_digest:canonicalDigest(manifest),verdict:'progress_supported'}));
  assert.ok(comparisonProblem(root,'qualification/comparison/result.json'));
});
