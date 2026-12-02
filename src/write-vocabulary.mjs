import fs from 'node:fs';
import path from 'node:path';

// Managed releases are deployed at L0. Unmanaged installations keep their current behavior.
// Read every time: an environment flag cannot retire or restore a reader.
export function vocabularyState() {
  const root=process.env.DALAN_WRITER_ROOT;
  if(!root) return {minimum_reader:1,feature_writes:true};
  const state=JSON.parse(fs.readFileSync(path.join(root,'journal.json'),'utf8'));
  const minimum_reader=state.minimum_reader??0, feature_writes=state.feature_writes??false;
  if(![0,1].includes(minimum_reader)||typeof feature_writes!=='boolean'||(feature_writes&&minimum_reader!==1))
    throw new Error('invalid durable write vocabulary');
  return {minimum_reader,feature_writes};
}
export function newVocabularyWrites() { const s=vocabularyState();return s.minimum_reader===1&&s.feature_writes; }
export function requireNewVocabulary() {
  if(!newVocabularyWrites()) throw new Error('new vocabulary writes are disabled');
}
export function assertL0Identity(value) {
  if(vocabularyState().minimum_reader!==0) return;
  const visit=v=>{
    if(!v||typeof v!=='object') return;
    if(Array.isArray(v)) { for(const item of v) visit(item);return; }
    for(const [key,item] of Object.entries(v)) {
      // Includes all canonical non-negative integer spellings, including >2^32-2.
      if(/^(0|[1-9][0-9]*)$/.test(key)) throw new Error('integer-like object keys are unavailable at L0');
      visit(item);
    }
  };
  visit(value);
}
export function assertSubmissionVocabulary(payload) {
  assertL0Identity(payload);
  if(payload?.execution_scope==='implementation' && payload?.scope_excluded?.length && !payload?.scope_paths?.includes('.')) requireNewVocabulary();
}
export const newHandlerKind=kind=>['worker_refusal','worker_question','scoped_input_artifact'].includes(kind);
