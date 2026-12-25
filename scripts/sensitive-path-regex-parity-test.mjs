#!/usr/bin/env node
import assert from 'node:assert/strict';
import { isSensitiveRepoPath, isSourceExemptionPath, withheldRepoPath } from '../src/submission-policy.mjs';

// Known secret locations and ordinary paths near those boundaries.
// Columns: path, isSensitiveRepoPath, isSourceExemptionPath. The corpus covers every always-hard name, near misses, nested directories and upper case.
const cases=[
  ["reference-implementation/server/data/common-passwords.txt",false,false],
  ["app/[recordKey]/route.ts",false,true],
  ["app/[recordKey]/secret-and-token-helpers.ts",false,true],
  ["app/[recordKey]/auth-token.json",true,false],
  ["app/[recordKey]/.env.production",true,false],
  ["app/[recordKey]/identity.pem",true,false],
  ["reference-implementation/server/stores/owner-password-verifier-store.ts",false,true],
  ["src/reset-owner-password.ts",false,true],
  ["auth-token.ts",false,true],
  ["config/auth-token.json",true,false],
  ["gh-tokens.txt",true,false],
  ["credentials.env",true,false],
  ["password-store.json",true,false],
  [".env",true,false],
  [".env.local",true,false],
  [".environment",true,false],
  [".ssh",true,false],
  [".gnupg",true,false],
  [".aws",true,false],
  [".npmrc",true,false],
  [".netrc",true,false],
  [".git-credentials",true,false],
  [".pgpass",true,false],
  [".pypirc",true,false],
  [".htpasswd",true,false],
  ["kubeconfig",true,false],
  ["kubeconfig.json",true,false],
  ["id_rsa",true,false],
  ["id_dsa",true,false],
  ["id_ed25519",true,false],
  ["id_ecdsa",true,false],
  ["id_rsa.pub",true,false],
  ["id_dsa-backup",true,false],
  ["id_ed25519_copy",true,false],
  ["sign-release",false,false],
  ["sign_prod-release.ts",false,true],
  [".docker/config",true,false],
  [".docker/config.json",true,false],
  [".kube/config",true,false],
  [".kube/config.json",true,false],
  ["x.pem",true,false],
  ["x.p12",true,false],
  ["x.pfx",true,false],
  ["x.key",true,false],
  ["x.keystore",true,false],
  ["x.jks",true,false],
  ["x.ppk",true,false],
  ["x.tfstate",true,false],
  ["x.tfstate.backup",true,false],
  ["service-account",true,false],
  ["service_account.json",true,false],
  ["secret",true,false],
  ["secrets.json",true,false],
  ["credential",true,false],
  ["credentials.ts",false,true],
  ["credential-store.json",true,false],
  ["aws-credentials",true,false],
  ["credentials/",true,false],
  ["gcp-credentials.json",true,false],
  ["prod-credentials.yaml",true,false],
  ["my-secret.json",true,false],
  ["app-secret.json",true,false],
  ["db-password.json",true,false],
  ["prod-private-key.json",true,false],
  ["prod-signing-key.json",true,false],
  ["prod-service-account.json",true,false],
  ["prod-oauth-token.json",true,false],
  ["my-recovery-codes.txt",true,false],
  ["credentials.json.bak",true,false],
  ["secrets.yaml.bak",true,false],
  ["auth-token.txt.bak",true,false],
  ["passwords.txt.bak",true,false],
  ["prod-credentials.bak",true,false],
  ["prod-credentials.properties",true,false],
  ["all/secondary-signing-key.pem.orig",true,false],
  ["src/prod-credentials.ts",false,true],
  ["scripts/prod-signing-key.sh",false,false],
  ["my-credentials-backup.json",true,false],
  ["privatekey",true,false],
  ["private-key.ts",false,true],
  ["private_key.json",true,false],
  ["private.key",true,false],
  ["gpgsecret",true,false],
  ["gpg-secret",true,false],
  ["gpg_secret",true,false],
  ["gpg.secret",true,false],
  ["signing",true,false],
  ["signing-key.json",true,false],
  ["release_signing.ts",false,true],
  ["foo.signing.config",false,false],
  ["tokens.css",false,true],
  ["design-tokens.json",false,false],
  ["tokens/foo.json",false,false],
  ["tokens.json",false,false],
  ["provider-auth/index.ts",false,true],
  ["unified-auth-data-access/index.ts",false,true],
  ["logout-cancels-credential-setup.test.ts",false,true],
  ["signature.ts",false,true],
  ["sign-in.ts",false,true],
  ["designing-apis.md",false,true],
  ["assigning.ts",false,true],
  ["env",false,false],
  [".ssh-copy",false,false],
  [".aws.json",false,false],
  ["npmrc",false,false],
  ["kubeconfiguration",false,false],
  ["kubeconfig-backup",false,false],
  ["id_rsa2",false,false],
  ["id_ed25519x",false,false],
  ["signrelease",false,false],
  ["sign_release_notes",false,false],
  [".docker/config.yaml",false,false],
  [".docker/config.json/child",false,false],
  [".kube/config/child",false,false],
  ["x.pem.txt",false,false],
  ["x.tfstate.backup.txt",false,false],
  ["service-accounting",false,false],
  ["service.account",false,false],
  ["secrets-old",false,false],
  ["private-keyboard",false,false],
  ["gpg-secretary",false,false],
  ["resigning",false,false],
  ["signingx",false,false],
  ["foo-signingx",false,false],
  ["sign-in.json",false,false],
  ["src/deep/.ssh/readme.md",true,false],
  ["src/.env.production/index.ts",true,false],
  ["src/kubeconfig.json/nested.ts",true,false],
  ["src/secrets/readme.md",false,true],
  ["src/credentials/readme.ts",false,true],
  ["src/credentials/.env.local",true,false],
  ["src/credentials/secret.json",true,false],
  ["src/.credentials/readme.ts",true,false],
  ["src/signing/readme.ts",false,true],
  ["src/private-key/readme.md",false,true],
  ["src/.docker/config.json",true,false],
  ["src/.kube/config",true,false],
  ["SRC/ID_RSA.PUB",true,false],
  ["SRC/.ENV.LOCAL",true,false],
  ["SRC/PRIVATE-KEY.TS",false,true],
  ["SRC/SERVICE_ACCOUNT.JSON",true,false],
  ["SRC/SIGNING-KEY.JSON",true,false],
  ["SRC/SIGN-RELEASE.TS",false,true],
  ["SRC/X.TFSTATE.BACKUP",true,false],
  ["SRC/DESIGN-TOKENS.JSON",false,false],
  ["service-account.ts",false,true],
  [".env.ts",true,false],
  ["src/.ssh/readme.md",true,false],
  ["sign-release.ts",false,true],
  ["secrets/readme.md",false,true],
  ["passwords.ts",false,true],
  ["owner-credential.ts",false,true],
  ["provider-auth/x.ts",false,true],
  ["deploy/signing.cfg",true,false],
  ["deploy/signing.ts",false,true],
  ["infra/service_account.json",true,false],
  ["infra/service_account.py",false,true],
  ["db/private_key.sql",false,true],
  ["db/seed.sql",false,true],
  [".env.example",false,false],
  ["config/.npmrc",true,false],
];
for(const [file,sensitive,exempt] of cases) {
  assert.equal(isSensitiveRepoPath(file),sensitive,'isSensitiveRepoPath: '+file);
  assert.equal(isSourceExemptionPath(file),exempt,'isSourceExemptionPath: '+file);
  if(sensitive) assert.equal(withheldRepoPath(file),true,'withheldRepoPath: '+file);
}
assert.equal(withheldRepoPath('src/credentials',[],{directory:true}),false);
assert.equal(withheldRepoPath('src/credentials/',[],{directory:true}),false);
assert.equal(withheldRepoPath('src/credentials'),true);
assert.equal(withheldRepoPath('src/credentials',['src/credentials'],{directory:true}),true);
assert.equal(withheldRepoPath('src/.ssh',[],{directory:true}),true);
// A directory name alone does not withhold ordinary source below it; the file itself is still judged.
for(const file of ['apps/site/src/lib/signing/sign.ts','apps/site/src/lib/signing/verify.ts',
  'src/auth/handler.ts','src/token/handler.ts','src/credential/handler.ts','src/secrets/handler.ts'])
  assert.equal(withheldRepoPath(file),false,'withheldRepoPath: '+file);
assert.equal(withheldRepoPath('apps/site/src/lib/signing',[],{directory:true}),false);
assert.equal(withheldRepoPath('apps/site/src/lib/signing'),true);
assert.equal(withheldRepoPath('src/secrets',[],{directory:true}),false);
// Secret material inside such a directory, and an owner-listed path, stay withheld.
assert.equal(withheldRepoPath('apps/site/src/lib/signing/private-key.pem'),true);
assert.equal(withheldRepoPath('apps/site/src/lib/signing/.env'),true);
assert.equal(withheldRepoPath('apps/site/src/lib/signing/sign.ts',['apps/site/src/lib/signing']),true);
assert.equal(withheldRepoPath('apps/site/src/lib/signing',['apps/site/src/lib/signing'],{directory:true}),true);
// Settings with passwords, key files and database dumps, known by the file name alone; also as a backup and in capitals.
const secretNames=['prod.env','production.env','config.env','docker.env','app.env.local','env.production','env.local','env.prod.local','.dev.vars','.dev.vars.production',
  'terraform.tfvars','prod.auto.tfvars','prod.tfvars.json','.terraformrc','terraform.rc','credentials.tfrc.json','.vault_pass','.vault_pass.txt','vault-password.txt','.vault-token',
  '_netrc','.my.cnf','.dockercfg','.s3cfg','.boto','local.settings.json','wp-config.php','deploy_key','id_deploy-key','gcp-key.json','google-credentials.json','sa-key.json',
  'serviceAccountKey.json','service-account-prod.json','my-app-firebase-adminsdk-ab1cd-0123456789.json','client_secret_123.json','client_secret_1-a.apps.googleusercontent.com.json',
  'application_default_credentials.json','dump.sql','backup.sql','prod_dump.sql.gz','dump-2026-01-31.sql','db-backup-20260131.sql','pg_dump_users.sql','mysqldump.sql','pgdump.sql'];
for(const name of secretNames) for(const file of [name,`deploy/config/${name}`,name.toUpperCase(),`${name}.bak`,`${name}~`]) {
  assert.equal(isSensitiveRepoPath(file),true,'withheld: '+file);
  assert.equal(withheldRepoPath(file),true,'withheld: '+file);
  assert.equal(isSourceExemptionPath(file),false,'never exempt as source: '+file);
}
// Templates, and names that an ordinary repository has. The content filter still reads them.
const ordinaryNames=['.env.example','.env.sample','.env.template','.env.local.example','prod.env.example','example.env','terraform.tfvars.example','client_secret.example.json','config/.env.example',
  'src/env.ts','env.d.ts','env.mjs','env.example','src/env/production.ts','environment.prod.ts','docker-compose.override.yml','.yarnrc.yml','application-prod.properties','appsettings.Production.json',
  'auth.json','locales/en/auth.json','db/seed.sql','db/schema.sql','migrations/20260131_backup_table.sql','dump.ts','backup.sh','wp-config-sample.php','google-services.json','firebase.json',
  'src/deploy_key.ts','docs/deploy-key.md','variables.tf','settings.json','docs/service-account.md','package.json','netrc.py','vault_pass.py'];
for(const file of ordinaryNames) {
  assert.equal(isSensitiveRepoPath(file),false,'ordinary: '+file);
  assert.equal(withheldRepoPath(file),false,'ordinary: '+file);
}
for(const file of ['.env.examples','.env.example.local','.envexample','.env.production','.env.dist']) assert.equal(withheldRepoPath(file),true,'no template: '+file);
// A directory of such a name holds ordinary files; only a file is withheld.
for(const file of ['deploy_key','prod.env','dump.sql']) {
  assert.equal(withheldRepoPath(file,[],{directory:true}),false,'directory: '+file);
  assert.equal(withheldRepoPath(`${file}/index.ts`),false,'inside a directory: '+file);
}
console.log('PASS sensitive path boundaries: '+cases.length+' recorded paths');
