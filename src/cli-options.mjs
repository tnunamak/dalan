// For these command families, consume each option's value exactly once.
// Even if the value looks like a switch, it is not a control token.
const SUBMIT_FLAGS=['--stdin','--json','--review','--wait','--dry-run','--queue-anyway','--refuse-defer','--allow-scope-prune','--fix-scope','--background','--caller-waiting','--consumer-waits','--native-tasks','--allow-main','--exclude-sensitive','--pass-result','--worker-push'];
const SUBMIT_VALUES=['--publication','--base','--consumer','--action','--eligible','--policy','--file','--brief','--worker','--thread','--deliver','--timeout','--execution','--require-capability','--objective-key','--revision','--task-kind','--source','--revises','--follows','--after','--on-failure','--sensitive-scope-override','--defer-if-queued','--producer-thread','--tool','--use-tool','--w2-retain-seconds','--w2-accept-shorter-seconds'];
export const SUBMIT_OPTIONS=[...SUBMIT_FLAGS,...SUBMIT_VALUES];
const commands={
  submit:[SUBMIT_FLAGS,SUBMIT_VALUES],
  wake:[['--clarify','--presence-required','--no-presence-required'],
    ['--harness','--isolation','--zone','--quiet','--max-per-chain','--max-per-binding-24h','--max-per-owner-24h','--evidence','--session','--transcript','--cwd']],
  inbox:[['--notice','--all','--mark-read'],['--producer','--since','--before','--consumer','--installation']],
  approve:[['--decline'],['--revision']],
  wait:[['--drained'],['--consumer','--timeout','--producer-thread','--max-claimed','--max-queued']],
  tell:[[],['--worker','--work']],
  untell:[[],['--worker']],
  accept:[[],['--note','--actor-kind','--expected-result-digest']],
  reject:[[],['--note','--actor-kind','--expected-result-digest']],
  decide:[[],['--note','--actor-kind','--expected-result-digest']],
};
const positionalId=/^-[\w-]{7,127}$/;

export function parsedCommandOptions(command, argv) {
  if(!Object.hasOwn(commands,command)) return null;
  const [flags,valued]=commands[command], seen=new Map(), positionals=[], unknown=[], controls=[], tokens=[];
  for(let i=0;i<argv.length;i++) {
    const token=argv[i];
    tokens.push(token);
    const value=valued.includes(token);
    if(value||flags.includes(token)||['--json','--help','-h'].includes(token)) {
      const entries=seen.get(token)??[];
      entries.push(value?argv[++i]:true);
      seen.set(token,entries);
      controls.push(token);
    } else if(token.startsWith('-')&&(token.startsWith('--')||!positionalId.test(token))) unknown.push(token);
    else positionals.push(token);
  }
  return {has:key=>seen.has(key), value:key=>seen.has(key)?seen.get(key)[0]:null,
    values:key=>seen.get(key)??[], positionals, unknown, controls, tokens};
}
