import test from 'node:test';
import assert from 'node:assert/strict';
import { launchdLabels, servicePlist } from './service-launchd.mjs';

test('macOS service configuration rejects missing labels and unusable ports before writing a plist', () => {
  const config = { unit: 'bridge-test.1', node: '/usr/bin/node', home: '/tmp/dalan-fixture' };
  assert.deepEqual(launchdLabels(config.unit), {
    service: 'org.dalan.bridge-test.1',
    update: 'org.dalan.bridge-test.1-update',
  });
  assert.match(servicePlist({ ...config, port: 8765 }), /<string>8765<\/string>/);
  assert.throws(() => launchdLabels(undefined), /invalid LaunchAgent unit name/);
  assert.throws(() => servicePlist({ ...config, port: 65536 }), /port.*65535/);
});
