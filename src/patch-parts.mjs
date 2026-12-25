// A finished patch with a file that looks like it holds a secret. That file is held back; the other files are a patch of their
// own, which passes the same scan. Here is how the patch is split, and what is said about the files that are held: name, line
// and kind, never the text.
import {artifactSecretRule,artifactSecretSpot,patchFileName} from './redaction.mjs';
import {secretRules} from './secret-place.mjs';

const heldLimit=15;
const kindOf=rule=>typeof rule==='string'&&Object.hasOwn(secretRules,rule)?rule:'unscannable';
const kindText=rule=>rule==='unscannable'?'something that Dalan cannot look into':`what looks like ${secretRules[rule]}`;

// Null when the bytes are no text patch. `rest` is null when no other file is left, or when the rest is refused as well: a
// secret can lie across two files.
export function splitHeldPatch(bytes,{scan=artifactSecretRule}={}) {
  const text=bytes.toString('utf8');
  if(!text.startsWith('diff --git ')||!Buffer.from(text).equals(bytes)) return null;
  // Every line of a file's content begins with a blank, "+", "-" or "\", so this line only ever begins a file.
  const files=text.split(/^(?=diff --git )/m), held=[], others=[];
  for(const file of files) {
    const part=Buffer.from(file), rule=scan(part);
    if(!rule) { others.push(file); continue; }
    const spot=artifactSecretSpot(part), name=spot?.file??patchFileName(file);
    held.push({...(name?{file:name}:{}),...(spot?.line?{line:spot.line,...(spot.removed?{removed:true}:{})}:{}),rule:kindOf(rule)});
  }
  const rest=held.length&&others.length?Buffer.from(others.join('')):null;
  return {files:files.length,held,rest:rest&&!scan(rest)?rest:null};
}

// The same facts as fields of a refusal, and read back from one: closed words, numbers and file names only.
export const heldFields=(split,digest)=>split?.held.length?{files:split.files,held:split.held.length,held_files:split.held.slice(0,heldLimit),
  ...(split.rest?{rest_sha256:digest(split.rest)}:{})}:{};
export function checkedHeld(value) {
  const count=n=>Number.isSafeInteger(n)&&n>0;
  if(!count(value?.files)||!count(value.held)||value.held>value.files||!Array.isArray(value.held_files)||!value.held_files.length) return null;
  const held_files=value.held_files.slice(0,heldLimit).map(row=>({
    ...(typeof row?.file==='string'&&row.file.length<=300&&!/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(row.file)?{file:row.file}:{}),
    ...(count(row?.line)?{line:row.line,...(row.removed===true?{removed:true}:{})}:{}),rule:kindOf(row?.rule)}));
  return {files:value.files,held:value.held,held_files,...(/^[a-f0-9]{64}$/.test(value.rest_sha256)?{rest_sha256:value.rest_sha256}:{})};
}
export function heldText({files,held,held_files}) {
  const each=held_files.map(({file,line,removed,rule})=>
    `${line?`line ${line} of `:''}${file??'a file whose name is not shown'}${removed?' (a line that the change removes)':''} holds ${kindText(rule)}`);
  return `Dalan holds back ${held} of the ${files} file${files===1?'':'s'} of this patch: ${each.join('; ')}${held>each.length?`; and ${held-each.length} more`:''}.`;
}
export const HELD_NEXT='Tell your user which file is held and why. If the text there is no secret, your user can look at it and decide; if the change needs that file, send a new job that leaves the text out.';
