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
  fs.writeFileSync(publisherAttestationFile(grantFile), JSON.stringify({ schema: PUBLISHER_ATTESTATION_SCHEMA, service: 'fixture publisher', custody: 'single', principal: 'fixture',
    credential_kind: 'github_fine_grained_pat', credential_id: 'sha256:0123456789abcdef', generation: 1, repositories, permissions: ['contents:write', 'pull_requests:write'], reserved_namespace: 'refs/heads/dalan/v1/', ...extra }), { mode: 0o600 });
  return dir;
}

// Source for a fake gh script: answers the publication target reads (publisher login, repository visibility, branch rules, who opened a
// pull request). Paste it where `a` is the gh argument list; it exits when it answered. A test steers the answers through a JSON file named
// by DALAN_FIXTURE_TARGET: {user, visibility, rules, classic, classic_403, patterns, author, fail, repo_id, owner_id}. `fail` makes every target read fail.
export const ghTargetStub = (args = 'a') => `{const _a=${args},_f=process.env.DALAN_FIXTURE_TARGET;if(_a[0]==='api'){let _t={};try{_t=JSON.parse(require('node:fs').readFileSync(_f,'utf8'))}catch{}
const _jq=_a.includes('--jq')?_a[_a.indexOf('--jq')+1]:'',_say=v=>{if(_t.fail){console.error('HTTP 502');process.exit(1)}console.log(v);process.exit(0)};
if(_a[1]==='user'&&_jq==='.login')_say(_t.user??'fixture');
if(/^repos\\/[^/]+\\/[^/]+$/.test(_a[1])&&_jq.startsWith('.visibility'))_say((_t.visibility??'public')+' '+(_t.repo_id??1001)+' '+(_t.owner_id??2002));
if(/^repos\\/[^/]+\\/[^/]+\\/rules\\/branches\\//.test(_a[1])&&_jq==='length')_say(_t.rules??0);
if(/^repos\\/[^/]+\\/[^/]+\\/branches\\/.+\\/protection$/.test(_a[1])&&_jq==='length'){if(_t.classic_403){console.error('gh: Resource not accessible by personal access token (HTTP 403)');process.exit(1)}if(_t.classic==null){console.error('gh: Branch not protected (HTTP 404)');process.exit(1)}_say(_t.classic)}
if(/^repos\\/[^/]+\\/[^/]+\\/branches\\/.+/.test(_a[1])&&_jq.startsWith('if .protected')){if(_t.branch_403){console.error('gh: HTTP 403');process.exit(1)}if(_t.branch_absent){console.error('gh: HTTP 404');process.exit(1)}_say(String(_t.branch_protected??false));}
if(_a[1]==='graphql')_say(_t.patterns??'');
if(/\\/pulls\\/\\d+$/.test(_a[1])&&_jq==='.user.login')_say(_t.author??'fixture');}}
`;
