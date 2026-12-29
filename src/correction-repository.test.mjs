// What a correction takes over from the job it corrects, and what it never does.
import assert from 'node:assert/strict';
import test from 'node:test';
import {keptFromCorrected,repositoryOfCorrected,sameRepository} from './correction-repository.mjs';

const sha='a'.repeat(40), words={repository:(repo,commit)=>`--repo ${repo} --base ${commit}`,change:'--change',readOnly:(repo,commit)=>`--repo ${repo} --base ${commit}`};
const job=(assignment={})=>({assignment:{execution_scope:'read-only',inputs:[{github_repo:'acme/project',base_sha:sha,head_sha:sha}],...assignment}});
const take=(value,scope)=>repositoryOfCorrected('req_fixture_1',value,scope,words);

test('the repository and its commit go along; permissions do not, and the bridge fills in the paths',()=>{
  assert.deepEqual(take(job()),{repo:'acme/project',base:sha});
  assert.deepEqual(take(job({scope_paths:['src'],publication:'draft_pr',tools:['x'],required_capabilities:['y']})),{repo:'acme/project',base:sha});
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

test('one repository in any spelling is the same one',()=>{
  const {assignment}=job();
  for(const github_repo of ['acme/project','Acme/Project','https://github.com/acme/project','https://github.com/acme/project.git']) assert.equal(sameRepository(assignment,{inputs:[{github_repo}]}),true);
  for(const other of [{inputs:[{github_repo:'acme/other'}]},{inputs:[]},{},undefined]) assert.equal(sameRepository(assignment,other),false);
  assert.equal(sameRepository(undefined,assignment),false);
});

test('a correction that names no paths has the paths the first job asked for, without what was kept out',()=>{
  const {assignment:prior}=job({scope_paths:['README.md','src/a.mjs'],scope_excluded:[{path:'src/.env'}]}), named=more=>({inputs:prior.inputs,...more}), left_out=prior.scope_excluded;
  const asked=(scope_paths,more={})=>({requested:{scope_paths},omitted:{requested:0},...more});
  assert.deepEqual(keptFromCorrected(prior,asked(['.']),named()),{scope_paths:['.'],left_out,paged:null},'not the list that was left at that commit');
  assert.deepEqual(keptFromCorrected(prior,asked(['src']),named({scope_paths:[]})),{scope_paths:['src','README.md'],left_out,paged:null},'with the file that its text named');
  assert.deepEqual(keptFromCorrected(prior,asked([],{rewritten:[{rule:'scope_defaulted_to_repository'}]}),named()),{scope_paths:['.'],left_out,paged:null});
  // Nothing certain is known about what it asked for: only what it had.
  for(const diff of [null,undefined,{},asked([]),{...asked(['.']),omitted:{requested:1}}]) assert.deepEqual(keptFromCorrected(prior,diff,named()).scope_paths,prior.scope_paths);
  assert.deepEqual(keptFromCorrected({...prior,scope_paths:['src'],scope_excluded:undefined},asked(['.']),named()),{scope_paths:['src'],left_out:[],paged:null},'nothing was left out: the stored paths are the asked ones');
  assert.deepEqual(keptFromCorrected({...prior,scope_paths:['src/a.mjs']},asked(['src/']),named({scope_text:'Only a.'})).scope_paths,['src'],'a folder with a slash; prose is no path');
  // Its own paths: the same ones keep out the same files, others are a new choice.
  assert.deepEqual(keptFromCorrected(prior,asked(['.']),named({scope_paths:['.']})),{left_out,paged:null});
  assert.deepEqual(keptFromCorrected(prior,asked(['.']),named({scope_paths:['./.']})),{left_out,paged:null});
  assert.deepEqual(keptFromCorrected(prior,asked(['.']),named({scope_paths:['src/a.mjs','README.md']})),{left_out,paged:null});
  assert.equal(keptFromCorrected(prior,asked(['.']),named({scope_paths:['src']})),null);
  assert.equal(keptFromCorrected(prior,asked(['.']),named({scope_paths:'src'})),null,'malformed paths must reach validation unchanged');
  assert.equal(keptFromCorrected(prior,asked(['.']),{inputs:[{github_repo:'acme/other'}]}),null);
  assert.equal(keptFromCorrected(null,null,named()),null);
  // Very many left-out files: only the files it got are stored, so the bridge has to look for the others.
  const paged={...prior,scope_excluded:undefined,paged_read_scope:true};
  assert.deepEqual(keptFromCorrected(paged,asked(['.']),named()),{scope_paths:['.'],left_out:[],paged:{input:prior.inputs[0],files:prior.scope_paths,asked:['.']}});
});
