import { uaToken } from './mcp-outcome.mjs';
const GRANT_TYPES = ['authorization_code', 'refresh_token', 'client_credentials'];
const TOKEN_PARAMS = ['grant_type', 'code', 'redirect_uri', 'client_id', 'client_secret', 'code_verifier', 'refresh_token', 'scope', 'resource', 'client_assertion', 'client_assertion_type'];
import { Provider, errors } from 'oidc-provider';
import { ACCEPTED_SCOPES, ADVERTISED_SCOPES, canonicalScopes, offeredAcceptedScopes } from './scopes.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { acquireAsOwner, asFiles, LIFETIMES, PAIRING_MINUTES, isCodeLength, PAIRING_WINDOW_MAX_MINUTES, loadAsConfig, loadKeys, isLoopbackCallback, matchesCallback, parseAsConfig, parseCallbackPattern, parseNativeLoopback, saveAsCallbacks, untrusted } from './as-files.mjs';
import { AsStore, LIMITS, normalizeCode, showCode } from './as-store.mjs';
import { matchRegisteredRedirect, validateRedirectUri } from './redirect-policy.mjs';
import { approvalFacts, approvalRecord, approvalWho, describeClient } from './client-approval.mjs';
import { SELFCHECK_REDIRECT } from './try-selfcheck.mjs';
import { pairingPlanDigest } from './service-plan-binding.mjs';
import { refusalText } from './requester-advice.mjs';
import { appApprovals, PASS_SECONDS, STATEMENT_MAX_SECONDS } from './app-approval.mjs';

// The built-in authorization server. The protocol (registration, PKCE, codes, tokens, rotation, revocation) is the maintained
// oidc-provider library. This file holds only configuration, the owner-approval policy around it, and the lookup that turns a
// bearer token into an approved connection. It implements no OAuth protocol cryptography.
export const SCOPES = ADVERTISED_SCOPES;
// The offline requester check uses the same exact issuer as the server;
// it is the installed resource's path, not merely the public origin.
export function builtinIssuer(publicUrl,resourceUrl) {
  const resource=new URL(resourceUrl);
  if(!/^\/[^/]+\/mcp$/.test(resource.pathname)||resource.search||resource.hash)throw new Error('as: resource needs a secret path prefix and /mcp');
  return new URL(publicUrl).origin+resource.pathname.slice(0,-4)+'/oauth';
}
export const ACCOUNT = 'owner';
const ACCESS_TOKEN_TTL = 3600;
// How long one approval lasts: in all, and without use. The approval screen states both.
const SIGN_IN_SECONDS = Object.freeze({ grant: 90 * 86400, refresh: 30 * 86400 });
// The token rotated away one step ago, presented this soon after, is a concurrent holder of the connection, not a replay
// (Okta rotation grace period, Auth0 rotation overlap). Measured need: stale holders arrived 38 s and 175 s late; Okta allows 0-60 s.
// DALAN_REFRESH_REUSE_WINDOW_MS overrides it (clamped to 1 s .. 1 h) so tests can cross the window quickly.
export const REUSE_WINDOW_MS = Math.min(3600000, Math.max(1000, Number(process.env.DALAN_REFRESH_REUSE_WINDOW_MS) || 5 * 60 * 1000));
const OFF = Object.freeze({ enabled: false });
const html = text => String(text).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
export { untrusted };
const SECURITY_HEADERS = Object.freeze({
  'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
});
// Metadata that would make the server fetch a URL or hold extra trust. None of these is supported (the library only reads them when a feature that is off uses them).
const FORBIDDEN_METADATA = ['jwks_uri', 'jwks', 'sector_identifier_uri', 'request_uris', 'initiate_login_uri', 'post_logout_redirect_uris', 'backchannel_logout_uri', 'frontchannel_logout_uri'];

function page(res, status, title, body, { refresh = 0 } = {}) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${refresh ? `<meta http-equiv="refresh" content="${refresh}">` : ''}<title>${html(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem}.code{font:700 2rem/1.2 ui-monospace,monospace;letter-spacing:.1em}pre{background:#eee;color:#111;padding:.6rem;overflow:auto}h2{font-size:1rem;margin-top:2.5rem;border-top:1px solid #ccc;padding-top:1rem}dl,h2~p{font-size:.875rem}dt{font-weight:600}dd{margin:0 0 .5rem;overflow-wrap:anywhere}</style></head><body><h1>${html(title)}</h1>${body}</body></html>`);
}

export function createAs(options) {
  const owner = options.owner ?? acquireAsOwner(options.dir);
  try {
    const as = createOwnedAs(options, owner);
    // The ordinary address: https://HOST/mcp, for an app whose person can only paste an address into a chat. It is a second door
    // to the same record of approvals, with its own issuer, resource and discovery, and none of its answers holds the private path.
    // docs/design/ordinary-address.md says what protects it in place of the path.
    try {
      const origin = as.publicUrl.origin;
      const door = createOwnedAs({ ...options, resource: `${origin}/mcp`, appLine: null }, owner, as);
      // It does not exist for the public until the owner first uses it, so an update opens nothing. From then on it stays: a page
      // whose time is over, and a worker whose sign-in ended, must still be told what to do next.
      let used = false;
      const serves = () => used ||= as.store.setting('ordinary_address') === 'used';
      as.open = { resource: door.resource, path: '/mcp', serves, verifyBearer: door.verifyBearer,
        handle: async (req, res) => serves() && door.handle(req, res) };
    } catch (error) { as.close(); throw error; }
    return as;
  }
  catch (error) { owner.release(); throw error; }
}

function createOwnedAs({ dir, resource, managedOwner = null, allowHttp = false, loopback = false, workerNames, workerRepos = () => [], workerAccess = () => null, log = () => {}, now = Date.now, onConnectionRevoked = () => {}, t3Tools = false, clockState = () => ({ status: 'verified' }), appLine = null, trial = false }, owner, main = null) {
  // main: set for the ordinary address. Store, keys and owner operations are those of the private one.
  // trial: this is the Dalan of a running `dalan try`. Its owner decides, never a request. The person answers in that terminal, so
  // a trial's pages show no command: `dalan` may not be installed there, and without the trial's home it would ask another Dalan.
  // clockState is a read-only view of the bridge's one W4 authority clock (settlement.readClock). The AS keeps no clock of its own:
  // while it is not 'verified' no fresh authority is issued (no window, approval, code exchange or refresh). Tokens already issued
  // keep working until their recorded expiry; they are neither extended nor refreshed.
  const assertClock = what => {
    let status, reason;
    try {
      const reading = clockState();
      status = reading?.status;
      if (status === 'verified') return;
      reason = reading?.reason ?? null;
    } catch {
      // An unavailable Store clock is an unverified reading, not a caller-visible storage error.
      status = undefined;
      reason = null;
    }
    throw Object.assign(new Error(refusalText('clock_unverified', `The bridge cannot bound the current time (${reason ?? status ?? 'unavailable'}), so it ${what}. Tokens already issued keep working until they expire.`)), { code: 'clock_unverified', reason: reason ?? null });
  };
  // New consent and discovery offer the T3 scope family only when T3 tools are on. Resource-server info keeps every scope so stored grants are never narrowed.
  const OFFERED = offeredAcceptedScopes(t3Tools);
  const config = loadAsConfig(dir, { allowHttp, loopback });
  // Ownership precedes every key-state write and stays held while this provider can sign.
  if (!main) owner.pruneKeys(now());
  const keys = loadKeys(dir); // missing, damaged or non-working keys stop the start
  const files = asFiles(dir);
  const store = main?.store ?? new AsStore(files.db, { now, limits: config.limits, managedOwner, assertClock });
  // Only a Dalan that was started with a line to an app has lenders (app-approval.mjs, docs/app-approval.md). Without it
  // nothing below changes: no other grant type, client method or record.
  const approvals = appLine ? appApprovals(store, appLine) : null;
  const app = approvals?.view ?? null; // reads only
  if (app) store.appClient = app.client;
  const publicUrl = new URL(config.public_url);
  const resourceUrl = new URL(resource);
  const issuer = main ? publicUrl.origin : builtinIssuer(publicUrl,resourceUrl);
  const PREFIX = main ? '/oauth' : new URL(issuer).pathname;
  // The open window, when it is for this address. Each address accepts only its own.
  const doorWindow = () => { const window = store.window(); return window && (window.door === 'open') === !!main ? window : null; };
  const STARTS = main ? 'dalan connect --worker NAME' : 'dalan connect start --worker NAME';
  const secure = publicUrl.protocol === 'https:';
  if (!secure && !allowHttp && !loopback) throw new Error('as: an http public_url needs the explicit test flag');
  let patterns = config.patterns;
  if (new URL(resource).origin !== publicUrl.origin) throw new Error('as: resource must live on the public URL');
  // Who may register is decided by the redirect URI's own properties (src/redirect-policy.mjs), never by a list of vendors or a client name.
  // Owner-added patterns from older versions stay valid, so an existing registration keeps working; they only add, never restrict.
  const callbackAllowed = uri => validateRedirectUri(uri).ok || matchesCallback(patterns, uri);
  // Native registrations ignore only the port; the approved request still binds the full redirect URI.
  const registeredRedirectAllowed = (client, redirect) => matchRegisteredRedirect(client?.redirectUris, redirect);

  const policy = (ctx, metadata) => {
    // A registration is never a lender: lenders come from the app's line alone.
    if (app && (metadata.token_endpoint_auth_method ?? 'none') !== 'none') throw new errors.InvalidClientMetadata('token_endpoint_auth_method must be none');
    if (Buffer.byteLength(JSON.stringify(metadata)) > 4096 || (metadata.client_name?.length ?? 0) > 128 || (metadata.redirect_uris?.length ?? 0) > 8 || metadata.redirect_uris?.some(uri => uri.length > 512)) throw new errors.InvalidClientMetadata('client metadata exceeds the size limit');
    if (!metadata.redirect_uris?.length) throw new errors.InvalidClientMetadata('redirect_uris is required');
    for (const uri of metadata.redirect_uris) {
      if (!callbackAllowed(uri)) {
        log({ kind: 'as_registration_refused' });
        throw new errors.InvalidClientMetadata('redirect_uris must each be a plain https URL or a native loopback URL (http://127.0.0.1, http://[::1] or http://localhost)');
      }
    }
    const nativeRedirects = metadata.redirect_uris.map(uri => isLoopbackCallback(new URL(uri)));
    if (nativeRedirects.some(Boolean) && !nativeRedirects.every(Boolean)) throw new errors.InvalidClientMetadata('native and HTTPS redirect URIs cannot be mixed');
    // Some vendors register as non-web clients. The callbacks above are exact allowlisted https vendor URLs, so the
    // client behaves as a web client here: normalize it rather than refuse. Anything else stays refused.
    if (metadata.redirect_uris.every(uri => isLoopbackCallback(new URL(uri)))) {
      metadata.application_type = 'native';
    } else if (metadata.application_type !== 'web') {
      if (!metadata.redirect_uris.every(uri => uri.startsWith('https://'))) throw new errors.InvalidClientMetadata('only web clients are supported');
      metadata.application_type = 'web';
    }
    for (const key of FORBIDDEN_METADATA) {
      const value = metadata[key];
      if (value !== undefined && !(Array.isArray(value) && !value.length)) throw new errors.InvalidClientMetadata(`${key} is not supported`);
    }
    for (const type of metadata.grant_types ?? []) if (!['authorization_code', 'refresh_token'].includes(type)) throw new errors.InvalidClientMetadata('grant_types may only be authorization_code and refresh_token');
    if (ctx.oidc?.route === 'registration' && store.clientCount() >= LIMITS.clients) throw new errors.InvalidClientMetadata('the client registration limit is reached');
  };

  const configuration = {
    adapter: store.Adapter,
    jwks: keys.jwks,
    cookies: {
      keys: keys.cookieKeys,
      long: { httpOnly: true, sameSite: 'lax', secure },
      short: { httpOnly: true, sameSite: 'lax', secure },
    },
    // Every token and code is ours and every client is public ('none' only; no request objects, no client assertions), so no
    // client-supplied timestamp is judged here: tolerance 0 means a token we issued is dead at its recorded exp, not 15 s later.
    clockTolerance: 0,
    clients: [],
    // Public web clients only: PKCE replaces a client secret. No other client authentication method exists.
    clientAuthMethods: ['none'],
    clientDefaults: { grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', application_type: 'web', id_token_signed_response_alg: 'ES256' },
    enabledJWA: { idTokenSigningAlgValues: ['ES256'] },
    allowOmittingSingleRegisteredRedirectUri: false,
    acceptQueryParamAccessTokens: false,
    responseTypes: ['code'],
    scopes: [...OFFERED],
    pkce: { required: () => true }, // S256 is the only method the library supports
    ttl: { AuthorizationCode: 600, AccessToken: ACCESS_TOKEN_TTL, RefreshToken: SIGN_IN_SECONDS.refresh, Grant: SIGN_IN_SECONDS.grant, Interaction: LIFETIMES.interaction, Session: LIFETIMES.session, IdToken: LIFETIMES.idToken, ClientCredentials: 600, DeviceCode: 600 },
    // A reuse inside the window answers with the current head and must not rotate it again.
    rotateRefreshToken: async ctx => !ctx.dalanReuseHead,
    // A connection is the owner's approval, not a browser login: its tokens must not die with the pairing session.
    // oidc-provider's default binds them to the session unless the client asks for offline_access. Revocation stays per connection.
    expiresWithSession: async () => false,
    issueRefreshToken: async (ctx, client) => client.grantTypeAllowed('refresh_token'),
    findAccount: async (ctx, sub) => sub === ACCOUNT ? { accountId: ACCOUNT, claims: async () => ({ sub: ACCOUNT }) } : undefined,
    // Consent comes only from the grant that the owner's approval created for this very interaction, and only while its
    // connection is active. A session, an earlier grant or a revoked connection never authorizes a new request.
    loadExistingGrant: async ctx => {
      const grantId = ctx.oidc.result?.consent?.grantId;
      if (!grantId) return undefined;
      const connection = store.connectionByGrant(grantId);
      const client = ctx.oidc.client;
      if (!connection || connection.revoked_at !== null || connection.client_id !== client?.clientId) return undefined;
      const grant = await ctx.oidc.provider.Grant.find(grantId);
      return grant && grant.accountId === ACCOUNT && grant.clientId === client.clientId ? grant : undefined;
    },
    interactions: { url: async (ctx, interaction) => `${PREFIX}/interaction/${interaction.uid}` },
    extraClientMetadata: { properties: ['dot_bridge_policy'], validator: (ctx, key, value, metadata) => { if (ctx) policy(ctx, metadata); } },
    renderError: async (ctx, out) => {
      ctx.type = 'html';
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) ctx.set(name, value);
      ctx.body = `<!doctype html><title>Error</title><h1>Error</h1><p>${html(out.error)}</p><p>${html(out.error_description ?? '')}</p>`;
    },
    features: {
      devInteractions: OFF, dPoP: OFF, pushedAuthorizationRequests: OFF, rpInitiatedLogout: OFF, userinfo: OFF, introspection: OFF,
      backchannelLogout: OFF, ciba: OFF, mTLS: OFF, attestClientAuth: OFF, clientIdMetadataDocument: OFF, claimsParameter: OFF,
      clientCredentials: OFF, deviceFlow: OFF, encryption: OFF, fapi: OFF, jwtIntrospection: OFF, jwtResponseModes: OFF,
      registrationManagement: OFF, richAuthorizationRequests: OFF, requestObjects: OFF, rpMetadataChoices: OFF, jwtUserinfo: OFF,
      webMessageResponseMode: OFF, externalSigningSupport: OFF, openid4vci: OFF,
      registration: { enabled: true, initialAccessToken: false, issueRegistrationAccessToken: false },
      revocation: { enabled: true },
      resourceIndicators: {
        enabled: true,
        // A lender names no address: it must not depend on the port.
        defaultResource: async (ctx, client) => main || app?.byClient(client?.clientId) ? resource : undefined, // the ordinary address serves one resource, so an app may leave it out
        useGrantedResource: async () => true,
        getResourceServerInfo: async (ctx, indicator) => {
          if (indicator !== resource) throw new errors.InvalidTarget();
          // A new sign-in is limited to what is offered. Token requests keep every scope, so a stored grant that already carries the T3 scopes is not narrowed.
          const signingIn = ['authorization', 'resume'].includes(ctx?.oidc?.route);
          return { scope: (signingIn ? OFFERED : ACCEPTED_SCOPES).join(' '), audience: resource, accessTokenTTL: ACCESS_TOKEN_TTL, accessTokenFormat: 'opaque' };
        },
      },
    },
  };

  if (app) {
    // The lender proves its key: OAuth client credentials with private_key_jwt (RFC 7523). The library checks the signature, the
    // end time, the audience and one use.
    configuration.features.clientCredentials = { enabled: true };
    configuration.clientAuthMethods = ['none', 'private_key_jwt'];
    configuration.enabledJWA.clientAuthSigningAlgValues = ['Ed25519', 'EdDSA'];
    configuration.ttl.ClientCredentials = PASS_SECONDS;
    // Runs after the library's own checks, so it can only refuse.
    configuration.assertJwtClientAuthClaimsAndHeader = async (ctx, claims) => {
      if (claims.aud !== app.audience) throw new errors.InvalidClientAuth('audience (aud) must be exactly the value of this installation');
      if (claims.exp - Math.floor(Date.now() / 1000) > STATEMENT_MAX_SECONDS) throw new errors.InvalidClientAuth('the statement ends too far ahead');
      if (!app.open) throw new errors.InvalidClientAuth('no list of standing approvals yet');
      // What a pass may do and where comes from the approval. A request that names either is refused, not quietly narrowed.
      if (ctx.oidc.body.scope !== undefined || ctx.oidc.body.resource !== undefined) throw new errors.InvalidRequest('a lender sends no scope and no resource');
    };
  }

  // Serialize refresh exchanges so a duplicate cannot enter the provider before its receipt is committed.
  let refreshTail = Promise.resolve();
  // The private and the ordinary address share one store. A token or code of the other address is refused before it counts as
  // used: a client that came to the wrong sign-in server, after one failed request, must keep its connection.
  const assertOwn = token => { if (token?.resource !== undefined && ![].concat(token.resource).includes(resource)) throw new errors.InvalidTarget(); };
  class BridgeProvider extends Provider {
    registerGrantType(name, handler, params, dupes) {
      // A code exchange completes a new pairing: fresh authority, held during a clock fault. A refresh of an existing grant is not
      // fresh authority (the grant and token keep their own strict recorded expiry), so it proceeds: after a reboot the clock is
      // unverified for a while and every connected client would otherwise lose its session.
      if (name === 'authorization_code') return super.registerGrantType(name, async ctx => {
        // Any failure to read the clock also refuses, but only a clock refusal's own text is shown to the client.
        try { assertClock('completes no new pairing'); } catch (error) { throw Object.assign(new errors.OIDCProviderError(503, 'temporarily_unavailable'), { error_description: error.code === 'clock_unverified' ? error.message : 'clock_unverified: the bridge could not read its clock, so it completes no new pairing.', expose: true }); }
        assertOwn(store.find('AuthorizationCode', ctx.oidc.params.code));
        return handler(ctx);
      }, params, dupes);
      if (name !== 'refresh_token') return super.registerGrantType(name, handler, params, dupes);
      return super.registerGrantType(name, async ctx => {
        let release;
        const previous = refreshTail;
        refreshTail = new Promise(resolve => { release = resolve; });
        await previous;
        try {
          const tokenValue = ctx.oidc.params.refresh_token;
          const source = await ctx.oidc.provider.RefreshToken.find(tokenValue, { ignoreExpiration: true });
          assertOwn(source);
          // Do not intercept other client authentication or sender-constrained credentials.
          if (!source || configuration.features.dPoP.enabled || configuration.features.mTLS.enabled || configuration.features.attestClientAuth.enabled || ctx.get('dpop') || ctx.oidc.client.clientAuthMethod !== 'none' || source.jkt || source['x5t#S256'] || source.attestationJkt) return await handler(ctx);
          const clientId = ctx.oidc.client.clientId;
          const fingerprint = JSON.stringify([issuer, resource, Object.fromEntries(Object.keys(ctx.oidc.params).sort().map(key => [key, ctx.oidc.params[key]]))]);
          const receipt = source.consumed && store.refreshReceipt(tokenValue);
          const retry = receipt && receipt.grant_id === source.grantId && receipt.value.clientId === clientId &&
            receipt.value.params === fingerprint && store.refreshValid(source.grantId, clientId, receipt.value.response.refresh_token);
          if (source.consumed && !retry) {
            // A concurrent holder of the same connection may present the one token that was rotated away moments ago. Inside the
            // window, answer with a fresh access token and the current head, without rotating. Anything else the provider revokes.
            const reuse = source.clientId === clientId && source.exp * 1000 > now() ? store.reuseHead(source.grantId, tokenValue, REUSE_WINDOW_MS) : undefined;
            if (reuse && store.refreshValid(source.grantId, clientId, reuse.head)) {
              ctx.dalanReuseHead = reuse.head;
              ctx.oidc.params.refresh_token = reuse.head;
              // Staged like an ordinary refresh: nothing is stored or returned unless the commit-time checks still hold.
              const staged = { reads: [], writes: [], retryToken: undefined };
              await store.refreshExchange.run(staged, () => handler(ctx));
              store.commitReuse(staged, source.grantId, clientId, reuse.head, REUSE_WINDOW_MS);
              log({ kind: 'as_refresh_reuse_tolerated', age_ms: reuse.age });
              return;
            }
            return await handler(ctx);
          }
          const exchange = { reads: [], writes: [], retryToken: retry ? tokenValue : undefined };
          try { await store.refreshExchange.run(exchange, () => handler(ctx)); }
          catch (error) {
            // A rejected resource was checked after consume in the provider. Preserve that
            // replay behavior; internal failures leave the original token untouched.
            if (!retry && error instanceof errors.InvalidTarget) store.commitFailedRefresh(exchange);
            throw error;
          }
          if (source.exp * 1000 <= now()) throw new errors.InvalidGrant('refresh token expired');
          if (retry) {
            if (!store.refreshReceipt(tokenValue)) return await handler(ctx);
            if (!store.refreshValid(source.grantId, clientId, receipt.value.response.refresh_token) ||
                exchange.reads.some(([model, id, original]) => JSON.stringify(store.find(model, id)) !== original)) throw new errors.InvalidGrant('refresh state changed');
            ctx.body = receipt.value.response;
          } else {
            store.commitRefresh(exchange, source.grantId, clientId, tokenValue, fingerprint, ctx.body, now() + 5000);
          }
        } finally { release(); }
      }, params, dupes);
    }
  }
  const provider = new BridgeProvider(issuer, configuration);
  provider.proxy = true; // Protocol and host come from the headers that this file writes, never from the client's
  if (app) {
    // oidc-provider 9.13.0 accepts as `aud` only its issuer and its token address (lib/helpers/oidc_context.js:133, used only by
    // lib/shared/jwt_client_auth.js:12), and both hold the port. A lender's statement is for this installation instead. This
    // method is not a documented setting: scripts/app-approval-sign-in-test.mjs fails if an upgrade drops it, and the check above
    // refuses every other value, so a dropped method lets nobody in.
    const context = provider.OIDCContext.prototype, own = context.clientJwtAuthExpectedAudience;
    context.clientJwtAuthExpectedAudience = function () { return app.byClient(this.client?.clientId) ? new Set([app.audience]) : own.call(this); };
  }
  // The two refusals that a lender can act on get a fixed word. Only for a statement that names a standing approval.
  const explainToLender = ctx => {
    let claims;
    try { claims = JSON.parse(Buffer.from(ctx.oidc.body.client_assertion.split('.')[1], 'base64url').toString('utf8')); } catch { return; }
    if (!app.stands(app.byClient(claims?.sub))) return;
    if (!app.open) {
      ctx.status = 503;
      ctx.body = { error: 'temporarily_unavailable', error_description: 'Dalan has no list of the standing approvals yet. Try again in a few seconds.', dalan_error: 'list_not_sent' };
      return;
    }
    if (typeof claims.exp !== 'number') return; // the lender wrote it: it may be anything, and only a number is a time
    const ends = Math.floor(claims.exp - Date.now() / 1000);
    if (ctx.status !== 401 || !Number.isFinite(ends) || (ends > 0 && ends <= STATEMENT_MAX_SECONDS)) return;
    ctx.body = { error: 'invalid_client', dalan_error: 'clock_off', statement_ends_in_seconds: ends,
      error_description: `The clocks of the two computers differ too much: by this computer's clock the statement ${ends > 0 ? `ends in ${ends} seconds` : `ended ${-ends} seconds ago`}, and it must end within the next ${STATEMENT_MAX_SECONDS} seconds.` };
  };
  provider.use(async (ctx, next) => {
    // The router ignores case and a trailing slash, so compare the normalised path. The store refuses to persist an interaction
    // outside an open window as well (as-store.mjs), so no spelling of the route can create one.
    const route = ctx.path.toLowerCase().replace(/\/+$/, '');
    const refuse = (status, title, text) => { ctx.status = status; ctx.type = 'html'; ctx.body = `<!doctype html><title>${title}</title><h1>${title}</h1><p>${text}</p>`; };
    if (route === '/reg' && ctx.method === 'POST') {
      const reject = (status, error, description) => { ctx.status = status; ctx.body = { error, error_description: description }; };
      if (!doorWindow()) return reject(403, 'access_denied', main ? `Not accepting connections right now. Ask the person to run ${STARTS} on the computer where Dalan runs, then register again.` : 'Open a pairing window before registering.');
      if (!store.reserveRegistration()) return reject(429, 'temporarily_unavailable', 'Registration limit reached. Reuse the client this worker already registered. If you cannot, ask the owner to run dalan connect reset, then retry.');
      if (Number(ctx.get('content-length')) > 8192) return reject(413, 'invalid_client_metadata', 'Registration body exceeds 8192 bytes.');
      const normalized = await normalizeRegistration(ctx.req);
      if (normalized === 'too_large') return reject(413, 'invalid_client_metadata', 'Registration body exceeds 8192 bytes.');
      if (normalized === 'invalid') return reject(400, 'invalid_request', 'The registration body must be a UTF-8 JSON object.');
      let bytes = 0;
      const count = chunk => { bytes += chunk.length; if (bytes > 8192) ctx.req.destroy(); };
      ctx.req.on('data', count);
      try { await next(); } finally { ctx.req.off('data', count); }
      return;
    }
    if (route === '/token' && ctx.method === 'POST') {
      await next();
      if (app && ctx.status !== 200) explainToLender(ctx);
      // Names and shapes only, never a value of a secret: what a client sent and what it was given back.
      // Names come from fixed lists: a caller chooses the text of grant_type and the names of its parameters, so neither is logged as sent.
      const sent = ctx.oidc?.body ?? {}, given = ctx.body && typeof ctx.body === 'object' ? ctx.body : {};
      const names = Object.keys(sent), known = names.filter(k => TOKEN_PARAMS.includes(k)).sort();
      log({ kind: 'as_token_detail', status: ctx.status, grant_type: typeof sent.grant_type === 'string' ? (GRANT_TYPES.includes(sent.grant_type) ? sent.grant_type : 'other') : null, request_params: known, unknown_params: names.length - known.length, response_has: ['access_token', 'refresh_token', 'id_token', 'scope', 'expires_in', 'token_type'].filter(k => given[k] !== undefined).map(k => k.replace('_token', 'Tok')), token_type: given.token_type === 'Bearer' ? 'Bearer' : null, scope: typeof given.scope === 'string' ? given.scope.split(' ').filter(x => ACCEPTED_SCOPES.includes(x) || x === 'openid').join(' ') : null, expires_in: Number.isInteger(given.expires_in) ? given.expires_in : null, has_resource: Boolean(sent.resource) });
      return;
    }
    if (route === '/auth' && ctx.query.response_type !== 'code') return refuse(400, 'Unsupported response type', 'Only response_type=code is supported.');
    if (route === '/auth' || route.startsWith('/auth/')) {
      // Only response_mode=query is supported: form_post would need a script-free page the CSP cannot allow.
      const mode = ctx.query.response_mode;
      if (mode !== undefined && mode !== 'query') {
        ctx.status = 400; ctx.type = 'html';
        ctx.body = '<!doctype html><title>Unsupported response mode</title><h1>Unsupported response mode</h1><p>Only response_mode=query is supported.</p>';
        return;
      }
    }
    if (route === '/auth' && doorWindow() && store.interactionsFull()) {
      ctx.set('retry-after', '60');
      return refuse(503, 'Busy', trial ? 'Too many sign-ins are waiting. Look at the terminal where the trial runs: it says how to clear them. Then start the sign-in again in your app.'
        : 'Too many connection attempts are waiting. Ask the owner to run dalan connect reset, then retry.');
    }
    if (route === '/auth' && !doorWindow()) {
      return refuse(403, 'Not accepting connections', trial
        ? 'This Dalan trial is not waiting for a sign-in right now. If its terminal still waits for one, try again in a few seconds. If not, stop the trial there and start it again.'
        : `This Dalan is not accepting new connections right now. On the computer where it runs, start with: <code>${STARTS}</code>. Then start the sign-in again in your app.`);
    }
    await next();
    // Discovery tells the truth about what this server accepts (the library lists modes and types it also supports).
    if (ctx.body && typeof ctx.body === 'object' && ctx.body.issuer === issuer && ctx.body.authorization_endpoint) {
      ctx.body = { ...ctx.body, response_modes_supported: ['query'], response_types_supported: ['code'] };
    }
  });
  if (!main) store.onGrantRevoked = (grantId, reason) => {
    log({ kind: 'as_grant_revoked', reason });
    const connection=store.connectionByGrant(grantId);
    if(connection) onConnectionRevoked(connection.connection_id,reason);
  };
  provider.on('grant.revoked', (ctx, grantId) => store.revokeGrant(grantId, 'grant_revoked'));
  for (const event of ['server_error', 'authorization.error', 'grant.error', 'registration_create.error']) {
    provider.on(event, (ctx, error) => {
      // Provider error text and field names can contain request secrets.
      log({ kind: 'as_error', event });
    });
  }
  const callback = provider.callback();
  const purge = () => { try { const r = store.purge(); if (r.expired || r.stale_clients) log({ kind: 'as_purge', ...r }); } catch { log({ kind: 'as_purge_error' }); } };
  const purgeTimer = main ? null : setInterval(purge, 600000);
  if (!main) { purge(); purgeTimer.unref(); }

  // ---- public HTTP surface --------------------------------------------------------------------------------------
  const hostOk = req => String(req.headers.host ?? '').toLowerCase() === publicUrl.host.toLowerCase();
  // Some apps look for the ordinary address's documents with its path at the end.
  const WELL_KNOWN = main ? Object.fromEntries(['oauth-authorization-server', 'openid-configuration'].flatMap(name => ['', '/mcp'].map(end => [`/.well-known/${name}${end}`, `/.well-known/${name}`])))
    : { [`/.well-known/oauth-authorization-server${PREFIX}`]: '/.well-known/oauth-authorization-server', [`/.well-known/openid-configuration${PREFIX}`]: '/.well-known/openid-configuration' };
  const interactionPath = /^\/interaction\/([A-Za-z0-9_-]{10,64})$/;

  async function handle(req, res) {
    const pathname = req.url.split('?')[0];
    const alias = WELL_KNOWN[pathname];
    if (!alias && pathname !== PREFIX && !pathname.startsWith(`${PREFIX}/`)) return false;
    const interaction = interactionPath.exec(pathname.slice(PREFIX.length));
    // One line per request with a fixed route name and the status, never a path, query or body: a connection that stalls after
    // approval can then be told apart (no token request vs a refused one) without the log holding a secret.
    const routeName = alias ? 'discovery' : ({ '/reg': 'registration', '/auth': 'authorize', '/token': 'token', '/token/revocation': 'revocation', '/jwks': 'jwks' }[pathname.slice(PREFIX.length).toLowerCase().replace(/\/+$/, '')]
      ?? (interaction ? 'interaction' : pathname.slice(PREFIX.length).startsWith('/auth/') ? 'authorize_resume' : 'other'));
    res.once('finish', () => log({ kind: 'as_request', route: routeName, http_method: req.method, status: res.statusCode, ua: uaToken(req) }));
    try {
      if (interaction) await interactionPage(req, res, interaction[1]);
      else await provide(req, res, alias);
    } catch (error) {
      log({ kind: 'as_handler_error' });
      if (!res.headersSent) page(res, 500, 'Error', '<p>The request failed.</p>'); else res.destroy();
    }
    return true;
  }
  // Every client here is public (PKCE, no secret). RFC 7591 §2 makes `client_secret_basic` the default when a registration omits
  // `token_endpoint_auth_method`, and the library then issues a secret that the token endpoint and the metadata (only `none`)
  // would never accept. RFC 7591 §3.2.1 lets the server replace requested values as long as the response shows what it registered,
  // so an omitted or unsupported method is registered as `none`: the response carries `token_endpoint_auth_method: "none"` and no
  // `client_secret`, in agreement with the metadata and the token endpoint. A strict client (claude.ai) stops on that mismatch.
  // Returns 'ok', or 'invalid' for a body that is not a UTF-8 JSON object (the caller answers it as the library answers a bad body).
  async function normalizeRegistration(req) {
    const type = req.headers['content-type'] ?? '';
    if (!/^application\/json\b/i.test(type)) return 'ok';
    const charset = /;\s*charset\s*=\s*"?([^";\s]+)/i.exec(type)?.[1];
    if (charset && !/^utf-?8$/i.test(charset)) return 'invalid';
    const chunks = []; let size = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) { size += chunk.length; if (size > 8192) return 'too_large'; chunks.push(chunk); }
    let body;
    try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); } catch { return 'invalid'; }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return 'invalid'; // parsed once, here; a JSON string is never parsed again
    if (body.token_endpoint_auth_method !== 'none') body.token_endpoint_auth_method = 'none';
    delete body.client_secret; delete body.client_secret_expires_at;
    req.body = body;
    return 'ok';
  }
  async function provide(req, res, alias) {
    if (alias && !['GET', 'HEAD'].includes(req.method)) { res.writeHead(405, { allow: 'GET, HEAD' }); res.end(); return; }
    for (const name of Object.keys(req.headers)) if (name === 'forwarded' || name === 'x-real-ip' || name.startsWith('x-forwarded-')) delete req.headers[name];
    req.headers['x-forwarded-proto'] = publicUrl.protocol.slice(0, -1);
    req.headers['x-forwarded-host'] = publicUrl.host;
    req.originalUrl = req.url;
    req.baseUrl = PREFIX;
    req.url = alias ? alias : (req.url.slice(PREFIX.length) || '/');
    if (!req.url.startsWith('/')) req.url = `/${req.url}`;
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
    await store.admission.run(doorWindow()?.generation, () => callback(req, res));
  }

  // ---- the browser's side of an interaction ---------------------------------------------------------------------
  const sameRequest = (pairing, params, client) => {
    const scopes = requestedScopes(params.scope);
    return params.client_id === pairing.client_id && params.redirect_uri === pairing.redirect_uri && scopes.join(' ') === pairing.scopes
      && params.resource === pairing.resource && (params.response_mode === undefined || params.response_mode === 'query') && registeredRedirectAllowed(client, pairing.redirect_uri) && callbackAllowed(pairing.redirect_uri);
  };
  // `openid` is the one scope the server lists itself. A client may ask for it; the grant then carries it. Any other scope is ignored.
  const requestedScopes = scope => [...new Set(String(scope ?? '').split(' ').filter(s => OFFERED.includes(s) || s === 'openid'))];
  // The facts an approval binds to, from current state. Throws when the worker's repository policy cannot be read.
  const planFacts = (pairing, window) => {
    const repos = workerRepos(pairing.worker);
    if (!Array.isArray(repos)) throw new Error('the worker repository policy is unavailable');
    return { worker: pairing.worker, pairing_ref: createHash('sha256').update(String(pairing.code)).digest('hex').slice(0, 16), client_id: pairing.client_id,
      redirect_uri: pairing.redirect_uri, redirect_origin: new URL(pairing.redirect_uri).origin, resource: pairing.resource, scopes: pairing.scopes.split(' ').sort().join(' '),
      pairing_expires_at: pairing.expires_at, window_id: window.generation ?? '', window_expires_at: window.expires_at, worker_generation: store.workerGeneration(pairing.worker),
      replaces_connection: store.activeConnection(pairing.worker)?.connection_id ?? '', repos: [...new Set(repos)].sort() };
  };
  const planDigestOf = (pairing, window) => { try { return pairingPlanDigest(planFacts(pairing, window)); } catch { return null; } };
  const shortDigest = digest => digest?.slice(0, 12).match(/.{4}/g).join('-') ?? null;
  // The digest binds the raw resource; the shown facts carry it with its path secret redacted, like every other owner view.
  const planView = (pairing, window) => {
    try {
      const facts = planFacts(pairing, window), digest = pairingPlanDigest(facts);
      return { plan_digest: digest, plan_digest_short: shortDigest(digest), plan_facts: { ...facts, resource: shownResource(facts.resource), pairing_expires_at: new Date(facts.pairing_expires_at).toISOString(), window_expires_at: new Date(facts.window_expires_at).toISOString() } };
    } catch { return { plan_digest: null, plan_digest_short: null, plan_facts: null }; }
  };
  // What the approval screen states, from the settings as they are now. A setting that cannot be read is null, never empty.
  const approvalFactsNow = pairing => {
    const live = read => { try { return read(pairing.worker) ?? null; } catch { return null; } };
    return { repos: live(workerRepos), access: live(workerAccess), replaces: !!store.activeConnection(pairing.worker), sign_in_seconds: SIGN_IN_SECONDS };
  };
  async function interactionPage(req, res, uid) {
    if (req.method !== 'GET') { res.writeHead(405, { allow: 'GET' }); res.end(); return; }
    let details;
    // One answer for an unknown, expired, finished or guessed attempt: the same status and text, whatever the reason. The owner's own status view shows the reason.
    const unavailable = () => page(res, 404, 'Connection attempt unavailable', `<p>This sign-in has ended or was already used. ${main ? `On the computer where Dalan runs, run <code>${STARTS}</code> again. Then start the sign-in again in your app.` : 'Go back to the app that you are connecting and start the sign-in again.'}</p>`);
    try { details = await provider.interactionDetails(req, res); } catch { return unavailable(); }
    // The cookie names the interaction. The path must name the same one.
    if (details.uid !== uid) return unavailable();
    const window = doorWindow();
    let pairing = store.pairingByUid(uid);
    if (pairing && pairing.resource !== resource) return unavailable(); // started at the other address
    const client = await provider.Client.find(details.params.client_id);
    if (!pairing) {
      if (!window) return unavailable();
      const scopes = requestedScopes(details.params.scope);
      const redirect = details.params.redirect_uri;
      if (!scopes.some(s => OFFERED.includes(s))) return page(res, 400, 'No usable scope', '<p>The app asked for no scope that this bridge offers.</p>');
      if (!client || !registeredRedirectAllowed(client, redirect) || !callbackAllowed(redirect)) return page(res, 400, 'Callback not allowed', '<p>The app\'s callback address is not an address this bridge accepts (a plain https URL, or a native loopback URL registered by the app).</p>');
      if (details.params.resource !== resource) return page(res, 400, 'Wrong resource', '<p>The app did not ask for this bridge\'s resource.</p>');
      try {
        pairing = store.pairingFor(uid, { client_id: client.clientId, client_name: untrusted(client.clientName), redirect_uri: redirect, resource, scopes: scopes.join(' '), interaction_expires_at: details.exp * 1000 }, window);
      } catch (error) { return page(res, 503, 'Busy', `<p>${html(error.message)}.</p>`); }
    }
    if (pairing.state === 'approved') return complete(req, res, details, pairing, client);
    if (pairing.state !== 'pending' && pairing.state !== 'approving') return unavailable();
    if (main && pairing.expires_at <= now()) return page(res, 410, 'The time is over', `<p>The sign-in was open for a few minutes only. Nothing was connected.</p><p>On the computer where Dalan runs, run <code>dalan connect --worker ${html(pairing.worker)}</code> again. Then start the sign-in again in your app.</p>`);
    if (pairing.expires_at <= now() || !window || window.worker !== pairing.worker || pairing.worker_generation !== store.workerGeneration(pairing.worker)) return unavailable();
    const code = showCode(pairing.code);
    const native = isLoopbackCallback(new URL(pairing.redirect_uri));
    const view = describeClient({ name: pairing.client_name, clientId: pairing.client_id, redirectUri: pairing.redirect_uri, worker: pairing.worker, issuer: shownIssuer, resource: shownResource(pairing.resource), scopes: pairing.scopes.split(' '), code });
    const facts = approvalFacts(view);
    const planShort = planView(pairing, window).plan_digest_short;
    // Anyone with the connector URL can open this page, so it says who asks and nothing about what this bridge holds.
    const summary = approvalWho(view, pairing.worker).map(line => `<p>${html(line)}</p>`).join('');
    const factList = `<dl>${[...facts, ...(planShort ? [['Plan digest', planShort], ['Window ends', new Date(window.expires_at).toISOString()]] : [])].map(([label, value]) => `<dt>${html(label)}</dt><dd>${html(value)}</dd>`).join('')}</dl>`;
    const check = trial
      ? '<p>Look at the terminal where the trial runs. Wait a few seconds until it asks about this code, then answer <strong>y</strong> there. If it asks about another code, answer <strong>N</strong> and wait for this one. Close this page only if this code does not come.</p>'
      : main ? `<p>On the computer where Dalan runs, type this code where <code>dalan connect</code> asks for it.${agentMayConnect(pairing.worker) ? ' Or give it to your own agent on that computer.' : ''}</p>`
      // For a program on the same computer the short command is refused: the line that `pending` prints also confirms the redirect.
      : native ? '<p>On the computer where Dalan runs, run <code>dalan connect pending</code>. If it shows this code, run the line that it prints after <strong>APPROVE</strong>.</p>'
      : `<p>On the computer where Dalan runs, check that <code>dalan connect pending</code> shows this code. Then run:</p><pre>dalan connect approve ${html(code)} --worker ${html(pairing.worker)}</pre>`;
    const caution = main ? '<p>The client name and redirect above are set by the app and are not verified. Use this code only if you started this sign-in yourself.</p>'
      : native
      ? '<p>Native client, identity not verified: host and name prove nothing. The owner approves only the code that the person at this browser reads from this page. The redirect confirmation is only a typo check, not proof of identity.</p>'
      : '<p>The client name and redirect above are set by the app and are not verified. The owner approves only the code that matches this page.</p>';
    // The page reloads itself, which would close a <details> element while somebody reads it. So the facts stay open, at the end.
    page(res, 200, 'Connect to Dalan', `<p>Your code:</p><p class="code">${html(code)}</p>${summary}${check}<p>This page waits. It checks again every few seconds.</p><h2>Details</h2>${factList}${caution}`, { refresh: 3 });
  }
  async function complete(req, res, details, pairing, client) {
    const connection = store.connectionByGrant(pairing.grant_id);
    if (!connection || connection.revoked_at !== null || connection.client_id !== pairing.client_id || connection.redirect_uri !== pairing.redirect_uri
      || connection.resource !== pairing.resource || connection.scopes !== pairing.scopes || !sameRequest(pairing, details.params, client)) {
      return page(res, 409, 'Approval no longer valid', '<p>The approved request changed or was revoked. Start again from the app.</p>');
    }
    // Order matters for crash recovery. The pairing stays `approved` until the provider has stored the interaction result, so a
    // crash between the two leaves a page the browser can load again. Marking it `done` first would strand an approved connection.
    // Repeating this step is safe: it stores the same result for the same grant, and the provider's resume step consumes the
    // interaction, so only one authorization code can ever be issued.
    await provider.interactionFinished(req, res, { login: { accountId: ACCOUNT, remember: false }, consent: { grantId: pairing.grant_id } }, { mergeWithLastSubmission: false });
    store.finishPairing(pairing.uid);
  }

  // ---- owner operations (called from the owner Unix socket only) -------------------------------------------------
  // The owner CLI never prints the bridge path secret (approve output checks this), so show the resource's origin and shape only.
  const openResource = `${publicUrl.origin}/mcp`;
  const shownResource = resource => resource === openResource ? resource : `${new URL(resource).origin}/<secret>/mcp`;
  const shownIssuer = main ? issuer : `${publicUrl.origin}/<secret>/oauth`; // the issuer carries the secret path prefix too
  const fingerprint = value => createHash('sha256').update(value).digest('base64url');
  const pendingView = pairing => {
    const shown = describeClient({ name: pairing.client_name, clientId: pairing.client_id, redirectUri: pairing.redirect_uri, worker: pairing.worker, issuer: shownIssuer, resource: '', scopes: [] });
    return {
      code: showCode(pairing.code), worker: pairing.worker, client_id: pairing.client_id, client_name: untrusted(pairing.client_name), client_name_untrusted: true,
      native: isLoopbackCallback(new URL(pairing.redirect_uri)),
      interaction_fingerprint: fingerprint(pairing.uid),
      redirect_uri: pairing.redirect_uri, redirect_host: shown.redirect_host, redirect_origin: shown.redirect_origin, redirect_punycode: shown.redirect_punycode, known_client: shown.known_client,
      resource: shownResource(pairing.resource), scopes: pairing.scopes.split(' '), approval: approvalFactsNow(pairing), age_seconds: Math.max(0, Math.round((now() - pairing.created_at) / 1000)),
      expires_in_seconds: Math.max(0, Math.round((pairing.expires_at - now()) / 1000)),
    };
  };
  const approvalResult = (connection, pairing, replaced, extra = {}) => {
    const approval = approvalRecord({ worker: pairing.worker, issuer: shownIssuer, resource: shownResource(pairing.resource), clientId: pairing.client_id, redirectUri: pairing.redirect_uri, scopes: pairing.scopes.split(' '), approvedAt: connection.created_at, connectionId: connection.connection_id });
    return { approved: true, connection_id: connection.connection_id, worker: pairing.worker, grant_id: connection.grant_id, client_id: pairing.client_id, redirect_uri: pairing.redirect_uri, redirect_origin: approval.redirectOrigin, approval, scopes: pairing.scopes.split(' '), replaced: replaced?.connection_id ?? null, ...extra };
  };
  const agentsMayConnect = () => store.setting('agents_may_connect') === 'on';
  // An agent may pass on a code only for a worker that is new: one that never had a connection and may use no repository.
  const agentMayConnect = worker => agentsMayConnect() && !workerRepos(worker)?.length && !store.connections().some(row => row.worker === worker);
  const known = worker => typeof worker === 'string' && workerNames().includes(worker);
  const ops = {
    addClient({ redirectUri, name } = {}) {
      if (!callbackAllowed(redirectUri)) throw new Error('redirect_uri must be a plain https URL or a native loopback URL');
      if (name !== undefined && (typeof name !== 'string' || name.length > 100 || !untrusted(name, 80))) throw new Error('name must be a non-empty string of at most 100 characters');
      const metadata = {
        client_id: randomUUID(), redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
        token_endpoint_auth_method: 'none', application_type: isLoopbackCallback(new URL(redirectUri)) ? 'native' : 'web', ...(name !== undefined ? { client_name: untrusted(name, 80) } : {}),
      };
      const client = new provider.Client(metadata);
      const persisted = client.metadata();
      if (persisted.token_endpoint_auth_method !== 'none' || persisted.client_secret) throw new Error('static clients must use public client authentication');
      delete persisted.client_secret;
      delete persisted.client_secret_expires_at;
      const createdAt = store.addStaticClient(client.clientId, persisted);
      log({ kind: 'static_client_added', client_id: client.clientId });
      return { client_id: client.clientId, token_endpoint_auth_method: 'none', redirect_uris: [redirectUri], created_at: new Date(createdAt).toISOString() };
    },
    clients() {
      return { clients: store.clientRows().map(({ client_id, metadata, created_at, is_static }) => ({
        client_id, type: is_static ? 'static' : 'dcr', client_name: untrusted(metadata.client_name), client_name_untrusted: true,
        redirect_uris: Array.isArray(metadata.redirect_uris) ? metadata.redirect_uris : [], created_at: new Date(created_at).toISOString(),
      })) };
    },
    removeClient({ clientId } = {}) {
      if (typeof clientId !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(clientId)) throw new Error('invalid client ID');
      const removed = store.removeStaticClient(clientId);
      log({ kind: 'static_client_removed', client_id: clientId, revoked_grants: removed.revoked_grants });
      return removed;
    },
    cleanupSelfCheckClient(clientId) {
      if(typeof clientId!=='string'||!/^[A-Za-z0-9_-]{8,128}$/.test(clientId)) throw new Error('invalid client ID');
      const receipt=store.removeInactiveSelfCheckClient(clientId,SELFCHECK_REDIRECT);
      if(receipt.removed) log({kind:'selfcheck_client_removed',client_id:clientId});
      return receipt;
    },
    start({ worker, minutes = 10 }) {
      if (!known(worker)) throw new Error(`unknown worker ${JSON.stringify(untrusted(worker, 64))}; configured workers: ${workerNames().join(', ')}`);
      if (!Number.isInteger(minutes) || minutes < 1) throw new Error(`minutes must be an integer from 1 to ${PAIRING_WINDOW_MAX_MINUTES}`);
      if (minutes > PAIRING_WINDOW_MAX_MINUTES) throw new Error(refusalText('pairing_window_too_long'));
      // An owner action: attempts left over from earlier windows are dropped. A window that is already open keeps its attempts.
      assertClock('opens no pairing window'); // before the purge: a refused start changes nothing
      if (!store.window()) { store.purgeUnapproved(); store.makeRoomForClients(); }
      const window = store.openWindow(worker, minutes);
      return { worker, window_open: true, expires_at: new Date(window.expires_at).toISOString(), minutes };
    },
    assertMayOpen({ minutes = PAIRING_MINUTES } = {}) {
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > PAIRING_WINDOW_MAX_MINUTES) throw new Error(`minutes must be an integer from 1 to ${PAIRING_WINDOW_MAX_MINUTES}`);
      assertClock('opens no pairing window');
    },
    // A window for the ordinary address. Run again, it starts over: the person lost the page or the time, or typed a wrong name.
    open({ worker, minutes = PAIRING_MINUTES, replace = false }) {
      if (!known(worker)) throw new Error(`unknown worker ${JSON.stringify(untrusted(worker, 64))}`);
      // A sign-in that has run out holds no place, so the person need not ask to replace it.
      const active = store.activeConnection(worker), replaces = replace || !!active && !store.signedIn(active);
      if (active && !replaces) throw new Error(`worker ${worker} is already connected. For another agent or account, choose another name. To give this worker's place, with its waiting jobs, to a new sign-in, add --replace`);
      this.assertMayOpen({ minutes });
      if (store.window()?.door === 'open') store.closeWindow();
      if (!store.window()) { store.purgeUnapproved(); store.makeRoomForClients(); }
      const window = store.openWindow(worker, minutes, 'open');
      store.setSetting('ordinary_address', 'used');
      return { worker, address: openResource, expires_at: new Date(window.expires_at).toISOString(), minutes, replaces, agents_may_connect: agentMayConnect(worker) };
    },
    agents({ on } = {}) {
      if (on !== undefined) {
        if (typeof on !== 'boolean') throw new Error('on must be true or false');
        store.setSetting('agents_may_connect', on ? 'on' : 'off');
        log({ kind: 'connect_agents_setting', on });
      }
      return { agents_may_connect: agentsMayConnect() };
    },
    reset() { return store.reset(); },
    stop() { return { closed: store.closeWindow() }; },
    // At the ordinary address anybody can start a sign-in, so its attempts are not listed: the one whose code is given is shown.
    pending({ code } = {}) {
      const window = store.window(), open = window?.door === 'open';
      const waiting = window ? store.pendingPairings().filter(p => p.worker === window.worker) : [];
      const listed = code === undefined ? open ? [] : waiting : waiting.filter(p => p.code === normalizeCode(code));
      return { ...(open ? { waiting: waiting.length, agents_may_connect: agentMayConnect(window.worker) } : {}), authorization_endpoint_fingerprint: fingerprint(issuer + '/auth'), window: window ? { ...(open ? { address: openResource } : {}), worker: window.worker, expires_at: new Date(window.expires_at).toISOString(), ...(store.windowFull(window) ? { full: true } : {}) } : null, pending: listed.map(p => ({ ...pendingView(p), ...planView(p, window) })) };
    },
    // Read-only: the connection an earlier approval of this code made, so a repeated approval after a lost reply can be answered.
    approvedPairing({ code }) {
      if (typeof code !== 'string' || !isCodeLength(normalizeCode(code))) return null;
      const row = store.pairingByCode(code);
      if (!row?.connection_id || !['approved', 'done'].includes(row.state) || !row.plan_digest) return null;
      return { code: showCode(row.code), worker: row.worker, plan_digest: row.plan_digest, plan_digest_short: shortDigest(row.plan_digest), connection_id: row.connection_id };
    },
    async approve({ code, worker, replace = false, confirm_redirect: confirmRedirect, expectedClientId, plan_digest: planDigest, through = null }) {
      if (typeof code !== 'string' || !isCodeLength(normalizeCode(code))) throw new Error('invalid pairing code');
      if (![null, 'agent'].includes(through)) throw new Error('through must be agent');
      if (typeof replace !== 'boolean') throw new Error('replace must be true or false');
      // The approval names the plan the owner was shown. Without it nothing is consumed.
      const planChanged = detail => Object.assign(new Error(refusalText('pairing_plan_changed', detail)), { code: 'pairing_plan_changed' });
      if (typeof planDigest !== 'string' || !/^[0-9a-f]{64}$/.test(planDigest)) throw planChanged('The approval did not carry the digest of a previewed pairing.');
      const pairing = store.pairingByCode(code);
      if (!pairing) throw new Error('unknown pairing code');
      if(expectedClientId!==undefined&&pairing.client_id!==expectedClientId) throw new Error('pairing is not for the registered self-check client');
      // A lost reply or a restart: the same approval, repeated for a pairing that already became a connection, gets that connection back.
      const repeated = latest => {
        if (!latest?.connection_id || !['approved', 'done'].includes(latest.state)) return null;
        if (worker !== latest.worker || planDigest !== latest.plan_digest) throw planChanged('This pairing was already approved with different facts.');
        const connection = store.connectionByGrant(latest.grant_id);
        log({ kind: 'connection_approval_repeated', connection_id: connection.connection_id, worker });
        return approvalResult(connection, latest, store.replacedBy(connection), { already_approved: true, revoked: connection.revoked_at !== null });
      };
      const original = repeated(pairing);
      if (original) return original;
      assertClock('approves no pairing');
      if (pairing.state !== 'pending') throw new Error(`pairing code is ${pairing.state === 'approving' ? 'being approved' : 'already used'}`);
      if (pairing.expires_at <= now()) throw new Error('pairing code expired');
      if (worker !== pairing.worker) throw new Error(`pairing code belongs to worker ${pairing.worker}, not ${JSON.stringify(untrusted(worker, 64))}`);
      if (!known(worker)) throw new Error('unknown worker');
      const native = isLoopbackCallback(new URL(pairing.redirect_uri));
      if (native && confirmRedirect !== pairing.redirect_uri) throw new Error('native callback approval requires exact redirect confirmation');
      if (!native && confirmRedirect !== undefined) throw new Error('redirect confirmation is only valid for a native callback');
      const window = store.window();
      if (!window || window.worker !== worker) throw new Error(`no open pairing window for this worker. Run dalan connect start --worker ${worker} and sign in again in the app`);
      // The interaction and the registered client must still be exactly what the owner saw.
      // An agent passes on a code that it cannot read anywhere itself, for a new worker only, and only where the owner said so.
      if (through === 'agent' && !(agentMayConnect(worker) && window.door === 'open' && !replace)) {
        throw Object.assign(new Error(refusalText('human_confirmation_required')), { code: 'human_confirmation_required' });
      }
      const interaction = store.find('Interaction', pairing.uid);
      const client = await provider.Client.find(pairing.client_id);
      if (!interaction || !sameRequest(pairing, interaction.params ?? {}, client)) throw new Error('the pending request changed or expired; not approved');
      if (store.activeConnection(worker) && !replace) throw new Error(`worker ${worker} already has an active connection. Approving with --replace ends it and gives the new client every queued and future job for worker ${worker}, including briefs approved before the switch. Approve only a code you started yourself`);
      const plan = { expected: planDigest, digestOf: planDigestOf };
      if (!store.reserve(pairing.code, plan)) {
        const raced = repeated(store.pairingByCode(pairing.code)); // the first approval committed while this one waited
        if (raced) return raced;
        throw new Error('pairing code is being approved or already used');
      }
      let grantId, committed;
      try {
        const grant = new provider.Grant({ accountId: ACCOUNT, clientId: pairing.client_id });
        const wanted = pairing.scopes.split(' ');
        // The owner approved exactly these scopes. With the bridge scopes in `scopes` (so DCR accepts a `scope` field), the
        // provider also checks them as OIDC scopes at consent, so the grant carries them there too; tokens use the resource scope.
        grant.addOIDCScope(wanted.join(' '));
        grant.addResourceScope(pairing.resource, wanted.filter(scope => scope !== 'openid').join(' '));
        grantId = await grant.save();
        committed = store.commitApproval({ code: pairing.code, worker, grantId, snapshot: pairing, replace, plan, through });
      } catch (error) {
        // Nothing committed. A plan that changed, or a clock that stopped being verified, while the grant was saved puts
        // the pairing back as pending, so the owner can approve again once the preview/clock is right; any other failure ends it.
        if (error?.code === 'pairing_plan_changed' || error?.code === 'clock_unverified') store.releasePairing(pairing.code); else store.failPairing(pairing.code);
        if (grantId) { try { store.revokeGrant(grantId, 'approval_failed'); } catch { /* the grant has no connection row; deleting its rows is enough */ } }
        throw error;
      }
      // Committed: from here the new connection stands. A later failure is reported, and a repeated approval returns this connection.
      const { connection_id, replaced } = committed;
      if (replaced) store.revokeGrant(replaced.grant_id, 'replaced');
      // Anybody can find the ordinary address, so it stops taking sign-ins as soon as the one that was asked for is in.
      if (window.door === 'open') store.closeWindow();
      log({ kind: 'connection_approved', connection_id, worker, client_id: pairing.client_id, replaced: !!replaced, ...(through ? { through } : {}) });
      return approvalResult(store.connectionByGrant(grantId), pairing, replaced);
    },
    list() {
      const window = store.window();
      return { window: window ? { worker: window.worker, expires_at: new Date(window.expires_at).toISOString() } : null, callbacks: patterns.map(p => p.pattern),
        connections: store.connections().map(c => ({ connection_id: c.connection_id, worker: c.worker, ...(c.approved_through ? { approved_through: c.approved_through } : {}), client_id: c.client_id, redirect_uri: c.redirect_uri, redirect_origin: validateRedirectUri(c.redirect_uri).origin ?? null, scopes: c.scopes.split(' '), created_at: new Date(c.created_at).toISOString(), revoked_at: c.revoked_at === null ? null : new Date(c.revoked_at).toISOString(), revoked_reason: c.revoked_reason, signed_in: c.revoked_at === null && store.signedIn(c) })) };
    },
    revoke({ worker, expectedClientId }) {
      if (!known(worker)) throw new Error('unknown worker');
      const connection = store.activeConnection(worker);
      if (!connection) throw new Error(`worker ${worker} has no active connection`);
      if(expectedClientId!==undefined&&connection.client_id!==expectedClientId) throw new Error('connection no longer belongs to the self-check client');
      store.revokeGrant(connection.grant_id, 'owner_revoked');
      log({ kind: 'connection_revoked', connection_id: connection.connection_id, worker });
      return { revoked: true, connection_id: connection.connection_id, worker };
    },
    allowCallback({ pattern }) {
      const parsed = parseCallbackPattern(pattern);
      if (!patterns.some(p => p.pattern === parsed.pattern)) {
        const next = [...patterns, parsed];
        const validated = parseAsConfig({ version: 1, public_url: publicUrl.origin, callbacks: next.map(p => p.pattern), limits: config.limits }, { allowHttp, loopback, stored: true });
        saveAsCallbacks(dir, validated.callbacks);
        patterns = validated.patterns;
      }
      return { callbacks: patterns.map(p => p.pattern) };
    },
  };

  // ---- the bridge's side: bearer token -> approved connection ------------------------------------------------------
  // Opaque token -> AccessToken -> grant_id -> connection row. Anything missing, expired, revoked or different is a refusal.
  async function verifyBearer(header, trace = {}) {
    const start = performance.now();
    Object.assign(trace, { auth_outcome: 'pending', auth_reason: null, auth_duration_ms: null, jwks_outcome: 'not_applicable', jwks_duration_ms: null, jwks_http_status: null });
    let reason = 'missing_bearer';
    try {
      if (typeof header !== 'string' || !header.startsWith('Bearer ')) throw new Error('missing bearer token');
      const value = header.slice(7);
      reason = 'invalid_token';
      if (!/^[A-Za-z0-9_-]{20,128}$/.test(value)) throw new Error('invalid bearer token');
      let token = await provider.AccessToken.find(value);
      // A lender's pass is a client-credentials token: it names no account and no grant. Both come from the approval.
      const lender = !token && !!app;
      if (lender) token = await provider.ClientCredentials.find(value);
      if (!token || token.kind !== (lender ? 'ClientCredentials' : 'AccessToken') || token.aud !== resource || token.isExpired) throw new Error('invalid bearer token');
      if (!lender && (token.accountId !== ACCOUNT || !token.grantId)) throw new Error('invalid bearer token');
      reason = 'connection_inactive';
      const approval = lender ? app.byClient(token.clientId) : null;
      if (lender && !(app.open && app.stands(approval))) throw new Error('approval not standing');
      const grantId = lender ? approval.grant_id : token.grantId;
      const connection = store.connectionByGrant(grantId);
      if (!connection || connection.revoked_at !== null || connection.client_id !== token.clientId || connection.resource !== resource) throw new Error('connection inactive');
      if (lender && (connection.connection_id !== approval.connection_id || connection.worker !== approval.worker)) throw new Error('connection inactive');
      const grant = await provider.Grant.find(grantId);
      if (!grant || grant.accountId !== ACCOUNT || grant.clientId !== token.clientId) throw new Error('grant inactive');
      reason = 'invalid_scope';
      const granted = canonicalScopes(connection.scopes.split(' '));
      // What a pass may do comes from the approval, never from what the lender asked for.
      const scopes = lender ? granted : canonicalScopes(String(token.scope ?? '').split(' '));
      if (!scopes.size || [...scopes].some(s => !granted.has(s))) throw new Error('invalid bearer scope');
      trace.auth_outcome = 'success'; trace.auth_reason = 'verified';
      // One issuer name inside the bridge, whichever address was used: it identifies this installation.
      return { subject: ACCOUNT, scopes, issuer: main?.issuer ?? issuer, client_id: token.clientId, connection_id: connection.connection_id, builtin: true, connection: { worker: connection.worker }, ...(lender ? { lender: true } : {}) };
    } catch (error) {
      trace.auth_outcome = 'failure'; trace.auth_reason = reason;
      throw error;
    } finally { trace.auth_duration_ms = Math.max(0, Math.round(performance.now() - start)); }
  }

  // False once the app or `dalan connect revoke` has ended the sign-in that verifyBearer accepted: for a request that has
  // waited since. It does not ask whether the token has run out meanwhile; verifyBearer does.
  const stillStands = principal => store.connectionIsLive(principal.connection_id) &&
    (!principal.lender || !!(app?.open && app.stands(app.byClient(principal.client_id))));

  const served = approvals && Object.freeze({
    view: app,
    serve: deps => approvals.serve({ ...deps, signIn: { provider, account: ACCOUNT, resource, issuerPath: PREFIX, assertClock } }),
  });
  return { app: served, provider, store, issuer, resource, publicUrl, config: { ...config, issuer }, resources: [resource, openResource], hostOk, handle, ops, verifyBearer, stillStands, close() { clearInterval(purgeTimer); store.close(); owner.release(); } };
}
