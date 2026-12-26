// Shuts the agent of a trial in its job's folder. It gets a home folder of its own, which goes away with the job, and sees
// the system's programs, its own program and Node.js, all read-only. Your home folder is not there for it.
// Linux: bwrap, without root. macOS: sandbox-exec, which macOS brings along. Both let the agent use the network. What reads the
// agent's files after it (confined-reading.mjs) is shut in the same way, without the network.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readEnv } from './env.mjs';
import { sandboxRefusal } from './host-sandbox-probe.mjs';
import { BWRAP } from './lent-wrapper.mjs';
import { registerSecret } from './redaction.mjs';

const real = file => { try { return fs.realpathSync(file); } catch { return null; } };
// The path of a folder that an agent may be allowed to write in: its real parent plus its own name. A link in its place is refused, so
// the rules made from this path can never open what a link leads to.
function ownPlace(dir) {
  const place = path.join(fs.realpathSync(path.dirname(dir)), path.basename(dir));
  if (!fs.lstatSync(place, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${dir} is not a folder any more`);
  return place;
}
const inside = (file, folder) => file === folder || file.startsWith(`${folder}/`);

// Only these variables reach the agent: any other can hold a key, or name a place that it does not see.
const KEPT = /^(?:PATH|PWD|LANG|LANGUAGE|LC_\w+|TERM|COLORTERM|NO_COLOR|FORCE_COLOR|TZ|USER|LOGNAME|(?:HTTPS?|ALL|NO)_PROXY)$/i;
const CERTIFICATES = ['NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE'];
const LINUX_SYSTEM = ['/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32', '/etc', '/opt', '/nix', '/snap', '/home/linuxbrew/.linuxbrew', '/var/lib/ca-certificates'];
const BREW_DATA = '/home/linuxbrew/.linuxbrew/var'; // the databases of Homebrew's services

// A version manager puts a small program under the name of each tool, which looks up the version in the manager's folder. That folder
// is not shown, so the manager is asked here for the tool itself.
const MANAGERS = [[/\/\.?volta\//, 'volta', 'which'], [/\/\.?asdf\//, 'asdf', 'which'], [/\/mise\//, 'mise', 'which'], [/\/\.?nodenv\//, 'nodenv', 'which'], [/\/\.proto\//, 'proto', 'bin']];
const isShim = file => path.basename(path.dirname(file)) === 'shims' || path.basename(real(file) ?? '') === 'volta-shim';
export function behindShim(file, env, userHome) {
  if (!isShim(file)) return file;
  const name = path.basename(file), [, manager, verb] = MANAGERS.find(([place]) => place.test(file)) ?? [];
  const said = manager ? spawnSync(manager, [verb, name], { env, cwd: userHome, encoding: 'utf8', timeout: 20_000 }).stdout?.trim().split('\n').at(-1) : '';
  if (said && path.isAbsolute(said) && fs.existsSync(said) && !isShim(said)) return said;
  throw new Error(`Dalan cannot find the program behind ${file}${manager ? `. Look at it: ${manager} ${verb} ${name}` : ''}`);
}

// What a program needs beside its own file: the packages it was installed with. pnpm makes a small script that starts the program
// from folders beside it.
export function programRoots(file) {
  const packages = /^.*?\/(?:\.pnpm|node_modules)(?=\/)/.exec(file);
  if (packages) return [packages[0]];
  const pnpm = /^(.*\/pnpm)(?:\/bin)?\/[^/]+$/.exec(file)?.[1], global = pnpm && real(path.join(pnpm, 'global'));
  return global ? [file, global, ...[real(path.join(pnpm, '.tools'))].filter(Boolean)] : [file];
}

// The program and Node.js: what is shown of them (`roots`) and the links that lead there (`links`). Python is the system's.
function programs(program, PATH) {
  const roots = new Set(), links = new Map(), nodeFolder = path.dirname(process.execPath);
  const found = [program, process.execPath, ...['npm', 'npx', 'git', 'pnpm', 'yarn', 'bun', 'uv']
    .map(name => [nodeFolder, ...PATH].map(dir => path.join(dir, name)).find(file => fs.existsSync(file) && !isShim(file)))];
  for (const file of found.filter(Boolean)) {
    const target = real(file);
    if (!target) continue;
    for (const root of programRoots(target)) roots.add(root);
    if (target !== file) links.set(file, target);
  }
  return { roots: [...roots], links };
}

// npm's settings for everybody on this computer can hold a key.
const npmSettings = () => ['/etc', '/usr/etc', '/usr/local/etc', '/opt/homebrew/etc', '/home/linuxbrew/.linuxbrew/etc', path.join(process.execPath, '../../etc')]
  .map(dir => real(path.join(dir, 'npmrc'))).filter(Boolean);

// Claude Code's own sign-in, as the short-lived pass that it also takes from its environment: { env }. The lasting key behind it stays
// here, and so does a key in your terminal, so the agent can neither take one nor use it up. `missing` says that there is no
// pass, or, with `ends`, none that lasts for `needsMs`. The other agents start without a sign-in; opencode has a free model.
export function agentSignIn(program, env, userHome, { platform = process.platform, run = spawnSync, now = Date.now(), needsMs = 15 * 60_000 } = {}) {
  if (path.basename(program) !== 'claude') return { env: {} };
  let text = '';
  try { text = fs.readFileSync(path.join(env.CLAUDE_CONFIG_DIR || path.join(userHome, '.claude'), '.credentials.json'), 'utf8'); } catch { /* not signed in, or a Mac */ }
  if (!text && platform === 'darwin') text = run('/usr/bin/security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], { encoding: 'utf8', timeout: 30_000 }).stdout ?? '';
  let pass;
  try { pass = JSON.parse(text).claudeAiOauth; } catch { /* the same as none */ }
  if (typeof pass?.accessToken !== 'string' || !pass.accessToken || !Number.isFinite(pass.expiresAt)) return { missing: true };
  if (pass.expiresAt < now + needsMs) return { missing: true, ends: pass.expiresAt };
  registerSecret(pass.accessToken);
  return { env: { CLAUDE_CODE_OAUTH_TOKEN: pass.accessToken } };
}

// Linux: no Unix sockets. A folder that is not shown hides those with a file name only; the others belong to the screen and to
// background programs, and who reaches those can act as you. Nor the kernel's own store of keys, which no folder hides. A filter of
// the kernel, by processor: [its number, socket, add_key (request_key and keyctl follow), x32 calls].
const PROCESSORS = { x64: [0xc000003e, 41, 248, true], arm64: [0xc00000b7, 198, 217, false] };
export function socketFilter(arch = process.arch) {
  if (!PROCESSORS[arch]) throw new Error(`Dalan does not know how to shut an agent in on this processor (${arch})`);
  const [audit, socket, keys, x32] = PROCESSORS[arch];
  const LOAD = 0x20, EQUAL = 0x15, AT_LEAST = 0x35, RETURN = 0x06, ALLOW = 0x7fff0000, REFUSE = 0x00050000 | os.constants.errno.EPERM, UNKNOWN = 0x00050000 | os.constants.errno.ENOSYS;
  const rows = [
    [LOAD, 0, 0, 4], [EQUAL, 1, 0, audit], [RETURN, 0, 0, REFUSE], // calls of another processor type
    [LOAD, 0, 0, 0], [AT_LEAST, 0, 1, x32 ? 0x40000000 : 0xffffffff], [RETURN, 0, 0, UNKNOWN],
    [EQUAL, 0, 1, 425], [RETURN, 0, 0, UNKNOWN], // io_uring_setup, which opens sockets past this filter
    ...[keys, keys + 1, keys + 2].flatMap(call => [[EQUAL, 0, 1, call], [RETURN, 0, 0, REFUSE]]),
    [EQUAL, 0, 3, socket], [LOAD, 0, 0, 16], [EQUAL, 0, 1, 1], [RETURN, 0, 0, REFUSE], // AF_UNIX
    [RETURN, 0, 0, ALLOW],
  ];
  const bytes = Buffer.alloc(rows.length * 8);
  rows.forEach(([code, yes, no, value], at) => { bytes.writeUInt16LE(code, at * 8); bytes[at * 8 + 2] = yes; bytes[at * 8 + 3] = no; bytes.writeUInt32LE(value >>> 0, at * 8 + 4); });
  return bytes;
}

// A program that makes a user namespace of its own reaches more of the kernel. Only bubblewrap from 0.8 on can forbid that, so it is
// asked once by doing it; an older one makes the same box as before.
let forbids;
const noNamespaces = () => (forbids ??= spawnSync(BWRAP, ['--unshare-user', '--disable-userns', '--ro-bind', '/', '/', '/bin/true'], { stdio: 'ignore', timeout: 10_000 }).status === 0) ? ['--disable-userns'] : [];

function linuxBox({ cwd, home, shown, links, hidden, network }) {
  const system = LINUX_SYSTEM.filter(dir => fs.existsSync(dir));
  const visible = file => system.some(dir => inside(file, dir));
  // The names of the internet's computers are looked up through a file that often lies outside /etc.
  const names = real('/etc/resolv.conf');
  const extra = [...shown, ...(names ? [names] : [])].filter(file => !visible(file));
  const seen = file => visible(file) || extra.some(root => inside(file, root));
  return [BWRAP, '--unshare-user', ...noNamespaces(), '--unshare-pid', '--unshare-ipc', '--unshare-uts', ...(network ? [] : ['--unshare-net']), '--die-with-parent', '--seccomp', '3',
    ...system.flatMap(dir => fs.lstatSync(dir).isSymbolicLink() ? ['--symlink', fs.readlinkSync(dir), dir] : ['--ro-bind', dir, dir]),
    '--proc', '/proc', '--dev', '/dev', '--bind', path.join(home, 'tmp'), '/tmp', '--symlink', '/tmp', '/var/tmp',
    ...extra.flatMap(file => ['--ro-bind', file, file]),
    ...[...links].filter(([file]) => !seen(file)).flatMap(([file, target]) => ['--symlink', target, file]),
    ...hidden.filter(seen).flatMap(file => ['--ro-bind', '/dev/null', file]),
    ...(fs.existsSync(BREW_DATA) ? ['--tmpfs', BREW_DATA, '--remount-ro', BREW_DATA] : []),
    '--bind', home, home, '--bind', cwd, cwd, '--remount-ro', '/', '--chdir', cwd, '--'];
}

// Everything is allowed that is not denied here, above all reading the system. Denied: signals and looks at processes outside;
// reading people's files, other disks, shared temporary folders and the data of Homebrew's services; writing outside
// the two folders; Unix sockets of others (whoever reaches Docker's can write anywhere); and system services other than
// names, logs, network settings and certificates, which leaves out the keychain, the clipboard, opening apps and background jobs.
export function macProfile({ cwd, home, userHome, shown, links, hidden = [], network = true }) {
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
${hidden.map(file => `(deny file-read* (literal ${quoted(file)}))`).join('\n')}
${own.map(dir => `(allow file-read* file-write* file-link (subpath ${quoted(dir)}))\n(allow network-outbound (remote unix-socket (subpath ${quoted(dir)})))`).join('\n')}
(deny lsopen appleevent-send job-creation user-preference-write)
(deny mach-lookup)
(allow mach-lookup
  (global-name "com.apple.system.opendirectoryd.libinfo") (global-name "com.apple.system.opendirectoryd.membership")
  (global-name "com.apple.system.logger") (global-name "com.apple.system.notification_center") (global-name "com.apple.logd")
  (global-name "com.apple.SystemConfiguration.configd") (global-name "com.apple.SystemConfiguration.DNSConfiguration")
  (global-name "com.apple.bsd.dirhelper") (global-name "com.apple.trustd") (global-name "com.apple.trustd.agent"))
${network ? '' : '(deny network*)\n'}`;
}

// The agent's own home folder for one job. On a Mac it has a short name, because a socket's whole path has at most 104 bytes there.
export function makeAgentHome(folder, platform = process.platform) {
  const home = platform === 'darwin' ? fs.mkdtempSync('/private/tmp/dalan-') : path.join(folder, 'home');
  fs.mkdirSync(path.join(home, 'tmp'), { recursive: true, mode: 0o700 });
  return home;
}
// Removes a folder that an agent wrote in, and follows no link in it. On a Mac a program that the agent left can still run and put a
// link in the place of a folder meanwhile, so there the removal itself can write nowhere else. A folder that the agent made
// read-only is opened first.
export function removeAgentFolder(dir, platform = process.platform) {
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })) return;
  if (platform === 'darwin') {
    const place = path.join(fs.realpathSync(path.dirname(dir)), path.basename(dir));
    const rules = `(version 1)\n(allow default)\n(deny file-write* file-link network*)\n(allow file-write* (literal "/dev/null") (subpath ${JSON.stringify(place)}))`;
    const steps = '/usr/bin/chflags -R nouchg "$1"; /bin/chmod -R u+rwX "$1"; exec /bin/rm -rf "$1"';
    spawnSync('/usr/bin/sandbox-exec', ['-p', rules, '/bin/sh', '-c', steps, 'sh', place], { stdio: 'ignore', timeout: 600_000 });
    if (fs.lstatSync(dir, { throwIfNoEntry: false })) throw new Error('a part of it cannot be removed');
    return;
  }
  const open = folder => { if (!fs.lstatSync(folder).isDirectory()) return; fs.chmodSync(folder, 0o700); for (const entry of fs.readdirSync(folder, { withFileTypes: true })) if (entry.isDirectory()) open(path.join(folder, entry.name)); };
  try { fs.rmSync(dir, { recursive: true, force: true }); }
  catch {
    try { open(dir); } catch { /* a path too long for this way; rm below goes folder by folder */ }
    spawnSync('/bin/rm', ['-rf', '--', dir], { stdio: 'ignore', timeout: 600_000 });
    if (fs.lstatSync(dir, { throwIfNoEntry: false })) throw new Error('a part of it cannot be removed');
  }
}

// The command as it is started: { argv, env, filter }. On Linux `filter` is an open file that the command gets as its
// descriptor 3; close it after the start. `cwd` and `home` are the only places that it can write to. `named` is what you wrote after
// the program: a file of yours in it, such as a script or a settings file, can be read. The job's text is never in it. `folders`
// can be read too.
export function confined(argv, { cwd, home, env, userHome, named = [], folders = [], signIn = {}, network = true, platform = process.platform }) {
  [cwd, home] = [ownPlace(cwd), ownPlace(home)];
  const PATH = (env.PATH ?? '').split(path.delimiter).filter(path.isAbsolute);
  argv = [behindShim(argv[0], env, userHome), ...argv.slice(1)];
  const { roots, links } = programs(argv[0], PATH);
  const certificates = CERTIFICATES.filter(key => env[key] && fs.existsSync(env[key]));
  const files = [...folders, ...certificates.map(key => env[key]), ...named.filter(word => path.isAbsolute(word) && fs.statSync(word, { throwIfNoEntry: false })?.isFile())];
  for (const file of files) if (real(file) !== file) links.set(file, real(file));
  const shown = [...new Set([...roots, ...files.map(real)])].filter((file, _, all) => !all.some(other => other !== file && inside(file, other)));
  const hidden = npmSettings();
  // Folders of your home stay in PATH only with something shown in them: the rest cannot be started and would hide the system's tool.
  const works = dir => ![userHome, real(userHome)].some(place => place && inside(dir, place)) || [...shown, ...links.keys()].some(file => inside(file, dir) || inside(dir, file));
  // A proxy's address can hold a password, which the agent needs and may repeat.
  for (const [key, value] of Object.entries(env)) if (/^(?:HTTPS?|ALL)_PROXY$/i.test(key)) { try { registerSecret(decodeURIComponent(new URL(value).password)); } catch { /* no address */ } }
  const own = { ...Object.fromEntries(Object.entries(env).filter(([key]) => KEPT.test(key) || certificates.includes(key))), ...signIn,
    PATH: [...new Set([path.dirname(process.execPath), ...PATH.filter(works)])].join(path.delimiter), npm_config_globalconfig: '/dev/null',
    HOME: home, SHELL: '/bin/sh', PWD: cwd, TMPDIR: platform === 'darwin' ? path.join(home, 'tmp') : '/tmp' };
  // Otherwise Apple's git and python3 complain that they cannot write their cache, and opencode (1 and 2) that it cannot watch
  // files: the service for that tells of files everywhere, so it is closed.
  const quiet = { xcrun_nocache: '1', OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER: '1', OPENCODE_DISABLE_FILEWATCHER: '1' };
  if (platform === 'darwin') return { argv: ['/usr/bin/sandbox-exec', '-p', macProfile({ cwd, home, userHome, shown, links, hidden, network }), ...argv], env: { ...own, ...quiet }, filter: null };
  const file = path.join(home, 'tmp', '.sockets');
  fs.writeFileSync(file, socketFilter(), { mode: 0o600 });
  const filter = fs.openSync(file, 'r');
  fs.rmSync(file);
  return { argv: [...linuxBox({ cwd, home, shown, links, hidden, network }), ...argv], env: own, filter };
}

// Tries it for real, without the network as for the reading later, in a new folder below `dir`: a file beside the job's folder must
// be out of reach, and the job's folder and the agent's home must work. Whether something was written is looked at from outside: with
// a job's folder below /tmp, a write beside it goes to the agent's own /tmp and does no harm. Returns null when the agent can be shut in, or else in words why not.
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
// Why there can be no protection on this computer at all, or null.
export const noProtection = (platform = process.platform) => platform === 'linux' && (readEnv('DALAN_TEST_HIDE_BWRAP') === '1' || !fs.existsSync(BWRAP))
  ? sandboxRefusal({ exists: file => file !== BWRAP && fs.existsSync(file) }) : null;
export function confinementRefusal(program, { dir, env, userHome, platform = process.platform }) {
  if (noProtection(platform)) return noProtection(platform);
  const place = fs.mkdtempSync(path.join(dir, 'try-')), work = path.join(place, 'work');
  let home, box, result, untouched;
  try {
    fs.mkdirSync(work); fs.writeFileSync(path.join(place, 'closed'), 'x');
    home = makeAgentHome(place, platform);
    box = confined([program], { cwd: work, home, env, userHome, network: false, platform });
    const [command, ...args] = [...box.argv.slice(0, -1), process.execPath, '--input-type=module', '-e', TRY];
    result = spawnSync(command, args, { cwd: work, env: box.env, encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe', ...(box.filter === null ? [] : [box.filter])] });
    untouched = fs.readFileSync(path.join(place, 'closed'), 'utf8') === 'x' && !fs.existsSync(path.join(place, 'new'));
  } catch (error) { return error.message; } finally {
    if (box?.filter != null) fs.closeSync(box.filter);
    for (const dir of [home, place]) try { if (dir) removeAgentFolder(dir, platform); } catch { /* it holds nothing of anybody's */ }
  }
  if (result.status === 0 && result.stdout === 'shut\n' && untouched) return null;
  const seen = result.status === 0 ? { status: 1, stderr: 'a test could reach a file or program outside the folder' } : result;
  if (platform === 'linux') return sandboxRefusal({ run: () => seen });
  return `macOS's sandbox does not work here (${(String(seen.stderr ?? '').trim() || seen.error?.message || `status ${seen.status ?? seen.signal}`).split('\n').at(-1).slice(0, 200)})`;
}
