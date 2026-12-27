import assert from 'node:assert/strict';
import test from 'node:test';
import { addsLocalIdentity, changedFilesTitle, localIdentityPattern, publicTitle, publicTitleWarnings, workerRunLines } from './public-text.mjs';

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

test('what the worker says it ran: known commands as its own word, the rest only counted', () => {
  const atBase = ['src/a.test.mjs', 'src/a.mjs', 'a.sh', 'tests', 'tsconfig.json', 'heron.mjs'];
  const lines = (commands, options = {}) => workerRunLines(commands.map((command, n) => ({ command, exit_code: n ? 1 : 0 })), { id: 'job-abc-1', local, atBase: name => atBase.includes(name), ...options }).join('\n');
  const plain = lines(['npm test', 'node --test src/a.test.mjs && npm run lint']);
  assert.match(plain, /says it ran[\s\S]*worker's own word\. Dalan did not run or check it\.[\s\S]*- `npm test`: exit 0\n- `node --test src\/a\.test\.mjs && npm run lint`: exit 1$/);
  for (const hidden of ['cat /home/x/notes', 'ls ~/code/app', 'curl 192.168.1.4', 'ssh heron', 'grep "the secret plan" a', "echo 'words'", 'a `b`', 'one\ntwo', 'npm test job-abc-1', 'mail jane@example.com', 'x'.repeat(201), '<b>x</b>', 'say #12',
    'npm run fixture', 'npm run start', 'npm test fixture', 'npm fixture', 'make fixture', 'git log fixture', 'git show fixture', 'npx fixture', 'uv run fixture', 'python3 -m', 'npm run', 'cargo test fixture', 'go test ./fixture/...', 'pytest tests/fixture',
    'node src/fixture.mjs', 'node --test src/fixture.test.mjs', 'npm test && node src/fixture.mjs', 'node ../src/a.mjs', 'node src/../src/a.mjs', 'node heron.mjs', 'pytest --fixture tests', 'pytest -k tests fixture', 'npm test -- --fixture', 'npm test -- run fixture', 'fixture src/a.mjs', 'src/a.mjs', '@fixture', 'node --test src/*.test.mjs',
    'SETTING=fixture npm test', 'env SETTING=fixture npm test', 'npm test --setting=fixture', 'npm test --setting fixture', 'npm test -s fixture', 'npm test -- fixture', 'npm test -- src/a.mjs fixture', 'npm run start fixture', 'git log name:fixture', 'npm test -pfixture',
    'npm test --server fixture.rs', 'node a.mjs *.fixture.sh', 'pytest -q fixture', 'node -n fixture.sh', 'git fetch -q fixture.rs', 'npm test --server fixture.py', 'npm test --server fixture.sh', 'npm test --setting fixture/', 'node -m pytest', 'python3 -m fixture', 'uv run pytest -k fixture', 'node run.mjs Fixture12', 'node a.mjs https://example.test/x',
    'curl example.test/x', 'npx example.test/x', 'npx example.test', 'node a.mjs example.corp', 'node a.mjs example.corp/b.mjs', 'git fetch /srv/x', 'git clone git@example.test:x', 'node lib/a1b2c3d4e5f6a7b8c9d0e1f2.mjs', 'npm test; fixture', 'npm test | fixture', 'npm test &&  fixture', 'npm\ttest']) {
    const text = lines(['npm test', hidden]); assert.match(text, /- 1 more, not shown here$/, hidden); assert.ok(!text.includes(hidden), hidden);
  }
  const common = ['npm ci', 'npm run lint:fix', 'npm run test -- src/a.test.mjs', 'npm test -- src/a.test.mjs', 'pnpm test', 'python3 -m pytest', 'python3 -m pytest tests/', 'uv run pytest -q', 'ruff check .', 'npx eslint .', 'npx tsc -p tsconfig.json', 'npx tsc --noEmit', 'pytest -q tests', 'cargo test --release', 'node --test tests/', 'node ./src/a.mjs', 'bash -n a.sh', 'go test -race ./...', 'git diff --check'];
  for (const command of common) assert.ok(lines([command]).includes('`' + command + '`'), command);
  assert.match(lines(['npm test'], { clean: text => text.replace('test', '[redacted]') }), /- 1 more, not shown here$/);
  // Only a plain path is ever asked for: with a repository that says yes to all, these are still only counted.
  for (const odd of ['node src/a.mjs\0', 'node ../src/a.mjs', 'node src/a.mjs;x', 'node /src/a.mjs', 'node .//src/a.mjs', 'node src//a.mjs', 'node src/.', 'node ./', 'node src/a.mjs//', 'node -x']) assert.match(lines(['npm test', odd], { atBase: () => true }), /- 1 more, not shown here$/, JSON.stringify(odd));
  assert.match(lines(['npm test', 'node src/a.mjs'], { atBase: undefined }), /`npm test`: exit 0\n- 1 more, not shown here$/, 'nobody could ask the repository');
  assert.match(workerRunLines([]).join(' '), /named no command.*did not test/); assert.match(workerRunLines(undefined).join(' '), /named no command/);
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
