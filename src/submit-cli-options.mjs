const SUBMIT_FLAGS=['--stdin','--json','--review','--wait','--dry-run','--queue-anyway','--refuse-defer','--allow-scope-prune','--fix-scope','--background','--caller-waiting','--consumer-waits','--native-tasks','--allow-main','--exclude-sensitive','--pass-result','--worker-push'];
const SUBMIT_VALUES=['--publication','--base','--consumer','--action','--eligible','--policy','--file','--brief','--worker','--thread','--deliver','--timeout','--execution','--require-capability','--objective-key','--revision','--task-kind','--source','--revises','--follows','--after','--on-failure','--sensitive-scope-override','--defer-if-queued','--producer-thread','--tool','--use-tool','--w2-retain-seconds','--w2-accept-shorter-seconds'];
export const SUBMIT_OPTIONS=[...SUBMIT_FLAGS,...SUBMIT_VALUES];
// Keep the submit lexer authoritative for both the help preflight and dispatch.
const submitValueOptions=new Set(SUBMIT_VALUES);
const submitSwitches=new Set([...SUBMIT_OPTIONS,'--help','-h']);
function submitOptionToken(word) {
  const separator=word?.indexOf('=')??-1;
  const name=separator>0?word.slice(0,separator):word;
  return separator>0&&submitValueOptions.has(name)?[name,word.slice(separator+1)]:[word,undefined];
}
export function submitCliOptions(args) {
  const parsed=new Map(),unknown=[];
  for(let i=0;i<args.length;i++) {
    const [token,explicit]=submitOptionToken(args[i]);
    if(!submitSwitches.has(token)) {
      if(token.startsWith('-'))unknown.push(token);
      continue;
    }
    const found=parsed.get(token)??[];
    if(!submitValueOptions.has(token))found.push(true);
    else if(explicit!==undefined)found.push(explicit);
    // A recognized switch starts its own option, including a valued switch
    // written with '='. Use --option=VALUE to carry that spelling as data.
    else if(args[i+1]===undefined||submitSwitches.has(submitOptionToken(args[i+1])[0]))found.push(undefined);
    else found.push(args[++i]);
    parsed.set(token,found);
  }
  return {has:flag=>parsed.has(flag),value:flag=>parsed.has(flag)?parsed.get(flag)[0]:null,
    values:flag=>parsed.get(flag)??[],unknown};
}

export function submitCliSyntaxIssue(options) {
  for(const option of SUBMIT_VALUES) {
    if(options.values(option).includes(undefined))
      return {option,message:`requires a value; use ${option}=VALUE for a literal switch`};
  }
  for(const raw of options.values('--timeout')) {
    if(typeof raw!=='string'||!/^\d+$/.test(raw)||Number(raw)<1||Number(raw)>3600)
      return {option:'--timeout',message:'must be an integer from 1 to 3600 seconds'};
  }
  return null;
}
