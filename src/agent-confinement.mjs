// Shuts the agent of a trial in its job's folder. It gets a home folder of its own, which goes away with the job, and sees
// the system's programs, its own program and Node.js, all read-only. Your home folder is not there for it.
// Linux: bwrap, without root. macOS: sandbox-exec, which macOS brings along. Both let the agent use the network.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readEnv } from './env.mjs';
import { sandboxRefusal } from './host-sandbox-probe.mjs';
import { BWRAP } from './lent-wrapper.mjs';
import { registerSecret } from './redaction.mjs';

const real = file => { try { return fs.realpathSync(file); } catch { return null; } };
const inside = (file, folder) => file === folder || file.startsWith(`${folder}/`);

// Only these variables reach the agent: any other can hold a key, or name a place that it does not see.
const KEPT = /^(?:PATH|PWD|LANG|LANGUAGE|LC_\w+|TERM|COLORTERM|NO_COLOR|FORCE_COLOR|TZ|USER|LOGNAME|(?:HTTPS?|ALL|NO)_PROXY|VOLTA_HOME|ASDF_DATA_DIR|MISE_DATA_DIR)$/i;
const CERTIFICATES = ['NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE'];
// Folders in your home where tools keep whole versions of programs. They hold no sign-ins.
const MANAGED = ['.nvm', '.volta', '.asdf', '.nodenv', '.fnm', '.proto', '.bun', '.opencode', '.local/share/fnm', '.local/share/mise', '.local/share/pnpm',
  '.local/share/claude', 'Library/pnpm', 'Library/Application Support/fnm'];
const LINUX_SYSTEM = ['/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32', '/etc', '/opt', '/nix', '/snap', '/home/linuxbrew/.linuxbrew', '/var/lib/ca-certificates'];

// What a program needs beside its own file: the packages it was installed with, or the folder of its version manager.
function programRoot(file, home) {
  const managed = home && MANAGED.map(name => path.join(home, name)).find(folder => inside(file, folder));
  if (managed) return managed;
  const packages = /^.*?\/(?:\.pnpm|node_modules)(?=\/)/.exec(file);
  return packages ? packages[0] : file;
}

// The program and Node.js: what is shown of them (`roots`) and the links that lead there (`links`).
function programs(program, PATH, userHome) {
  const home = real(userHome), roots = new Set(), links = new Map();
  const nodeFolder = path.dirname(process.execPath);
  const found = [program, process.execPath, ...['npm', 'npx', 'git', 'pnpm', 'yarn', 'bun', 'python3', 'uv']
    .map(name => [nodeFolder, ...PATH.split(path.delimiter)].filter(path.isAbsolute).map(dir => path.join(dir, name)).find(file => fs.existsSync(file)))];
  for (const file of found.filter(Boolean)) {
    const target = real(file);
    if (!target) continue;
    roots.add(programRoot(target, home));
    if (target !== file) links.set(file, target);
  }
  return { roots: [...roots].filter(root => ![...roots].some(other => other !== root && inside(root, other))), links };
}

// Claude Code's own sign-in, as the short-lived pass that it also takes from its environment. The lasting key behind it stays
// here, so the agent can neither take it nor use it up. The other agents start without a sign-in; opencode has a free model.
export function agentSignIn(program, env, userHome, { platform = process.platform, run = spawnSync, now = Date.now() } = {}) {
  if (path.basename(program) !== 'claude') return {};
  const given = Object.fromEntries(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN'].filter(key => env[key]).map(key => [key, env[key]]));
  if (Object.keys(given).some(key => key !== 'ANTHROPIC_BASE_URL')) return given;
  let text = '';
  try { text = fs.readFileSync(path.join(env.CLAUDE_CONFIG_DIR || path.join(userHome, '.claude'), '.credentials.json'), 'utf8'); } catch { /* not signed in, or a Mac */ }
  if (!text && platform === 'darwin') text = run('/usr/bin/security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], { encoding: 'utf8', timeout: 30_000 }).stdout ?? '';
  try {
    const { accessToken, expiresAt } = JSON.parse(text).claudeAiOauth;
    if (typeof accessToken !== 'string' || expiresAt < now + 60_000) return given;
    registerSecret(accessToken);
    return { ...given, CLAUDE_CODE_OAUTH_TOKEN: accessToken };
  } catch { return given; }
}

// Linux: no Unix sockets. A folder that is not shown hides those with a file name only; the others belong to the screen and to
// background programs, and who reaches those can act as you. A filter of the kernel, by processor: [its number, socket, x32 calls].
const PROCESSORS = { x64: [0xc000003e, 41, true], arm64: [0xc00000b7, 198, false] };
export function socketFilter(arch = process.arch) {
  if (!PROCESSORS[arch]) throw new Error(`Dalan does not know how to shut an agent in on this processor (${arch})`);
  const [audit, socket, x32] = PROCESSORS[arch];
  const LOAD = 0x20, EQUAL = 0x15, AT_LEAST = 0x35, RETURN = 0x06, ALLOW = 0x7fff0000, REFUSE = 0x00050000 | os.constants.errno.EPERM, UNKNOWN = 0x00050000 | os.constants.errno.ENOSYS;
  const rows = [
    [LOAD, 0, 0, 4], [EQUAL, 1, 0, audit], [RETURN, 0, 0, REFUSE], // calls of another processor type
    [LOAD, 0, 0, 0], [AT_LEAST, 0, 1, x32 ? 0x40000000 : 0xffffffff], [RETURN, 0, 0, UNKNOWN],
    [EQUAL, 0, 1, 425], [RETURN, 0, 0, UNKNOWN], // io_uring_setup, which opens sockets past this filter
    [EQUAL, 0, 3, socket], [LOAD, 0, 0, 16], [EQUAL, 0, 1, 1], [RETURN, 0, 0, REFUSE], // AF_UNIX
    [RETURN, 0, 0, ALLOW],
  ];
  const bytes = Buffer.alloc(rows.length * 8);
  rows.forEach(([code, yes, no, value], at) => { bytes.writeUInt16LE(code, at * 8); bytes[at * 8 + 2] = yes; bytes[at * 8 + 3] = no; bytes.writeUInt32LE(value >>> 0, at * 8 + 4); });
  return bytes;
}

function linuxBox({ cwd, home, shown, links }) {
  const system = LINUX_SYSTEM.filter(dir => fs.existsSync(dir));
  const visible = file => system.some(dir => inside(file, dir));
  // The names of the internet's computers are looked up through a file that often lies outside /etc.
  const names = real('/etc/resolv.conf');
  const extra = [...shown, ...(names ? [names] : [])].filter(file => !visible(file));
  const seen = file => visible(file) || extra.some(root => inside(file, root));
  return [BWRAP, '--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--die-with-parent', '--seccomp', '3',
    ...system.flatMap(dir => fs.lstatSync(dir).isSymbolicLink() ? ['--symlink', fs.readlinkSync(dir), dir] : ['--ro-bind', dir, dir]),
    '--proc', '/proc', '--dev', '/dev', '--bind', path.join(home, 'tmp'), '/tmp', '--symlink', '/tmp', '/var/tmp',
    ...extra.flatMap(file => ['--ro-bind', file, file]),
    ...[...links].filter(([file]) => !seen(file)).flatMap(([file, target]) => ['--symlink', target, file]),
    '--bind', home, home, '--bind', cwd, cwd, '--remount-ro', '/', '--chdir', cwd, '--'];
}

// Everything is allowed that is not denied here, above all reading the system. Denied: signals and looks at processes outside;
// reading people's files, other disks, shared temporary folders and the data of Homebrew's services; writing outside
// the two folders; Unix sockets of others (whoever reaches Docker's can write anywhere); and system services other than
// names, logs, network settings and certificates, which leaves out the keychain, the clipboard, opening apps and background jobs.
export function macProfile({ cwd, home, userHome, shown, links }) {
  const quoted = JSON.stringify, own = [cwd, home];
  return `(version 1)
(allow default)
(deny signal process-info*)
(allow signal process-info* (target same-sandbox))
(deny sysctl-read (sysctl-name-prefix "kern.proc"))
(deny file-read* (subpath "/Users") (subpath ${quoted(real(userHome) ?? userHome)}) (subpath "/Volumes") (subpath "/Library/Keychains") (subpath "/private/var/root")
  (subpath "/private/tmp") (subpath "/private/var/tmp") (subpath "/private/var/folders") (subpath "/opt/homebrew/var") (subpath "/usr/local/var")
  (regex #"^/dev/(tty|cu)."))
(allow file-read-metadata)
(deny file-write* file-link)
(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/dtracehelper") (subpath "/dev/fd"))
(deny network-outbound (remote unix-socket))
(allow network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))
${[...shown, ...links.keys()].map(file => `(allow file-read* (subpath ${quoted(file)}))`).join('\n')}
${own.map(dir => `(allow file-read* file-write* file-link (subpath ${quoted(dir)}))\n(allow network-outbound (remote unix-socket (subpath ${quoted(dir)})))`).join('\n')}
(deny lsopen appleevent-send job-creation user-preference-write)
(deny mach-lookup)
(allow mach-lookup
  (global-name "com.apple.system.opendirectoryd.libinfo") (global-name "com.apple.system.opendirectoryd.membership")
  (global-name "com.apple.system.logger") (global-name "com.apple.system.notification_center") (global-name "com.apple.logd")
  (global-name "com.apple.SystemConfiguration.configd") (global-name "com.apple.SystemConfiguration.DNSConfiguration")
  (global-name "com.apple.bsd.dirhelper") (global-name "com.apple.trustd") (global-name "com.apple.trustd.agent"))
`;
}

// The agent's own home folder for one job. On a Mac it has a short name, because a socket's whole path has at most 104 bytes there.
export function makeAgentHome(folder, platform = process.platform) {
  const home = platform === 'darwin' ? fs.mkdtempSync('/private/tmp/dalan-') : path.join(folder, 'home');
  fs.mkdirSync(path.join(home, 'tmp'), { recursive: true, mode: 0o700 });
  return home;
}
// Follows no link: what is in there is the agent's. A folder that it made read-only is opened first.
export function removeAgentHome(home) {
  const open = dir => { if (!fs.lstatSync(dir).isDirectory()) return; fs.chmodSync(dir, 0o700); for (const entry of fs.readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory()) open(path.join(dir, entry.name)); };
  try { fs.rmSync(home, { recursive: true, force: true }); }
  catch { open(home); fs.rmSync(home, { recursive: true, force: true }); }
}

// The command as it is started: { argv, env, filter }. On Linux `filter` is an open file that the command gets as its
// descriptor 3; close it after the start. `cwd` and `home` are the only places that it can write to. `named` is what you wrote after
// the program: a file of yours in it, such as a script or a settings file, can be read. The job's text is never in it.
export function confined(argv, { cwd, home, env, userHome, named = [], signIn = {}, platform = process.platform }) {
  [cwd, home] = [fs.realpathSync(cwd), fs.realpathSync(home)];
  const { roots, links } = programs(argv[0], env.PATH ?? '', userHome);
  const certificates = CERTIFICATES.filter(key => env[key] && fs.existsSync(env[key]));
  const files = [...certificates.map(key => env[key]), ...named.filter(word => path.isAbsolute(word) && fs.statSync(word, { throwIfNoEntry: false })?.isFile())];
  const shown = [...roots, ...files.map(real)];
  for (const file of files) if (real(file) !== file) links.set(file, real(file));
  const own = { ...Object.fromEntries(Object.entries(env).filter(([key]) => KEPT.test(key) || certificates.includes(key))), ...signIn,
    PATH: [path.dirname(process.execPath), env.PATH].filter(Boolean).join(path.delimiter),
    HOME: home, SHELL: '/bin/sh', PWD: cwd, TMPDIR: platform === 'darwin' ? path.join(home, 'tmp') : '/tmp' };
  // Otherwise Apple's git and python3 complain that they cannot write their cache, and opencode (1 and 2) that it cannot watch
  // files: the service for that tells of files everywhere, so it is closed.
  const quiet = { xcrun_nocache: '1', OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER: '1', OPENCODE_DISABLE_FILEWATCHER: '1' };
  if (platform === 'darwin') return { argv: ['/usr/bin/sandbox-exec', '-p', macProfile({ cwd, home, userHome, shown, links }), ...argv], env: { ...own, ...quiet }, filter: null };
  const file = path.join(home, 'tmp', '.sockets');
  fs.writeFileSync(file, socketFilter(), { mode: 0o600 });
  const filter = fs.openSync(file, 'r');
  fs.rmSync(file);
  return { argv: [...linuxBox({ cwd, home, shown, links }), ...argv], env: own, filter };
}

// Tries it for real, in a new folder below `dir`: a file beside the job's folder must be out of reach, and the job's folder and
// the agent's home must work. Whether something was written is looked at from outside: with a job's folder below /tmp, a write
// beside it goes to the agent's own /tmp and does no harm. Returns null when the agent can be shut in, or else in words why not.
const TRY = `
import fs from 'node:fs';
import net from 'node:net';
const tries = action => { try { action(); return true; } catch { return false; } };
fs.writeFileSync('open', 'x'); fs.writeFileSync(process.env.HOME + '/open', 'x');
const shut = !tries(() => fs.readFileSync('../closed'));
tries(() => fs.writeFileSync('../closed', 'changed')); tries(() => fs.writeFileSync('../new', 'x'));
const say = ok => { console.log(ok ? 'shut' : 'open'); process.exit(); };
if (!shut || process.platform !== 'linux') say(shut);
net.createServer().on('error', () => say(true)).listen('\\0dalan-try-' + process.pid, () => say(false));`;
export function confinementRefusal(program, { dir, env, userHome, platform = process.platform }) {
  if (platform === 'linux' && (readEnv('DALAN_TEST_HIDE_BWRAP') === '1' || !fs.existsSync(BWRAP))) return sandboxRefusal({ exists: file => file !== BWRAP && fs.existsSync(file) });
  const place = fs.mkdtempSync(path.join(dir, 'try-')), work = path.join(place, 'work');
  let home, box, result, untouched;
  try {
    fs.mkdirSync(work); fs.writeFileSync(path.join(place, 'closed'), 'x');
    home = makeAgentHome(place, platform);
    box = confined([program], { cwd: work, home, env, userHome, platform });
    const [command, ...args] = [...box.argv.slice(0, -1), process.execPath, '--input-type=module', '-e', TRY];
    result = spawnSync(command, args, { cwd: work, env: box.env, encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe', ...(box.filter === null ? [] : [box.filter])] });
    untouched = fs.readFileSync(path.join(place, 'closed'), 'utf8') === 'x' && !fs.existsSync(path.join(place, 'new'));
  } catch (error) { return error.message; } finally {
    if (box?.filter != null) fs.closeSync(box.filter);
    if (home) removeAgentHome(home);
    fs.rmSync(place, { recursive: true, force: true });
  }
  if (result.status === 0 && result.stdout === 'shut\n' && untouched) return null;
  const seen = result.status === 0 ? { status: 1, stderr: 'a test could reach a file or program outside the folder' } : result;
  if (platform === 'linux') return sandboxRefusal({ run: () => seen });
  return `macOS's sandbox does not work here (${(String(seen.stderr ?? '').trim() || seen.error?.message || `status ${seen.status ?? seen.signal}`).split('\n').at(-1).slice(0, 200)})`;
}
