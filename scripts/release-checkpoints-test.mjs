import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { advanceRelease, releaseFiles } from './release-checkpoints.mjs';

const candidate = 'a'.repeat(40), head = 'b'.repeat(40), merge = 'c'.repeat(40);
const input = { version: '0.9.91', candidate };
function fixture() {
  const state = { branch:null, pr:null, tag:null }, writes=[];
  const calls = {
    getBranch: async () => state.branch,
    validateBranch: async sha => assert.equal(sha, head),
    createBranch: async () => { writes.push('branch'); state.branch=head; return head; },
    getPull: async () => state.pr,
    createPull: async () => { writes.push('pr'); return state.pr={number:17, state:'open', head, merge:null}; },
    getTag: async () => state.tag,
    validateMerged: async sha => assert.equal(sha, merge),
    createTag: async sha => { writes.push('tag'); state.tag=sha; },
  };
  return { state, writes, calls };
}

test('durable release checkpoints resume after a human merge and a finished tag does not repeat a write', async () => {
  const { state, writes, calls } = fixture();
  assert.deepEqual(await advanceRelease(input,calls), { pr:17, merge_sha:null, tag:null, status:'awaiting_merge' });
  assert.deepEqual(await advanceRelease(input,calls), { pr:17, merge_sha:null, tag:null, status:'awaiting_merge' });
  assert.deepEqual(writes,['branch','pr']);
  state.pr={...state.pr,state:'merged',merge};
  state.branch=null; // GitHub can remove the release branch after merging.
  assert.deepEqual(await advanceRelease(input,calls), { pr:17, merge_sha:merge, tag:'v0.9.91', status:'tagged' });
  assert.deepEqual(await advanceRelease(input,calls), { pr:17, merge_sha:merge, tag:'v0.9.91', status:'already_tagged' });
  assert.deepEqual(writes,['branch','pr','tag']);
});

test('writes acknowledged late are discovered rather than repeated', async () => {
  const { state,writes,calls } = fixture();
  const saveBranch=calls.createBranch;
  calls.createBranch=async (...a)=>{await saveBranch(...a);throw Error('lost branch response');};
  await assert.rejects(advanceRelease(input,calls),/lost branch response/);
  const savePull=calls.createPull;
  calls.createPull=async (...a)=>{await savePull(...a);throw Error('lost PR response');};
  await assert.rejects(advanceRelease(input,calls),/lost PR response/);
  state.pr={...state.pr,state:'merged',merge};
  const saveTag=calls.createTag;
  calls.createTag=async (...a)=>{await saveTag(...a);throw Error('lost tag response');};
  await assert.rejects(advanceRelease(input,calls),/lost tag response/);
  assert.equal((await advanceRelease(input,calls)).status,'already_tagged');
  assert.deepEqual(writes,['branch','pr','tag']);
});

test('invalid pins, closed PRs, conflicts and missing human release evidence cause no writes',async()=>{
  const { state,writes,calls } = fixture();
  await assert.rejects(advanceRelease({ ...input,candidate:'main' },calls),/full/);
  state.pr={number:17,state:'closed',head,merge:null};
  await assert.rejects(advanceRelease(input,calls),/closed without merging/);
  state.pr={...state.pr,state:'merged',merge};
  state.tag=candidate;
  await assert.rejects(advanceRelease(input,calls),/different commit/);
  state.tag=null;
  calls.validateMerged=async()=>{throw Error('reviewer verdict is required');};
  await assert.rejects(advanceRelease(input,calls),/reviewer verdict/);
  assert.deepEqual(writes,[]);
});

// The snapshot check cuts a release from the checked-in, unreleased tree. Once the tree is at or past the fixture's
// version (a release tree, or a later hotfix tree), there is nothing to cut and the check does not apply.
const checkedInVersion=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8')).version;
const versionParts=v=>v.split('.').map(Number);
const atOrPast=(a,b)=>{const x=versionParts(a),y=versionParts(b);for(let i=0;i<Math.max(x.length,y.length);i++){if((x[i]??0)!==(y[i]??0))return (x[i]??0)>(y[i]??0);}return true;};
const releaseTree=atOrPast(checkedInVersion,input.version);
test('candidate snapshot cuts exact versions, notes and honest evidence without executing candidate scripts',{skip:releaseTree&&`the checked-in tree ${checkedInVersion} is already at or past release ${input.version}`},()=>{
  const read=(name,optional=false)=>{
    try { return readFileSync(new URL('../'+name,import.meta.url),'utf8'); }
    catch(error) { if (!optional||error.code!=='ENOENT') throw error; }
  };
  const files=releaseFiles(input,read);
  assert.equal(JSON.parse(files.get('package.json')).version,input.version);
  assert.equal(JSON.parse(files.get('package-lock.json')).packages[''].version,input.version);
  // The cut moves the whole live Unreleased section under the new version heading and leaves nothing else changed, whatever its first entry is.
  const changelog=read('CHANGELOG.md');
  assert.match(changelog,/^## Unreleased\n\n- /m,'the checked-in changelog has unreleased entries to cut');
  assert.equal(files.get('CHANGELOG.md'),changelog.replace('## Unreleased\n','## Unreleased\n\n## 0.9.91\n'));
  assert.match(files.get('CHANGELOG.md'),/^## Unreleased\n\n## 0\.9\.91\n\n- /m);
  assert.match(files.get('docs/releases/0.9.91-evidence.md'),/dalan-release-candidate: a{40}/);
  assert.match(files.get('docs/client-release-evidence.md'),/Dalan package under review: `0\.9\.91`/);
  const crosswalk=JSON.parse(files.get('qualification/crosswalk/0.9.91.json'));
  assert.equal(crosswalk.items.length,34);
  assert.ok(crosswalk.items.every(row=>row.status==='not_observed'));
  assert.equal(crosswalk.reviewer_verdict.p1_count,null,'never invent a reviewer verdict');
});
