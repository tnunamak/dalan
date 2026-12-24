// The copy of a job's pinned commits into the next worker's own copy of the repository, made by a separate process: git on a
// large or slow repository must not stop the bridge. One copy at a time.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { assignmentInput } from './assignment-input.mjs';
import { copyPinnedSource } from './projects.mjs';

const file=fileURLToPath(import.meta.url);
// The fetch inside has its own shorter limit; this one only ends a copy that hangs outside it.
const LIMIT_MS=150_000;
// A copy just made counts as there while the background readiness check catches up.
const FRESH_MS=60_000;

function inItsOwnProcess(input) {
  return new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,[file,'--copy-pins'],{stdio:['pipe','ignore','pipe']});
    let errors='';
    child.stderr.on('data',data=>{errors=(errors+data).slice(-2000);});
    const timer=setTimeout(()=>child.kill('SIGKILL'),LIMIT_MS);
    child.stdin.on('error',()=>{});
    child.once('error',error=>{clearTimeout(timer);reject(error);});
    child.once('close',code=>{
      clearTimeout(timer);
      if(code===0) resolve(); else reject(new Error(errors.trim()||'repository copy failed'));
    });
    child.stdin.end(JSON.stringify(input));
  });
}

// ready: the background check that never runs git here. The function returned answers true when the copy is there, and
// otherwise a promise that settles when the copy ends.
export function createPinCopier({ready,copy=inItsOwnProcess,now=Date.now}) {
  const running=new Map(), made=new Map();
  let tail=Promise.resolve();
  return (assignment,from,to)=>{
    if(ready(assignment,to)) return true;
    const {github_repo,base_sha,head_sha}=assignmentInput(assignment);
    const key=JSON.stringify([to,github_repo,base_sha,head_sha??null]);
    if(now()-(made.get(key)??-Infinity)<FRESH_MS) return true;
    let run=running.get(key);
    if(!run) {
      run=tail.then(()=>copy({assignment:{execution_scope:assignment.execution_scope,inputs:assignment.inputs},from,to}))
        .then(()=>{made.set(key,now());}).finally(()=>running.delete(key));
      tail=run.catch(()=>{});
      running.set(key,run);
    }
    return run;
  };
}

if(process.argv[1]===file&&process.argv[2]==='--copy-pins') {
  let input='';
  process.stdin.setEncoding('utf8').on('data',data=>{input+=data;}).on('end',()=>{
    try {
      const {assignment,from,to}=JSON.parse(input);
      copyPinnedSource(assignment,from,to);
    } catch(error) {
      process.stderr.write(String(error?.message??error).slice(0,2000));
      process.exitCode=1;
    }
  });
}
