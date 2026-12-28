// A Git server over HTTP on one slow line that can be cut, and a job that looks at a repository there as an admission scan does: in a
// thread, asked again while the download runs. For the tests of the first download.
import { spawn } from 'node:child_process';
import http from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

const self = fileURLToPath(import.meta.url), OVERRIDE = 'DALAN_GITHUB_REPO_URL_FIXTURE_SLARGE';
export const REPO = 'fixture/large', pause = ms => new Promise(resolve => setTimeout(resolve, ms));

/** `root` holds the repositories. `line` counts and cuts; `line.refuse(url)` may close a request at once. */
export async function cutLine(root, RATE) {
  const line = { sent: 0, cuts: [], rate: RATE, cutCount: 0, requests: 0, depths: [], refuse: null };
  const server = http.createServer((req, res) => {
    res.setMaxListeners(0);
    const url = new URL(req.url, 'http://localhost');
    if (line.refuse?.(url)) { req.destroy(); return; }
    const child = spawn('git', ['http-backend'], { env: { PATH: process.env.PATH, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: '1', PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1),
      REQUEST_METHOD: req.method, CONTENT_TYPE: req.headers['content-type'] ?? '', HTTP_CONTENT_ENCODING: req.headers['content-encoding'] ?? '', GIT_PROTOCOL: req.headers['git-protocol'] ?? '',
      ...(req.headers['content-length'] ? { CONTENT_LENGTH: req.headers['content-length'] } : {}) }, stdio: ['pipe', 'pipe', 'ignore'] });
    child.stdin.on('error', () => {}); req.pipe(child.stdin); line.requests++;
    let asked = ''; req.on('data', data => { asked += data.toString('latin1'); }); req.on('end', () => { const part = /([0-9a-f]{4})deepen (\d+)/.exec(asked); if (part) line.depths.push(Number(part[2].slice(0, parseInt(part[1], 16) - 11))); });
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
  const reset = (cuts = [], rate = RATE) => Object.assign(line, { sent: 0, cuts, rate, cutCount: 0, requests: 0, free: 0, depths: [], refuse: null });
  const close = async () => {
    for (const child of jobs) child.kill('SIGKILL');
    server.close(); server.closeAllConnections();
    await pause(jobs.size ? 2500 : 0); // a download that lost its Dalan ends within a second
  };
  return { line, job, reset, close };
}

if (!isMainThread && workerData?.cutLineJob) {
  const { prepareGithubRepo } = await import('../../src/projects.mjs');
  try { parentPort.postMessage({ mirror: prepareGithubRepo({ github_repo: REPO, base_sha: workerData.cutLineJob }, { worker: 'dot' }) }); }
  catch (error) { parentPort.postMessage({ error: error.message, download: error.repositoryDownload ?? null }); }
} else if (isMainThread && process.argv[1] === self && process.argv[2] === '--job') {
  const once_ = () => new Promise((resolve, reject) => { const w = new Worker(self, { workerData: { cutLineJob: process.argv[3] } }); w.once('message', resolve); w.once('error', reject); });
  for (;;) {
    const answer = await once_();
    console.log(JSON.stringify(answer));
    if (!answer.download) process.exit(answer.mirror ? 0 : 1);
    await pause(200);
  }
}
