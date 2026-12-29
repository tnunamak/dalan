// Owner-saved host tool definitions: <config>/dalan/tools/NAME.json, owner-only. Saving is the owner's grant, so a requester may attach one by name.
import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';

export const SAVED_NAME = /^[a-z][a-z0-9_]{0,63}$/;
export const SAVED_TOOL_DIR = 'dalan/tools';
export const SAVE_FIX = 'save it with dalan tool save --file PATH on the bridge computer';

export function createSavedTools({ configDir, uid = process.getuid?.() }) {
  const dir = path.join(configDir, SAVED_TOOL_DIR);
  const file = name => path.join(dir, `${name}.json`);
  const checkName = name => { if (typeof name !== 'string' || !SAVED_NAME.test(name)) throw new Error('saved_tool_invalid: a saved tool name must match [a-z][a-z0-9_]{0,63}'); };
  function ensureDir() {
    fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink() || (uid !== undefined && st.uid !== uid)) throw new Error(`saved_tool_unavailable: ${dir} is not an owner-only directory; ${SAVE_FIX}`);
    if (st.mode & 0o077) fs.chmodSync(dir, 0o700);
  }
  // Owner-only regular file or nothing: a symlink, another owner or a group/world-readable mode is refused.
  function artifact(name) {
    checkName(name);
    let fd;
    try {
      fd=fs.openSync(file(name),fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
      const st=fs.fstatSync(fd);
      if (!st.isFile() || (uid !== undefined && st.uid !== uid) || (st.mode & 0o077)) throw new Error('untrusted file');
      const bytes=fs.readFileSync(fd);
      const { saved_generation, ...spec }=JSON.parse(bytes.toString('utf8'));
      if(spec.name!==name||(saved_generation!==undefined&&!/^[0-9a-f-]{36}$/.test(saved_generation))) throw new Error('invalid saved generation');
      return {spec,generation:createHash('sha256').update(bytes).digest('hex')};
    } catch(e) {
      if(fd===undefined&&(e.code==='ENOENT'||e.code==='ENOTDIR')) return null;
      throw new Error(`saved_tool_unavailable: ${name}; ${SAVE_FIX}`);
    } finally { if(fd!==undefined) fs.closeSync(fd); }
  }
  const read=name=>artifact(name)?.spec??null;
  // A worker gets only a generic refusal, never file contents or underlying I/O errors.
  function current(name,generation,nowMs=Date.now()) {
    try {
      const a=artifact(name),expires=a?.spec.saved_limits?.expires_at;
      return !!a&&a.generation===generation&&(expires===undefined||Date.parse(expires)>nowMs);
    } catch { return false; }
  }
  function names() {
    try { return fs.readdirSync(dir).filter(f => f.endsWith('.json') && SAVED_NAME.test(f.slice(0, -5))).map(f => f.slice(0, -5)).sort(); } catch { return []; }
  }
  // Optional limits ride in the definition file as saved_limits {workers, repos, expires_at}; absent means no limit beyond the per-job grant an owner-key attach gets today.
  function checkLimits(limits) {
    if (limits === undefined) return;
    const list = v => v === undefined || (Array.isArray(v) && v.length > 0 && v.length <= 32 && v.every(x => typeof x === 'string' && x));
    if (!limits || typeof limits !== 'object' || Array.isArray(limits) || Object.keys(limits).some(k => !['workers', 'repos', 'expires_at'].includes(k)) ||
      !list(limits.workers) || !list(limits.repos) || (limits.expires_at !== undefined && !(typeof limits.expires_at === 'string' && Date.parse(limits.expires_at) > Date.now())))
      throw new Error('saved_tool_invalid: saved_limits may hold workers (names), repos (OWNER/REPO) and expires_at (a future ISO time)');
  }
  const splitLimits = ({ saved_limits: limits, ...spec }) => ({ spec, limits });
  // Only the final name carries authority. Hidden staging/backup/tomb entries
  // are never resolved as saved tools. Cleanup must not mask a failed commit,
  // or make a durable commit look failed and skip registry withdrawal.
  const bestEffort = fn => { try { fn(); } catch { /* non-authoritative cleanup */ } };
  const discard = entry => bestEffort(() => fs.rmSync(entry,{force:true}));
  function save(definition) {
    const spec = definitionOf(definition);
    ensureDir();
    const target = file(spec.name);
    try { if (fs.lstatSync(target).isSymbolicLink()) throw new Error(`saved_tool_unavailable: ${spec.name} is a symlink; remove it first`); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    const nonce=randomUUID(), tmp=path.join(dir,`.${spec.name}.${nonce}.tmp`), backup=tmp+'.previous';
    const parent=fs.openSync(dir,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY);
    let preserved=false, published=false, committed=false;
    try {
      // Keep the earlier inode until the replacement directory entry has committed.
      try { fs.linkSync(target,backup); preserved=true; }
      catch(error) { if(error.code!=='ENOENT') throw error; }
      const fd=fs.openSync(tmp,'wx',0o600);
      try {
        fs.writeFileSync(fd,JSON.stringify({...definition,saved_generation:nonce},null,2)+'\n');
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      fs.renameSync(tmp,target); published=true;
      fs.fsyncSync(parent); committed=true;
    } catch(error) {
      if(published&&!committed) {
        // Restore logical authority on a failed directory commit, then flush that restoration.
        if(preserved) { fs.renameSync(backup,target); preserved=false; }
        else fs.unlinkSync(target);
        fs.fsyncSync(parent);
      }
      throw error;
    } finally {
      discard(tmp);
      if(preserved&&(!published||committed)) discard(backup);
      bestEffort(() => fs.closeSync(parent));
    }
    return { name: spec.name, class: spec.class };
  }
  function unsave(name) {
    checkName(name);
    const target=file(name), tomb=path.join(dir,`.${name}.${randomUUID()}.removed`);
    let parent;
    try {
      parent=fs.openSync(dir,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY);
      fs.renameSync(target,tomb);
      try { fs.fsyncSync(parent); }
      catch(error) { fs.renameSync(tomb,target); fs.fsyncSync(parent); throw error; }
      discard(tomb);
    } catch(e) {
      if(e.code==='ENOENT') throw new Error(`saved_tool_unknown: ${name}; saved tools: ${names().join(', ') || 'none'}`);
      throw e;
    } finally { if(parent!==undefined) bestEffort(() => fs.closeSync(parent)); }
    return { name, removed: true };
  }
  const list = () => ({ tools: names().flatMap(n => { try { const s = read(n); return [{ name: n, class: s.class, description: s.description }]; } catch { return []; } }) });
  // The definition to validate: the file's tool without its saved limits.
  const definitionOf = definition => {
    checkName(definition?.name); checkLimits(definition.saved_limits);
    if(Object.hasOwn(definition,'saved_generation')||Object.hasOwn(definition.handler??{},'saved_generation'))
      throw new Error('saved_tool_invalid: saved_generation is recorded only by the bridge');
    return splitLimits(definition).spec;
  };
  async function replace(definition,{validate,withdraw}) {
    await validate(definitionOf(definition));
    const receipt=save(definition);
    withdraw(receipt.name);
    return receipt;
  }
  // Names to specs for a job, checked against each tool's limits at submit. Unknown and unusable names are refused before anything else happens.
  // Returns the specs and, for tools with an expiry, the time their grant must end.
  function resolve(requested, { worker, repo, nowMs = Date.now() } = {}) {
    if (!Array.isArray(requested) || !requested.length || requested.length > 8) throw new Error('invalid_tool: tool_names must be a list of 1 to 8 saved tool names');
    const seen = new Set();
    return requested.map(name => {
      checkName(name);
      if (seen.has(name)) throw new Error(`invalid_tool: saved tool "${name}" is named twice`);
      seen.add(name);
      const entry = artifact(name), spec = entry?.spec;
      if (!spec) throw new Error(`saved_tool_unknown: ${name}; saved tools: ${names().join(', ') || 'none'}`);
      const { spec: tool, limits = {} } = splitLimits(spec);
      const refuse = why => { throw new Error(`saved_tool_not_permitted: ${name} ${why}; the owner can change this with dalan tool save`); };
      if (limits.workers && !limits.workers.includes(worker)) refuse(`is not saved for worker "${worker}" (allowed: ${limits.workers.join(', ')})`);
      if (limits.repos && !limits.repos.includes(repo)) refuse(`is not saved for ${repo ? `repository ${repo}` : 'a job without a repository'} (allowed: ${limits.repos.join(', ')})`);
      if (limits.expires_at && Date.parse(limits.expires_at) <= nowMs) refuse(`expired at ${limits.expires_at}`);
      return { tool, expires_at: limits.expires_at, generation:entry.generation };
    });
  }
  return { dir, save, replace, unsave, list, resolve, read, names, current, definitionOf };
}
