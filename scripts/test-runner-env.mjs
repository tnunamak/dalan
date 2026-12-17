// The one definition of the environment every test process runs in, read by both test paths:
// CI and `npm test` reach it through scripts/test-segments.mjs, and the bridge's worker verify
// check reaches it through scripts/verify-check.mjs (the `verify` and `default` checks in
// .dalan.json). Neither path copies these flags; a test that passes in CI therefore runs the
// same way under the verify check, and the two cannot drift apart again (R-21).
import { existsSync } from 'node:fs';
import path from 'node:path';

// Node 24 tags SQLite's startup warning as ExperimentalWarning. This suppresses that warning
// class in test subprocesses that assert clean JSON or diagnostics.
const sqliteWarningFlag = '--disable-warning=ExperimentalWarning';

// Test fixtures name a consumer for the jobs they submit (src/test-support/fixture-consumer.mjs):
// a product submit always does, and from the W1 legacy cutover release a job with none is
// refused consumer_required. The preload applies that naming to the Store in every test process.
export function fixtureConsumerPreload(root) {
  return path.join(root, 'src/test-support/fixture-consumer-preload.mjs');
}

/** `base` plus the test-runner environment for the checkout at `root`. Idempotent. */
export function testRunnerEnv(root, base = process.env) {
  const flags = [sqliteWarningFlag];
  const preload = fixtureConsumerPreload(root);
  // Quoted so a checkout path with a space survives NODE_OPTIONS parsing. A fixture checkout
  // made by a runner test may not carry the preload; its runner then adds nothing.
  if (existsSync(preload)) flags.push(`--import=${JSON.stringify(preload)}`);
  const options = [base.NODE_OPTIONS, ...flags.filter(flag => !base.NODE_OPTIONS?.includes(flag))]
    .filter(Boolean).join(' ');
  // A bridge sandbox may carry node only at its absolute path (/runtime/node), with no PATH entry
  // for it, while each listed segment and each npm script runs a bare `node`. The running node's
  // directory goes first, so those children run this same node; applying it twice changes nothing.
  const nodeDir = path.dirname(process.execPath);
  const PATH = [nodeDir, ...(base.PATH ?? '').split(path.delimiter).filter(entry => entry && entry !== nodeDir)]
    .join(path.delimiter);
  return {
    ...base,
    PATH,
    NODE_OPTIONS: options,
    // Tests are scripts, not agent sessions: a submit must name its consumer, and the suite
    // names one for all of them. A test that checks the refusal clears this variable itself.
    DALAN_CONSUMER: base.DALAN_CONSUMER ?? 'owner-digest',
    // Fixture jobs name made-up repositories: submit must not ask GitHub for their default branch (M-509,
    // src/requester-defaults.mjs resolveGithubDefaultBranch). A test that needs the name injects its own lookup.
    DALAN_TEST_NO_DEFAULT_BRANCH: base.DALAN_TEST_NO_DEFAULT_BRANCH ?? '1',
  };
}

/** Apply testRunnerEnv to `env` in place, for a runner whose children inherit its environment. */
export function applyTestRunnerEnv(root, env = process.env) {
  const { PATH, NODE_OPTIONS, DALAN_CONSUMER, DALAN_TEST_NO_DEFAULT_BRANCH } = testRunnerEnv(root, env);
  env.PATH = PATH;
  env.NODE_OPTIONS = NODE_OPTIONS;
  env.DALAN_CONSUMER = DALAN_CONSUMER;
  env.DALAN_TEST_NO_DEFAULT_BRANCH = DALAN_TEST_NO_DEFAULT_BRANCH;
  return env;
}
