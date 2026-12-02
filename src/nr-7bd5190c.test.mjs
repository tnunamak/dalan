import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createInspectGuardStart, SystemdContainerSafetyError } from '../scripts/lib/systemd-container-safety.mjs';

const id = 'a'.repeat(64);
function approvedInspection() {
  return {
    Id: id, Mounts: [], NetworkSettings: { Ports: null },
    Config: { Tty: false, OpenStdin: false, AttachStdin: false, Volumes: null },
    HostConfig: {
      Privileged: false, CgroupnsMode: 'private', CapAdd: ['SYS_ADMIN'],
      Devices: null, DeviceRequests: null, DeviceCgroupRules: null,
      Binds: null, VolumesFrom: null, SecurityOpt: null, PortBindings: null,
      NetworkMode: 'bridge', PidMode: '', IpcMode: 'private', UTSMode: '',
      UsernsMode: '', Runtime: 'runc',
      Tmpfs: {
        '/run': 'rw,nosuid,nodev,mode=755',
        '/run/lock': 'rw,nosuid,nodev,noexec,mode=755',
        '/sys/fs/cgroup': 'rw,nosuid,nodev,noexec,mode=755',
      },
    },
  };
}

function verify(inspection, actions) {
  return createInspectGuardStart({
    createContainer: async () => id,
    inspectContainer: async () => inspection,
    startContainer: async seen => { actions.push(['start', seen]); },
    removeContainer: async seen => { actions.push(['remove', seen]); },
  });
}

test('the audit guard requires inspection evidence for namespace and runtime', async () => {
  for (const omitted of ['UsernsMode', 'Runtime']) {
    const inspection = approvedInspection();
    delete inspection.HostConfig[omitted];
    const actions = [];
    await assert.rejects(verify(inspection, actions),
      error => error instanceof SystemdContainerSafetyError && error.message.includes(omitted));
    assert.deepEqual(actions, [['remove', id]]);
  }

  const actions = [];
  assert.equal(await verify(approvedInspection(), actions), id);
  assert.deepEqual(actions, [['start', id]]);
});
