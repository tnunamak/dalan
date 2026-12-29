import test from 'node:test';
import assert from 'node:assert/strict';
import { patchTargetLines, patchReviewHint, inboxStateWords } from './terminal-job-words.mjs';

test('patch review text uses existing target information and a dry-run only', () => {
  const job={assignment:{inputs:[{github_repo:'example/demo',base_ref:'sample'}]},target_branch:'target'};
  const before=structuredClone(job);
  assert.deepEqual(patchTargetLines(job),['Expected repository: example/demo','Recorded target branch: target']);
  assert.deepEqual(job,before);
  assert.deepEqual(patchTargetLines({assignment:job.assignment}),['Expected repository: example/demo','Recorded base ref: sample']);
  assert.deepEqual(patchTargetLines({}),[]);
  assert.deepEqual(patchTargetLines({assignment:{inputs:[{github_repo:'example/a'},{github_repo:'example/b'}]}}),['Repository target: not identified by this display (multiple inputs)']);
  assert.equal(patchReviewHint('fixture','dalan'),'dalan apply fixture --dir CHECKOUT --dry-run  # then the same without --dry-run');
});

test('existing recorded failure is distinct from a finished row with no outcome evidence', () => {
  const failed={status:'finished',failure_type:'unknown',updated_at:'yesterday'};
  const before=structuredClone(failed);
  assert.equal(inboxStateWords('finished_unread',failed),'finished (unsuccessful report)  yesterday');
  assert.deepEqual(failed,before);
  assert.equal(inboxStateWords('finished_unread',{status:'finished'}),'finished  ');
  assert.equal(inboxStateWords('finished_unread',{status:'blocked'}),'blocked  ');
  assert.equal(inboxStateWords('cancelled_unread',{status:'cancelled',failure_type:'expired'}),'cancelled  ');
});

test('an old queued job is not described as a running attempt', () => {
  assert.equal(inboxStateWords('running',{status:'queued',attempts_so_far:3}),'queued; 3 attempts so far');
  assert.equal(inboxStateWords('running',{status:'claimed',attempts_so_far:3}),'3 attempts so far');
});
