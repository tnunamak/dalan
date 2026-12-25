// A finished patch with a file that looks like it holds a secret. That file is held back. The others can be given as a smaller
// patch, which is INCOMPLETE and says so first. Here is how the patch is split, and what is said about it: names, lines and kinds,
// never the text. Nothing that acts on its own reads the smaller patch: publication and the steward ask for the stored one only.
import {artifactSecretRule,artifactSecretSpot,patchHeader,safePatchName} from './redaction.mjs';
import {secretRules} from './secret-place.mjs';

const heldLimit=15, otherLimit=100;
const kindOf=rule=>typeof rule==='string'&&Object.hasOwn(secretRules,rule)?rule:'unscannable';
const kindText=rule=>rule==='unscannable'?'something that Dalan cannot look into':`what looks like ${secretRules[rule]}`;
const WHY_NOT={only_held:'No other file is left.',secret_across_files:'The other files are not given: together they still look like they hold a secret.',
  does_not_apply:'The other files are not given: without the held file they do not apply to the base commit.',
  apply_unchecked:'The other files are not given: Dalan could not check that they apply to the base commit without the held file.'};

// Null when the bytes are no text patch. `rest` is null when no other file is left, or when the rest is refused as well: a
// secret can lie across two files. A file that touches the same path as a held one goes with it.
export function splitHeldPatch(bytes,{scan=artifactSecretRule}={}) {
  const text=bytes.toString('utf8');
  if(!text.startsWith('diff --git ')||!Buffer.from(text).equals(bytes)) return null;
  // Every line of a file's content begins with a blank, "+", "-" or "\", so this line only ever begins a file.
  const files=text.split(/^(?=diff --git )/m).map(part=>({part,...patchHeader(part),rule:scan(Buffer.from(part))}));
  const out=files.filter(file=>file.rule), held=out.map(file=>{
    const spot=artifactSecretSpot(Buffer.from(file.part)), name=spot?.file??safePatchName(file.paths.at(-1)), from=safePatchName(file.paths[0]);
    return {...(name?{file:name}:{}),...(spot?.line?{line:spot.line,...(spot.removed?{removed:true}:{})}:{}),rule:kindOf(file.rule),
      ...(file.change?{change:file.change}:{}),...(['renamed','copied'].includes(file.change)&&from?{from}:{})};
  });
  let left=files.filter(file=>!file.rule);const goes=[];
  for(const paths=new Set(out.flatMap(file=>file.paths));;) { // a file whose name cannot be read goes with them
    const bound=left.filter(file=>paths.size>0&&(!file.paths.length||file.paths.some(name=>paths.has(name))));
    if(!bound.length) break;
    for(const file of bound) { goes.push(file);for(const name of file.paths) paths.add(name); }
    left=left.filter(file=>!bound.includes(file));
  }
  const names=list=>list.map(file=>safePatchName(file.paths.at(-1))).filter(Boolean);
  const rest=held.length&&left.length?Buffer.from(left.map(file=>file.part).join('')):null, across=rest!==null&&Boolean(scan(rest));
  return {files:files.length,held,left_out:names(goes),left_out_count:goes.length,other_files:names(left),rest:across?null:rest,
    ...(rest===null?{not_given:'only_held'}:across?{not_given:'secret_across_files'}:{})};
}

// The same facts as fields of a reply, and read back from one: closed words, numbers and file names only. `applies` says
// whether the rest applies to the base commit; only then is there a digest, and with it a smaller patch to get.
export function heldFields(split,{digest,applies=null,from=null}={}) {
  if(!split?.held.length) return {};
  const not_given=split.not_given??(applies===true?null:applies===false?'does_not_apply':'apply_unchecked');
  return {incomplete:true,files:split.files,held:split.held.length,held_files:split.held.slice(0,heldLimit),
    ...(split.left_out_count?{left_out:split.left_out_count,left_out_files:split.left_out.slice(0,heldLimit)}:{}),other_files:split.other_files.slice(0,otherLimit),
    ...(from?{from_artifact_id:from.id,from_sha256:from.sha256}:{}),...(not_given?{not_given}:{rest_sha256:digest(split.rest)})};
}
const count=n=>Number.isSafeInteger(n)&&n>0;
const plainName=name=>typeof name==='string'&&name.length<=300&&!/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name);
const hex=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
export function checkedHeld(value) {
  if(!count(value?.files)||!count(value.held)||value.held>value.files||!Array.isArray(value.held_files)||!value.held_files.length) return null;
  const names=list=>Array.isArray(list)?list.filter(plainName):[];
  const held_files=value.held_files.slice(0,heldLimit).map(row=>({...(plainName(row?.file)?{file:row.file}:{}),
    ...(count(row?.line)?{line:row.line,...(row.removed===true?{removed:true}:{})}:{}),rule:kindOf(row?.rule),
    ...(['new','deleted','renamed','copied'].includes(row?.change)?{change:row.change,...(plainName(row.from)?{from:row.from}:{})}:{})}));
  const not_given=Object.hasOwn(WHY_NOT,value.not_given??'')?value.not_given:hex(value.rest_sha256)?null:'apply_unchecked';
  return {incomplete:true,files:value.files,held:value.held,held_files,
    ...(count(value.left_out)?{left_out:value.left_out,left_out_files:names(value.left_out_files).slice(0,heldLimit)}:{}),other_files:names(value.other_files).slice(0,otherLimit),
    ...(/^art_[-\w]{8,128}$/.test(value.from_artifact_id??'')&&hex(value.from_sha256)?{from_artifact_id:value.from_artifact_id,from_sha256:value.from_sha256}:{}),
    ...(not_given?{not_given}:{rest_sha256:value.rest_sha256})};
}

const changeText=({change,from})=>change==='renamed'?`; the change renames it${from?` from ${from}`:''}`:change==='copied'?`; the change copies it${from?` from ${from}`:''}`:
  change==='deleted'?'; the change deletes it':change==='new'?'; the change adds it as a new file':'';
// What stands first wherever such a patch is named.
export function heldText({files,held,held_files,left_out=0,left_out_files=[]}) {
  const each=held_files.map(row=>`${row.line?`line ${row.line} of `:''}${row.file??'a file whose name is not shown'}${row.removed?' (a line that the change removes)':''} holds ${kindText(row.rule)}${changeText(row)}`);
  return `INCOMPLETE patch. Dalan holds back ${held} of its ${files} file${files===1?'':'s'}: ${each.join('; ')}${held>each.length?`; and ${held-each.length} more`:''}.`+
    (left_out?` ${left_out} more ${left_out===1?'file is':'files are'} left out, because ${left_out===1?'it touches':'they touch'} the same path as a held file${left_out_files.length?`: ${left_out_files.join(', ')}`:''}.`:'');
}
export const NOT_CHECKED='No check of this job covers the smaller patch: they ran on the whole one. Dalan cannot tell whether the other files work without the held one, and publishes no part of a patch.';
export function restText(held) {
  const {other_files=[],not_given}=held;
  if(not_given) return WHY_NOT[not_given]+(not_given!=='only_held'&&other_files.length?` They are: ${other_files.join(', ')}.`:'');
  const given=held.files-held.held-(held.left_out??0);
  return `The other ${given===1?'file is':`${given} files are`} given as a smaller patch, which applies to the base commit. ${NOT_CHECKED}`;
}
// What helps with the held file itself.
export function heldNext(held,id='REQUEST_ID') {
  const at=row=>`${row.file??'the held file'}${row.line?`, line ${row.line}`:''}`;
  const added=held.held_files.filter(row=>!row.removed), removed=held.held_files.filter(row=>row.removed);
  return ['Tell your user which file is held and why.',
    added.length?`Ask the worker for a correction of job ${id} (dalan_correct, or \`dalan correct ${id}\`) that puts a made-up value in the place of the value in ${added.map(at).join('; ')}.`:null,
    removed.length?`The change removes the value in ${removed.map(at).join('; ')}, so it is in the repository already: make that part of the change by hand.`:null].filter(Boolean).join(' ');
}
