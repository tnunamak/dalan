import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { gitEnv, neverAsk } from './git-env.mjs';

// A desktop sets SSH_ASKPASS to a program that opens a password window. Here it writes down that it was called.
async function desktop(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'never-asks-')), bin = path.join(root, 'bin'), asked = path.join(root, 'asked');
  const user = path.join(root, 'user'), service = path.join(root, 'service');
  for (const dir of [bin, user, service]) fs.mkdirSync(dir);
  const program = (name, text) => { const file = path.join(bin, name); fs.writeFileSync(file, '#!/bin/sh\n' + text + '\n', { mode: 0o700 }); return file; };
  const window_ = program('window', `echo "$1" >> '${asked}'; echo someone`);
  const github = createServer((_req, res) => { res.writeHead(401, { 'www-authenticate': 'Basic realm="GitHub"' }); res.end(); }).listen(0, '127.0.0.1');
  await once(github, 'listening');
  t.after(() => { github.closeAllConnections(); github.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: service, DALAN_HOME: service, DALAN_CALLER_HOME: user, DISPLAY: ':0', SSH_ASKPASS: window_, SSH_ASKPASS_REQUIRE: 'prefer' };
  // Not spawnSync: the server that git asks runs in this process.
  const run = (file, args, given) => new Promise(resolve => {
    const child = spawn(file, args, { env: given, stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000 });
    let out = '', err = '';
    child.stdout.on('data', data => { out += data; }); child.stderr.on('data', data => { err += data; });
    child.on('close', status => resolve({ status, out, err }));
  });
  return { env, user, program, run, window: window_, url: `http://127.0.0.1:${github.address().port}`, asked: () => fs.existsSync(asked) ? fs.readFileSync(asked, 'utf8') : '' };
}

test('git that finds no sign-in fails and never opens a password window, whichever variable names one', async t => {
  const d = await desktop(t), read = env => d.run('git', ['ls-remote', `${d.url}/o/private.git`, 'HEAD'], env);
  // Without the rule the window opens, although the terminal prompt is off. So this fixture can fail.
  await read({ ...d.env, GIT_TERMINAL_PROMPT: '0' });
  assert.match(d.asked(), /^Username for/);
  const before = d.asked();
  for (const env of [gitEnv(d.env), gitEnv({ ...d.env, GIT_ASKPASS: d.window }), neverAsk(d.env), neverAsk({ ...d.env, GIT_ASKPASS: d.window })]) {
    const answer = await read(env);
    assert.notEqual(answer.status, 0);
    assert.match(answer.err, /could not read Username/);
    assert.equal(d.asked(), before);
    assert.equal(env.SSH_ASKPASS, undefined);
  }
  assert.equal(gitEnv({ GIT_ASKPASS: '/own', DALAN_GH_HOME: '' }).GIT_ASKPASS, '/own', 'the helper of the service stays');
});

const resolver = fileURLToPath(new URL('./requester-defaults.mjs', import.meta.url));
const lookup = (d, env = d.env) => {
  // The address of GitHub is fixed in the program, so git is told to read it from the server of this test.
  const git = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${d.url}/.insteadOf`, GIT_CONFIG_VALUE_0: 'https://github.com/' };
  return d.run(process.execPath, ['--input-type=module', '-e', `import { resolveGithubCommit } from ${JSON.stringify(resolver)};
    try { console.log(await resolveGithubCommit('o/private')); } catch (error) { console.log(JSON.stringify({ message: error.message, code: error.code, sign_in: error.sign_in })); }`], { ...env, ...git });
};

test('a private repository is found with the sign-in of the person, not looked for in the home of the service', async t => {
  const d = await desktop(t), sha = 'a'.repeat(40);
  fs.mkdirSync(path.join(d.user, '.config/gh'), { recursive: true });
  fs.writeFileSync(path.join(d.user, '.config/gh/hosts.yml'), 'github.com:\n');
  d.program('gh', `[ -f "$HOME/.config/gh/hosts.yml" ] && echo ${sha} || exit 1`);
  assert.equal((await lookup(d)).out.trim(), sha);
  assert.equal(d.asked(), '');
  // Somebody whose gh is set to a company's server still asks github.com, so no other server learns the name.
  d.program('gh', `[ "$GH_HOST" = github.com ] && echo ${sha} || exit 1`);
  assert.equal((await lookup(d, { ...d.env, GH_HOST: 'github.example.com' })).out.trim(), sha);
});

test('without a sign-in the refusal says so in words, and no window opens', async t => {
  const d = await desktop(t);
  d.program('gh', 'exit 1');
  const said = JSON.parse((await lookup(d)).out);
  assert.equal(said.code, 'base_unresolved');
  assert.equal(said.sign_in, true);
  assert.match(said.message, /^could not resolve the default branch of o\/private to a pushed commit: GitHub did not accept the sign-in or cannot show the repository\. Run `gh auth status` and `gh auth login`/);
  assert.equal(d.asked(), '');
});
