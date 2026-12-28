// For these command families, consume each option's value exactly once.
// A recognized switch begins an option. Use --option=VALUE to pass a switch as literal data.
const SUBMIT_FLAGS=['--change','--attempt-opt-out','--stdin','--json','--review','--wait','--dry-run','--queue-anyway','--refuse-defer','--allow-scope-prune','--fix-scope','--background','--caller-waiting','--consumer-waits','--native-tasks','--allow-main','--exclude-sensitive','--pass-result'];
const SUBMIT_VALUES=['--repo','--minutes','--attempt-pin','--also-worker','--publication','--base','--consumer','--action','--eligible','--policy','--file','--brief','--worker','--thread','--deliver','--timeout','--execution','--require-capability','--objective-key','--revision','--task-kind','--source','--revises','--follows','--after','--on-failure','--sensitive-scope-override','--defer-if-queued','--producer-thread','--tool','--use-tool','--w2-retain-seconds','--w2-accept-shorter-seconds'];
export const SUBMIT_OPTIONS=[...SUBMIT_FLAGS,...SUBMIT_VALUES];
const commands={
  submit:[SUBMIT_FLAGS,SUBMIT_VALUES],
  wake:[['--clarify','--questions','--helpers','--presence-required','--no-presence-required'],
    ['--per-thread','--total','--harness','--isolation','--zone','--quiet','--max-per-chain','--max-per-binding-24h','--max-per-owner-24h','--max-attention-per-binding-24h','--max-attention-per-owner-24h','--evidence','--session','--transcript','--cwd']],
  inbox:[['--notice','--turn','--all','--mark-read'],['--producer','--since','--before','--consumer','--installation','--repository']],
  approve:[['--decline'],['--revision']],
  wait:[['--drained','--for-checks'],['--consumer','--timeout','--timeout-ms','--producer-thread','--max-claimed','--max-queued']],
  tell:[['--stdin'],['--worker','--work','--reply']],
  untell:[[],['--worker']],
  accept:[[],['--note','--actor-kind','--expected-result-digest']],
  reject:[[],['--note','--actor-kind','--expected-result-digest']],
  decide:[[],['--note','--actor-kind','--expected-result-digest']],
};
const positionalId=/^-[\w-]{7,127}$/;

export function parsedCommandOptions(command, argv) {
  if(!Object.hasOwn(commands,command)) return null;
  const [flags,valued]=commands[command], seen=new Map(), positionals=[], unknown=[], controls=[], tokens=[];
  let missingValue=null;
  const switches=new Set([...flags,...valued,'--json','--help','-h']);
  const split=word=>{
    const eq=word?.indexOf('=')??-1;
    return eq>0&&valued.includes(word.slice(0,eq))?[word.slice(0,eq),word.slice(eq+1)]:[word,undefined];
  };
  for(let i=0;i<argv.length;i++) {
    const [token,explicit]=split(argv[i]);
    tokens.push(argv[i]);
    const value=valued.includes(token);
    if(switches.has(token)) {
      const entries=seen.get(token)??[];
      if(value&&explicit===undefined&&(argv[i+1]===undefined||switches.has(split(argv[i+1])[0]))) {
        missingValue??=token;
        continue;
      }
      entries.push(value?(explicit??argv[++i]):true);
      seen.set(token,entries);
      controls.push(token);
    } else if(token.startsWith('-')&&(token.startsWith('--')||!positionalId.test(token))) unknown.push(token);
    else positionals.push(token);
  }
  return {has:key=>seen.has(key), value:key=>seen.has(key)?seen.get(key)[0]:null,
    values:key=>seen.get(key)??[], positionals, unknown, controls, tokens,
    assertRequiredValues() {
      if(missingValue!==null)
        throw Object.assign(new Error(`${command}: ${missingValue} requires a value. Use ${missingValue}=VALUE for a literal switch. See: dalan ${command} --help`),
          {local_code:'missing_option_value',option:missingValue});
      if(command==='submit'||command==='wait') {
        const max=command==='wait'&&seen.has('--drained')?86400:3600;
        if(seen.get('--timeout')?.some(value=>!/^\d+$/.test(value)||Number(value)<1||Number(value)>max))
          throw Object.assign(new Error(`${command}: --timeout must be a whole number from 1 to ${max} seconds`),
            {local_code:'invalid_timeout',option:'--timeout'});
      }
    }};
}
