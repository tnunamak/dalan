// A test publisher credential beside a fixture grant file: the folder and hosts.yml in single custody, and an attestation that
// covers `repositories`. The token is a placeholder; fixture gh stubs never read it.
import fs from 'node:fs';
import path from 'node:path';
import { PUBLISHER_ATTESTATION_SCHEMA, publisherAttestationFile, publisherCredentialDir } from '../../src/publisher-credential.mjs';

export function installFixturePublisher(grantFile, repositories = ['example-owner/example-repo'], extra = {}) {
  const dir = publisherCredentialDir(grantFile);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  fs.writeFileSync(path.join(dir, 'hosts.yml'), 'github.com:\n    oauth_token: fixture-placeholder\n    user: fixture\n', { mode: 0o600 });
  fs.writeFileSync(publisherAttestationFile(grantFile), JSON.stringify({ schema: PUBLISHER_ATTESTATION_SCHEMA, service: 'fixture publisher', principal: 'fixture',
    credential_kind: 'github_fine_grained_pat', credential_id: 'sha256:0123456789abcdef', generation: 1, repositories, reserved_namespace: 'refs/heads/dalan/', ...extra }), { mode: 0o600 });
  return dir;
}
