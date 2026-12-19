import { readFileSync } from 'node:fs';

export function parseToolGrantFlags(name, worker, flags, usage, readScope = file => readFileSync(file, 'utf8')) {
  const grant = { name, worker };
  for (let i = 0; i < flags.length; i += 2) {
    const [flag, value] = flags.slice(i, i + 2);
    if (!value || value.startsWith('--')) throw new Error(usage);
    if (flag === '--for' && grant.for === undefined) grant.for = value;
    else if (flag === '--scope-file' && grant.scope === undefined) grant.scope = JSON.parse(readScope(value));
    else throw new Error(usage);
  }
  if (name === 't3_thread_send' && (grant.for === undefined || grant.scope === undefined)) throw new Error(usage);
  return grant;
}
