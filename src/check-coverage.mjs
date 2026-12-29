import { observedWithheldExit } from './delegated-result-fields.mjs';

// Coverage comes from complete check output before preview truncation. Exit 77
// also marks incomplete coverage when a command supplied no segment detail.
const validCount=value=>Number.isSafeInteger(value)&&value>=0;
const labels=value=>Array.isArray(value)?value.filter(label=>typeof label==='string'):[];
function coverage(output,exitCode) {
  const names=new Set(), ordinals=new Set(), checkNames=new Set();
  const add=value=>{
    const label=value.trim(),script=label.match(/(?:^|[\/\s])(scripts\/[^\r\n]*?\.mjs)(?=\s|$)/);
    if(label) names.add(script?script[1]:label);
  };
  for(const match of output.matchAll(/^SKIP #(\d+\/\d+): ([^\r\n]+)\r?$/gm)) {
    ordinals.add(match[1]);add(match[2]);
  }

  let reported=null, reportedChecks=0, detailedChecks=0;
  for(const match of output.matchAll(/^TEST SEGMENTS: \d+ total, \d+ passed, \d+ failed, (\d+) skipped(?:, (\d+) checks skipped)?\r?$/gm)) {
    const n=Number(match[1]),checks=Number(match[2]);
    if(validCount(n)) reported=Math.max(reported??0,n);
    if(validCount(checks)) reportedChecks=Math.max(reportedChecks,checks);
  }
  for(const match of output.matchAll(/^SKIPPED CHECK #\d+\/\d+ count=(\d+):[ \t]*([^\r\n]*?) — [^\r\n]*\r?$/gm)) {
    const count=Number(match[1]),name=match[2].trim();
    if(!validCount(count)||count===0) continue;
    detailedChecks=Math.min(Number.MAX_SAFE_INTEGER,detailedChecks+count);
    if(name) checkNames.add(name);
  }
  // The footer rolls up its detail rows; they are not two sets of skips.
  const skipped_checks=Math.max(reportedChecks,detailedChecks);
  let unnamed=0;
  if(!skipped_checks) {
    // Legacy output has no separate child counter. Preserve its plain and TAP
    // skip markers. With a child report, those lines can be from inside a
    // segment: only the segment footer/ordinal rows identify whole segments.
    for(const match of output.matchAll(/^SKIP host executor journey:[ \t]*([^\r\n]*)\r?$/gm)) {
      const name=match[1].replace(/(?:^|[ \t]+)\([^\r\n]*\)[ \t]*$/,'').trim();
      if(name) add(name);else unnamed++;
    }
    for(const match of output.matchAll(/^SKIP (?!#\d+\/\d+:|host executor journey:)([^\r\n]+)\r?$/gm)) add(match[1]);
    for(const match of output.matchAll(/^(?:ok|not ok) \d+ - ([^\r\n]+?) # SKIP(?: [^\r\n]*)?\r?$/gm)) add(match[1]);
  }
  // The aggregate already includes unnamed lines from its child segments.
  // A contradictory legacy zero summary must still leave an observed skip visible.
  const count=Math.max(ordinals.size,names.size,reported??names.size+unnamed,unnamed?1:0,exitCode===77?1:0);
  return {skipped_segments:count,skipped_segment_names:[...names],skipped_checks,skipped_check_names:[...checkNames]};
}

export function withCheckCoverage(row,output) {
  const evidence=row.evidence;
  // Persisted coverage takes priority over the preview. Older receipts only
  // persisted whole segments, so fall back to any child detail still visible.
  const storedSegments=output===undefined&&validCount(evidence?.skipped_segments);
  const storedChecks=output===undefined&&validCount(evidence?.skipped_checks);
  const skips=storedSegments&&storedChecks?{}:coverage(output??row.output_preview??'',row.exit_code);
  if(storedSegments) Object.assign(skips,{skipped_segments:evidence.skipped_segments,skipped_segment_names:labels(evidence.skipped_segment_names)});
  if(storedChecks) Object.assign(skips,{skipped_checks:evidence.skipped_checks,skipped_check_names:labels(evidence.skipped_check_names)});
  const {skipped_segments,skipped_segment_names,skipped_checks,skipped_check_names}=skips;
  const summary=[];
  if(skipped_segments) summary.push(skipped_segments+' skipped segment'+(skipped_segments===1?'':'s')+': '+(skipped_segment_names.join(', ')||'segment name unavailable'));
  if(skipped_checks) summary.push(skipped_checks+' skipped check'+(skipped_checks===1?'':'s')+': '+(skipped_check_names.join(', ')||'check name unavailable'));
  const check_summary=summary.length?row.check_id+': '+summary.join('; '):null;
  let status=row.status;
  // A withheld run already has a narrower meaning: an observed exit, never a
  // test verdict. Keep that fact alongside any gaps reported by the runner.
  if(summary.length&&status==='completed'&&!observedWithheldExit(row)) {
    const failed=![0,77].includes(row.exit_code)||row.timed_out||row.cancelled||evidence?.cancelled||(row.phase??evidence?.phase)==='install';
    status=failed?'failed':'skipped';
  }
  return {...row,...skips,check_summary,status,evidence:evidence?{...evidence,...skips,check_summary}:evidence};
}
