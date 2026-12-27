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
// The title of a draft that nobody asked for by name: only what the patch itself shows. The requester's title was not written for the
// public, so it is not used here (publication_by owner_setting). A worker chooses file names, and GitHub reads `@name` as a mention and
// `GH-12` as a link to an issue, so a name that holds one of them is only counted.
export function changedFilesTitle(files) {
  const plain=files.filter(file=>/^[\w+./-]{1,80}$/.test(file)&&!/GH-\d/i.test(file)),count=`${files.length} file${files.length===1?'':'s'}`;
  if(!plain.length) return `Change ${count}`;
  return files.length===1?`Change ${plain[0]}`:`Change ${plain[0]} and ${files.length-1} more file${files.length===2?'':'s'}`;
}
// What the worker says it ran, for a draft that Dalan did not test. A command is the worker's own text, and no list of what is private can be
// complete, so only a command whose every word is of a known harmless kind is shown: a common build or test program, then plain lowercase words,
// options without a value and files. A word right after an option may be its value: there only a file in a folder, any file if the option takes no value, a well-known settings file
// or, after python's -m, a known program is shown. Words after "run NAME" or "--" go to a program nobody knows, so there no plain word is. The rest is counted.
const RUNNER=/^(?:npm|npx|pnpm|yarn|bun|node|deno|python3?|pytest|uv|ruff|mypy|tsc|eslint|prettier|vitest|jest|cargo|go|make|bash|sh|git)$/;
const OPTION=/^-(?:[A-Za-z]{1,2}|race|cover)$|^--[A-Za-z][A-Za-z-]{0,30}$|^--$/, PLAIN_WORD=/^[a-z][a-z-]{0,23}$/, SCRIPT_NAME=/^[a-z][a-z:-]{0,23}$/;
// Options that take no value, so a file may follow. The short ones are only for the programs where that is certain.
const FLAG=/^(?:--(?:test|check|fix)|-race|-cover)$/, isFlag=(option,program)=>FLAG.test(option)||/^-[qvx]$/.test(option)&&/^(?:pytest|python3?|go|(?:ba)?sh)$/.test(program)||option==='-n'&&/^(?:ba)?sh$/.test(program);
const SETTINGS_FILE=/^(?:(?:package|tsconfig|jsconfig)\.json|(?:pyproject|Cargo|ruff)\.toml|(?:vite|vitest|jest|eslint|playwright)\.config\.[cm]?[jt]s)$/;
// A server's name looks like a file: so the name of a folder holds no full stop, and a file has the ending of a program or its settings.
const FOLDERS=/^(?:\.{1,3}\/)*(?:\.?[\w-]+\/)*$/, FILE=/^(?:\*|[\w-]+)(?:\.[\w-]+)*\.(?:[cm]?[jt]sx?|py|go|rs|rb|java|kt|swift|php|cs?|cpp|h|sh|json|toml|ya?ml)$/;
const plainFile=word=>{
  const at=word.lastIndexOf('/')+1, folders=word.slice(0,at), file=word.slice(at);
  return word.length<=100&&(at>0||file!=='')&&FOLDERS.test(folders)&&(at>0||!/^\*\.(?!(?:test|spec)\.)/.test(file))&&(at>0&&(file===''||file==='...')||FILE.test(file))&&!word.split(/[/.]/).some(part=>part.length>=20&&/\d/.test(part));
};
const optionValue=(option,word,program)=>isFlag(option,program)&&plainFile(word)||SETTINGS_FILE.test(word)||word.includes('/')&&!word.endsWith('/')&&plainFile(word)||
  option==='-m'&&/^python3?$/.test(program)&&RUNNER.test(word);
const plainStep=([program,...words])=>{
  if(!RUNNER.test(program)) return false;
  if(program==='uv'&&words[0]==='run'&&RUNNER.test(words[1])) return plainStep(words.slice(1));
  return words.every((word,n)=>{
    const before=words[n-1];
    if(word==='.'||OPTION.test(word)) return true;
    if(before!==undefined&&OPTION.test(before)) return optionValue(before,word,program);
    if(before==='run') return SCRIPT_NAME.test(word)||plainFile(word);
    return plainFile(word)||PLAIN_WORD.test(word)&&!words.slice(0,n).some(earlier=>earlier==='run'||earlier==='--');
  });
};
const plainCommand=command=>command.length<=200&&command.trim().split(' && ').every(step=>plainStep(step.split(' ')));
const MAX_RUN_LINES=20;
export function workerRunLines(runs,{id='',clean=text=>text,local=localIdentityPattern()}={}) {
  const all=(Array.isArray(runs)?runs:[]).filter(run=>Number.isInteger(run?.exit_code));
  const shown=all.filter(({command})=>typeof command==='string'&&plainCommand(command)&&!PRIVATE_TEXT.test(command)&&
    !(id&&command.includes(id))&&!local.test(command)&&clean(command)===command).slice(0,MAX_RUN_LINES);
  const hidden=all.length-shown.length;
  return ['## What the worker says it ran',
    all.length?'This is the worker\'s own word. Dalan did not run or check it.':'The worker named no command that it ran. Dalan did not test this change.',
    ...(all.length?[[...shown.map(run=>'- `'+run.command.trim()+'`: exit '+run.exit_code),...(hidden?['- '+hidden+' more, not shown here']:[])].join('\n')]:[])];
}
/** Said when the job is sent: later nobody can give a title any more, and the commit stays in the repository for good. */
export const publicTitleWarnings=(assignment,local=localIdentityPattern())=>
  !['branch','draft'].includes(assignment?.publication)||publicTitle(assignment.title,'x',local)!=='Dalan patch x'?[]:
    [`${titleLine(assignment.title)?'The title of this job names a folder, a private address or this computer, so it is not published':'This job has no title'}. Its commit and pull request will be called "Dalan patch" and the job's ID. To name them, send the job under a new request ID with a title that says what the change does.`];
export function addsLocalIdentity(patchText,files,local=localIdentityPattern()) {
  return patchText.split('\n').some(line=>line.startsWith('+')&&local.test(line))||files.some(file=>local.test(file));
}
