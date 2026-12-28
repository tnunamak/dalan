// The download in steps, beyond the first commit: other commits of a repository that is here, a server that is gone at the end, a part
// that never arrives whole, a full disk. The slow line is scripts/lib/cut-line.mjs. No network, everything invented.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { test, after } from 'node:test';
import { cutLine, pause } from './lib/cut-line.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'first-more-'));
process.env.DALAN_WORKSPACE_ROOT = path.join(root, 'own'); delete process.env.DOT_BRIDGE_WORKSPACE_ROOT;
const { downloadInSteps, downloadText, lineWasCut, readStatus, safeDownload, sendThroughDownload, statusFile } = await import('../src/first-download.mjs');
const { prepareGithubRepo, verifyFetchedCommit } = await import('../src/projects.mjs');
const { line, job, reset, close } = await cutLine(root, 2e7);
after(async () => { await close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 2 ** 28 }).trim();
const mirrorOf = home => path.join(home, 'mirrors/workers/dot/fixture/large.git');
// Each commit is a list of [name, bytes]; every list of commits is a history of its own.
function serve(name, histories) {
  const at = path.join(root, name);
  git('init', '-q', '--bare', '-b', 'main', at);
  for (const key of ['allowFilter', 'allowAnySHA1InWant']) git('-C', at, 'config', `uploadpack.${key}`, 'true');
  return histories.map((commits, h) => {
    const parts = [];
    for (const [c, files] of commits.entries()) {
      parts.push(Buffer.from(`commit refs/heads/h${h}\ncommitter Fixture <fixture@example.invalid> ${1700000000 + c} +0000\ndata 2\nc\n`));
      for (const [file, bytes] of files) parts.push(Buffer.from(`M 100644 inline ${file}\ndata ${bytes.length}\n`), bytes, Buffer.from('\n'));
    }
    execFileSync('git', ['-C', at, 'fast-import', '--quiet'], { input: Buffer.concat(parts) });
    return git('-C', at, 'rev-parse', `h${h}`);
  });
}
const random = (count, size, folder) => Array.from({ length: count }, (_, i) => [`${folder}/${i}.bin`, crypto.randomBytes(size)]);
const whole = (home, sha) => { git('-C', mirrorOf(home), 'fsck', '--full'); assert.doesNotMatch(git('-C', mirrorOf(home), 'rev-list', '--objects', '--missing=print', sha), /^\?/m); };

test('other commits of a repository that is here come in steps too, and its jobs go on meanwhile', async () => {
  const [a, b] = serve('two.git', [[random(3, 200000, 'a')], [random(60, 100000, 'b')]]), home = path.join(root, 'two');
  reset(); assert.equal((await job(home, a, 'two.git').ended).code, 0);
  // Cut often: an ordinary fetch of the 6 MB would never arrive.
  reset([5e5, 1.5e6, 3e6, 4.5e6], 600000);
  const other = job(home, b, 'two.git');
  for (const until = performance.now() + 20000; !fs.existsSync(statusFile(mirrorOf(home))); await pause(50)) assert(performance.now() < until, 'the steps never began');
  await pause(1000);
  const since = performance.now(), known = await job(home, a, 'two.git').ended;
  assert.equal(known.code, 0, JSON.stringify(known)); assert(performance.now() - since < 6000, 'a job whose commits are here does not wait');
  assert(readStatus(mirrorOf(home))?.state === 'running', 'the other download still runs');
  const result = await other.ended;
  assert.equal(result.code, 0, JSON.stringify(result));
  assert(line.cutCount >= 3); assert(line.sent < 6e6 * 1.6, `${line.sent} bytes for 6 MB`);
  assert(result.answers.slice(0, -1).every(answer => /^The download of new commits of this repository is still running/.test(answer.error)), JSON.stringify(result.answers));
  whole(home, a); whole(home, b);
});

test('a job that waits behind the download of another one reads that', async () => {
  const [a, b] = serve('queue.git', [[random(80, 100000, 'a')], [random(2, 1000, 'b')]]), home = path.join(root, 'queue');
  reset([], 500000);
  const first = job(home, a, 'queue.git');
  for (const until = performance.now() + 20000; !fs.existsSync(statusFile(mirrorOf(home))); await pause(50)) assert(performance.now() < until);
  const results = await Promise.all([first.ended, job(home, b, 'queue.git').ended]);
  for (const result of results) assert.equal(result.code, 0, JSON.stringify(result));
  assert.match(results[1].answers[0].error, /It fetches the commits of another job first/);
  assert.doesNotMatch(results[0].answers[0].error, /another job/);
  whole(home, a); whole(home, b);
});

test('a complete download needs the server no more', async () => {
  const [a] = serve('gone.git', [[random(5, 1000, 'a')]]), home = path.join(root, 'gone');
  reset(); let late = 0;
  const packs = () => { try { return fs.readdirSync(path.join(mirrorOf(home), 'objects')).some(name => /^[a-f0-9]{2}$/.test(name)) || fs.readdirSync(path.join(mirrorOf(home), 'objects/pack')).length > 0; } catch { return false; } };
  line.refuse = () => packs() && ++late > 0;
  const result = await job(home, a, 'gone.git').ended;
  assert.equal(result.code, 0, JSON.stringify(result)); assert.equal(late, 0);
  whole(home, a);
});

test('a download that goes on for other commits gets small steps after the first cut, and counts its own files', async () => {
  const commits = Array.from({ length: 60 }, (_, i) => [[`f${i}`, crypto.randomBytes(3000)]]), [a] = serve('deep.git', [commits]);
  const home = path.join(root, 'deep'), folder = path.join(mirrorOf(home), 'first-download');
  git('init', '-q', '--bare', mirrorOf(home)); fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'plan.json'), JSON.stringify({ depth: 20000, step: 40, files: 50, speed: 0, pins: 'f'.repeat(40), files_total: 100000 }));
  reset([2500]);
  const running = job(home, a, 'deep.git'); let total = 0;
  while (running.child.exitCode === null) { total = Math.max(total, readStatus(mirrorOf(home))?.files_total ?? 0); await pause(10); }
  const result = await running.ended;
  assert.equal(result.code, 0, JSON.stringify(result));
  assert.equal(line.depths[0], 20000); assert(line.depths.length > 1 && line.depths[1] <= 40, JSON.stringify(line.depths));
  assert(total <= 60, `${total} file versions of 60`);
  whole(home, a);
});

test('a file that never arrives whole is named', async () => {
  const [a] = serve('big.git', [[[['docs/é.txt', Buffer.from('small\n')], ['media/film.bin', crypto.randomBytes(3e6)]]]]), home = path.join(root, 'big');
  reset(Array.from({ length: 60 }, (_, i) => (i + 1) * 1e6));
  const result = await job(home, a, 'big.git').ended;
  assert.equal(result.code, 1);
  assert.match(result.answers.at(-1).error, /^Dalan could not download the repository: the connection was cut 6 times in a row while it fetched one version of the file "media\/film\.bin", the last time after \d\.\d MB/);
  assert(line.cutCount < 12, `${line.cutCount} cuts`);
  reset(); assert.equal((await job(home, a, 'big.git').ended).code, 0, 'the next try goes on'); whole(home, a);
});

test('a full disk is called a full disk, and its error is not lost when the status cannot be written', async () => {
  const [a] = serve('disk.git', [[random(1, 10, 'a')]]), mirror = path.join(root, 'disk-mirror');
  git('init', '-q', '--bare', mirror);
  const full = 'fatal: write error: No space left on device\nfatal: fetch-pack: invalid index-pack output';
  await assert.rejects(downloadInSteps({ mirror, url: 'file://' + path.join(root, 'disk.git'), pins: [a], lock: mirror, git: args => git(...args), stdio: input => [input, 'pipe', 'pipe'],
    fetch: async () => { fs.mkdirSync(statusFile(mirror) + '.new'); throw new Error(full); } }), error => error.message === full);
  assert.equal(readStatus(mirror).state, 'failed');
  const bin = path.join(root, 'bin'), real = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim(), before = process.env.PATH;
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nfor a in "$@"; do if [ "$a" = fetch ]; then echo '${full.split('\n')[0]}' >&2; exit 128; fi; done\nexec ${real} "$@"\n`, { mode: 0o700 });
  process.env.DALAN_GITHUB_REPO_URL_FIXTURE_SDISK = 'file://' + path.join(root, 'disk.git'); process.env.PATH = bin + path.delimiter + before;
  try { assert.throws(() => prepareGithubRepo({ github_repo: 'fixture/disk', base_sha: a }, { worker: 'dot' }), /^Error: The disk of the computer that runs Dalan is full/); }
  finally { process.env.PATH = before; }
});

test('a commit with a very long list of files is checked, and a file that is missing is still found', () => {
  const at = path.join(root, 'many.git'), folder = 'x'.repeat(180), count = 170000;
  git('init', '-q', '--bare', '-b', 'main', at);
  const rows = ['blob\nmark :1\ndata 2\na\n', 'commit refs/heads/main\ncommitter Fixture <fixture@example.invalid> 1700000000 +0000\ndata 2\nc\n'];
  for (let i = 0; i < count; i++) rows.push(`M 100644 :1 ${i % 200}/${folder}/${i}\n`);
  execFileSync('git', ['-C', at, '-c', 'fastimport.unpackLimit=1000000', 'fast-import', '--quiet'], { input: rows.join('') });
  const sha = git('-C', at, 'rev-parse', 'main'), blob = git('-C', at, 'rev-parse', `main:0/${folder}/0`);
  verifyFetchedCommit(at, sha, 'base');
  fs.rmSync(path.join(at, 'objects', blob.slice(0, 2), blob.slice(2)));
  assert.throws(() => verifyFetchedCommit(at, sha, 'base'), { mirrorIncomplete: true, message: new RegExp(`missing blob ${blob}`) });
});

test('going through a long history counts as movement, and its sender reads it', async () => {
  let clock = 0;
  const wait = { now: () => clock, pause: async ms => { clock += ms; } };
  const how = scanned => Object.assign(new Error('still running'), { kind: 'http', repository_download: { bytes: 5, files_have: 0, files_total: 0, scanned, reading: true } });
  assert.equal(await sendThroughDownload(async () => { if (clock > 3e6) return 'stored'; throw how(1 + Math.floor(clock / 300000)); }, wait), 'stored');
  const from = clock; await assert.rejects(sendThroughDownload(async () => { throw how(7); }, wait), /still running/); assert.equal(clock - from, 600000);
  assert.match(downloadText(safeDownload(how(1234).repository_download)), /goes through the history.*1234 entries read/);
});

test('a cut line is told from an answer of the server', () => {
  for (const text of ['gnutls_handshake() failed: The TLS connection was non-properly terminated.', 'Could not resolve host: github.com (Temporary failure in name resolution)', 'ssh: Name or service not known',
    'error: RPC failed; curl 56 object not found in cache; early EOF']) assert.equal(lineWasCut(text), true, text);
  for (const text of ["fatal: repository 'https://example.com/x/' not found", 'remote: Repository not found.\nfatal: early EOF', "fatal: couldn't find remote ref " + 'a'.repeat(40), 'The requested URL returned error: 404']) assert.equal(lineWasCut(text, true), false, text);
  const many = 'fatal: unable to access: The requested URL returned error: 403';
  assert.equal(lineWasCut(many), false); assert.equal(lineWasCut(many, true), true, 'the sign-in was good a moment ago, so these are too many requests');
});
