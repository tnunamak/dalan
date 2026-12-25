import assert from 'node:assert/strict';
import test from 'node:test';
import { addsLocalIdentity, changedFilesTitle, localIdentityPattern, publicTitle, publicTitleWarnings } from './public-text.mjs';

const local = localIdentityPattern({ homes: ['/home/jane.doe', '/'], host: 'heron.example.net' });
const patch = line => `diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+${line}\n`;

test('a change that adds the home folder or the name of this computer is found', () => {
  for (const line of ['see /home/jane.doe/notes', 'HOME=/home/jane.doe', 'run it on heron', 'ssh HERON.example.net', '++ b/x /home/jane.doe/y']) assert.equal(addsLocalIdentity(patch(line), ['a'], local), true, line);
  assert.equal(addsLocalIdentity(patch('fine'), ['docs/heron.md'], local), true, 'a file name counts too');
});
test('other text is left alone', () => {
  for (const line of ['see /home/jane.doemer', '/home/janeXdoe', 'herons fly', 'my-heron', 'a plain line', 'root is /']) assert.equal(addsLocalIdentity(patch(line), ['a'], local), false, line);
  assert.equal(addsLocalIdentity('--- a/a\n+++ b/a\n@@ -1 +0,0 @@\n-see /home/jane.doe\n heron\n', ['a'], local), false, 'removed and unchanged lines are not new');
  assert.equal(addsLocalIdentity(patch('localhost'), ['a'], localIdentityPattern({ homes: ['/'], host: 'localhost' })), false);
});
test('a title that names a private place is replaced, any other is kept', () => {
  for (const title of ['Tidy /home/x/notes', 'Fix ~/code/app', 'Call 192.168.1.4', 'Restart nas.local', 'Deploy to heron', '', null]) assert.equal(publicTitle(title, 'job1', local), 'Dalan patch job1', String(title));
  for (const title of ['Fix the login page', 'Support src/home/index.js', 'Bump to 10.2.0', 'Read version 1.10.0.1 notes']) assert.equal(publicTitle(title, 'job1', local), title);
  assert.equal(publicTitle('First line\nsecond', 'job1', local), 'First line'); assert.equal(publicTitle('x'.repeat(300), 'job1', local).length, 120);
});

test('the title of a draft that nobody named comes from the changed files alone', () => {
  assert.equal(changedFilesTitle(['src/a.mjs']), 'Change src/a.mjs');
  assert.equal(changedFilesTitle(['src/a.mjs', 'b']), 'Change src/a.mjs and 1 more file');
  assert.equal(changedFilesTitle(['b', 'c', 'd']), 'Change b and 2 more files');
  assert.equal(changedFilesTitle(['a file\nwith words', '`x`']), 'Change 2 files');
  // A worker chooses the names: none may call a person or link an issue on GitHub.
  assert.equal(changedFilesTitle(['@octocat/a.txt']), 'Change 1 file'); assert.equal(changedFilesTitle(['docs/GH-12']), 'Change 1 file');
  assert.equal(changedFilesTitle(['@octocat/a.txt', 'gh-7.md', 'b']), 'Change b and 2 more files');
  assert.ok(changedFilesTitle([`${'d/'.repeat(30)}a`, 'x'.repeat(4000)]).length <= 120);
});

test('a send that may be published says at once that its title will not be', () => {
  const said = (title, publication) => publicTitleWarnings({ title, publication }, local).join();
  for (const publication of ['branch', 'draft']) {
    for (const none of [undefined, '  ', '\nAdd x']) assert.match(said(none, publication), /has no title.*Dalan patch.*new request ID/);
    assert.match(said('Tidy /home/x/notes', publication), /names a folder/);
    assert.doesNotMatch(said('Tidy /home/x/notes', publication), /home\/x/);
    assert.equal(said('Fix the login page', publication), '');
  }
  for (const publication of ['patch_only', undefined]) assert.equal(said(undefined, publication), '');
  assert.deepEqual(publicTitleWarnings(null, local), []);
});
