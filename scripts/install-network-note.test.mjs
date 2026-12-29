// A check whose install step tries to download says why it cannot, instead of leaving a bare name lookup error.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installNetworkNote } from '../src/workspace.mjs';

const install = (text, code = 1) => ({ exit: { code }, bytes: Buffer.from(text) });

test('a download refused by the closed box is explained; other install results stay as they are', () => {
  for (const text of ['npm error code ENOTFOUND', "NameResolutionError: [Errno -2] Name or service not known", 'curl: (6) Could not resolve host: pypi.org'])
    assert.match(installNetworkNote(install(text), null), /^This check's install step has no network\. If it failed on a download, .*setup command.*\n$/);
  assert.equal(installNetworkNote(install('npm error code ERESOLVE'), null), '', 'another failure keeps its own words');
  assert.equal(installNetworkNote(install('warning: ENOTFOUND, used the cache', 0), null), '', 'an install that passed needs no note');
  assert.equal(installNetworkNote(install('ENOTFOUND'), { exit: { code: 1 } }), '', 'the check ran, so its own result counts');
});
