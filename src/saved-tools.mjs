// Owner-saved host tool definitions: <config>/dalan/tools/NAME.json, owner-only. Saving is the owner's grant, so a requester may attach one by name.
import fs from 'node:fs';
import path from 'node:path';

export const SAVED_NAME = /^[a-z][a-z0-9_]{0,63}$/;
export const SAVE_FIX = 'save it with dalan tool save --file PATH on the bridge computer';

export function createSavedTools({ configDir, uid = process.getuid?.() }) {
  const dir = path.join(configDir, 'dalan', 'tools');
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
  function read(name) {
    checkName(name);
    let st;
    try { st = fs.lstatSync(file(name)); } catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null; throw e; }
    if (!st.isFile() || (uid !== undefined && st.uid !== uid) || (st.mode & 0o077)) throw new Error(`saved_tool_unavailable: ${name}; ${SAVE_FIX}`);
    try { return JSON.parse(fs.readFileSync(file(name), 'utf8')); } catch { throw new Error(`saved_tool_unavailable: ${name}; ${SAVE_FIX}`); }
  }
  function names() {
    try { return fs.readdirSync(dir).filter(f => f.endsWith('.json') && SAVED_NAME.test(f.slice(0, -5))).map(f => f.slice(0, -5)).sort(); } catch { return []; }
  }
  function save(spec) {
    checkName(spec?.name);
    ensureDir();
    const target = file(spec.name);
    try { if (fs.lstatSync(target).isSymbolicLink()) throw new Error(`saved_tool_unavailable: ${spec.name} is a symlink; remove it first`); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    const tmp = path.join(dir, `.${spec.name}.${process.pid}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(spec, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    try { fs.renameSync(tmp, target); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
    return { name: spec.name, class: spec.class };
  }
  function unsave(name) {
    checkName(name);
    try { fs.unlinkSync(file(name)); } catch (e) { if (e.code === 'ENOENT') throw new Error(`saved_tool_unknown: ${name}; saved tools: ${names().join(', ') || 'none'}`); throw e; }
    return { name, removed: true };
  }
  const list = () => ({ tools: names().flatMap(n => { try { const s = read(n); return [{ name: n, class: s.class, description: s.description }]; } catch { return []; } }) });
  // Names to specs for a job. Unknown and unusable names are refused before anything else happens.
  function resolve(requested) {
    if (!Array.isArray(requested) || !requested.length || requested.length > 8) throw new Error('invalid_tool: tool_names must be a list of 1 to 8 saved tool names');
    const seen = new Set();
    return requested.map(name => {
      checkName(name);
      if (seen.has(name)) throw new Error(`invalid_tool: saved tool "${name}" is named twice`);
      seen.add(name);
      const spec = read(name);
      if (!spec) throw new Error(`saved_tool_unknown: ${name}; saved tools: ${names().join(', ') || 'none'}`);
      return spec;
    });
  }
  return { dir, save, unsave, list, resolve, read, names };
}
