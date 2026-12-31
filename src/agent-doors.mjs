// One long poll per main client session. The bridge owns the inbox, the words of the bell and the decision to ring.
import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { adminRequest } from './admin-http-client.mjs';
import { adminSocketPath } from './admin-socket.mjs';
import { ownPathFolders } from './cli-name.mjs';
import { isSessionNoticeConsumer, sentBy } from './consumer.mjs';
import { callerHome, serviceHomeFor } from './default-home.mjs';
import { defaultPath } from './paths.mjs';
import { acquirePrivateLock } from './service-update-lock.mjs';
import { currentSession, nearestHost, processAlive, processStart } from './wake.mjs';

const run = promisify(execFile);
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const absolute = value => typeof value === 'string' && path.isAbsolute(value) && !/[\0\r\n]/.test(value);
const refused = reason => ({ accepted: false, reason });
const accepted = { accepted: true };
const excluded = env => !!(env.DALAN_WORKER_RUN || env.T3CODE_THREAD_ID || env.CLAUDE_CODE_AGENT_ID ||
  env.CLAUDE_CODE_SUBAGENT_ID || env.OPENCODE_PARENT_SESSION_ID || env.DALAN_CONSUMER?.startsWith('subagent:'));

export function ownerLink(env) {
  const home = serviceHomeFor(env);
  const dataDir = defaultPath(home, '.local/share/dot-bridge');
  const socket = adminSocketPath(dataDir);
  const file = defaultPath(home, '.config/dot-bridge/operator.key');
  return {
    dataDir,
    async call(route, options) {
      // Read again on reconnect. Never send this key to a socket named by a tool call.
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || (stat.mode & 0o777) !== 0o600) throw Error('The operator key must be private.');
      const key = fs.readFileSync(file, 'utf8').trim();
      if (!key) throw Error('The operator key is empty.');
      return adminRequest(socket, route, { ...options, headers: { 'x-operator-key': key } });
    },
  };
}

function placeFor(client, id, env, folder = process.cwd()) {
  const home = callerHome(env);
  if (!absolute(home) || !absolute(folder)) return null;
  const config = client === 'codex' ? env.CODEX_HOME || path.join(home, '.codex')
    : client === 'claude' ? env.CLAUDE_CONFIG_DIR || path.join(home, '.claude')
    : env.OPENCODE_CONFIG_DIR || path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'opencode');
  const address = `session:${client}:${id}`;
  if (!absolute(config) || !isSessionNoticeConsumer(address) || client === 'codex' && !uuid.test(id)) return null;
  return { address, client, config, folder };
}

// Send no tokens, shell startup options, inherited session IDs or permission settings. A resume reconstructs
// the same allowlist even if an earlier version recorded more. Relative PATH entries depend on the repository.
function environmentFor(env, { client, config }) {
  const out = { HOME: callerHome(env), PATH: ownPathFolders(env).filter(absolute).join(path.delimiter) };
  for (const name of ['DALAN_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR'])
    if (absolute(env[name])) out[name] = env[name];
  if (/^unix:path=\/[^,;\r\n]+$/.test(env.DBUS_SESSION_BUS_ADDRESS)) out.DBUS_SESSION_BUS_ADDRESS = env.DBUS_SESSION_BUS_ADDRESS;
  if (client === 'codex') out.CODEX_HOME = config;
  if (client === 'claude') out.CLAUDE_CONFIG_DIR = config;
  if (client === 'opencode' && env.OPENCODE_CONFIG_DIR) out.OPENCODE_CONFIG_DIR = config;
  return out;
}

async function commandFor({ client, folder }, env, signal) {
  let file;
  for (const dir of ownPathFolders(env).filter(absolute)) {
    try {
      const candidate = fs.realpathSync(path.join(dir, client));
      if (!fs.statSync(candidate).isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      file = candidate;
      break;
    } catch { /* try the next absolute folder */ }
  }
  if (!file) return refused('client_missing');
  if (client === 'claude') env = { ...env, DALAN_BACKGROUND_SESSION: '1' };
  const options = { env, cwd: folder, maxBuffer: 128 * 1024, killSignal: 'SIGKILL' };
  const probe = async args => (await run(file, args, { ...options, timeout: 3000, signal })).stdout;
  try {
    const help = await probe(client === 'codex' ? ['queue', '--help'] : client === 'opencode' ? ['run', '--help'] : ['--help']);
    const flags = client === 'codex' ? ['--thread', '--message'] : client === 'claude' ? ['--bg', '--resume'] : ['--session'];
    if (!flags.every(flag => help.includes(flag)) ||
        client === 'opencode' && !/^(?:opencode\s+)?v?[2-9]\./i.test((await probe(['--version'])).trim())) return refused('client_too_old');
  } catch { return refused('client_probe_failed'); }
  return async (id, line) => {
    try {
      if (client === 'opencode') {
        // run can stay attached for the entire turn. Let it finish even when the door closes.
        const child = spawn(file, ['run', '--session', id, line], { env, cwd: folder, detached: true, stdio: 'ignore' });
        return await new Promise(resolve => {
          child.once('error', () => resolve(refused('client_failed')));
          child.once('spawn', () => { child.unref(); resolve(accepted); });
        });
      }
      const args = client === 'claude' ? ['--bg', '--resume', id, line] : ['queue', '--thread', id, '--message', line];
      await run(file, args, { ...options, timeout: 15_000 });
      return accepted;
    } catch (error) {
      // A timeout or a lost reply after launch may have queued the turn. A refusal lets the bridge retry it.
      if (error.killed || error.signal || error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return accepted;
      return refused('client_failed');
    }
  };
}

// The last process belongs to the door, not to a later /seen request. A disconnected socket proves nothing.
export async function openClosed({ address, place, environment, process: last = place?.process, line, still = () => true }) {
  if (!Number.isSafeInteger(last?.pid) || last.pid <= 1 || typeof last.start !== 'string' || !last.start.trim() ||
      process.platform === 'linux' && !/^\d+$/.test(last.start)) return refused('process_unknown');
  if (processAlive(last.pid, last.start)) return refused('client_running');
  const id = typeof address === 'string' && address.split(':')[2];
  if (!['claude', 'codex', 'opencode'].includes(place?.client) || !absolute(environment?.HOME) ||
      !absolute(place.folder) || !absolute(place.config) || typeof environment.PATH !== 'string' ||
      typeof line !== 'string' || !line || line.startsWith('-') || line.includes('\0')) return refused('invalid_door');
  const original = placeFor(place.client, id, environment, place.folder);
  if (!original || original.address !== address || original.config !== place.config) return refused('invalid_door');
  try { if (!fs.statSync(place.folder).isDirectory()) return refused('folder_missing'); }
  catch { return refused('folder_missing'); }
  const command = await commandFor(place, environmentFor(environment, place));
  // The look for the client took a while. The person may have said no since, or opened the session.
  if (typeof command !== 'function') return command;
  if (!still()) return refused('switched_off');
  return processAlive(last.pid, last.start) ? refused('client_running') : command(id, line);
}

function privateFolder(dataDir) {
  const dir = path.join(dataDir, 'agent-doors');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw Error('A private door folder is required.');
  return dir;
}

const fifoPath = (dir, id) => path.join(dir, id + '.fifo');
function privatePipe(stat) {
  return stat.isFIFO() && stat.uid === process.getuid() && (stat.mode & 0o777) === 0o600;
}

// The short-lived CLI serializes reader election. The shell alone waits. A new hook can reclaim the same
// pipe after SIGKILL at any point, including between publishing the pid and entering read.
export async function prepareClaudeHook(env, pid, input, link = ownerLink(env)) {
  if (excluded(env) || input.agent_id || typeof input.session_id !== 'string' || !uuid.test(input.session_id) || !Number.isSafeInteger(pid) || pid <= 1) return;
  const { wake } = await link.call('/owner-agents', { timeoutMs: 1500 });
  if (wake !== true) {
    // A Stop after wake was switched off also retires a listener from the preceding turn.
    const dir = path.join(link.dataDir, 'agent-doors');
    if (fs.existsSync(dir)) ringPipe(fifoPath(privateFolder(link.dataDir), input.session_id), '');
    return;
  }
  const dir = privateFolder(link.dataDir), pipe = fifoPath(dir, input.session_id);
  const release = acquirePrivateLock(pipe + '.lock', 'another hook is starting', { waitMs: 500 });
  try {
    let reader;
    try { reader = JSON.parse(fs.readFileSync(pipe + '.reader', 'utf8')); } catch {}
    if (reader && processAlive(reader.pid, reader.start)) return;
    const start = processStart(pid);
    if (!start) return;
    if (!fs.lstatSync(pipe, { throwIfNoEntry: false }))
      execFileSync('/usr/bin/mkfifo', ['-m', '600', pipe], { stdio: 'ignore' });
    if (!privatePipe(fs.lstatSync(pipe))) return;
    fs.writeFileSync(pipe + '.reader', JSON.stringify({ pid, start }), { mode: 0o600 });
    return pipe;
  } finally { release(); }
}

function writer(pipe) {
  let fd;
  try {
    fd = fs.openSync(pipe, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
    if (privatePipe(fs.fstatSync(fd))) return fd;
    fs.closeSync(fd);
  } catch { /* ENXIO: there is no reader. */ }
  return null;
}

function ringPipe(pipe, line) {
  const fd = writer(pipe);
  if (fd === null) return refused('no_reader');
  try {
    const bytes = Buffer.from(line.replace(/[\r\n]+/g, ' ') + '\n');
    return fs.writeSync(fd, bytes) === bytes.length ? accepted : refused('pipe_full');
  } catch { return refused('reader_gone'); }
  finally { fs.closeSync(fd); }
}

/** Where a command runs that an agent started, for `dalan messages to here`. */
export function currentPlace(env = process.env) {
  if (env.T3CODE_THREAD_ID) return { place: { client: 't3', thread: env.T3CODE_THREAD_ID } };
  if (excluded(env)) return null;
  const { address, ...place } = identify(env, ownerLink(env).dataDir)?.place ?? {};
  return address ? { address, place } : null;
}

export async function seenAgent(env, typed, link = ownerLink(env)) {
  if (excluded(env) || typed && env.DALAN_BACKGROUND_SESSION) return;
  const place = typed ? placeFor('claude', env.CLAUDE_CODE_SESSION_ID, env) : identify(env, link.dataDir)?.place;
  if (place) await link.call('/owner-agents/seen', { method: 'POST', payload: { ...place, typed }, timeoutMs: 700 });
}

function identify(env, dataDir, client) {
  const host = nearestHost(dataDir, process.pid, env);
  if (!host || client && host.harness !== client || !['claude', 'codex', 'opencode'].includes(host.harness)) return;
  const start = processStart(host.pid);
  if (!start) return;
  const session = host.harness === 'claude' ? currentSession({ dataDir, env }) : null;
  const id = host.harness === 'claude' ? session?.session_id : host.harness === 'codex' ? env.CODEX_THREAD_ID : env.OPENCODE_SESSION_ID;
  const place = placeFor(host.harness, id, env, session?.cwd || process.cwd());
  if (place) return { place, id, process: { pid: host.pid, start } };
}

export function startDoor({ env = process.env, link, ring, client, tools = false }) {
  if (excluded(env)) return null;
  let identity, dir, release;
  try {
    link ??= ownerLink(env);
    identity = identify(env, link.dataDir, client);
    if (!identity) return null;
    dir = privateFolder(link.dataDir);
    release = acquirePrivateLock(path.join(dir, identity.place.address + '.lock'), 'session already listening');
  } catch { return null; }
  const { place, id, process: host } = identity;
  const environment = environmentFor(env, place);
  const stop = new AbortController(), { signal } = stop;
  const pipe = fifoPath(dir, id);
  // A reader can start after the bridge has already accepted a long poll with can_ring:false.
  // Replace that poll when the hook claims the pipe. Opening the read end follows the short CLI's exit.
  let watcher, refresh, polling = false, ready;
  if (!ring && place.client === 'claude') {
    try {
      watcher = fs.watch(dir, (_, file) => {
        if (!file || file === id + '.fifo.reader') refresh?.abort();
      });
      watcher.on('error', () => watcher.close());
    } catch { /* the next long poll also checks the reader */ }
  }
  const started = new Promise(resolve => { ready = resolve; });
  const close = () => { stop.abort(); watcher?.close(); ready(false); release(); };
  async function listen() {
    let command, lastReader, backoff = 250;
    while (!signal.aborted && processAlive(host.pid, host.start)) {
      try {
        refresh = new AbortController();
        let can_ring = !!ring, reader;
        if (!ring && place.client === 'claude') {
          try { reader = fs.readFileSync(pipe + '.reader', 'utf8'); } catch {}
          let fd = reader && reader !== lastReader ? writer(pipe) : null;
          if (fd === null && reader && reader !== lastReader) {
            for (let i = 0; i < 10 && fd === null; i++) {
              await delay(50, null, { signal });
              fd = writer(pipe);
            }
          }
          can_ring = fd !== null;
          if (can_ring) {
            fs.closeSync(fd);
            // A replacement can claim the pipe while we wait for the old reader to open it.
            // Only advertise the incarnation that actually opened the read end.
            if (fs.readFileSync(pipe + '.reader', 'utf8') !== reader) continue;
          }
        } else if (!ring) {
          command ??= await commandFor(place, environment, signal);
          can_ring = typeof command === 'function';
        }
        if (signal.aborted) break;
        const pollSignal = watcher ? AbortSignal.any([signal, refresh.signal]) : signal;
        const pending = link.call('/owner-agents/door', { method: 'POST', timeoutMs: 60_000, signal: pollSignal,
          payload: { version: 1, ...place, process: host, environment, can_ring } });
        polling = true;
        ready(can_ring);
        const { bell } = await pending;
        polling = false;
        backoff = 250;
        if (bell && can_ring && !signal.aborted && processAlive(host.pid, host.start)) {
          const line = tools ? bell.line_tools : bell.line_cli;
          if (typeof line !== 'string' || !line || line.startsWith('-')) continue;
          if (ring) await ring(line);
          else if (place.client === 'claude') {
            lastReader = reader; // one exit, even while a stopped hook still has its descriptor open
            ringPipe(pipe, line);
          } else await command(id, line);
        }
      } catch (error) {
        polling = false;
        if (signal.aborted) break;
        if (refresh.signal.aborted) continue;
        await delay(error.http_status === 404 ? 30_000 : backoff, null, { signal });
        backoff = Math.min(10_000, 2 * backoff);
      }
    }
  }
  void listen().catch(() => {}).finally(close);
  return {
    address: place.address, close,
    async status() {
      if (!await started || signal.aborted || !polling) return null;
      // The bridge encodes the tuple as JSON. Also accept the original contract's delimited key.
      const fields = [place.client, place.config, place.folder];
      const keys = [JSON.stringify(fields), fields.join('|')];
      try {
        const status = await link.call('/owner-agents', { timeoutMs: 2000, signal });
        if (polling && status.places.some(p => keys.includes(p.key) && p.open && p.can_ring))
          return { wake: status.wake === true };
      } catch { /* unsupported bridge or disconnected */ }
      return null;
    },
  };
}

// A command with no client session has no address. Check the same unread list for it, and as a fallback
// when another door already owns the session, waking is off, or the bell was lost.
export async function listenOnce(seconds, env = process.env, link = ownerLink(env)) {
  const { session, thread } = sentBy(env);
  const query = new URLSearchParams({ all: '1', ...(session ? { consumer: session } : {}), ...(thread ? { thread } : {}) });
  const stop = new AbortController(), { signal } = stop;
  let line, door;
  const timer = setTimeout(() => stop.abort(), seconds * 1000);
  try {
    while (!signal.aborted) {
      try {
        const answer = await link.call('/owner-inbox/turn?' + query, { signal, timeoutMs: 3000 });
        if (answer.line) return answer.line;
        if (!session && !thread) {
          // The agent turn route has no job reader for an unnamed script. Use the owner's status list.
          const list = await link.call('/owner-inbox/not-read?all=1', { signal, timeoutMs: 3000 });
          if (list.count > 0) {
            const { noAgentTookLine } = await import('./status-summary.mjs');
            return noAgentTookLine(list);
          }
        }
      } catch (error) {
        if (!signal.aborted && error.kind !== 'transport' && !(error.http_status >= 500)) throw error;
      }
      if (door === undefined && session && !signal.aborted) door = startDoor({ env, link, ring: text => {
        line = text;
        door.close();
        stop.abort();
      } });
      await delay(Math.min(2000, seconds * 500), null, { signal }).catch(() => {});
    }
    return line ?? null;
  } finally { clearTimeout(timer); door?.close(); }
}
