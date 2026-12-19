import { posix } from 'node:path';

const areaId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value);
const boundedList = (value, validate) => Array.isArray(value) && value.length<=64 && [...value].every(validate);
const coverageGlob = value => typeof value==='string' && value.length<=256 &&
  value.split('/').every(part=>part!=='.'&&part!=='..'&&/^[A-Za-z0-9_.@+*-]+$/.test(part)&&(part==='**'||!part.includes('**')));

// Freeze only owner configuration. Coverage can reference checks in the
// existing mandatory plan, never add execution or reduce that plan here.
export function normalizeAreaCoverage(value, fullChecks, revision) {
  if(!value||!areaId(revision)||!boundedList(value.shared,coverageGlob)||
      !Array.isArray(value.areas)||value.areas.length<1||value.areas.length>64||
      !boundedList(fullChecks,areaId)) return null;
  const allowed=new Set(fullChecks), ids=new Set();
  const areas=[];
  for(const entry of value.areas) {
    if(!entry||!areaId(entry.id)||ids.has(entry.id)||
       !boundedList(entry.paths,coverageGlob)||!entry.paths.length||
       !boundedList(entry.checks,check=>allowed.has(check))||!entry.checks.length||
       !boundedList(entry.dependsOn,areaId)) return null;
    ids.add(entry.id);
    areas.push({id:entry.id,paths:[...entry.paths],checks:[...entry.checks],dependsOn:[...entry.dependsOn]});
  }
  if(areas.some(area=>area.dependsOn.some(dep=>!ids.has(dep)))) return null;
  return {revision,shared:[...value.shared],areas,fullChecks:[...allowed]};
}

// Only the caller's frozen owner plan and sealed change receipt may enter
// this calculation. This chooses checks, not an authority or a verdict.
export function selectAreaCoverage({ plan, sealedBase, sealedTree, receipt, acceptance } = {}) {
  const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(value);
  const sha = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
  const list = (value, validate) => Array.isArray(value) && [...value].every(validate);
  const pathname = v => typeof v === 'string' && v.split('/').every(part =>
    part !== '.' && part !== '..' && /^[A-Za-z0-9_.@+-]+$/.test(part));
  const glob = v => typeof v === 'string' && v.split('/').every(part =>
    part !== '.' && part !== '..' && /^[A-Za-z0-9_.@+*-]+$/.test(part) && (part === '**' || !part.includes('**')));
  const full = list(plan?.fullChecks, id) ? [...new Set(plan.fullChecks)] : [];
  const fallback = reason => ({ mode: full.length ? 'full' : 'unavailable', reason, checks: full, acceptance });

  if (!id(plan?.revision) || !Array.isArray(plan.areas) || !plan.areas.length ||
      !list(plan.shared, glob) || !list(plan.fullChecks, id)) return fallback('invalid_plan');
  const areas = new Map();
  for (const area of plan.areas) {
    if (!id(area?.id) || areas.has(area.id) || !list(area.paths, glob) || !area.paths.length ||
        !list(area.checks, check=>id(check)&&full.includes(check)) || !area.checks.length || !list(area.dependsOn, id))
      return fallback('invalid_plan');
    areas.set(area.id, area);
  }
  const dependents = new Map([...areas.keys()].map(key => [key, []]));
  for (const area of areas.values()) for (const dependency of area.dependsOn) {
    if (!dependents.has(dependency)) return fallback('invalid_plan');
    dependents.get(dependency).push(area.id);
  }
  if (!sha(sealedBase) || receipt?.base !== sealedBase || !sha(sealedTree) || receipt?.tree !== sealedTree ||
      receipt.planRevision !== plan.revision || receipt.complete !== true || !Array.isArray(receipt.changes) ||
      !receipt.changes.length) return fallback('incomplete_evidence');
  const selected = new Set();
  for (const change of receipt.changes) {
    if (!change || !['added_regular', 'modified_regular'].includes(change.kind) || !pathname(change.path))
      return fallback('unsupported_change');
    if (plan.shared.some(pattern => posix.matchesGlob(change.path, pattern))) return fallback('shared_path');
    let matched = false;
    for (const area of areas.values()) {
      if (area.paths.some(pattern => posix.matchesGlob(change.path, pattern))) {
        selected.add(area.id);
        matched = true;
      }
    }
    if (!matched) return fallback('unmapped_path');
  }
  const queue = [...selected];
  for (let i=0;i<queue.length;i++) for (const dependent of dependents.get(queue[i])) {
    if (!selected.has(dependent)) { selected.add(dependent); queue.push(dependent); }
  }
  const checks = [...new Set([...areas.values()].filter(area => selected.has(area.id)).flatMap(area => area.checks))];
  return { mode: 'areas', reason: null, checks, acceptance };
}


// Existing W5 requires every frozen plan and acceptance check. Area routing
// can put affected and dependent checks first, never make unchecked areas pass.
export function prioritizeMaterializedAreas(frozen,candidate,required) {
  const map=frozen?.areaCoverage;
  if(!map&&!frozen?.areaCoverageUnavailable)return null;
  const full=reason=>({mode:'full',reason,prioritized_checks:[],order:required});
  if(!map)return full(frozen.areaCoverageUnavailable);
  const receipt=candidate?.changed_path_receipt;
  const valid=receipt?.request_id===candidate?.request_id&&receipt?.report_id===candidate?.report_id&&
    receipt?.tree_digest===candidate?.tree_digest&&receipt?.patch_sha256===candidate?.patch_sha256;
  if(!valid)return full('incomplete_evidence');
  if(!Array.isArray(frozen?.plan?.checks)||!Array.isArray(map.fullChecks)||
    JSON.stringify(map.fullChecks)!==JSON.stringify(frozen.plan.checks))return full('invalid_plan');
  const chosen=selectAreaCoverage({plan:map,sealedBase:candidate.base_sha,sealedTree:candidate.git_tree,
    receipt:{...receipt,planRevision:map.revision},acceptance:frozen.acceptance});
  if(chosen.mode!=='areas')return full(chosen.reason);
  if(chosen.checks.some(id=>!required.includes(id)))return full('invalid_plan');
  return {mode:'areas',reason:null,prioritized_checks:chosen.checks,
    order:[...chosen.checks,...required.filter(id=>!chosen.checks.includes(id))]};
}
