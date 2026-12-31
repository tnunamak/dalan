// `dalan messages` and `dalan wake on|off`: who hears of a message from a remote agent, and whether Dalan may start a resting agent.
// `request(path,method,body)` reaches the owner routes of the bridge, which holds both choices.
import {createInterface} from 'node:readline/promises';

const ago=(iso,now=Date.now())=>{ const min=Math.max(0,Math.round((now-Date.parse(iso))/60_000)); return min<60?`${min} min`:min<48*60?`${Math.round(min/60)} h`:`${Math.round(min/1440)} d`; };
export const START_QUESTION=`May Dalan start your agent when it rests and something waits for it: a finished job, a question, a message?
Each start uses your own plan: at most 20 a day for one agent, 100 in all. [y/N] `;
const MESSAGES_USAGE='usage: dalan messages [--json] | dalan messages to here|last|nobody [--json] | dalan messages close ID [--json]';
const zone=()=>Intl.DateTimeFormat().resolvedOptions().timeZone;

/** The person's yes. At a terminal the command itself is that; an agent has no terminal and says that its user said it. */
export async function switchStarts(on,{request,saidYes=false,terminal=process.stdin.isTTY&&process.stdout.isTTY}) {
  if(on&&!terminal&&!saidYes) throw Object.assign(new Error('Only the user can allow this. Ask them: "May Dalan start your agent when it rests and something waits for it? Each start uses your own plan, at most 20 a day for one agent and 100 in all."'),
    {local_code:'user_must_say_yes',fix:['after their yes, run: dalan wake on --user-said-yes']});
  return request('/owner-agents/wake','POST',{on,...(on?{time_zone:zone()}:{})});
}
/** Asked once, after the first remote agent is connected. Without a terminal it only says what to ask. A failure changes nothing. */
export async function askOnce({request,terminal=process.stdin.isTTY&&process.stdout.isTTY,say=line=>console.error(line),ask=async text=>{ const rl=createInterface({input:process.stdin,output:process.stdout}); try { return await rl.question(text); } finally { rl.close(); } }}) {
  try {
    const now=await request('/owner-agents','GET'); if(now.asked!==false) return;
    if(!terminal) { say('Ask your user once: may Dalan start their agent when it rests and something waits for it (a finished job, a question, a message)? Each start uses their own plan. If yes: dalan wake on --user-said-yes'); return; }
    const yes=/^y(es)?$/i.test(String(await ask(START_QUESTION)).trim());
    await switchStarts(yes,{request,terminal:true});
    say(yes?'Dalan may start your agent. Change it with: dalan wake off':'Dalan starts nothing. Your agent hears of what waits at its next turn. Change it with: dalan wake on');
  } catch { /* an older bridge, or none: the choice stays as it is */ }
}
export function startsText(state) {
  return state.wake?'Dalan may start your agent when it rests and something waits for it. It uses your own plan: at most 20 starts a day for one agent, 100 in all. Turn it off: dalan wake off'
    :'Dalan starts none of your agents. They hear of what waits at their next turn, or with the next answer of Dalan. Turn it on: dalan wake on';
}
export function messagesText(state) {
  const {choice,places}=state, here=choice.to==='place'?places.find(place=>place.key===choice.place):places.find(place=>place.typed_at)??(places.length===1?places[0]:null);
  const first=choice.to==='nobody'?'Messages from your remote agents go to nobody. You read them here.'
    :choice.to==='place'?`Messages from your remote agents go to ${choice.label}${choice.label.startsWith('T3 Code')||here?.open?'.':'. No session is open there now.'}`
      :here?`Messages from your remote agents go to the agent that you used last: ${here.label}${here.open?'.':'. No session is open there now.'}`
        :places.length?'Dalan knows several of your agents, but not which one you used last. A message is said in each of them until one answers it.'
          :'Dalan knows no agent of yours yet. The first one that works with Dalan hears of a message.';
  const lines=[first,'A note about a job goes to the agent that sent the job.',''];
  if(state.waiting.length) lines.push(...state.waiting.map(row=>`${row.message_id}  from ${row.worker}  waits ${ago(row.since)}${row.request_id?`  about ${row.request_id}`:''}`),'Read: dalan get ID. Answer: dalan tell --reply ID "TEXT".');
  else lines.push('Nothing waits.');
  if(state.unanswered?.length) lines.push('',"Handed over, no answer yet (Dalan cannot see whether it was read; close with dalan messages close ID):",...state.unanswered.map(row=>`${row.message_id}  from ${row.worker}  ${ago(row.since)} ago`));
  return [...lines,'',startsText(state),'Choose: dalan messages to here|last|nobody'].join('\n');
}
/** `place` says where this command runs, or null outside an agent. */
export async function messagesCommand(parsed,{request,place}) {
  const words=parsed.positionals, [verb,value]=words;
  if(parsed.unknown.length||parsed.controls.some(flag=>flag!=='--json')||words.length>2||(verb!==undefined&&!['to','close','handed'].includes(verb))||(verb!==undefined&&!value)) throw new Error(MESSAGES_USAGE);
  if(verb==='handed') { await request(`/agent-messages/${encodeURIComponent(value)}/handed`,'POST',{}); return request('/owner-agents','GET'); } // from `dalan mcp`, after its reply
  if(verb==='close') { await request(`/agent-messages/${encodeURIComponent(value)}/close`,'POST',{}); return request('/owner-agents','GET'); }
  if(verb==='to') {
    if(!['here','last','nobody'].includes(value)) throw new Error(MESSAGES_USAGE);
    const here=value==='here'?await place():null;
    if(value==='here'&&!here) throw Object.assign(new Error('This command does not run inside an agent that Dalan knows (Claude Code, Codex, OpenCode or a T3 Code thread)'),{fix:['ask that agent to run: dalan messages to here']});
    await request('/owner-agents/choice','POST',here?{to:'place',...here}:{to:value});
  }
  return request('/owner-agents','GET');
}
