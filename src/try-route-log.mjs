// What a public trial saw while it waited for its address to be confirmed, one line each, for the private server log.
// Gozar reports a check's outcome when the outcome changes, not why it failed, so while it shows the address as not
// confirmed this also records what this computer can see: its DNS answer and one HTTPS request on a new connection.
// No line holds the secret path: the request goes to a public well-known path.
import { lookup as systemLookup } from 'node:dns/promises';
import https from 'node:https';
import { isIP } from 'node:net';
import { safeDiagnostic } from './diagnostic.mjs';

const reason = error => safeDiagnostic(error?.cause?.code ?? error?.message ?? String(error), 120);

// Why the last proof did not pass, where Gozar says so on the route view; a Gozar that does not say leaves this empty.
export function describeProofFailure(failure) {
  if (!failure) return '';
  return `proof failed at ${failure.step}${failure.request ? ` (${failure.request} request)` : ''}: ${failure.reason} after ${failure.elapsedMs} ms`
    + (failure.limit ? `, ended by the ${failure.limit.name} limit of ${failure.limit.ms} ms` : '');
}

// Gozar's error and the route it may carry, in one line.
export function describeRouteError(error) {
  const parts = [`code=${error?.code ?? 'none'}`, `message=${error?.message ?? 'none'}`];
  if (error?.nextAction) parts.push(`next=${error.nextAction.id ?? error.nextAction.kind}`);
  if (error?.reason) parts.push(`reason=${error.reason}`);
  const route = error?.route;
  if (route) parts.push(`route state=${route.state} routeState=${route.routeState} verification=${route.verification?.status} checks=${route.verification?.checks?.join(',') || 'none'} cleanup=${route.cleanup?.state}`);
  if (route?.verification?.failure) parts.push(describeProofFailure(route.verification.failure));
  for (let cause = error?.cause, depth = 0; cause && depth < 3; cause = cause.cause, depth += 1) parts.push(`cause=${cause.code ?? cause.message}`);
  return parts.join(' ');
}

const get = (url, { signal, ...options } = {}) => new Promise((resolve, reject) => {
  const request = https.get(url, { ...options, agent: false, signal: withLimit(signal) }, response => {
    let body = '';
    response.setEncoding('utf8').on('data', chunk => { if (body.length < 32_768) body += chunk; })
      .on('end', () => resolve({ status: response.statusCode, body })).on('error', reject);
  });
  request.on('error', reject);
});

// Every request ends after 5 s, and at once when the watch ends.
const REQUEST_LIMIT_MS = 5000;
const withLimit = (signal, timeoutMs = REQUEST_LIMIT_MS) => AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]);

// The platform resolver may not support cancellation. Bound our wait and ignore
// a late result, while always removing our timer and abort listener.
function lookupWithLimit(lookup, name, signal, timeoutMs) {
  return new Promise((resolve,reject) => {
    let settled=false,timer;
    const finish=(deliver,value)=>{
      if(settled)return;
      settled=true;clearTimeout(timer);signal.removeEventListener('abort',abort);deliver(value);
    };
    const abort=()=>finish(reject,signal.reason??new Error('DNS lookup cancelled'));
    if(signal.aborted){abort();return;}
    signal.addEventListener('abort',abort,{once:true});
    timer=setTimeout(()=>finish(reject,new Error('DNS lookup timed out')),timeoutMs);timer.unref?.();
    Promise.resolve().then(()=>lookup(name,{all:true})).then(value=>finish(resolve,value),error=>finish(reject,error));
  });
}

// Gozar proves an address as an outsider would reach it: it asks the public resolver at 1.1.1.1 over HTTPS and connects
// to the answer, not to what this computer's own resolver says. This asks the same way and says where it stopped.
export async function asGozarSees(origin, getImpl = get, signal = undefined) {
  const url = new URL('/.well-known/oauth-authorization-server', origin);
  let said = 'public DNS at 1.1.1.1';
  try {
    const answer = await getImpl(`https://1.1.1.1/dns-query?name=${encodeURIComponent(url.hostname)}&type=A`, { signal, headers: { accept: 'application/dns-json' } });
    const document = JSON.parse(answer.body);
    const addresses = (document.Answer ?? []).filter(item => item.type === 1 && isIP(item.data) === 4).map(item => item.data);
    said += ` HTTP ${answer.status}, status ${document.Status}, ${addresses.length} addresses`;
    if (!addresses.length) return said;
    said += '; HTTPS to that address';
    const response = await getImpl(url, { signal, lookup: (_name, options, done) => options.all ? done(null, [{ address: addresses[0], family: 4 }]) : done(null, addresses[0], 4) });
    return `${said}: HTTP ${response.status}`;
  } catch (error) { return `${said}: failed (${reason(error)})`; }
}

export function routeCheckLog({ write, fetchImpl = fetch, lookup = systemLookup, publicCheck = lookup === systemLookup ? asGozarSees : null, intervalMs = 5000, timeoutMs = REQUEST_LIMIT_MS, now = () => performance.now() }) {
  const started = now();
  // One line, whatever the text holds. A log that cannot be written must not decide anything about the route.
  const note = text => {
    if(ended.signal.aborted)return;
    const line = safeDiagnostic(String(text).replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]+/g, ' '), 500);
    try { write(`route check +${((now() - started) / 1000).toFixed(1)}s ${new Date().toISOString()}: ${line}\n`); } catch { /* the trial goes on */ }
  };
  let timer = null, confirmed = false, last = null, probing = null;
  const ended = new AbortController();
  const timed = async run => {
    const from = now();
    try { return `${await run()} in ${Math.round(now() - from)} ms`; } catch (error) { return `failed (${reason(error)}) after ${Math.round(now() - from)} ms`; }
  };
  const probe = async origin => {
    const name = new URL(origin).hostname;
    const [dns, http, outside] = await Promise.all([
      timed(async () => `${(await lookupWithLimit(lookup,name,ended.signal,timeoutMs)).length} addresses`),
      timed(async () => {
        const response = await fetchImpl(`${origin}/.well-known/oauth-authorization-server`, { headers: { connection: 'close' }, redirect: 'manual', signal: withLimit(ended.signal,timeoutMs) });
        void response.body?.cancel().catch(() => {});
        return `HTTP ${response.status}`;
      }),
      publicCheck ? timed(() => publicCheck(origin, undefined, ended.signal)) : null,
    ]);
    if (timer !== null) note(`seen from this computer: DNS ${dns}; HTTPS ${http}${outside ? `; ${outside}` : ''}`);
  };
  return {
    note,
    route(view) {
      confirmed = view?.verification?.status === 'verified' && view.published === view.origin;
      const seen = `gozar state=${view?.state} verification=${view?.verification?.status} published=${view?.published ? 'yes' : 'no'}`
        + (view?.consentChange ? ` consent=${view.consentChange.reason ?? 'changed'}` : '');
      const failure = view?.verification?.failure;
      // The same reason again is no news, however long it took this time.
      const news = `${seen} ${describeProofFailure(failure && { ...failure, elapsedMs: 0 })}`;
      if (news !== last) note(`${seen} checkedAt=${view?.verification?.checkedAt ?? 'never'}${failure ? ` ${describeProofFailure(failure)}` : ''}`);
      last = news;
    },
    watch(origin) {
      if(ended.signal.aborted)return;
      timer ??= setInterval(() => {
        if (confirmed || probing) return;
        probing = probe(origin).finally(() => { probing = null; });
        void probing.catch(()=>{});
      }, intervalMs);
      timer.unref();
    },
    stop() { clearInterval(timer); timer = null; ended.abort(); return probing??Promise.resolve(); },
  };
}
