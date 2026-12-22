// Disposable system-service pilot: pure drill contracts, with no host actions.
export const DRILLS = Object.freeze([
  ['saved-entry-power-cut', 'saved entry is restricted or the first restricted entry is the safe fallback', 'firmware console'],
  ['environment-damaged', 'damaged environment selects the first restricted entry', 'firmware console'],
  ['environment-missing', 'missing environment selects the first restricted entry', 'firmware console'],
  ['recorded-boot-failure', 'visible menu selects restricted within 10 seconds', 'firmware console'],
  ['kernel-update', 'a newer kernel leaves the pinned kernel and initrd installed and selected', 'VM guest'],
  ['pinned-kernel-removed', 'missing pinned inputs cannot open the gate', 'firmware console'],
  ['restricted-unit-closure', 'only qualified units start; console works and bus activation cannot start a writer', 'VT console'],
  ['gate-stop-under-load', 'no later acknowledgment and writer and listener stop', 'VM guest'],
  ['failed-gate-socket', 'socket does not open or activate the writer', 'VM guest'],
  ['failed-gate-timer', 'timer does not activate the writer', 'VM guest'],
  ['failed-gate-manual-start', 'manual start fails and no writer runs', 'VM guest'],
  ['gate-stale-ticket', 'a passed gate cannot authorize writes after its ticket goes stale', 'VM guest'],
  ['desktop-login-old-fenced', 'old user service and timer are masked, lingering off, and source history unchanged', 'desktop console'],
  ['undo-precommit', 'only the original writer resumes from verified high-water', 'VM guest'],
  ['undo-postcommit', 'verified reverse move preserves every acknowledged write and reopens exactly one writer', 'VM guest'],
  ['crash-during-recovery', 'resume follows the durable selection or holds; zero acknowledged writes disappear', 'firmware console'],
].map(([id, expected, observer]) => Object.freeze({ id, expected, observer })));

const keys = new Set(DRILLS.map(d => d.id));
const HEX = /^[a-f0-9]{64}$/;
const ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const SAFE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const clean = (s) => typeof s === 'string' && SAFE.test(s);

export function parseBootReceipt(raw) {
  if (!raw || typeof raw !== 'object' || !ID.test(raw.boot_id ?? '') ||
      raw.entry !== 'dalan-restricted' || !clean(raw.intent_token) || !clean(raw.kernel_release) ||
      !/^[a-f0-9]{16,128}$/i.test(raw.build_id ?? '') || !HEX.test(raw.kernel_sha256 ?? '') || !HEX.test(raw.initrd_sha256 ?? '')) {
    throw new Error('incomplete or malformed restricted-boot receipt');
  }
  return Object.fromEntries(['boot_id','entry','intent_token','kernel_release','build_id','kernel_sha256','initrd_sha256'].map(k => [k, raw[k]]));
}

export function compareBootReceipts(before, after) {
  const a = parseBootReceipt(before), b = parseBootReceipt(after);
  return a.boot_id !== b.boot_id &&
    ['entry','intent_token','kernel_release','build_id','kernel_sha256','initrd_sha256'].every(k => a[k] === b[k]);
}

export function refusal(facts) {
  if (!facts?.isRoot) return 'root privileges required for VM setup or live drill collection';
  if (!facts.isVirtualMachine || facts.isContainer) return 'not a supported disposable virtual machine';
  if (!clean(facts.machineName) || !/^[a-f0-9]{32}$/.test(facts.machineId ?? '')) return 'invalid local machine identity';
  if (facts.realDalanFound !== false) return 'real Dalan installation present or absence could not be verified';
  if (facts.stage === 'setup') return facts.typedName === facts.machineName ? null : 'typed machine name did not match';
  if (!facts.marker || facts.marker.version !== 1 || facts.marker.machineName !== facts.machineName ||
      facts.marker.machineId !== facts.machineId || facts.markerTrusted !== true) return 'missing or untrusted disposable VM marker';
  return null;
}

const RESULT = new Set(['passed','failed','skipped']);
export function addResult(state, result) {
  if (!keys.has(result?.id) || !RESULT.has(result.outcome) ||
      typeof result.seen !== 'string' || !result.seen.trim() || /[\r\n]/.test(result.seen) ||
      !Array.isArray(result.evidence) || !result.evidence.length || result.evidence.some(x => !clean(x))) {
    throw new Error('drill result must identify the observed outcome and evidence files');
  }
  if (state.some(x => x.id === result.id)) throw new Error('a completed drill already has a result');
  const { expected } = DRILLS.find(x => x.id === result.id);
  return [...state, { ...result, expected }];
}

export function summarize(state) {
  const byId = new Map();
  for (const row of state) {
    if (!keys.has(row.id) || byId.has(row.id) || !RESULT.has(row.outcome)) throw new Error('invalid drill journal');
    byId.set(row.id,row.outcome);
  }
  const rows = DRILLS.map(({id}) => ({id, outcome: byId.get(id) ?? 'unfinished'}));
  return { passed: rows.every(x => x.outcome === 'passed'), rows };
}
