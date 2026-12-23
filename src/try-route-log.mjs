// What a public trial saw while it waited for its address to be confirmed, one line each, for the private server log.
// Gozar reports a check's outcome when the outcome changes, not why it failed, so while it shows the address as not
// confirmed this also records what this computer can see: its DNS answer and one HTTPS request on a new connection.
// No line holds the secret path: the request goes to a public well-known path.
import { lookup as systemLookup } from 'node:dns/promises';
import { safeDiagnostic } from './diagnostic.mjs';

const reason = error => safeDiagnostic(error?.cause?.code ?? error?.message ?? String(error), 120);

export function routeCheckLog({ write, fetchImpl = fetch, lookup = systemLookup, intervalMs = 5000, now = () => performance.now() }) {
  const started = now();
  // One line, whatever the text holds. A log that cannot be written must not decide anything about the route.
  const note = text => {
    const line = safeDiagnostic(String(text).replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]+/g, ' '), 500);
    try { write(`route check +${((now() - started) / 1000).toFixed(1)}s ${new Date().toISOString()}: ${line}\n`); } catch { /* the trial goes on */ }
  };
  let timer = null, confirmed = false, last = null, probing = false;
  const timed = async run => {
    const from = now();
    try { return `${await run()} in ${Math.round(now() - from)} ms`; } catch (error) { return `failed (${reason(error)}) after ${Math.round(now() - from)} ms`; }
  };
  const probe = async origin => {
    const name = new URL(origin).hostname;
    const [dns, https] = await Promise.all([
      timed(async () => `${(await lookup(name, { all: true })).length} addresses`),
      timed(async () => {
        const response = await fetchImpl(`${origin}/.well-known/oauth-authorization-server`, { headers: { connection: 'close' }, redirect: 'manual', signal: AbortSignal.timeout(5000) });
        void response.body?.cancel().catch(() => {});
        return `HTTP ${response.status}`;
      }),
    ]);
    if (timer !== null) note(`seen from this computer: DNS ${dns}; HTTPS ${https}`);
  };
  return {
    note,
    route(view) {
      confirmed = view?.verification?.status === 'verified' && view.published === view.origin;
      const seen = `gozar state=${view?.state} verification=${view?.verification?.status} published=${view?.published ? 'yes' : 'no'}`
        + (view?.consentChange ? ` consent=${view.consentChange.reason ?? 'changed'}` : '');
      if (seen !== last) note(`${seen} checkedAt=${view?.verification?.checkedAt ?? 'never'}`);
      last = seen;
    },
    watch(origin) {
      timer ??= setInterval(() => {
        if (confirmed || probing) return;
        probing = true;
        void probe(origin).finally(() => { probing = false; });
      }, intervalMs);
      timer.unref();
    },
    stop() { clearInterval(timer); timer = null; },
  };
}
