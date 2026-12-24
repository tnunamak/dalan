// A sentence that only mentions a file goes out with a note. A job that uses a file it cannot get is still refused.
import assert from 'node:assert/strict';
import test from 'node:test';
import { filesUsedIn } from './named-files.mjs';
import { validateSubmission } from './submission-policy.mjs';

const files = ['src/login.js', 'src/credentials.js', 'src/config.js', 'CHANGELOG.md', 'README.md', 'package.json', 'docs/guide.md',
  'web/index.html', 'admin/index.html', '.env.example', 'certs/server.pem', '.aws/credentials'];
const scanInput = () => ({ files, diff: '', diffFiles: [], symlinks: [], regularFiles: files });
const job = (brief, extra = {}) => ({ schema_version: 1, request_id: 'req_named_files', brief, expected_output: 'A patch.', execution_scope: 'implementation',
  inputs: [{ github_repo: 'owner/shop', base_sha: 'a'.repeat(40) }], scope_paths: ['src'], ...extra });
const textJob = brief => job(brief, { execution_scope: 'read-only', inputs: [], scope_paths: undefined });
function send(assignment, options = {}) {
  const warnings = [];
  try {
    const { brief } = validateSubmission(assignment, { scanInput, warnings, noteWithheldNames: true, ...options });
    return { result: warnings.some(text => text.startsWith('you named ')) ? 'note' : 'sent', warnings, brief };
  } catch (error) { return { result: 'refused', message: error.message, suggested: error.suggested_scope_paths }; }
}

// [sentence, what 0.9.114 did, what happens now]. The job may change src/; no worker holds a tool that reads outside a job.
const sentences = [
  // Nothing outside the job is named.
  ['Fix the login test.', 'sent', 'sent'],
  ['Write a test for src/credentials.js.', 'sent', 'sent'],
  ['Rotate the API key when the server answers 401.', 'sent', 'sent'],
  ['Update the SSH key docs.', 'sent', 'sent'],
  // Only mentioned.
  ['Fix the login test. Do not touch CHANGELOG.md.', 'refused', 'note'],
  ['Fix the login test. Please do not\ntouch `CHANGELOG.md`, `README.md` or `package.json`.', 'refused', 'note'],
  ['Fix the login test without changing README.md.', 'refused', 'note'],
  ['Fix the login test.\n\nDo not touch:\n- README.md\n- CHANGELOG.md', 'refused', 'note'],
  ['Leave package.json alone.', 'refused', 'note'],
  ['Rename the function in all files except README.md.', 'refused', 'note'],
  ['A user who uploads notes.txt sees an error. Fix that.', 'refused', 'note'],
  ['The page shows the name of the upload, for example notes.txt, in bold.', 'refused', 'note'],
  ['Do not touch index.html.', 'refused', 'note'],
  // Used, and not there for the worker.
  ['Update CHANGELOG.md.', 'refused', 'refused'],
  ['The wrong link is in README.md.', 'refused', 'refused'],
  ['Do not touch CHANGELOG.md and update package.json.', 'refused', 'refused'],
  ['Do not finish without reading README.md.', 'refused', 'refused'],
  ['Do not change anything except README.md.', 'refused', 'refused'],
  ["Don't forget to update README.md.", 'refused', 'refused'],
  ['Keep README.md up to date.', 'refused', 'refused'],
  ['Do not touch README.md. Read README.md for the style.', 'refused', 'refused'],
  ['Read other.txt.', 'refused', 'refused'],
  ['Files to change:\n- src/login.js\n- README.md', 'refused', 'refused'],
  ['Fix the title in index.html.', 'refused', 'refused'],
  // Settings files and other withheld files of the repository.
  ['Read PORT from .env in src/config.js.', 'refused', 'note'],
  ['Add a line to .env.example.', 'refused', 'note'],
  ['Do not touch .env.', 'refused', 'note'],
  ['Do not touch certs/server.pem.', 'refused', 'note'],
  ['The label external:.env is only an example.', 'refused', 'note'],
  // Places outside the repository can carry the name of a person or a customer.
  ['Read ~/.ssh/config.', 'refused', 'refused'],
  ['Do not use .aws/credentials.', 'refused', 'refused'],
  ['Do not open ~/.env.', 'refused', 'refused'],
  ['Do not open ../shop/.env.', 'refused', 'refused'],
  ['Do not open $CONFIG/.env.', 'refused', 'refused'],
  ['Ignore .env.acme-corp.', 'refused', 'refused'],
  ['Do not touch secrets.yaml.', 'refused', 'refused'],
  ['The user has ~/code/shop open.', 'refused', 'refused'],
  ['The user also has ../shop-check open.', 'refused', 'refused'],
];
test('a sentence that only mentions a file is sent with a note', () => {
  for (const [sentence, , now] of sentences) {
    const got = send(job(sentence));
    assert.equal(got.result, now, `${sentence} → ${JSON.stringify(got)}`);
  }
});

test('the note says what the worker gets, and nothing is opened', () => {
  const { warnings, brief } = send(job('Fix the login test. Do not touch CHANGELOG.md. The user sent notes.txt.'));
  assert.deepEqual(warnings, [
    'you named CHANGELOG.md. It is outside scope_paths, so the worker cannot read or change it. If the job needs it, add CHANGELOG.md to scope_paths',
    'you named notes.txt. The repository has no such file, so the worker gets none. If the job needs it, write its full path or attach it']);
  assert.match(brief, /may be read\):\nsrc$/);
  const admitted = validateSubmission(job('Do not touch CHANGELOG.md or .env.'), { scanInput, noteWithheldNames: true });
  assert.deepEqual(admitted.scope_paths, ['src']);
  // A refusal still names the correction.
  assert.deepEqual(send(job('Update CHANGELOG.md.')).suggested, ['src', 'CHANGELOG.md']);
});

test('the worker is told not to look for a withheld file, once, also when the stored job is sent again', () => {
  const line = 'Dalan withholds .env, .env.example; do not open them or look for them elsewhere.';
  for (const assignment of [job('Copy .env.example to .env in the docs.'), job('Copy .env.example to .env in the docs.', { scope_paths: ['.'] }), textJob('Say how .env and .env.example differ.')]) {
    const first = validateSubmission(assignment, { scanInput, noteWithheldNames: true });
    assert.equal(first.brief.split(line).length, 2, first.brief);
    assert.equal(validateSubmission(first, { scanInput, noteWithheldNames: true }).brief, first.brief);
  }
});

test('.env stays refused in lists, for the owner\'s own names, and where a worker has another way to it', () => {
  for (const extra of [{ scope_paths: ['src', '.env.example'] }, { output_paths: ['.env'] }]) assert.equal(send(job('Fix it.', extra)).result, 'refused');
  assert.equal(send(job('Read allow-list:\n.env')).result, 'refused');
  assert.equal(send(job('Do not touch .env.', { deny_path_terms: ['.env'] })).result, 'refused');
  for (const assignment of [job('Do not touch .env.'), textJob('Do not touch .env.')]) {
    assert.equal(send(assignment).result, 'note');
    assert.match(send(assignment, { noteWithheldNames: false }).message, /hard sensitive path exclusion: \.env/);
  }
  // A short name that fits a file in scope was never refused. It gets the note where that is allowed, and no refusal elsewhere.
  const nested = { scanInput: () => ({ files: ['src/login.js', 'src/.env'], diff: '', diffFiles: [], symlinks: [] }) };
  assert.equal(send(job('Do not touch .env.'), nested).result, 'note');
  assert.equal(send(job('Do not touch .env.'), { ...nested, noteWithheldNames: false }).result, 'sent');
  // A correction repeats the name of a file that the first job withheld.
  assert.equal(send(job('Do not touch .env.example.'), { inheritedExclusions: [{ path: '.env.example', reason: 'hard sensitive path (credential, key or signing material)' }] }).result, 'note');
});

test('long texts stay cheap', () => {
  const started = performance.now();
  for (const text of ['Do not touch README.md. '.repeat(680), `Do not touch:\n${'- README.md\n'.repeat(1300)}`, `do not touch ${'README.md, '.repeat(1400)}`, `not ${'read or '.repeat(2000)}README.md`])
    filesUsedIn([text])('README.md', true);
  assert.ok(performance.now() - started < 3000);
});
