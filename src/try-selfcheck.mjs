// Proves a live `dalan try` public address works as a real OAuth client sees it, step by step, without claude.ai:
// discovery, dynamic registration with an ordinary HTTPS callback, PKCE authorize, the owner's approval in the trial
// terminal, the token exchange, then an authenticated MCP initialize, tools/list and one read-only tool call.
// One line per step. No token, authorization code, pairing code, secret path or URL is ever written to the output.
import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { validateRedirectUri } from './redirect-policy.mjs';
import { authorizationServerMetadataUrl, onOrigin, TRIAL_ORIGIN_RULE } from './try-exposure.mjs';
import { mcpResponseText } from './mcp-sse.mjs';

const MCP_PROTOCOL = '2025-11-25';
const MAX_RESPONSE_BYTES = 256 * 1024;
const CALLBACK_FIELDS = ['code', 'state', 'iss', 'error', 'error_description', 'error_uri'];
class SelfCheckFailure extends Error {}

// The check registers a throwaway generic client. Its redirect is an ordinary HTTPS URL: the bridge accepts any plain one.
export const SELFCHECK_REDIRECT = 'https://selfcheck.example/oauth/callback';

export async function runSelfCheck({ url, redirect = SELFCHECK_REDIRECT, fetchImpl = fetch, say = () => {}, approveWaitMs = 300_000, requestMs = 30_000, signal, approve, discoveryOnly = false } = {}) {
  // `approve({ code })` lets the caller approve the pairing the page just showed (the owner's side); without it a human approves.
  // `discoveryOnly` stops after the steps that need no approval: no registration, no RESULT line.
  const progress = line => { try { say(line); } catch { /* progress is optional */ } };
  const inputFailure = detail => {
    progress(`FAIL input: ${detail}`);
    progress('RESULT FAIL');
    return { ok: false, results: [{ name: 'input', status: 'FAIL', detail }] };
  };
  let mcp;
  try { mcp = new URL(url); } catch { mcp = null; }
  if (!mcp || !['https:', 'http:'].includes(mcp.protocol)) return inputFailure('the trial URL is not a valid web address');
  let expectedCallback;
  if (!discoveryOnly) {
    if (!validateRedirectUri(redirect).ok) return inputFailure('the callback is not a valid redirect URI');
    expectedCallback = new URL(redirect);
    if (CALLBACK_FIELDS.some(key => expectedCallback.searchParams.has(key))) return inputFailure('the callback query uses a reserved OAuth parameter');
  }
  const callback = redirect;
  const results = [];
  let failed = false;
  const step = async (name, fn) => {
    if (failed) { results.push({ name, status: 'SKIP' }); progress(`SKIP ${name}`); return; }
    let note;
    try { note = await fn(); }
    catch (error) {
      const detail = error instanceof SelfCheckFailure ? error.message
        : ['AbortError', 'TimeoutError'].includes(error?.name) ? 'cancelled or timed out' : 'the request or response could not be processed';
      failed = true; results.push({ name, status: 'FAIL', detail });
      progress(`FAIL ${name}: ${detail}`);
      return;
    }
    results.push({ name, status: 'PASS' }); progress(`PASS ${name}${note ? ` (${note})` : ''}`);
  };
  const requestSignals = new WeakMap();
  const get = async (u, init = {}) => {
    const requestSignal = AbortSignal.any([AbortSignal.timeout(requestMs), signal, init.signal].filter(Boolean));
    const res = await fetchImpl(u, { redirect: 'manual', ...init, signal: requestSignal, headers: { connection: 'close', ...(init.headers ?? {}) } });
    requestSignals.set(res, requestSignal);
    return res;
  };
  const readText = async res => {
    const requestSignal = requestSignals.get(res);
    if (!res.body) { requestSignal.throwIfAborted(); return ''; }
    const reader = res.body.getReader(), decoder = new TextDecoder();
    const cancel = () => { void reader.cancel().catch(() => {}); };
    requestSignal.addEventListener('abort', cancel, { once: true });
    let bytes = 0, text = '';
    try {
      for (;;) {
        requestSignal.throwIfAborted();
        const { value, done } = await reader.read();
        requestSignal.throwIfAborted();
        if (done) return text + decoder.decode();
        bytes += value.byteLength;
        if (bytes > MAX_RESPONSE_BYTES) throw new SelfCheckFailure('the response body is too large');
        text += decoder.decode(value, { stream: true });
      }
    } catch (error) {
      cancel();
      throw error;
    } finally {
      requestSignal.removeEventListener('abort', cancel);
      reader.releaseLock();
    }
  };
  const json = async (res, label) => {
    const text = await readText(res);
    try { return JSON.parse(text); } catch { throw new SelfCheckFailure(`${label} is not JSON`); }
  };
  const ctx = {};

  await step('challenge: an unauthenticated MCP request is answered with an OAuth challenge', async () => {
    const res = await get(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' });
    if (res.status !== 401) throw new SelfCheckFailure(`HTTP ${res.status}, not 401`);
    const header = res.headers.get('www-authenticate') ?? '';
    if (!/^Bearer/i.test(header)) throw new SelfCheckFailure('no Bearer challenge');
    ctx.metadataUrl = /resource_metadata="([^"]+)"/.exec(header)?.[1];
    if (!ctx.metadataUrl) throw new SelfCheckFailure('the challenge names no resource_metadata');
  });
  await step('discovery: protected-resource metadata names this resource and an authorization server', async () => {
    const res = await get(ctx.metadataUrl);
    if (res.status !== 200) throw new SelfCheckFailure(`HTTP ${res.status}`);
    const doc = await json(res, 'resource metadata');
    if (doc.resource !== url) throw new SelfCheckFailure('the resource is not the MCP URL');
    if (!Array.isArray(doc.authorization_servers) || doc.authorization_servers.length === 0) throw new SelfCheckFailure('no authorization server');
    ctx.issuer = String(doc.authorization_servers[0]);
    if (!onOrigin(mcp.origin, ctx.issuer)) throw new SelfCheckFailure(`the issuer is on another origin (${TRIAL_ORIGIN_RULE})`);
  });
  await step('metadata: the issuer matches exactly and every endpoint is on the public origin', async () => {
    const res = await get(authorizationServerMetadataUrl(ctx.issuer));
    if (res.status !== 200) throw new SelfCheckFailure(`HTTP ${res.status}`);
    const meta = await json(res, 'authorization-server metadata');
    if (meta.issuer !== ctx.issuer) throw new SelfCheckFailure('the issuer in the metadata differs from the issuer in discovery');
    for (const key of ['authorization_endpoint', 'token_endpoint', 'registration_endpoint']) if (typeof meta[key] !== 'string' || !onOrigin(mcp.origin, meta[key])) throw new SelfCheckFailure(`${key} is missing or off this origin (${TRIAL_ORIGIN_RULE})`);
    if (!meta.code_challenge_methods_supported?.includes('S256')) throw new SelfCheckFailure('S256 is not supported');
    ctx.meta = meta;
  });
  if (discoveryOnly) return { ok: !failed, results };
  await step(`registration: an ordinary HTTPS callback is accepted as a public client`, async () => {
    const res = await get(ctx.meta.registration_endpoint, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: [callback], client_name: 'dalan self-check', token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }) });
    if (res.status !== 201) throw new SelfCheckFailure(`HTTP ${res.status}`);
    const doc = await json(res, 'registration');
    if (doc.token_endpoint_auth_method !== 'none') throw new SelfCheckFailure('the registration did not confirm a public client');
    if (Object.hasOwn(doc, 'client_secret')) throw new SelfCheckFailure('a client secret was issued to a public client');
    ctx.clientId = doc.client_id;
    if (!approve) return 'Unapproved clients without an active pairing are eligible for cleanup after one day. For an approved check, revoke its connection when finished.';
  });
  const cookies = new Map();
  const send = async (u, init) => {
    const cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await get(u, { ...init, headers: { ...(cookie ? { cookie } : {}) } });
    for (const line of res.headers.getSetCookie?.() ?? []) { const [pair] = line.split(';'), i = pair.indexOf('='); if (pair.slice(i + 1) === '') cookies.delete(pair.slice(0, i)); else cookies.set(pair.slice(0, i), pair.slice(i + 1)); }
    return res;
  };
  const here = location => new URL(location, mcp.origin).href;
  const verifier = randomBytes(32).toString('base64url'), state = randomBytes(6).toString('hex');
  await step('authorize: a PKCE request reaches the pairing page', async () => {
    const authorize = new URL(ctx.meta.authorization_endpoint);
    for (const [k, v] of Object.entries({ client_id: ctx.clientId, response_type: 'code', redirect_uri: callback, scope: 'dalan.read dalan.work', state, resource: url, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' })) authorize.searchParams.set(k, v);
    const first = await send(authorize.href);
    ctx.interaction = first.headers.get('location');
    if (first.status !== 303 || !ctx.interaction) throw new SelfCheckFailure(`HTTP ${first.status}`);
    const page = await readText(await send(here(ctx.interaction)));
    ctx.pairingCode = /class="code">([A-Z0-9-]+)</.exec(page)?.[1];
    if (!ctx.pairingCode) throw new SelfCheckFailure('the pairing page shows no code');
  });
  if (!failed && !approve) progress(`WAIT approve the connection in the trial terminal (y); waiting up to ${Math.round(approveWaitMs / 1000)} s`);
  await step(approve ? 'approval: the owner approved the pairing' : 'approval: the owner approved in the trial terminal', async () => {
    if (approve) await approve({ code: ctx.pairingCode });
    const deadline = performance.now() + approveWaitMs;
    const polling = AbortSignal.timeout(Math.ceil(approveWaitMs));
    const waitSignal = signal ? AbortSignal.any([polling, signal]) : polling;
    const checkDeadline = () => {
      if (polling.aborted || performance.now() >= deadline) throw new SelfCheckFailure('not approved in time');
      signal?.throwIfAborted();
    };
    try {
      for (;;) {
        checkDeadline();
        const done = await send(here(ctx.interaction), { signal: waitSignal });
        checkDeadline();
        if (done.status === 303) { ctx.resume = done.headers.get('location'); return; }
        await sleep(Math.min(500, Math.max(0, deadline - performance.now())), undefined, { signal: waitSignal });
      }
    } catch (error) {
      checkDeadline();
      throw error;
    }
  });
  await step('callback: the redirect carries this request\'s state and a code, and the issuer if it names one', async () => {
    const resume = await send(here(ctx.resume));
    const back = new URL(resume.headers.get('location') ?? '', mcp.origin);
    if (back.searchParams.get('state') !== state) throw new SelfCheckFailure('the state does not match');
    ctx.code = back.searchParams.get('code');
    if (!ctx.code) throw new SelfCheckFailure('no authorization code');
    const iss = back.searchParams.get('iss');
    if (iss !== null && iss !== ctx.issuer) throw new SelfCheckFailure('the iss parameter differs from the issuer');
    if (resume.status !== 302 && resume.status !== 303) throw new SelfCheckFailure(`the redirect status is HTTP ${resume.status}`);
    const fixedQuery = [...back.searchParams].filter(([key]) => !CALLBACK_FIELDS.includes(key));
    if (back.origin !== expectedCallback.origin || back.pathname !== expectedCallback.pathname
      || back.username || back.password || back.hash
      || JSON.stringify(fixedQuery) !== JSON.stringify([...expectedCallback.searchParams])) {
      throw new SelfCheckFailure('the redirect is not to the registered callback');
    }
  });
  await step('token: the code is exchanged for a bearer token bound to this resource', async () => {
    const res = await get(ctx.meta.token_endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: ctx.clientId, grant_type: 'authorization_code', code: ctx.code, redirect_uri: callback, code_verifier: verifier, resource: url }) });
    if (res.status !== 200) throw new SelfCheckFailure(`HTTP ${res.status}`);
    const doc = await json(res, 'token response');
    if (typeof doc.access_token !== 'string' || doc.access_token === '') throw new SelfCheckFailure('no access_token');
    if (!/^bearer$/i.test(doc.token_type ?? '')) throw new SelfCheckFailure('the token is not a bearer token');
    ctx.token = doc.access_token;
    let audience = 'opaque token';
    const parts = ctx.token.split('.');
    if (parts.length === 3) {
      try { const aud = JSON.parse(Buffer.from(parts[1], 'base64url').toString()).aud; if (![aud].flat().includes(url)) throw new SelfCheckFailure('x'); audience = 'audience is this resource'; }
      catch { throw new SelfCheckFailure('the token\'s audience is not this resource'); }
    }
    return `${audience}; expires_in ${Number.isInteger(doc.expires_in) ? doc.expires_in : 'unset'}`;
  });
  let session = {};
  const rpc = async (body, expect = 200) => {
    const res = await get(url, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${ctx.token}`, ...session } });
    const text = await readText(res);
    if (res.status !== expect) throw new SelfCheckFailure(`HTTP ${res.status}`);
    if (expect === 202) return null;
    try { return { res, message: JSON.parse(mcpResponseText(text) ?? 'null') }; } catch { throw new SelfCheckFailure('the reply is not JSON'); }
  };
  await step('mcp auth: a bearer token that was not issued here is refused', async () => {
    const res = await get(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${randomBytes(24).toString('base64url')}` }, body: '{"jsonrpc":"2.0","id":9,"method":"ping"}' });
    if (res.status !== 401) throw new SelfCheckFailure(`HTTP ${res.status}, not 401`);
  });
  await step('mcp initialize: the bearer token is accepted', async () => {
    const { res, message } = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: MCP_PROTOCOL, capabilities: {}, clientInfo: { name: 'dalan-self-check', version: '1' } } });
    if (typeof message.result?.protocolVersion !== 'string') throw new SelfCheckFailure('no protocol version in the reply');
    session = { 'mcp-protocol-version': message.result.protocolVersion, ...(res.headers.get('mcp-session-id') ? { 'mcp-session-id': res.headers.get('mcp-session-id') } : {}) };
    await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, 202);
    return 'protocol version reported';
  });
  await step('mcp tools/list: the worker tools are listed', async () => {
    const { message } = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const names = (message.result?.tools ?? []).map(t => t.name);
    if (!names.includes('list_pending')) throw new SelfCheckFailure('list_pending is not listed');
    return `${names.length} tools`;
  });
  await step('mcp tools/call: list_pending (read-only) returns', async () => {
    const { message } = await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_pending', arguments: {} } });
    if (message.result?.isError || !message.result?.content?.length) throw new SelfCheckFailure('the tool call failed');
  });
  const ok = !failed;
  progress(ok ? 'RESULT PASS' : 'RESULT FAIL');
  return { ok, results };
}
