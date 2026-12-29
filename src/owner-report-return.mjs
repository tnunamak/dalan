import { createHash } from 'node:crypto';
import { redactOutput } from './redaction.mjs';
import { buildTestSummary } from './build-test-summary.mjs';
import { ownerPatchNoteReport } from './implementation-completion-words.mjs';
import { quoted, REPORT_NOTICE, workerLines } from './terminal-safe.mjs';

// The one line shown above a worker's report wherever a person or a model reads it as text.
// Output of --json never carries it; an MCP structured value names it in a field ending with _is.
export { quoted, REPORT_NOTICE, workerLines };
export const REPORT_NOTICE_LINE = `It is ${REPORT_NOTICE}.`;

// Notes that Dalan writes whole, with no words of a worker. Any other note keeps the mark, also one that starts with
// "[bridge]": Dalan's longer notes can repeat a worker's words, and an old one can be a worker's that starts so.
const OWN_NOTE = /^\[bridge\] (?:run resumed: epoch \d+ lease expired after \d+s without activity; epoch \d+ continues under a new claim|run returned after its lease expired; epoch \d+ holds this job again|the run's final report arrived after its deadline; it was kept, but its change was not applied or checked)$/;
// Words of a worker follow in this value as sent: a report (nested, or flat as `wait` returns it), its notes or its questions.
export const hasReportText = value => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  (value.report!=null||value.continuation_reason!=null||value.report_result!=null||value.report_summary!=null||value.delegated_result!=null||
  (Array.isArray(value.progress)&&value.progress.some(entry=>!OWN_NOTE.test(entry?.note)))||(Array.isArray(value.questions)&&value.questions.length>0));
// The same anywhere in a reply, or a field or a line that already says so beside the words (a blocker, an inbox row).
export function holdsWorkerWords(value) {
  if (typeof value === 'string') return value.includes(`(${REPORT_NOTICE})`);
  if (value === null || typeof value !== 'object') return false;
  return hasReportText(value) || Object.entries(value).some(([key, item]) => key.endsWith('_is') ? item === REPORT_NOTICE : holdsWorkerWords(item));
}

// Read-only correlation, not authority: the route authenticates the original
// owner separately. Legacy reports may omit a nested id, never contradict it.
export function isOwnerWorkReply(row,requestId,expectedReceiptId=null) {
  return typeof requestId==='string'&&row?.request_id===requestId&&
    (row.report?.request_id===undefined||row.report.request_id===requestId)&&
    (expectedReceiptId===null||(row.status==='finished'&&row.report?.receipt_id===expectedReceiptId));
}

// Call only from operations that already proved exact owner authority. The
// server-generated marker is about this response, not data inside a report.
export function ownerReportProjection(row, exactOwner = false) {
  const out={...row};
  delete out.owner_report_exact;
  if(!exactOwner)delete out.continuation_reason;
  if(out.continuation_reason)out.continuation_reason={...out.continuation_reason,report_text_is:REPORT_NOTICE};
  if(out.report)out.report=ownerPatchNoteReport(out.report);
  if(out.report&&!exactOwner)out.report={...out.report,summary:redactOutput(out.report.summary),result:redactOutput(out.report.result)};
  if(Array.isArray(out.progress)&&!exactOwner)out.progress=out.progress.map(item=>({...item,note:redactOutput(item.note)}));
  if(exactOwner&&(out.report||out.progress?.length))out.owner_report_exact=true;
  return out;
}

// The caller has proved owner authority, but the exact result is not ready
// until its own verification obligation settles. Checking is a status read.
export function ownerBuildRead(row,{checking=false,exactOwner=false}={}) {
  if(checking) return {request_id:row.request_id,status:'checking',report:null};
  const out=ownerReportProjection(row,exactOwner);
  const summary=buildTestSummary(out,exactOwner?out.assignment?.scope_excluded:null);
  return summary?{...out,test_summary:summary}:out;
}

// Only the selected prose is exempted; all surrounding fields use the ordinary
// protection. Callers must independently know this was an owner-read operation.
export function encodeRequesterResult(value, allowOwnerExact = false) {
  if(!allowOwnerExact||value?.owner_report_exact!==true)return JSON.stringify(redactOutput(value));
  const prose={};
  const rest={...value};
  for(const k of ['report_summary','report_result','blocker_text']) if(typeof rest[k]==='string') {
    prose[k]=rest[k];delete rest[k];
  }
  const fields={};
  if(rest.report) {
    rest.report={...rest.report};
    for(const k of ['summary','result'])if(typeof rest.report[k]==='string') {
      fields[k]=rest.report[k];delete rest.report[k];
    }
  }
  const notes=[];
  if(Array.isArray(rest.progress))rest.progress=rest.progress.map((entry,i)=>{
    if(typeof entry?.note!=='string')return entry;
    const {note,...metadata}=entry;notes[i]=note;return metadata;
  });
  const clean=redactOutput(rest);
  Object.assign(clean,prose);
  if(clean.report)Object.assign(clean.report,fields);
  if(Array.isArray(clean.progress))clean.progress.forEach((entry,i)=>{if(Object.hasOwn(notes,i))entry.note=notes[i];});
  return JSON.stringify(clean);
}

// A worker upload cannot acquire this exemption by naming an artifact or
// placing similarly shaped data in its result. The trusted finish transaction
// binds the generated id and digest into the authoritative report snapshot.
export function isExactOwnerArtifact(row,report,bytes) {
  const ref=report?.workspace_evidence?.owner_report_artifact;
  return row?.kind==='owner-report'&&report?.request_id===row.request_id&&
    ref?.kind==='owner-report'&&ref.artifact_id===row.id&&ref.sha256===row.sha256&&
    ref.size===row.size&&bytes.length===row.size&&
    createHash('sha256').update(bytes).digest('hex')===ref.sha256;
}
