import assert from 'node:assert/strict';

export const RECLAIM_BYTES = 320 * 1024 * 1024;
export const RECLAIM_BUDGET = Object.freeze({
  cpu_ms: 30000, wall_ms: 60000, memory_bytes: 128 * 1024 * 1024,
  processes: 32, disk_write_bytes: 8 * 1024 * 1024, output_bytes: 16384,
});
export const RECLAIM_NAME = 'unique fixture page-cache reclaim at memory.max';
export const RECLAIM_PATH = '/companions/reclaim-fixture';

export const prepareReclaimDataset = `import os, sys
if not hasattr(os, 'posix_fadvise') or not hasattr(os, 'POSIX_FADV_DONTNEED'):
    print('private-file cache eviction unavailable')
    sys.exit(77)
total = int(sys.argv[2])
with open(sys.argv[1], 'xb') as f:
    for _ in range(total >> 20):
        f.write(os.urandom(1 << 20))
    f.flush()
    os.fsync(f.fileno())
    s = os.fstat(f.fileno())
    if s.st_size != total or s.st_blocks * 512 < total:
        print('cannot verify exact allocated non-sparse data')
        sys.exit(77)
    try:
        os.posix_fadvise(f.fileno(), 0, total, os.POSIX_FADV_DONTNEED)
    except OSError as e:
        print('private-file cache eviction unavailable: errno', e.errno)
        sys.exit(77)
`;

export const reclaimReader = `import os, sys, json
def counters():
    with open('/cgroup/memory.events') as f:
        return {k: int(v) for k,v in map(str.split,f)}
before = counters()
hold = bytearray(32 * 1024 * 1024)
for offset in range(0, len(hold), 4096):
    hold[offset] = 1
with open(sys.argv[1], 'rb') as f:
    if os.fstat(f.fileno()).st_size != int(sys.argv[2]):
        raise ValueError('wrong fixture size')
    total = 0
    while total < int(sys.argv[2]):
        block = f.read(min(1 << 20, int(sys.argv[2]) - total))
        if not block:
            raise ValueError('short fixture read')
        total += len(block)
    if f.read(1):
        raise ValueError('long fixture read')
after = counters()
print(json.dumps({'bytes': total, 'max': after['max']-before['max'], 'oom_kill': after['oom_kill']-before['oom_kill']}))
`;

export function validateReclaimResult(result) {
  assert.equal(result.error,null,'resource run must complete without a budget failure');
  assert.equal(result.exit?.code,0);
  assert.equal(result.stop?.verified,true,'exact stop must be verified');
  assert.deepEqual(result.stop?.remaining_pids,[],'no process may remain');
  assert.equal(result.stop?.oom_kill,0,'service receipt must prove no OOM kill');
  assert.equal(result.phases?.length,1);
  const phase=result.phases[0];
  assert.equal(phase.name,'check');
  assert.equal(phase.exit?.code,0);
  const receipt=JSON.parse(Buffer.from(phase.output??'','base64').toString());
  assert.equal(receipt.bytes,RECLAIM_BYTES,'resource dataset must be read in full');
  assert.equal(receipt.oom_kill,0,'memory.events must prove no OOM kill');
  assert(Number.isSafeInteger(receipt.max)&&receipt.max>=0,'memory.events.max must be observed');
  return receipt.max>0 ? {status:'proved',max:receipt.max} :
    {status:'unsupported',reason:'exact read completed and stopped, but memory.events.max did not increase'};
}
