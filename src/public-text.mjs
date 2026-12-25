import os from 'node:os';

// What must not leave this computer in a public change: its home folder and its name. Secrets are found by another scan; these are not secrets,
// but they tell a reader where the work was done. Only what the change adds is judged: text the repository already has is not new.
const escapeRegExp=text=>text.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
export function localIdentityPattern({homes=[os.homedir(),os.userInfo().homedir],host=os.hostname()}={}) {
  const names=[host,host.split('.')[0]].filter(name=>name.length>3&&name.toLowerCase()!=='localhost').map(name=>`(?<![\\w-])${escapeRegExp(name)}(?![\\w-])`);
  const folders=homes.filter(home=>home&&home!=='/'&&home.length>5).map(home=>`${escapeRegExp(home)}(?![\\w-])`);
  return new RegExp([...new Set([...folders,...names])].join('|')||'(?!)','i');
}
// A title is the requester's own words. One that names a local path, a private address or this computer is replaced, not published.
const PRIVATE_TEXT=/(?:^|[^\w./-])(?:~|\/(?:home|Users|root|mnt|media|srv|var|opt|etc|private|tmp))\/|\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b|\b[\w-]+\.(?:local|lan|internal|home\.arpa)\b/i;
export const publicTitle=(title,id,local=localIdentityPattern())=>{
  const line=String(title??'').split(/\r?\n/,1)[0].trim().slice(0,120);
  return line&&!PRIVATE_TEXT.test(line)&&!local.test(line)?line:'Dalan patch '+id;
};
// The title of a draft that nobody asked for by name: only what the patch itself shows. The requester's title was not written for the
// public, so it is not used here (publication_by owner_setting).
export function changedFilesTitle(files) {
  const plain=files.filter(file=>/^[\w@+./-]{1,80}$/.test(file)),count=`${files.length} file${files.length===1?'':'s'}`;
  if(!plain.length) return `Change ${count}`;
  return files.length===1?`Change ${plain[0]}`:`Change ${plain[0]} and ${files.length-1} more file${files.length===2?'':'s'}`;
}
export function addsLocalIdentity(patchText,files,local=localIdentityPattern()) {
  return patchText.split('\n').some(line=>line.startsWith('+')&&local.test(line))||files.some(file=>local.test(file));
}
