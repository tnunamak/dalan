// What a correction takes over from the job it corrects, and what it never does.
import assert from 'node:assert/strict';
import test from 'node:test';
import {limitOfCorrected,repositoryOfCorrected} from './correction-repository.mjs';

const sha='a'.repeat(40), words={repository:(repo,commit)=>`--repo ${repo} --base ${commit}`,change:'--change',readOnly:(repo,commit)=>`--repo ${repo} --base ${commit}`};
const job=(assignment={})=>({assignment:{execution_scope:'read-only',inputs:[{github_repo:'acme/project',base_sha:sha,head_sha:sha}],...assignment}});
const take=(value,scope)=>repositoryOfCorrected('req_fixture_1',value,scope,words);

test('the repository, its commit and the paths go along; permissions do not',()=>{
  assert.deepEqual(take(job()),{repo:'acme/project',base:sha});
  assert.deepEqual(take(job({scope_paths:['src'],publication:'draft_pr',tools:['x'],required_capabilities:['y']})),{repo:'acme/project',base:sha,scope_paths:['src']});
  assert.equal(take(job({inputs:[]})),null,'a text job stays one');
});

test('the right to change files is never taken over: it is said again, or nothing is sent',()=>{
  assert.throws(()=>take(job({execution_scope:'implementation'})),error=>/could change files in acme\/project.*nothing was sent/.test(error.message)
    &&error.fix.some(line=>line.includes('--change'))&&error.fix.some(line=>line.includes(sha)));
  assert.deepEqual(take(job({execution_scope:'implementation'}),'implementation'),{repo:'acme/project',base:sha});
  assert.deepEqual(take(job({execution_scope:'implementation'}),'read-only'),{repo:'acme/project',base:sha});
});

test('what cannot be taken over whole is refused, not dropped',()=>{
  const input={github_repo:'acme/project',base_sha:sha,head_sha:sha};
  for(const inputs of [[input,input],[{...input,head_sha:'b'.repeat(40)}],[{...input,working_tree:{}}],[{type:'text',text:'x'}]])
    assert.throws(()=>take(job({inputs})),{code:'correction_needs_repository'});
  assert.throws(()=>take({status:'finished'}),/has the text of job req_fixture_1 no longer/);
});

test('naming the same repository again does not end the limit to some paths',()=>{
  const limited=job({execution_scope:'implementation',scope_paths:['src']});
  for(const repo of ['acme/project','Acme/Project','https://github.com/acme/project','https://github.com/acme/project.git']) assert.deepEqual(limitOfCorrected(limited,repo),['src']);
  assert.equal(limitOfCorrected(limited,'acme/other'),null);
  assert.equal(limitOfCorrected(job(),'acme/project'),null);
  assert.equal(limitOfCorrected({status:'finished'},'acme/project'),null);
});
