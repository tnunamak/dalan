// The owner trusts one worker in one repository (steward.json auto_draft.trusted_workers), written as the owner would write it.
import fs from 'node:fs';
import path from 'node:path';
import { defaultPath } from '../../src/paths.mjs';

export function trustWorker(home, worker, repo = 'me/private') {
  fs.writeFileSync(path.join(defaultPath(home, '.config/dot-bridge'), 'steward.json'), JSON.stringify({ schema_version: 1, publish_since: '2026-01-01T00:00:00Z',
    repos: { [repo]: { clone: home, publish: true, auto_draft: { branches: ['main'], trusted_workers: [worker] } } } }), { mode: 0o600 });
}
