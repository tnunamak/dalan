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
// complete, so this is a list of what is known: a program below with its own words and options, a usual script name, and a path that the
// repository has at the base commit (`atBase`), where everyone who sees the draft can read it anyway. One other word, and the whole command
// is only counted. An option that takes a value is not in the list, unless the value is a path or a program.
const known=text=>new Set(text.split(' '));
const PROGRAMS=new Map(Object.entries({
  npm:'ci install test audit --if-present --silent --ignore-scripts', pnpm:'install test --silent --frozen-lockfile --ignore-scripts',
  yarn:'install test --silent --frozen-lockfile --immutable', bun:'install test --silent --frozen-lockfile',
  node:'--test --check -c', deno:'test lint fmt check --check', python3:'-q -v', python:'-q -v', uv:'sync --frozen --locked',
  pytest:'-q -qq -v -vv -x -s --lf', unittest:'discover -q -v', ruff:'check format --fix --check --diff', mypy:'--strict',
  tsc:'--noEmit --build -b -p --project', eslint:'--fix', prettier:'--check --write -c -w', vitest:'run --run --coverage', jest:'--ci --coverage --runInBand',
  cargo:'test build check clippy fmt --release --workspace --all --all-targets --all-features --locked --check', go:'test build vet fmt mod tidy ./... -race -cover -v',
  make:'all test build lint check clean', bash:'-n -e -x', sh:'-n -e -x', git:'diff status log show --check --stat --cached --staged',
}).map(([name,words])=>[name,known(words)]));
const SCRIPT_RUNNER=/^(?:npm|pnpm|yarn|bun)$/, SCRIPTS=known('test test:unit test:e2e test:ci build lint lint:fix check typecheck type-check format format:check fmt ci');
// The program that a word starts: `npx tsc`, `uv run pytest`, `python3 -m pytest`. Its own words follow.
const startsProgram=(words)=>words[0]==='npx'?1:words[0]==='uv'&&words[1]==='run'||/^python3?$/.test(words[0])&&words[1]==='-m'?2:0;
const PATH_WORD=/^[\w.][\w./-]{0,99}$/;
// The name that git is asked for is judged, not the word it was cut from: git refuses `/a`, which `.//a` would leave.
const pathAtBase=(word,atBase)=>{
  const name=word.replace(/^(?:\.\/)+/,'').replace(/\/$/,'');
  return PATH_WORD.test(name)&&!name.split('/').some(part=>['','.','..'].includes(part))&&atBase(name);
};
const knownStep=(words,atBase)=>{
  const inner=startsProgram(words);
  if(inner) return words.length>inner&&knownStep(words.slice(inner),atBase);
  const [program,...rest]=words, own=PROGRAMS.get(program), end=rest.indexOf('--');
  return own!==undefined&&rest.every((word,n)=>{
    if(end>=0&&n>=end) return n===end||pathAtBase(word,atBase);
    if(SCRIPT_RUNNER.test(program)&&(word==='run'&&n===0||rest[0]==='run'&&n===1)) return n===0?rest.length>1:SCRIPTS.has(word);
    return word==='.'||own.has(word)||pathAtBase(word,atBase);
  });
};
const knownCommand=(command,atBase)=>command.length<=200&&command.trim().split(' && ').every(step=>knownStep(step.split(' '),atBase));
const MAX_RUN_LINES=20;
export function workerRunLines(runs,{id='',clean=text=>text,local=localIdentityPattern(),atBase=()=>false}={}) {
  const all=(Array.isArray(runs)?runs:[]).filter(run=>Number.isInteger(run?.exit_code));
  const shown=all.filter(({command})=>typeof command==='string'&&!PRIVATE_TEXT.test(command)&&
    !(id&&command.includes(id))&&!local.test(command)&&clean(command)===command&&knownCommand(command,atBase)).slice(0,MAX_RUN_LINES);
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
