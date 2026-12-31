import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gitEnv } from './git-env.mjs';

test('unattended bridge git ignores the host pager and editor without disturbing private fetch', () => {
  const base = { PAGER: 'host-pager', GIT_PAGER: 'host-git-pager', EDITOR: 'host-editor',
    VISUAL: 'host-visual', GIT_EDITOR: 'host-git-editor', GIT_SEQUENCE_EDITOR: 'host-sequence-editor',
    GIT_ASKPASS: '/synthetic/askpass', DALAN_GH_HOME: '', GIT_TERMINAL_PROMPT: '0', PATH: '/synthetic/bin' };
  const env = gitEnv(base);
  assert.equal(env.GIT_PAGER, 'cat');
  assert.equal(env.GIT_EDITOR, 'false');
  assert.equal(env.GIT_SEQUENCE_EDITOR, 'false');
  assert.equal(env.GIT_ASKPASS, base.GIT_ASKPASS);
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(env.PATH, base.PATH);
  assert.equal(base.EDITOR, 'host-editor');
});
