// The publisher credential (v3:571, Amendment 8): one dedicated GitHub login, kept in its own gh config folder beside the owner
// grant, that only the owner's publication process reads. Every publication write (dalan materialize, dalan_publish, an ACP build
// result, the steward) uses it and nothing else: no shared gh login, no ssh key, no token from the environment. A repository the
// credential does not name is refused before anything is pushed.
//
// Layout, beside materialize.json:
//   publisher-gh/      gh config folder (mode 0700, owner only) with hosts.yml (mode 0600): the token. Never read by Dalan itself.
//   publisher.json     the custody attestation (mode 0600): service, principal, credential identity and generation, the
//                      repositories the credential covers and the reserved namespace. It never holds the token.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROUTE_NAMESPACE } from '../qualification/publication-routes.mjs';

export const PUBLISHER_CREDENTIAL_DIR = 'publisher-gh';
export const PUBLISHER_ATTESTATION = 'publisher.json';
export const PUBLISHER_ATTESTATION_SCHEMA = 'dalan.publisher_credential.v1';
const repoName = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;

export const publisherCredentialDir = grantFile => path.join(path.dirname(grantFile), PUBLISHER_CREDENTIAL_DIR);
export const publisherAttestationFile = grantFile => path.join(path.dirname(grantFile), PUBLISHER_ATTESTATION);

const ownerOnly = (stat, mode) => typeof process.getuid === 'function' && stat.uid === process.getuid() && (stat.mode & 0o777) === mode;

// Open the regular owner file itself: never resolve a symlink after checking
// the filename, and bound the read independently of races on file length.
function ownedText(file,limit) {
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try {
    const stat=fs.fstatSync(fd);
    if(!stat.isFile()||stat.nlink!==1||!ownerOnly(stat,0o600)||stat.size>limit)throw new Error('publisher_file_unqualified');
    const bytes=Buffer.alloc(limit+1);
    let size=0;
    while(size<bytes.length) {
      const n=fs.readSync(fd,bytes,size,bytes.length-size,null);
      if(!n)break;
      size+=n;
    }
    if(size>limit)throw new Error('publisher_file_unqualified');
    return bytes.subarray(0,size).toString('utf8');
  } finally { fs.closeSync(fd); }
}

// Amendment 4 item 3: every listed field, with its type, and the reserved namespace bound to the route's. Unknown keys are
// refused, so a credential secret (token, secret, password, ...) can never ride in the attestation; commit_email is the one
// documented optional field (publisherCommitIdentity below). Returns the name of the first field that fails (never its value), or null.
export const PUBLISHER_ATTESTATION_FIELDS = ['schema', 'service', 'custody', 'principal', 'credential_kind', 'credential_id', 'generation', 'repositories', 'permissions', 'reserved_namespace', 'commit_email'];
export function attestationProblem(attestation) {
  if (!attestation || typeof attestation !== 'object' || Array.isArray(attestation)) return 'publisher.json (not an object)';
  const word = value => typeof value === 'string' && value.trim() !== '';
  const unknown = Object.keys(attestation).find(key => !PUBLISHER_ATTESTATION_FIELDS.includes(key));
  // A key is named only when it reads as a short field name; anything else (a token pasted as a key) is never echoed.
  if (unknown !== undefined) return /^[a-z][a-z0-9_]{0,31}$/.test(unknown) ? 'unknown field ' + JSON.stringify(unknown) : 'unknown field';
  const permissions = attestation.permissions;
  const permissionsOk = (Array.isArray(permissions) && permissions.length > 0 && permissions.every(word)) ||
    (permissions !== null && typeof permissions === 'object' && !Array.isArray(permissions) && Object.keys(permissions).length > 0 && Object.values(permissions).every(word));
  const checks = [
    ['schema', attestation.schema === PUBLISHER_ATTESTATION_SCHEMA], ['service', word(attestation.service)], ['custody', word(attestation.custody)],
    ['principal', word(attestation.principal)], ['credential_kind', word(attestation.credential_kind)],
    ['credential_id', typeof attestation.credential_id === 'string' && /^sha256:[a-f0-9]{16}$/.test(attestation.credential_id)],
    ['generation', Number.isSafeInteger(attestation.generation) && attestation.generation >= 1],
    ['repositories', Array.isArray(attestation.repositories) && attestation.repositories.length > 0 && attestation.repositories.every(repo => typeof repo === 'string' && repoName.test(repo))],
    ['permissions', permissionsOk], ['reserved_namespace', attestation.reserved_namespace === ROUTE_NAMESPACE]];
  return checks.find(([, ok]) => !ok)?.[0] ?? null;
}

// For a refusal that says what is wrong with a publisher.json that is there: the failing field, or what is wrong with the file itself
// (not a regular file, too large, not JSON, unreadable, not owner-only 0600). Null only when the file is absent (the credential is
// simply not installed, which is a different refusal) or it is valid.
export function publisherAttestationProblem(grantFile) {
  if (typeof grantFile !== 'string' || !path.isAbsolute(grantFile)) return null;
  const file = publisherAttestationFile(grantFile);
  let stat, attestation;
  try { stat = fs.lstatSync(file); }
  catch (error) { return error?.code === 'ENOENT' || error?.code === 'ENOTDIR' ? null : 'publisher.json (unreadable)'; }
  if (!stat.isFile()) return 'publisher.json (not a regular file)';
  if (stat.size > 16 * 1024) return 'publisher.json (larger than 16 KiB)';
  if (!ownerOnly(stat, 0o600)) return 'publisher.json (not owner-only, mode 0600)';
  try { attestation = JSON.parse(ownedText(file,16*1024)); }
  catch (error) {
    if (error?.code === 'ENOENT') return null;
    return error instanceof SyntaxError ? 'publisher.json (not valid JSON)' : 'publisher.json (unreadable)';
  }
  const problem = attestationProblem(attestation);
  if (problem) return problem;
  return null;
}

// A staged local commit needs the attested identity, not a GitHub login.
export function readPublisherIdentity(grantFile) {
  if (typeof grantFile !== 'string' || !path.isAbsolute(grantFile)) return null;
  try {
    const file=publisherAttestationFile(grantFile), stat=fs.lstatSync(file);
    if(!stat.isFile()||!ownerOnly(stat,0o600)||stat.size>16*1024) return null;
    const attestation=JSON.parse(fs.readFileSync(file,'utf8'));
    if(attestationProblem(attestation)) return null;
    const covered=new Set(attestation.repositories.map(repo=>repo.toLowerCase()));
    return {attestation,covers:repo=>typeof repo==='string'&&covered.has(repo.toLowerCase())};
  } catch { return null; }
}

// Returns {dir, attestation, covers(repo)}, or null when the credential is not installed in single custody: the folder must be a
// real owner-only directory (0700) holding an owner-only hosts.yml (0600) that itself holds the token (gh can otherwise keep it in the
// system keyring, outside the folder that lent commands cannot read), and the attestation must be valid. Null never falls back.
export function readPublisherCredential(grantFile) {
  const identity=readPublisherIdentity(grantFile);
  if(!identity) return null;
  const dir = publisherCredentialDir(grantFile);
  try {
    const folder = fs.lstatSync(dir);
    if (!folder.isDirectory() || !ownerOnly(folder, 0o700)) return null;
    if (!/^\s+oauth_token:[ \t]*\S/m.test(ownedText(path.join(dir, 'hosts.yml'), 64 * 1024))) return null;
    return {dir,...identity};
  } catch { return null; }
}

// The publisher child does not inherit Git routing, shell startup, proxies, loaders,
// helpers, TLS overrides, an alternate login, or an agent socket.
const publisherPath=[path.dirname(process.execPath),'/usr/local/bin','/usr/bin','/bin','/opt/homebrew/bin'].join(path.delimiter);
export const publisherProcessEnv = home => ({PATH:publisherPath,HOME:home,LANG:'C.UTF-8',LC_ALL:'C.UTF-8'});
export const publisherGhEnv = credential => ({
  ...publisherProcessEnv(credential.dir),GH_CONFIG_DIR:credential.dir,GH_HOST:'github.com',GH_PROMPT_DISABLED:'1',
  GH_TELEMETRY:'false',GH_NO_UPDATE_NOTIFIER:'1',
  GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_TERMINAL_PROMPT:'0',GIT_ALLOW_PROTOCOL:'https',
});

// A configured executable belongs to the owner service; no checkout-relative tool.
export function publisherExecutable(value, fallback) {
  if(value===undefined||value===fallback)return fallback;
  if(typeof value!=='string'||!path.isAbsolute(value)||/[\u0000-\u001f\u007f]/u.test(value))
    throw new Error('publisher_executable_unqualified');
  return value;
}

export function publisherGitEnv(credential, base = process.env, gh = publisherExecutable(base.DALAN_GH,'gh')) {
  gh=publisherExecutable(gh,'gh');
  const quoted = "'" + String(gh).replaceAll("'", "'\\''") + "'";
  const config = [['credential.helper', ''], ['credential.helper', '!' + quoted + ' auth git-credential'], ['protocol.ssh.allow', 'never'],
    ['core.askPass', ''], ['core.hooksPath','/dev/null'], ['core.fsmonitor','false'], ['core.attributesFile','/dev/null'],
    ['http.sslVerify','true'], ['http.followRedirects','false']];
  return { ...publisherGhEnv(credential), GIT_ATTR_NOSYSTEM:'1',GIT_NO_REPLACE_OBJECTS:'1',GIT_SSH_COMMAND:'false',
    GIT_CONFIG_COUNT: String(config.length), ...Object.fromEntries(config.flatMap(([key, value], i) => [['GIT_CONFIG_KEY_'+i, key], ['GIT_CONFIG_VALUE_'+i, value]])) };
}

// The author and committer of every publication commit (v3 Amendment: the dedicated publisher login's identity). The name is the
// attestation's principal; the email is its optional `commit_email`, else the principal's GitHub noreply address. The checkout's own
// user.name and user.email are never read. Returns the GIT_AUTHOR_* and GIT_COMMITTER_* variables, or null when the attestation holds
// no usable identity (then the caller refuses git_identity_missing before any write). `date` is "<seconds> <zone>".
export function publisherCommitIdentity(credential, date) {
  const principal = credential?.attestation?.principal, explicit = credential?.attestation?.commit_email;
  if (typeof principal !== 'string' || !/^[^<>\u0000-\u001f\u007f]{1,250}$/u.test(principal) || principal !== principal.trim()) return null;
  let email;
  if (explicit !== undefined) {
    if (typeof explicit !== 'string' || !/^[^\s<>@\u0000-\u001f\u007f]{1,100}@[^\s<>@\u0000-\u001f\u007f]{1,150}$/u.test(explicit)) return null;
    email = explicit;
  } else {
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(principal)) return null;
    email = principal + '@users.noreply.github.com';
  }
  const when = date ?? Math.floor(Date.now() / 1000) + ' +0000';
  return Object.fromEntries(['AUTHOR', 'COMMITTER'].flatMap(role => [['GIT_' + role + '_NAME', principal], ['GIT_' + role + '_EMAIL', email], ['GIT_' + role + '_DATE', when]]));
}

// The one URL a publication reaches the repository by, whatever the checkout's own remote says.
export const publisherRemote = repo => 'https://github.com/' + repo + '.git';

// Every place a publisher credential folder can be on this computer, for the bridge home and the real user's home, in both the
// current and the legacy config folder. Lent commands and owner-plan checks must not be able to read any of them.
export function publisherCredentialDirs(env = process.env, userHome = () => os.userInfo().homedir) {
  let owner = null;
  try { owner = userHome(); } catch {}
  const homes = [...new Set([env.HOME, owner].filter(home => typeof home === 'string' && path.isAbsolute(home)))];
  return homes.flatMap(home => ['dot-bridge', 'dalan'].map(area => path.join(home, '.config', area, PUBLISHER_CREDENTIAL_DIR)));
}
