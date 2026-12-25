// Where a refused job holds what looks like a secret, in words that every surface may repeat: the field or file, the line and the
// kind. The text itself is never in it.
// Diagnostic labels come from the bridge's vocabulary, never from object keys
// supplied by a requester. The scanner still rejects the same submitted content.
export const secretDiagnosticFields=['brief','expected_output','objective','stop_rule','scope_text','request_id','valid_until'];
export const secretInputFields=['github_repo','base_sha','head_sha','source_sha','input_patch','url','path','artifact_id','text','body'];
export const secretArrayFields=['scope_paths','output_paths','deny_path_terms','required_acceptance_checks'];
export function secretDiagnosticField(field) {
  if(typeof field!=='string') return 'brief';
  if(secretDiagnosticFields.includes(field)||secretArrayFields.includes(field)||field==='inputs') return field;
  const input=/^inputs\[\d{1,6}\]\.([a-z_]+)$/.exec(field);
  if(input) return secretInputFields.includes(input[1])?field:'inputs';
  const indexed=/^([a-z_]+)\[\d{1,6}\]$/.exec(field);
  if(indexed&&secretArrayFields.includes(indexed[1])) return field;
  return field.startsWith('inputs[')?'inputs':'brief';
}
// What a refusal says about a place that looks like a secret. Closed words and numbers only, so every surface may repeat it.
export const secretRules=Object.freeze({registered_credential:'a password or token that this Dalan uses itself',private_key_armor:'a private key',
  token_format:'a token in the format of a known service',password_url:'a web address with a password in it',
  bearer_credential:'a login token',basic_credential:'a login with a password',unscannable:'packed data that Dalan cannot look into'});
// Where a job holds what looks like a secret: closed names and numbers, and a file name that is safe to repeat. Never the text itself.
export function checkedSecretPlace(place,safePath) {
  if(!place||typeof place!=='object'||!Object.hasOwn(secretRules,place.rule)||secretDiagnosticField(place.field)!==place.field) return null;
  const file=safePath(place.file), line=Number.isSafeInteger(place.line)&&place.line>0?place.line:null;
  return {field:place.field,...(file?{file}:{}),...(line?{line}:{}),...(['added','removed','context'].includes(place.change)?{change:place.change}:{}),rule:place.rule};
}
// A file name is chosen by whoever wrote the change. One with more than plain letters stands in quotes, so it never reads as a sentence.
const named=file=>/^[\w./@+-]+$/.test(file)?file:JSON.stringify(file);
export const secretPlaceText=({field,file,line,change,rule})=>`${line?`Line ${line} of ${file?named(file):field}`:file?named(file):field}${change==='removed'?' (a line that the change removes)':change==='added'?' (a line that the change adds)':''} holds what looks like ${secretRules[rule]}.`;
// A finished patch or file that Dalan does not hand out: the place that the bridge found, checked again by whoever repeats it, and
// what helps. A value that the change adds goes with a correction; one that it removes or only touches is in the repository already.
export function checkedHeldPlace(place,safePath) {
  if(!place||typeof place!=='object'||!Object.hasOwn(secretRules,place.rule)) return null;
  const file=safePath(place.file), line=file&&Number.isSafeInteger(place.line)&&place.line>0?place.line:null;
  return {...(file?{file}:{}),...(line?{line}:{}),...(line&&['added','removed','context'].includes(place.change)?{change:place.change}:{}),rule:place.rule};
}
export const heldPlaceText=place=>`Dalan holds this file back and gives no part of it. ${secretPlaceText({field:'It',...place})}`;
export const heldPlaceNext=(place,correct)=>place.rule==='unscannable'
  ?`Ask the worker for a correction with ${correct}: leave that file out, or add what is in it as plain files.`
  :['removed','context'].includes(place.change)
  ?'That line is in the repository already, so a correction does not help: make this change by hand, and replace the value where it is still in use.'
  :`Ask the worker for a correction with ${correct}: replace the whole value with a placeholder in angle brackets, such as <token>, there and in every other place like it. Replace a web address with a password as a whole.${place.line?'':' If the value stands in a line that the change removes, a correction does not help: make this change by hand.'}`;
