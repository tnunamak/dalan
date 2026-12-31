// For these command families, consume each option's value exactly once.
// A recognized switch begins an option. Use --option=VALUE to pass a switch as literal data.
const SUBMIT_FLAGS=['--change','--attempt-opt-out','--stdin','--json','--review','--wait','--dry-run','--queue-anyway','--refuse-defer','--allow-scope-prune','--fix-scope','--background','--caller-waiting','--consumer-waits','--native-tasks','--allow-main','--exclude-sensitive','--pass-result'];
const SUBMIT_VALUES=['--repo','--minutes','--attempt-pin','--also-worker','--publication','--base','--consumer','--action','--eligible','--policy','--file','--brief','--worker','--thread','--deliver','--timeout','--execution','--require-capability','--objective-key','--revision','--task-kind','--source','--revises','--follows','--after','--on-failure','--sensitive-scope-override','--defer-if-queued','--producer-thread','--tool','--use-tool','--w2-retain-seconds','--w2-accept-shorter-seconds'];
export const SUBMIT_OPTIONS=[...SUBMIT_FLAGS,...SUBMIT_VALUES];
const commands={
  submit:[SUBMIT_FLAGS,SUBMIT_VALUES],
  wake:[['--user-said-yes','--clarify','--questions','--helpers','--presence-required','--no-presence-required'],
    ['--per-thread','--total','--harness','--isolation','--zone','--quiet','--max-per-chain','--max-per-binding-24h','--max-per-owner-24h','--max-attention-per-binding-24h','--max-attention-per-owner-24h','--evidence','--session','--transcript','--cwd']],
  listen:[[],['--timeout']],
  inbox:[['--notice','--turn','--messages','--all','--mark-read'],['--producer','--since','--before','--consumer','--installation','--repository']],
  messages:[[],[]],
  approve:[['--decline'],['--revision']],
  wait:[['--drained','--for-checks'],['--consumer','--timeout','--timeout-ms','--producer-thread','--max-claimed','--max-queued']],
  tell:[['--stdin'],['--worker','--work','--reply']],
  untell:[[],['--worker']],
  accept:[[],['--note','--actor-kind','--expected-result-digest']],
  reject:[[],['--note','--actor-kind','--expected-result-digest']],
  decide:[[],['--note','--actor-kind','--expected-result-digest']],
};
const positionalId=/^-[\w-]{7,127}$/;
// The options of a first job, as the short help shows them (dalan submit -h), and --timeout, each with the form of its
// value. Only these are offered for a mistyped option, and only when no other option of the same command is as close.
const EVERYDAY={
  submit:{'--brief':'TEXT','--file':'PATH','--repo':'OWNER/REPO','--worker':'NAME','--wait':'','--json':'','--timeout':'SECONDS'},
  wait:{'--timeout':'SECONDS','--json':''},
};

// Edits from A to B; swapping two neighbouring letters is one edit.
function editDistance(a,b) {
  const d=Array.from({length:a.length+1},(_,i)=>[i,...Array(b.length).fill(0)]);
  for(let j=1;j<=b.length;j++) d[0][j]=j;
  for(let i=1;i<=a.length;i++) for(let j=1;j<=b.length;j++) {
    d[i][j]=Math.min(d[i-1][j]+1,d[i][j-1]+1,d[i-1][j-1]+(a[i-1]===b[j-1]?0:1));
    if(i>1&&j>1&&a[i-1]===b[j-2]&&a[i-2]===b[j-1]) d[i][j]=Math.min(d[i][j],d[i-2][j-2]+1);
  }
  return d[a.length][b.length];
}

// The everyday option that the rejected TOKEN of COMMAND plainly means, written with the form of its value, or null when
// no option is close, two are as close, the closest is not an everyday one, or the name is right and only "=" is wrong.
// A value after "=" is never repeated.
export function suggestedOption(command, token) {
  const everyday=EVERYDAY[command];
  if(!everyday||typeof token!=='string'||!token.startsWith('--')) return null;
  const eq=token.indexOf('='), name=eq>0?token.slice(0,eq):token, [flags,valued]=commands[command];
  const [best,next]=[...new Set([...flags,...valued,'--json','--help'])]
    .map(option=>({option,d:editDistance(name,option)})).sort((x,y)=>x.d-y.d);
  if(best.d===0||best.d>Math.max(1,Math.min(2,Math.floor((name.length-2)/3)))||next?.d===best.d||!Object.hasOwn(everyday,best.option)) return null;
  const form=everyday[best.option];
  return form?`${best.option}${eq>0?'=':' '}${form}`:best.option;
}

// The error for an option COMMAND does not know: the existing pointer to its help, with the right spelling when one fits.
export function unknownOptionMessage(command, token) {
  const hint=suggestedOption(command,token);
  return hint?`${command}: unknown option ${JSON.stringify(token.split('=')[0])}. Did you mean ${hint}? See the options with: dalan ${command} --help`
    :`${command}: unknown option ${JSON.stringify(token)}. See the options with: dalan ${command} --help`;
}

// A whole number of seconds within 1..MAX for the retry: the rejected VALUE rounded, or ten minutes.
function timeoutExample(value,max) {
  const number=/^[+-]?(\d+\.?\d*|\.\d+)$/.test(String(value).trim())?Number(value):NaN;
  return Number.isFinite(number)?Math.min(max,Math.max(1,Math.round(number))):Math.min(600,max);
}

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
      if(command==='submit'||command==='wait'||command==='listen') {
        const max=command==='listen'||command==='wait'&&seen.has('--drained')?86400:3600;
        const bad=seen.get('--timeout')?.find(value=>!/^\d+$/.test(value)||Number(value)<1||Number(value)>max);
        if(bad!==undefined)
          throw Object.assign(new Error(`${command}: --timeout must be a whole number from 1 to ${max} seconds, for example --timeout ${timeoutExample(bad,max)}`),
            {local_code:'invalid_timeout',option:'--timeout'});
      }
    }};
}
