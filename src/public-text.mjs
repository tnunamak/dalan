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
const titleLine=title=>String(title??'').split(/\r?\n/,1)[0].trim().slice(0,120);
export const publicTitle=(title,id,local=localIdentityPattern())=>{
  const line=titleLine(title);
  return line&&!PRIVATE_TEXT.test(line)&&!local.test(line)?line:'Dalan patch '+id;
};
/** Said when the job is sent: later nobody can give a title any more, and the commit stays in the repository for good. */
export const publicTitleWarnings=(assignment,local=localIdentityPattern())=>
  !['branch','draft'].includes(assignment?.publication)||publicTitle(assignment.title,'x',local)!=='Dalan patch x'?[]:
    [`${titleLine(assignment.title)?'The title of this job names a folder, a private address or this computer, so it is not published':'This job has no title'}. Its commit and pull request will be called "Dalan patch" and the job's ID. To name them, send the job under a new request ID with a title that says what the change does.`];
export function addsLocalIdentity(patchText,files,local=localIdentityPattern()) {
  return patchText.split('\n').some(line=>line.startsWith('+')&&local.test(line))||files.some(file=>local.test(file));
}
