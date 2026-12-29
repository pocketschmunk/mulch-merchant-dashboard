import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { Vault } from '@mulch/merchant-fees/src/vault.js';
import { AppError, fail, object, readBody, send, uuid } from './security.js';
import { premium } from './validation.js';
import { CUSTOMER_PORTAL_POLICY } from './customer-portal.js';
import { createCustomerPaymentMethods } from './customer-payment-methods.js';
import { customerOAuthCallbackIssue, validCustomerOAuthCode } from './customer-oauth-callback.js';

export { CUSTOMER_PORTAL_POLICY };
const APP = 'app_kvKMQEHEskWmPe', PARENT = 'biz_9mMz04b8KEJcd7', API = 'https://api.whop.com';
const START = /^\/api\/customer-portal\/stores\/([0-9a-f-]{36})\/sign-in-start$/i;
const CALLBACK = '/api/customer-auth/callback';
const STATE_COOKIE = '__Host-mulch-customer-portal-state', SESSION_COOKIE = '__Host-mulch-customer-portal-auth';
const FLOWS = 'mulch_customer_portal_auth_flows', SESSIONS = 'mulch_customer_portal_auth_sessions';
// Official OAuth + Create Setup Intent contracts checked 2026-12-20. This is
// buyer permission, NEVER the subscriptions read-only account key. Concrete
// setup transport is in customer-payment-methods; no native membership update.
// https://docs.whop.com/developer/guides/oauth
// https://docs.whop.com/api-reference/setup-intents/create-setup-intent
// https://docs.whop.com/developer/guides/save-payment-methods
// A native membership update may retry a past-due payment immediately; controlled
// schedules have no native membership ID and must NEVER use that update endpoint.
const METHOD_SCOPE = 'member:payment_methods:use';
const BINDING = 'store_id owner_id account_id shop_id shop_domain parent_account_id external_id app_id'.split(' ');
const sha = s => createHash('sha256').update(s).digest('hex');
const secret = () => randomBytes(32).toString('base64url');
const token = s => typeof s === 'string' && /^[A-Za-z0-9_-]{43}$/.test(s);
const nativeId = (s, prefix) => typeof s === 'string' && new RegExp(`^${prefix}_[A-Za-z0-9]{1,100}$`).test(s);
const equal = (a, b) => typeof a === 'string' && typeof b === 'string' && /^[a-f0-9]{64}$/.test(a) && /^[a-f0-9]{64}$/.test(b)
  && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
const same = (a, b, keys) => keys.every(k => String(a[k]) === String(b[k]));
const denied = () => fail('customer_portal_auth_required', 'Current customer sign-in is required.', 401);
const changed = () => fail('customer_portal_auth_binding_changed', 'Current store binding changed.', 409);
const unavailable = () => fail('customer_portal_auth_unavailable', 'Customer sign-in is unavailable.', 503);
const CALLBACK_REASONS = Object.freeze({
  callback_shape_invalid: 'Whop returned an invalid sign-in response. Start a new sign-in from the customer portal.',
  provider_authorization_error: 'Whop did not complete authorization. Return to the customer portal to start a new sign-in.',
  unsupported_callback_authority: 'Whop returned an unsupported authorization response. No customer session was created.',
  state_invalid: 'The returned sign-in state did not match this attempt. Start a new sign-in from the customer portal.',
  code_invalid: 'Whop did not return a valid authorization code. Start a new sign-in from the customer portal.',
  state_cookie_missing: 'The browser sign-in cookie was not returned. Start sign-in from the customer portal and complete it in that same browser.',
  state_cookie_invalid: 'The browser sign-in cookie was invalid. Start a new sign-in from the customer portal in the same browser.',
  state_cookie_mismatch: 'This return does not match the browser that started sign-in. Start a new sign-in and finish it in the same browser.',
  policy_changed: 'The customer portal policy changed. Return to the portal and accept the current policy before signing in.',
  flow_expired_or_used: 'This sign-in attempt has expired or was already used. Start a new sign-in from the customer portal.'
});
function callbackDenied(reason) {
  // Fixed codes only: never log the request, URL, state, code, cookie or provider data.
  console.warn(JSON.stringify({ event: 'customer_portal_sign_in_rejected', reason }));
  fail('customer_portal_auth_required', CALLBACK_REASONS[reason], 401, { reason });
}
const scopes = s => typeof s === 'string' && s.length <= 8000
  && /^[\x21\x23-\x5b\x5d-\x7e]+(?: [\x21\x23-\x5b\x5d-\x7e]+)*$/.test(s) ? s.split(' ') : [];

/** Standalone sign-in proof, not a portal capability or saved-card authority.
 * No constructor I/O, installation, account attachment, refresh, provider writes,
 * checkout, offer or enrollment dependency. fetcher is injectable for isolated tests. */
export function createCustomerPortalWhopAuth({ pool, models, env = {}, fetcher = globalThis.fetch } = {}) {
  const key = env.MULCH_CUSTOMER_AUTH_KEY, origin = env.APP_ORIGIN;
  let validOrigin = false;
  try { const u = new URL(origin); validOrigin = u.protocol === 'https:' && u.origin === origin && !u.username && !u.password; } catch {}
  const configured = env.MULCH_CUSTOMER_AUTH_ENABLED === 'yes' && env.MULCH_CUSTOMER_OAUTH_APP_ID === APP
    && /^[a-fA-F0-9]{64}$/.test(key || '') && !/^0{64}$/.test(key) && validOrigin
    && typeof pool?.query === 'function' && typeof models?.storeRow === 'function' && typeof fetcher === 'function';
  const vault = configured ? new Vault(key) : null, identities = new WeakMap();
  const paymentMethods = createCustomerPaymentMethods({ pool, vault, fetcher, origin });
  const flowFields = `id ${BINDING.join(' ')} cookie_hash state_hash nonce_hash policy_version private_ciphertext created_at expires_at consumed_at`.split(' ');
  const sessionFields = `id flow_id ${BINDING.join(' ')} subject cookie_hash csrf_hash private_ciphertext created_at expires_at revoked_at`.split(' ');
  async function ready() {
    if (!configured) return false;
    try {
      const r = await pool.query(`SELECT EXISTS(SELECT 1 FROM mulch_schema_migrations WHERE version=19)
        AND to_regclass('${FLOWS}') IS NOT NULL AND to_regclass('${SESSIONS}') IS NOT NULL
        AND to_regclass('mulch_merchant_whop_accounts') IS NOT NULL
        AND to_regclass('mulch_portal_rate_limits') IS NOT NULL AS ready`);
      if (r.rows[0]?.ready !== true) return false;
      for (const [table, fields] of [[FLOWS, flowFields], [SESSIONS, sessionFields]]) {
        await pool.query(`SELECT ${fields.join(',')} FROM ${table} LIMIT 0`);
      }
      return true;
    } catch { return false; }
  }
  async function requireReady() { if (!(await ready())) unavailable(); }
  function cookie(req, name) {
    const values = typeof req.headers.cookie === 'string' ? req.headers.cookie.split(';').map(s => s.trim()).filter(s => s.startsWith(`${name}=`)) : [];
    return values.length === 1 && token(values[0].slice(name.length + 1)) ? sha(values[0].slice(name.length + 1)) : null;
  }
  const setCookie = (name, value, seconds) => `${name}=${value}; Max-Age=${seconds}; Path=/; HttpOnly; Secure; SameSite=Lax`;
  function exactOrigin(req) { if (req.headers.origin !== origin) fail('csrf_invalid', 'Exact application origin required.', 403); }
  async function rateLimit(req, kind, limit) {
    const address = String(req.socket?.remoteAddress || 'unknown').slice(0, 128);
    const r = await pool.query(`INSERT INTO mulch_portal_rate_limits(key_hash,window_start,hits,expires_at)
      VALUES($1,floor(extract(epoch FROM clock_timestamp())/60)::bigint,1,clock_timestamp()+interval '2 minutes')
      ON CONFLICT(key_hash,window_start) DO UPDATE SET hits=LEAST(mulch_portal_rate_limits.hits+1,$2) RETURNING hits`,
    [sha(`customer-portal-auth:${kind}:${address}`), limit + 1]);
    if (!Number.isInteger(r.rows[0]?.hits)) unavailable();
    if (r.rows[0].hits > limit) fail('customer_portal_auth_rate_limited', 'Too many sign-in requests.', 429);
  }
  async function fresh(storeId, expected) {
    uuid(storeId);
    const durable = (await pool.query('SELECT id,owner_id,shop_domain FROM mulch_app_stores WHERE id=$1', [storeId])).rows;
    if (durable.length !== 1) changed();
    const initial = durable[0]; uuid(initial.owner_id);
    let store = await models.storeRow(initial.owner_id, storeId);
    const checkStore = row => {
      if (!row || row.id !== storeId || row.owner_id !== initial.owner_id || row.shop_domain !== initial.shop_domain || row.consent !== true) changed();
      premium(row.plan);
    };
    checkStore(store);
    // Look up by store alone: an owner change cannot hide the old child mapping.
    const accounts = (await pool.query('SELECT * FROM mulch_merchant_whop_accounts WHERE store_id=$1', [storeId])).rows;
    if (accounts.length !== 1) changed();
    const a = accounts[0];
    if (a.store_id !== storeId || a.owner_id !== store.owner_id || a.state !== 'bound' || !nativeId(a.account_id, 'biz')
      || a.account_id === PARENT || a.parent_account_id !== PARENT || a.external_id !== `mulch-store:${storeId}`
      || a.shop_domain !== store.shop_domain || !/^gid:\/\/shopify\/Shop\/[1-9][0-9]*$/.test(a.shop_id || '')
      || a.app_origin !== origin || a.store_country !== store.country) changed();
    const binding = { store_id: storeId, owner_id: store.owner_id, account_id: a.account_id, shop_id: a.shop_id,
      shop_domain: a.shop_domain, parent_account_id: PARENT, external_id: a.external_id, app_id: APP };
    if (expected && !same(binding, expected, BINDING)) changed();
    store = await models.storeRow(initial.owner_id, storeId); checkStore(store);
    return binding;
  }
  function open(row, kind) { try { return vault.open(row.private_ciphertext, `mulch-customer-portal-${kind}:${row.id}`); } catch { denied(); } }
  async function native(path, accessToken, body) {
    try {
      const r = await fetcher(`${API}${path}`, { method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(15000),
        headers: { Accept: 'application/json', ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
          ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      if (!r.ok) unavailable();
      // Bound response reads even when the provider does not send Content-Length.
      if (Number(r.headers?.get('content-length')) > 30000) unavailable();
      const reader = r.body?.getReader(); if (!reader) unavailable();
      const chunks = []; let size = 0;
      try {
        for (;;) { const { done, value } = await reader.read(); if (done) break; size += value.byteLength;
          if (size > 30000) unavailable(); chunks.push(Buffer.from(value)); }
      } finally { await reader.cancel().catch(() => {}); }
      const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!result || typeof result !== 'object' || Array.isArray(result)) unavailable();
      return result;
    } catch { unavailable(); }
  }
  function error(res, e) {
    const reason = e instanceof AppError && Object.hasOwn(CALLBACK_REASONS, e.details?.reason) ? e.details.reason : null;
    send(res, e instanceof AppError ? e.status : 503, { error: e instanceof AppError ? e.code : 'customer_portal_auth_unavailable',
      message: reason ? CALLBACK_REASONS[reason] : 'Customer sign-in could not be verified. No provider success is implied.',
      ...(reason ? { reason } : {}) });
  }
  async function issueFlow(res, binding, replacement) {
    const id = randomUUID(), value = secret(), state = secret(), verifier = secret(), nonce = secret();
    const row = { id, ...binding, cookie_hash: sha(value), state_hash: sha(state), nonce_hash: sha(nonce), policy_version: CUSTOMER_PORTAL_POLICY,
      private_ciphertext: vault.seal({ verifier, state, nonce, ...(replacement ? { replacement } : {}) }, `mulch-customer-portal-flow:${id}`) };
    const keys = Object.keys(row);
    await pool.query(`WITH stamp AS (SELECT clock_timestamp() AS at) INSERT INTO ${FLOWS}(${keys.join(',')},created_at,expires_at)
      SELECT ${keys.map((_, i) => `$${i + 1}`).join(',')},at,at+interval '10 minutes' FROM stamp RETURNING *`, keys.map(k => row[k]));
    res.setHeader('Set-Cookie', setCookie(STATE_COOKIE, value, 600));
    const authorize = new URL(`${API}/oauth/authorize`);
    for (const [k, v] of Object.entries({ response_type: 'code', client_id: APP, redirect_uri: origin + CALLBACK,
      scope: replacement ? `openid ${METHOD_SCOPE}` : 'openid', state, nonce,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' })) authorize.searchParams.set(k, v);
    return { authorizeUrl: authorize.href };
  }
  async function subscriptionBinding(scope, binding) {
    uuid(scope.subscriptionId);
    if (!nativeId(scope.customerId, 'user') || scope.accountId !== binding.account_id || scope.customerId !== scope.expectedSubject) denied();
    const rows = (await pool.query(`SELECT * FROM mulch_customer_subscriptions
      WHERE id=$1 AND store_id=$2 AND owner_id=$3 AND account_id=$4 AND customer_subject=$5`,
    [scope.subscriptionId, binding.store_id, binding.owner_id, binding.account_id, scope.customerId])).rows;
    if (rows.length !== 1) denied();
    const saved = rows[0];
    if (saved.id !== scope.subscriptionId || saved.store_id !== binding.store_id || saved.owner_id !== binding.owner_id
      || saved.account_id !== binding.account_id || saved.customer_subject !== scope.customerId
      || saved.parent_account_id !== PARENT || saved.shop_id !== binding.shop_id || saved.shop_domain !== binding.shop_domain
      || saved.provider !== 'whop' || saved.environment !== 'production' || saved.accepted_at == null
      || !['enrolled', 'active', 'paused', 'trialing'].includes(saved.state) || saved.canceled_at != null) denied();
    return saved;
  }
  async function beginPaymentMethodConsent(req, res, scope, verifiedBuyer) {
    await requireReady(); exactOrigin(req); await rateLimit(req, 'method-consent', 20);
    if (scope.accepted !== true || scope.allowOffSession !== true || scope.policyVersion !== CUSTOMER_PORTAL_POLICY)
      fail('portal_consent_required', 'Explicit current buyer saved-method permission is required.', 400);
    let customerId;
    if (verifiedBuyer?.verified === true && verifiedBuyer.csrfVerified === true
      && verifiedBuyer.storeId === scope.storeId && verifiedBuyer.customerId === scope.customerId) {
      customerId = verifiedBuyer.customerId;
    } else {
      const identity = await verify(req, { storeId: scope.storeId });
      if (identity.customerId !== scope.customerId || await verifyCsrf(req, identity) !== true)
        fail('csrf_invalid', 'Current genuine Whop buyer sign-in and its CSRF token are required.', 403);
      customerId = identity.customerId;
    }
    const binding = await fresh(scope.storeId);
    const subscription = await subscriptionBinding({ ...scope, expectedSubject: customerId }, binding);
    const methodBinding = await paymentMethods.ready() ? await paymentMethods.snapshot(subscription) : null;
    // The portal has already checked accepted+allowOffSession+current policy.
    // Store exact intended subject/subscription encrypted BEFORE leaving browser.
    return issueFlow(res, binding, { subscriptionId: scope.subscriptionId, subject: scope.customerId,
      accountId: binding.account_id, ownerId: binding.owner_id, allowOffSession: true, policyVersion: CUSTOMER_PORTAL_POLICY,
      ...(methodBinding ? { methodBinding } : {}) });
  }
  async function paymentMethodStatus(req, scope, verifiedBuyer) {
    const result = { state: 'buyer_sign_in_required', consentAvailable: false, setupCreationAvailable: false,
      replacementImplemented: false, nativeVerified: false };
    if (!configured) return result;
    try {
      const { row, data } = await proof(req, { storeId: scope.storeId });
      if (row.subject !== scope.customerId || row.account_id !== scope.accountId) return result;
      const subscription = await subscriptionBinding({ ...scope, expectedSubject: row.subject }, row);
      const grant = data.replacement;
      const authorized = data.scopes.includes(METHOD_SCOPE) && grant?.subject === row.subject
        && grant.subscriptionId === scope.subscriptionId && grant.accountId === row.account_id && grant.ownerId === row.owner_id
        && grant.allowOffSession === true && grant.policyVersion === CUSTOMER_PORTAL_POLICY;
      if (await paymentMethods.ready()) {
        const method = await paymentMethods.status(subscription);
        const currentGrant = authorized && grant.methodBinding?.version === method.version;
        return { ...result, ...method, state: currentGrant ? 'buyer_oauth_setup_ready' : 'buyer_oauth_consent_required',
          consentAvailable: true, setupCreationAvailable: currentGrant, replacementImplemented: true,
          setup: authorized && !(currentGrant && method.setup?.state === 'succeeded') ? method.setup : undefined,
          ...(currentGrant ? { paymentAccountId: row.account_id, returnUrl: `${origin}/customer-portal/${row.store_id}` } : {}) };
      }
      return { ...result, state: authorized ? 'buyer_oauth_authorized_setup_unavailable' : 'buyer_oauth_consent_required', consentAvailable: true };
    } catch {
      if (verifiedBuyer?.verified !== true || verifiedBuyer.storeId !== scope.storeId || verifiedBuyer.customerId !== scope.customerId) return result;
      try {
        const binding = await fresh(scope.storeId);
        if (binding.account_id !== scope.accountId) return result;
        const subscription = await subscriptionBinding({ ...scope, expectedSubject: verifiedBuyer.customerId }, binding);
        if (await paymentMethods.ready()) {
          const method = await paymentMethods.status(subscription);
          return { ...result, ...method, state: 'buyer_oauth_consent_required',
            consentAvailable: true, setupCreationAvailable: false, replacementImplemented: true, setup: undefined };
        }
        return { ...result, state: 'buyer_oauth_consent_required', consentAvailable: true };
      } catch { return result; }
    }
  }
  async function paymentMethodAuthority(req, scope) {
    const { row, data } = await proof(req, { storeId: scope.storeId });
    if (row.subject !== scope.customerId || row.account_id !== scope.accountId) denied();
    const identity = await verify(req, { storeId: scope.storeId });
    if (identity.customerId !== row.subject || await verifyCsrf(req, identity) !== true) fail('csrf_invalid', 'Current buyer CSRF is required.', 403);
    const subscription = await subscriptionBinding({ ...scope, expectedSubject: row.subject }, row), grant = data.replacement;
    if (!data.scopes.includes(METHOD_SCOPE) || grant?.subject !== row.subject || grant.subscriptionId !== scope.subscriptionId
      || grant.accountId !== row.account_id || grant.ownerId !== row.owner_id || grant.allowOffSession !== true
      || grant.policyVersion !== CUSTOMER_PORTAL_POLICY || !grant.methodBinding) denied();
    const recheck = async () => {
      const current = await proof(req, { storeId: scope.storeId });
      if (!same(current.row, row, ['id', ...BINDING, 'subject', 'cookie_hash', 'csrf_hash', 'private_ciphertext', 'expires_at'])) denied();
      await subscriptionBinding({ ...scope, expectedSubject: row.subject }, current.row);
    };
    return { subscription, binding: grant.methodBinding, token: data.accessToken, recheck };
  }
  async function createPaymentMethodSetup(req, scope) {
    exactOrigin(req); await rateLimit(req, 'method-setup', 20);
    if (scope.accepted !== true || scope.allowOffSession !== true || scope.policyVersion !== CUSTOMER_PORTAL_POLICY)
      fail('portal_consent_required', 'Explicit recurring-method consent is required.');
    return paymentMethods.create({ ...await paymentMethodAuthority(req, scope), requestId: scope.requestId,
      confirmationToken: scope.confirmationToken, expectedVersion: scope.expectedVersion, policyVersion: scope.policyVersion });
  }
  async function completePaymentMethodSetup(req, scope) {
    exactOrigin(req); await rateLimit(req, 'method-complete', 30);
    return paymentMethods.complete({ ...await paymentMethodAuthority(req, scope), setupId: scope.setupId });
  }
  async function handleStart(req, res, url) {
    const match = START.exec(url.pathname); if (!match) return false;
    try {
      await requireReady();
      if (req.method !== 'POST' || url.search) fail('invalid_input', 'POST without query parameters required.', 400);
      exactOrigin(req); await rateLimit(req, 'start', 20); uuid(match[1]);
      const input = await readBody(req); object(input, ['accepted', 'policyVersion'], ['accepted', 'policyVersion']);
      if (input.accepted !== true || input.policyVersion !== CUSTOMER_PORTAL_POLICY) fail('portal_consent_required', 'Explicit current policy acceptance required.', 400);
      send(res, 200, await issueFlow(res, await fresh(match[1]))); return true;
    } catch (e) { error(res, e); return true; }
  }
  async function maybeHandleCallback(req, res, url) {
    if (url.pathname !== CALLBACK || typeof pool?.query !== 'function') return false;
    // A lingering portal state cookie must NOT intercept a checkout's different
    // valid state. Conversely our durable state (even consumed/expired) is ours,
    // and a missing/wrong/duplicate cookie can never send it to checkout auth.
    const states = url.searchParams.getAll('state'), hash = cookie(req, STATE_COOKIE);
    let flow;
    try {
      const candidates = [...new Set(states.filter(token).slice(0, 100).map(sha))];
      if (candidates.length) flow = (await pool.query(`SELECT * FROM ${FLOWS} WHERE state_hash=ANY($1::text[])`, [candidates])).rows[0];
      if (!flow && hash && !states.some(token)) flow = (await pool.query(`SELECT * FROM ${FLOWS} WHERE cookie_hash=$1`, [hash])).rows[0];
      if (!flow) return false;
      await requireReady(); await rateLimit(req, 'callback', 30);
      const issue = customerOAuthCallbackIssue(url, req.method); if (issue) callbackDenied(issue);
      const state = url.searchParams.get('state'), code = url.searchParams.get('code');
      if (!token(state) || !equal(sha(state), flow.state_hash)) callbackDenied('state_invalid');
      if (!validCustomerOAuthCode(code)) callbackDenied('code_invalid');
      if (!hash) {
        const present = typeof req.headers.cookie === 'string' && req.headers.cookie.split(';').some(s => s.trim().startsWith(`${STATE_COOKIE}=`));
        callbackDenied(present ? 'state_cookie_invalid' : 'state_cookie_missing');
      }
      if (!equal(hash, flow.cookie_hash)) callbackDenied('state_cookie_mismatch');
      if (flow.policy_version !== CUSTOMER_PORTAL_POLICY) callbackDenied('policy_changed');
      await fresh(flow.store_id, flow);
      // One atomic autocommitted claim, BEFORE exchange. Lost/uncertain outcomes
      // are terminal; neither retries nor refreshes can reuse this state/code.
      const consumed = (await pool.query(`UPDATE ${FLOWS} SET consumed_at=clock_timestamp()
        WHERE id=$1 AND cookie_hash=$2 AND state_hash=$3 AND consumed_at IS NULL AND expires_at>clock_timestamp() RETURNING *`,
      [flow.id, hash, flow.state_hash])).rows[0];
      if (!consumed) callbackDenied('flow_expired_or_used');
      const data = open(consumed, 'flow');
      if (!token(data.verifier) || !token(data.state) || !equal(sha(data.state), consumed.state_hash)
        || !token(data.nonce) || !equal(sha(data.nonce), consumed.nonce_hash)) denied();
      const replacement = data.replacement;
      if (replacement) {
        if (!nativeId(replacement.subject, 'user') || replacement.accountId !== consumed.account_id || replacement.ownerId !== consumed.owner_id
          || replacement.policyVersion !== CUSTOMER_PORTAL_POLICY || replacement.allowOffSession !== true) denied();
        await subscriptionBinding({ subscriptionId: replacement.subscriptionId, customerId: replacement.subject,
          accountId: replacement.accountId, expectedSubject: replacement.subject }, consumed);
      }
      const result = await native('/oauth/token', null, { grant_type: 'authorization_code', client_id: APP, code_verifier: data.verifier,
        code, redirect_uri: origin + CALLBACK });
      if (typeof result.token_type !== 'string' || result.token_type.toLowerCase() !== 'bearer'
        || typeof result.access_token !== 'string' || !/^[\x21-\x7e]{1,8000}$/.test(result.access_token)
        || !Number.isFinite(result.expires_in) || result.expires_in <= 0
        || (Object.hasOwn(result, 'scope') && !scopes(result.scope).includes('openid'))) denied();
      // Ordinary openid retains its documented omitted-scope behavior. Escalation
      // needs the explicitly granted buyer scope; never infer it from a callback,
      // successful enrollment, email, account key, or an omitted token scope.
      if (replacement && !scopes(result.scope).includes(METHOD_SCOPE)) denied();
      // Whop's documented token response may omit scope. Only this exact openid
      // exchange followed by successful native userinfo proves identification;
      // an explicit narrowed/malformed grant is never ignored. No card authority.
      const info = await native('/oauth/userinfo', result.access_token); if (!nativeId(info.sub, 'user')) denied();
      await fresh(consumed.store_id, consumed);
      if (replacement) {
        if (info.sub !== replacement.subject) denied();
        await subscriptionBinding({ subscriptionId: replacement.subscriptionId, customerId: info.sub,
          accountId: replacement.accountId, expectedSubject: replacement.subject }, consumed);
      }
      const id = randomUUID(), value = secret(), csrf = secret();
      const row = { id, flow_id: consumed.id, ...Object.fromEntries(BINDING.map(k => [k, consumed[k]])), subject: info.sub,
        cookie_hash: sha(value), csrf_hash: sha(csrf), private_ciphertext: vault.seal({ accessToken: result.access_token, csrf,
          scopes: replacement ? ['openid', METHOD_SCOPE] : ['openid'], ...(replacement ? { replacement } : {}) }, `mulch-customer-portal-session:${id}`) };
      const fields = Object.keys(row), params = fields.map(k => row[k]);
      params.push(consumed.consumed_at, Math.min(3600, result.expires_in));
      const saved = (await pool.query(`WITH stamp AS (SELECT clock_timestamp() AS at), deadline AS
        (SELECT at,LEAST(at+interval '1 hour',$${fields.length + 1}::timestamptz+$${fields.length + 2}::double precision*interval '1 second') AS expires FROM stamp)
        INSERT INTO ${SESSIONS}(${fields.join(',')},created_at,expires_at)
        SELECT ${fields.map((_, i) => `$${i + 1}`).join(',')},at,expires FROM deadline WHERE expires>at RETURNING *`, params)).rows[0];
      if (!saved) denied();
      res.setHeader('Set-Cookie', [setCookie(STATE_COOKIE, '', 0), setCookie(SESSION_COOKIE, value,
        Math.max(1, Math.min(3600, Math.floor((new Date(saved.expires_at).getTime() - Date.now()) / 1000))))]);
      res.writeHead(303, { Location: `/customer-portal/${consumed.store_id}`, 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' });
      res.end(); return true;
    } catch (e) {
      // With a proven flow, failures are ours. Without proof never hijack a
      // checkout callback merely because a portal cookie was left in the browser.
      if (!flow) return false;
      error(res, e); return true;
    }
  }
  async function sessionRow(req) {
    const hash = cookie(req, SESSION_COOKIE); if (!hash) return null;
    return (await pool.query(`SELECT * FROM ${SESSIONS} WHERE cookie_hash=$1 AND revoked_at IS NULL AND expires_at>clock_timestamp()`, [hash])).rows[0] || null;
  }
  async function proof(req, expected) {
    await requireReady(); object(expected, ['storeId'], ['storeId']); uuid(expected.storeId);
    await rateLimit(req, 'read', 120);
    const row = await sessionRow(req); if (!row || row.store_id !== expected.storeId || !nativeId(row.subject, 'user')) denied();
    await fresh(row.store_id, row);
    const data = open(row, 'session');
    if (!token(data.csrf) || !equal(sha(data.csrf), row.csrf_hash) || typeof data.accessToken !== 'string'
      || !/^[\x21-\x7e]{1,8000}$/.test(data.accessToken) || !Array.isArray(data.scopes) || !data.scopes.includes('openid')) denied();
    const info = await native('/oauth/userinfo', data.accessToken); if (info.sub !== row.subject) denied();
    await fresh(row.store_id, row);
    const current = await sessionRow(req);
    if (!current || !same(row, current, ['id', ...BINDING, 'subject', 'cookie_hash', 'csrf_hash', 'private_ciphertext', 'expires_at'])) denied();
    return { row: current, data };
  }
  async function portalSession(req, expected) {
    if (!configured) return { authenticated: false };
    try {
      const { row, data } = await proof(req, expected);
      return { authenticated: true, csrfToken: data.csrf, expiresAt: new Date(row.expires_at).toISOString() };
    } catch (e) {
      if (e instanceof AppError && e.status === 429) throw e;
      return { authenticated: false };
    }
  }
  async function verify(req, expected) {
    const { row } = await proof(req, expected);
    const identity = Object.freeze({ verified: true, storeId: row.store_id, customerId: row.subject, expiresAt: new Date(row.expires_at).toISOString() });
    identities.set(identity, { req, row }); return identity;
  }
  async function verifyCsrf(req, identity) {
    try {
      const original = identity && typeof identity === 'object' ? identities.get(identity) : null;
      if (!original || original.req !== req || !equal(cookie(req, SESSION_COOKIE), original.row.cookie_hash)) return false;
      exactOrigin(req);
      if (!token(req.headers['x-mulch-customer-csrf']) || !equal(sha(req.headers['x-mulch-customer-csrf']), original.row.csrf_hash)) return false;
      const { row } = await proof(req, { storeId: identity.storeId });
      return same(row, original.row, ['id', ...BINDING, 'subject', 'cookie_hash', 'csrf_hash', 'private_ciphertext', 'expires_at']);
    } catch { return false; }
  }
  async function authenticate(req, expected) {
    await requireReady();
    if (!expected?.storeId || !expected.accountId) denied();
    const { row } = await proof(req, { storeId: expected.storeId });
    if (row.account_id !== expected.accountId) denied();
    if (req.method !== 'GET') {
      exactOrigin(req);
      if (!token(req.headers['x-mulch-customer-csrf']) || !equal(sha(req.headers['x-mulch-customer-csrf']), row.csrf_hash)) {
        fail('csrf_invalid', 'Current buyer CSRF is required.', 403);
      }
    }
    return { provider: 'whop', subject: row.subject, accountId: row.account_id, expiresAt: new Date(row.expires_at).toISOString() };
  }
  return Object.freeze({ configured, ready, handleStart, maybeHandleCallback, portalSession, verify, verifyCsrf, authenticate,
    beginPaymentMethodConsent, paymentMethodStatus, createPaymentMethodSetup, completePaymentMethodSetup,
    currentMethodForSubscription: paymentMethods.currentMethodForSubscription, pinRenewalMethod: paymentMethods.pinRenewalMethod });
}
export default createCustomerPortalWhopAuth;
