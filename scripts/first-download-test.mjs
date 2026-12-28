// The first download of a large repository on a line that is slow and is cut. A local Git server over HTTP limits the speed, cuts the
// connection and counts what it sends. No network, everything invented.
//   node scripts/first-download-test.mjs                                    small, in about a minute
//   FIRST_DOWNLOAD_MB=300 FIRST_DOWNLOAD_RATE=12000000 node scripts/first-download-test.mjs    the measurement, with its figures
import assert from 'node:assert/strict';
import { test } from 'node:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

const self = fileURLToPath(import.meta.url), REPO = 'fixture/large', OVERRIDE = 'DALAN_GITHUB_REPO_URL_FIXTURE_SLARGE';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

// One job's look at the repository, as the admission scan does it: in a thread, asked again while the download runs.
if (!isMainThread) {
  const { prepareGithubRepo } = await import('../src/projects.mjs');
  try { parentPort.postMessage({ mirror: prepareGithubRepo({ github_repo: REPO, base_sha: workerData }, { worker: 'dot' }) }); }
  catch (error) { parentPort.postMessage({ error: error.message, download: error.repositoryDownload ?? null }); }
} else if (process.argv[2] === '--job') {
  const once_ = () => new Promise((resolve, reject) => { const w = new Worker(self, { workerData: process.argv[3] }); w.once('message', resolve); w.once('error', reject); });
  for (;;) {
    const answer = await once_();
    console.log(JSON.stringify(answer));
    if (!answer.download) process.exit(answer.mirror ? 0 : 1);
    await pause(200);
  }
} else {
  const MB = Number(process.env.FIRST_DOWNLOAD_MB ?? 6), RATE = Number(process.env.FIRST_DOWNLOAD_RATE ?? 700000);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'first-download-')), served = path.join(root, 'served.git');
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 2 ** 28 }).trim();
  const report = (name, figures) => console.log('FIGURES ' + JSON.stringify({ name, ...figures }));

  // Three of four megabytes cannot be made smaller; the rest is text that changes a little with each commit.
  async function build() {
    git('init', '-q', '--bare', '-b', 'main', served);
    git('-C', served, 'config', 'uploadpack.allowFilter', 'true');
    const child = spawn('git', ['-C', served, 'fast-import', '--quiet'], { stdio: ['pipe', 'ignore', 'inherit'] });
    const put = async data => { if (!child.stdin.write(data)) await once(child.stdin, 'drain'); };
    const size = MB < 50 ? 20000 : 100000, commits = Math.ceil(MB * 1e6 / size / 10), text = Array.from({ length: 2000 }, (_, i) => `line ${i} ${crypto.createHash('md5').update(String(i)).digest('hex')}`);
    for (let c = 0; c < commits; c++) {
      await put(`commit refs/heads/main\ncommitter Fixture <fixture@example.invalid> ${1700000000 + c} +0000\ndata 2\nc\n`);
      for (let f = 0; f < 10; f++) { const data = crypto.randomBytes(size); await put(`M 100644 inline data/${f}/${c % 40}.bin\ndata ${size}\n`); await put(data); await put('\n'); }
      text[c % text.length] = `changed in ${c}`;
      const words = Buffer.from(text.join('\n')); await put(`M 100644 inline text/${c % 5}.txt\ndata ${words.length}\n`); await put(words); await put('\n');
    }
    child.stdin.end(); await once(child, 'close');
    return git('-C', served, 'rev-parse', 'main');
  }

  const line = { sent: 0, cuts: [], rate: RATE, cutCount: 0, requests: 0 };
  const server = http.createServer((req, res) => {
    res.setMaxListeners(0);
    const url = new URL(req.url, 'http://localhost');
    const child = spawn('git', ['http-backend'], { env: { PATH: process.env.PATH, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: '1', PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1),
      REQUEST_METHOD: req.method, CONTENT_TYPE: req.headers['content-type'] ?? '', HTTP_CONTENT_ENCODING: req.headers['content-encoding'] ?? '', GIT_PROTOCOL: req.headers['git-protocol'] ?? '',
      ...(req.headers['content-length'] ? { CONTENT_LENGTH: req.headers['content-length'] } : {}) }, stdio: ['pipe', 'pipe', 'ignore'] });
    child.stdin.on('error', () => {}); req.pipe(child.stdin); line.requests++;
    res.on('close', () => child.kill('SIGKILL'));
    void (async () => {
      let head = Buffer.alloc(0), open = false;
      for await (let data of child.stdout) {
        if (!open) {
          head = Buffer.concat([head, data]); const end = head.indexOf('\r\n\r\n'); if (end < 0) continue;
          let status = 200;
          for (const row of head.toString('latin1', 0, end).split('\r\n')) { const at = row.indexOf(':'), key = row.slice(0, at), value = row.slice(at + 1).trim(); if (key === 'Status') status = Number(value.slice(0, 3)); else res.setHeader(key, value); }
          res.writeHead(status); open = true; data = head.subarray(end + 4);
        }
        for (let at = 0; at < data.length; at += 16384) {
          const part = data.subarray(at, at + 16384);
          if (res.destroyed) return;
          line.sent += part.length;
          // One line for everybody, so that it cannot get faster with more connections.
          line.free = Math.max(line.free ?? 0, performance.now()) + part.length / line.rate * 1000;
          if (!res.write(part)) await Promise.race([once(res, 'drain'), once(res, 'close')]);
          const wait = line.free - performance.now(); if (wait > 5) await pause(wait);
          if (line.cuts.length && line.sent >= line.cuts[0]) { line.cuts.shift(); line.cutCount++; res.destroy(); return; }
        }
      }
      res.end();
    })().catch(() => res.destroy());
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

  const jobs = new Set();
  const job = (home, sha, name = 'served.git') => {
    const env = { ...process.env, DALAN_WORKSPACE_ROOT: home, [OVERRIDE]: `http://127.0.0.1:${server.address().port}/${name}` };
    delete env.DOT_BRIDGE_WORKSPACE_ROOT;
    const child = spawn(process.execPath, [self, '--job', sha], { env, stdio: ['ignore', 'pipe', 'pipe'] }), answers = []; let rest = '', errors = '';
    jobs.add(child); child.once('close', () => jobs.delete(child));
    child.stdout.on('data', data => { rest += data; const rows = rest.split('\n'); rest = rows.pop(); for (const row of rows) answers.push(JSON.parse(row)); });
    child.stderr.on('data', data => { errors += data; });
    return { child, answers, ended: once(child, 'close').then(([code]) => ({ code, answers, errors })) };
  };
  const reset = (cuts = [], rate = RATE) => Object.assign(line, { sent: 0, cuts, rate, cutCount: 0, requests: 0, free: 0 });
  const mirrorOf = home => path.join(home, 'mirrors/workers/dot/fixture/large.git');
  const complete = (home, sha) => {
    const mirror = mirrorOf(home);
    git('-C', mirror, 'fsck', '--full', '--strict');
    assert.equal(git('-C', mirror, 'cat-file', '-t', sha), 'commit');
    assert.equal(git('-C', mirror, 'rev-list', '--objects', '--missing=print', sha).split('\n').sort().join(), git('-C', served, 'rev-list', '--objects', sha).split('\n').sort().join(), 'every object of the source');
    assert.deepEqual(fs.readdirSync(mirror).filter(name => name.startsWith('first-download')), [], 'nothing of the steps is left');
    assert(!fs.existsSync(path.join(mirror, 'shallow')));
    assert.doesNotMatch(fs.readFileSync(path.join(mirror, 'config'), 'utf8'), /127\.0\.0\.1|promisor/, 'no address and no partial copy in the configuration');
  };
  const neverFailed = answers => { for (const answer of answers.slice(0, -1)) assert.match(answer.error, /^The first download of this repository is still running: [\d.]+ MB so far.*Nothing has failed/); };

  try {
    const sha = await build(), whole = Number(/size-pack: (\d+)/.exec(git('-C', served, 'count-objects', '-v'))[1]) * 1024;
    let clean = 0;
    report('source', { commits: Number(git('-C', served, 'rev-list', '--count', 'main')), pack_bytes: whole, rate: RATE });

    await test('without a cut', async () => {
      reset(); const since = performance.now(), home = path.join(root, 'clean'), result = await job(home, sha).ended;
      assert.equal(result.code, 0, JSON.stringify(result)); complete(home, sha); clean = line.sent;
      report('no cut', { seconds: Math.round((performance.now() - since) / 1000), sent: line.sent, of_whole_pack: +(line.sent / whole).toFixed(3), requests: line.requests });
      assert(clean < whole * 1.3, `${clean} for ${whole}`);
    });

    await test('a download that is cut off three times finishes and fetches almost nothing twice', async () => {
      reset([clean * .3, clean * .55, clean * .8]); const since = performance.now(), home = path.join(root, 'cut'), result = await job(home, sha).ended;
      assert.equal(result.code, 0, JSON.stringify(result)); assert.equal(line.cutCount, 3); neverFailed(result.answers); complete(home, sha);
      report('three cuts', { seconds: Math.round((performance.now() - since) / 1000), sent: line.sent, sent_twice: line.sent - clean, share: +((line.sent - clean) / clean).toFixed(3), requests: line.requests });
      // A cut costs the open step at most: five seconds of the line, and never more than 32 MiB.
      assert(line.sent - clean < 3 * Math.min(32 * 2 ** 20, Math.max(2 ** 20, 5 * RATE)) * 1.5, `${line.sent - clean} bytes twice`);
    });

    await test('a job waits and says how far the download is; two jobs download once', async () => {
      reset([], MB < 50 ? RATE / 2 : RATE); const home = path.join(root, 'two'), first = job(home, sha); await pause(1500);
      const results = await Promise.all([first.ended, job(home, sha).ended]);
      for (const result of results) {
        assert.equal(result.code, 0, JSON.stringify(result)); neverFailed(result.answers);
        const seen = result.answers.slice(0, -1).map(answer => answer.download);
        assert(seen.length >= 1, 'at least one answer before the end');
        assert(seen.every((one, i) => one.bytes > 0 && one.files_total > 0 && (!i || one.files_have >= seen[i - 1].files_have)), JSON.stringify(seen));
      }
      complete(home, sha);
      report('two jobs', { sent: line.sent, answers: results.map(result => result.answers.length - 1), says: results[0].answers[0].error });
      assert(line.sent < clean * 1.1, `${line.sent} for ${clean}`);
    });

    await test('a stop of Dalan in the middle ends the download, and the next start goes on', async () => {
      reset(); const home = path.join(root, 'stopped');
      const upTo = async (asker, bytes) => { while (line.sent < bytes) { await pause(50); assert(!asker.answers.some(answer => answer.mirror || !answer.download), JSON.stringify(asker.answers)); } };
      const quiet = async () => { let last = -1; for (const until = performance.now() + 20000; last !== line.sent; await pause(1500)) { assert(performance.now() < until, 'the download goes on without Dalan'); last = line.sent; } return line.sent; };
      const first = job(home, sha); await upTo(first, clean * .35);
      first.child.kill('SIGKILL'); await first.ended;
      const one = await quiet(); assert(one < clean * .9, 'a download does not outlive the Dalan that asked for it');
      // Now everything that belongs to it dies at the same moment, as when the computer loses its power.
      const second = job(home, sha); await upTo(second, clean * .7);
      if (process.platform === 'linux') for (const pid of fs.readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
        try { if (fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').includes('DALAN_WORKSPACE_ROOT=' + home)) process.kill(Number(pid), 'SIGKILL'); } catch {}
      } else second.child.kill('SIGKILL');
      await second.ended;
      const two = await quiet(), third = await job(home, sha).ended;
      assert.equal(third.code, 0, JSON.stringify(third)); neverFailed(third.answers); complete(home, sha);
      report('two stops', { sent: [one, two - one, line.sent - two], sent_twice: line.sent - clean, share: +((line.sent - clean) / clean).toFixed(3) });
      assert(line.sent - clean < 2 * Math.min(32 * 2 ** 20, Math.max(2 ** 20, 5 * RATE)) * 1.5, 'no start begins again');
    });

    // Real small repositories failed here: told which commits are present, a server with a bitmap index, as GitHub has, leaves their files out.
    await test('a small repository arrives with all its files', async () => {
      reset(); const small = path.join(root, 'small.git'), home = path.join(root, 'small');
      git('init', '-q', '--bare', '-b', 'main', small); git('-C', small, 'config', 'uploadpack.allowFilter', 'true');
      const who = 'committer Fixture <fixture@example.invalid>', file = (name, text) => `M 100644 inline ${name}\ndata ${text.length}\n${text}\n`;
      execFileSync('git', ['-C', small, 'fast-import', '--quiet'], { input: `commit refs/heads/main\nmark :1\n${who} 1700000000 +0000\ndata 2\na\n${file('README', 'one\n')}`
        + `commit refs/heads/side\nmark :2\n${who} 1700000001 +0000\ndata 2\nb\nfrom :1\n${file('README', 'two\n')}`
        + `commit refs/heads/main\nmark :3\n${who} 1700000002 +0000\ndata 2\nc\nfrom :1\nmerge :2\n${file('README', 'two\n')}\n` });
      git('-C', small, 'repack', '-adbq');
      const tip = git('-C', small, 'rev-parse', 'main'), result = await job(home, tip, 'small.git').ended;
      assert.equal(result.code, 0, JSON.stringify(result));
      git('-C', mirrorOf(home), 'fsck', '--full', '--strict');
      assert.doesNotMatch(git('-C', mirrorOf(home), 'rev-list', '--objects', '--missing=print', tip), /^\?/m, 'no file is missing');
    });

    await test('a repository that is not there is refused at once', async () => {
      reset(); const since = performance.now(), result = await job(path.join(root, 'none'), 'f'.repeat(40)).ended;
      assert.equal(result.code, 1); assert.match(result.answers.at(-1).error, /base SHA cannot be fetched/); assert(performance.now() - since < 10000);
    });

    await test('after a power cut, another program with the same process number is not the download', async () => {
      const { stillRuns } = await import('../src/first-download.mjs');
      const status = { state: 'running', pid: process.pid, at: 1e12 };
      assert.equal(stillRuns(status, 1e12 + 130000), true, 'the silent last part still runs');
      assert.equal(stillRuns(status, 1e12 + 600000), false);
      assert.equal(stillRuns({ ...status, state: 'done' }, 1e12), false);
    });

    await test('the sender waits for the download, also through a restart, and gives up only when nothing moves', async () => {
      const { sendThroughDownload } = await import('../src/first-download.mjs');
      let clock = 0; const now = () => clock, wait = async ms => { clock += ms; };
      const how = bytes => Object.assign(new Error('still running'), { kind: 'http', request_certainty: 'declined', repository_download: { bytes, files_have: 0, files_total: 9 } });
      const gone = Object.assign(new Error('gone'), { kind: 'transport', request_certainty: 'unconfirmed' }), said = [], script = [how(1e6), how(2e6), gone, gone, how(3e6)];
      assert.equal(await sendThroughDownload(async () => { if (script.length) throw script.shift(); return 'stored'; }, { now, pause: wait, tell: text => said.push(text) }), 'stored');
      assert.match(said[0], /1\.0 MB so far/); assert(said.some(text => /not running at the moment/.test(text)));
      await assert.rejects(sendThroughDownload(async () => { throw how(5); }, { now, pause: wait }), /still running/);
      await assert.rejects(sendThroughDownload(async () => { throw gone; }, { now, pause: wait }), /gone/, 'without a download nothing changes');
      let sends = 0; const began = clock;
      await assert.rejects(sendThroughDownload(async () => { throw how(++sends); }, { now, pause: wait, limitMs: 60000 }), /still running/); assert(clock - began <= 62000);
    });
  } finally {
    for (const child of jobs) child.kill('SIGKILL');
    server.close(); server.closeAllConnections();
    await pause(jobs.size ? 2500 : 0); // a download that lost its Dalan ends within a second
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
