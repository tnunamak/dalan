import assert from 'node:assert/strict';
import { test } from 'node:test';
import { githubFetchFailure } from './github-fetch-failure.mjs';

test('Git stderr distinguishes explicit limit, unavailable access, network and ambiguity', () => {
  for(const [input,kind] of [
    ['remote: API rate limit exceeded. fixture-secret','rate_limit'],
    ['fatal: Authentication failed for https://fixture-secret@github.com/o/r','auth'],
    ['fatal: unable to access https://fixture-secret@github.com/o/r: Could not resolve host: github.com','network'],
    ['fatal: requested URL returned error: 403 fixture-secret','unknown'],
    ['fatal: requested URL returned error: 429 fixture-secret','unknown'],
  ]) {
    assert.equal(githubFetchFailure(input),kind);
  }
});
