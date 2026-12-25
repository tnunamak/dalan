// What Dalan says about a finished patch with a file that looks like it holds a secret: closed words, numbers and file names, never the
// text. Such a patch is INCOMPLETE for everybody who reads it, and each text says so first.
import {safeHeldPlace} from './requester-advice.mjs';
import {heldPlaceNext,secretPlaceText} from './secret-place.mjs';

const heldLimit=15, otherLimit=100;
const WHY_NOT={only_held:'No other file is left.',
  moved_or_deleted:'The other files are not given: a held file is deleted, may have moved or changes its kind, so the others may need it.',
  secret_across_files:'The other files are not given: together they still look like they hold a secret.'};
const kinds={new:'; the change adds it as a new file',deleted:'; the change deletes it',other:'; the change makes another kind of file of it'};
const NOT_CHECKED='No check of this job covers the smaller patch: they ran on the whole one. Dalan cannot tell whether the other files work without the held one, and publishes no part of a patch.';
const count=n=>Number.isSafeInteger(n)&&n>0;
const hex=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const nameOf=name=>safeHeldPlace({rule:'token_format',file:name})?.file;

// A status read names the first place that the scan found. Which files are held, and whether the others can be given, takes git, so it
// is found out when the patch is asked for.
export const checkedHeldPatch=value=>{
  const place=safeHeldPlace(value);
  return place&&{...place,...(/^art_[-\w]{8,128}$/.test(value.artifact_id??'')?{artifact_id:value.artifact_id}:{})};
};
export const heldPatchText=place=>`INCOMPLETE patch. Dalan holds a file of it back. ${secretPlaceText({field:'It',...place})}`;
export const heldPatchNext=(place,{id,cli})=>`${place.artifact_id?`${cli} artifact ${place.artifact_id} --output NEW_FILE gives the other files, if they are a patch without it. `:''}${heldPlaceNext(place,`${cli} correct ${id}`)}`;

// The facts of a smaller patch as fields of a reply, and read back from one.
export function smallerFields(found,from) {
  return {files:found.files,held:found.held.length,held_files:found.held.slice(0,heldLimit),other_files:found.other_files.slice(0,otherLimit),
    from_artifact_id:from.id,from_sha256:from.sha256,...(found.patch?{sha256:found.sha256}:{not_given:found.not_given})};
}
export function checkedSmaller(value) {
  if(!count(value?.files)||!count(value.held)||value.held>value.files||!Array.isArray(value.held_files)||!Array.isArray(value.other_files)||
    !/^art_[-\w]{8,128}$/.test(value.from_artifact_id??'')||!hex(value.from_sha256)) return null;
  const given=hex(value.sha256)&&value.not_given===undefined;
  if(!given&&!Object.hasOwn(WHY_NOT,value.not_given??'')) return null;
  const held_files=value.held_files.slice(0,heldLimit).map(row=>{const place=safeHeldPlace(row);return place&&{...place,...(Object.hasOwn(kinds,row.kind)?{kind:row.kind}:{})};});
  if(!held_files.length||held_files.includes(null)) return null;
  return {incomplete:true,files:value.files,held:value.held,held_files,other_files:value.other_files.slice(0,otherLimit).map(nameOf).filter(Boolean),
    from_artifact_id:value.from_artifact_id,from_sha256:value.from_sha256,...(given?{sha256:value.sha256}:{not_given:value.not_given})};
}
export function smallerText({files,held,held_files,other_files,sha256,from_sha256,not_given}) {
  const each=held_files.map(row=>secretPlaceText({field:'A file whose name is not shown',...row}).replace(/\.$/,`${kinds[row.kind]??''}.`));
  const rest=files-held, given=sha256?`The other ${rest===1?'file is':`${rest} files are`} given as a smaller patch (sha256 ${sha256}), which applies to the base commit. It comes from the whole patch (sha256 ${from_sha256}). ${NOT_CHECKED}`
    :WHY_NOT[not_given]+(not_given!=='only_held'&&other_files.length?` They are: ${other_files.join(', ')}.`:'');
  return `INCOMPLETE patch. Dalan holds back ${held} of its ${files} file${files===1?'':'s'}. ${each.join(' ')}${held>each.length?` And ${held-each.length} more.`:''} ${given}`;
}
export const smallerNext=({held_files},correct)=>[...new Set(held_files.map(row=>heldPlaceNext(row,correct)))].join(' ');
