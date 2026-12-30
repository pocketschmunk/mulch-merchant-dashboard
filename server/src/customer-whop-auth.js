import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { Vault } from '@mulch/merchant-fees/src/vault.js';
import { AppError, fail, object, readBody, send, uuid } from './security.js';
import { premium } from './validation.js';
import { customerSubscriptionTerms } from './customer-subscriptions.js';
import { openOrderSnapshot } from './shopper-order-contract.js';
import { customerOAuthCallbackIssue, validCustomerOAuthCode } from './customer-oauth-callback.js';
import { customerNativeRequest, CustomerNativeRequestError } from './customer-native-request.js';

const ALLOWED_ORIGINS = new Set([
  'https://mulch-merchant-dashboard.onrender.com',
  'https://app.mulchcheckout.com',
]);
const APP = 'app_kvKMQEHEskWmPe';
const PARENT = 'biz_9mMz04b8KEJcd7', API = 'https://api.whop.com', VERSION = '2026-11-23-3';
const COOKIE = '__Host-mulch-customer-auth', SCOPE = 'openid member:payment_methods:use';
const PATH = /^\/api\/customer-auth\/checkouts\/([0-9a-f-]{36})\/offers\/([0-9a-f-]{36})\/(prepare|start|session|setup)$/i;
const SETUP = /^\/api\/customer-auth\/setups\/([0-9a-f-]{36})$/i;
// Only an explicit token-endpoint grant is setup-scope evidence. Requested scopes,
// an authorize redirect, userinfo, or an unverified browser/JWT claim are not.
const grantedScopes = value => value === undefined ? [] : typeof value === 'string' && value.length <= 8000
  && (value === '' || /^[\x21\x23-\x5b\x5d-\x7e]+(?: [\x21\x23-\x5b\x5d-\x7e]+)*$/.test(value))
  ? [...new Set(value.split(' ').filter(Boolean))] : null;
export const isCustomerWhopAuthPublicPath = p => typeof p === 'string' && (PATH.test(p) || SETUP.test(p)
  || p === '/api/customer-auth/callback' || p === '/api/customer-auth/logout');
const tables = ['mulch_customer_auth_flows', 'mulch_customer_auth_sessions', 'mulch_customer_setup_intents'];
const columns = [
  'id store_id owner_id checkout_id offer_id account_id shop_id shop_domain app_id cookie_hash csrf_hash capability_hash state_hash nonce_hash private_ciphertext created_at expires_at started_at consumed_at',
  'id flow_id store_id owner_id checkout_id offer_id account_id shop_id shop_domain app_id subject cookie_hash csrf_hash capability_hash private_ciphertext created_at expires_at revoked_at',
  'id session_id store_id owner_id checkout_id offer_id account_id subject request_id request_hash terms_hash accepted_at allow_off_session native_id member_id payment_method_id idempotency_key api_date return_url state submitted_at read_count created_at updated_at'
].map(s => s.split(' '));
const sha = s => createHash('sha256').update(s).digest('hex');
const secret = () => randomBytes(32).toString('base64url');
const token = s => typeof s === 'string' && /^[A-Za-z0-9_-]{43}$/.test(s);
const prefix = (s, p) => typeof s === 'string' && new RegExp(`^${p}_[A-Za-z0-9]{1,100}$`).test(s);
const equal = (a, b) => typeof a === 'string' && typeof b === 'string' && /^[a-f0-9]{64}$/.test(a) && /^[a-f0-9]{64}$/.test(b)
  && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
const canonical = v => Array.isArray(v) ? v.map(canonical) : v && typeof v === 'object'
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])])) : v;
const digest = v => sha(JSON.stringify(canonical(v)));
const time = v => new Date(v).getTime();
const denied = () => fail('customer_auth_required', 'Current customer access is required.', 401);
const conflict = () => fail('customer_auth_binding_changed', 'Customer checkout binding changed.', 409);
const unavailable = () => fail('customer_auth_unavailable', 'Customer authentication configuration or schema is unavailable.', 503);
const cleanPage = r => `/customer-subscriptions/checkouts/${r.checkout_id}/offers/${r.offer_id}`;
const CALLBACK_REASONS = Object.freeze({
  callback_shape_invalid: 'Whop returned an invalid sign-in response. Start a new sign-in from the subscription page.',
  provider_authorization_error: 'Whop did not complete authorization. Return to the subscription page to start a new sign-in.',
  unsupported_callback_authority: 'Whop returned an unsupported authorization response. No customer session was created.',
  state_invalid: 'The returned sign-in state did not match this attempt. Start a new sign-in from the subscription page.',
  code_invalid: 'Whop did not return a valid authorization code. Start a new sign-in from the subscription page.',
  state_cookie_missing: 'The browser sign-in cookie was not returned. Start sign-in from the subscription page and finish in that same browser.',
  state_cookie_invalid: 'The browser sign-in cookie was invalid. Start a new sign-in from the subscription page in the same browser.',
  flow_expired_or_used: 'This browser has no matching live sign-in attempt, or it expired or was already used. Start a new sign-in from the subscription page.',
  flow_not_started: 'This sign-in attempt was not started. Use Sign in with Whop on the subscription page.',
  flow_binding_invalid: 'This sign-in attempt could not be verified. Start a new sign-in from the subscription page.',
  token_response_invalid: 'Whop did not return a valid sign-in token response. No customer session was created.',
  native_identity_invalid: 'Whop did not verify a customer identity. No customer session was created.',
  session_expired: 'The returned customer authorization expired. Start a new sign-in from the subscription page.'
});
function callbackDenied(reason) {
  // Fixed reason codes only: never log URLs, parameters, cookies or provider data.
  console.warn(JSON.stringify({ event: 'customer_checkout_sign_in_rejected', reason }));
  fail('customer_auth_required', CALLBACK_REASONS[reason], 401, { reason });
}
const terminal = s => ['succeeded', 'canceled', 'review', 'rejected'].includes(s);

/** Optional public PKCE controller. No constructor I/O, refresh rotation, charges,
 * provider retries, automatic installation or background work. subscriptionTerms,
 * if supplied, is a SERVER getter(checkoutId,offerId,checkoutToken)->{terms,termsHash}.
 * Otherwise terms are recomputed from the original encrypted checkout snapshot. */
export function createCustomerWhopAuth({ pool, models, env = {}, shopperCheckout, authority, subscriptionTerms,
  fetcher = globalThis.fetch } = {}) {
  const settings = Object.freeze({ ...env }), key = settings.MULCH_CUSTOMER_AUTH_KEY;
  const isolated = /^[a-fA-F0-9]{64}$/.test(key || '') && !/^0{64}$/.test(key)
    && Object.entries(settings).filter(([k]) => k === 'PAYLOAD_ENCRYPTION_KEY' || /SESSION|ENGAGEMENT/.test(k))
      .every(([, v]) => typeof v !== 'string' || v.toLowerCase() !== key.toLowerCase());
  const readKey = settings.MULCH_CUSTOMER_SUBSCRIPTIONS_WHOP_API_KEY;
  const readerConfigured = typeof readKey === 'string' && /^[\x21-\x7e]{1,8000}$/.test(readKey)
    && !['WHOP_API_KEY', 'MULCH_MERCHANT_WHOP_API_KEY', 'MULCH_BILLING_API_KEY'].some(k => readKey === settings[k]);
  const appOrigin = ALLOWED_ORIGINS.has(settings.APP_ORIGIN) ? settings.APP_ORIGIN : null;
  const configured = settings.MULCH_CUSTOMER_AUTH_ENABLED === 'yes' && settings.MULCH_CUSTOMER_OAUTH_APP_ID === APP
    && !!appOrigin && isolated && !!pool?.query && !!pool?.connect && !!models?.storeRow
    && /^[a-fA-F0-9]{64}$/.test(settings.PAYLOAD_ENCRYPTION_KEY || '') && !/^0{64}$/.test(settings.PAYLOAD_ENCRYPTION_KEY)
    && typeof shopperCheckout?.authorize === 'function' && typeof authority?.context === 'function'
    && typeof authority?.withStore === 'function' && typeof fetcher === 'function'
    && (subscriptionTerms === undefined || typeof subscriptionTerms === 'function')
    && (!readKey || readerConfigured);
  const vault = configured ? new Vault(key) : null;
  const portalIdentities = new WeakMap();
  const nativeOutcomes = new WeakMap();
  async function ready() {
    if (!configured) return false;
    try {
      const result = await pool.query(`SELECT EXISTS(SELECT 1 FROM mulch_schema_migrations WHERE version=17)
        AND EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid=to_regclass('mulch_customer_setup_intents')
        AND tgname='mulch_customer_setup_immutable' AND tgenabled='O')
        AND EXISTS(SELECT 1 FROM mulch_schema_migrations WHERE version=31)
        AND EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid=to_regclass('mulch_customer_setup_outcomes')
        AND tgname='mulch_customer_setup_outcome_immutable' AND tgenabled='O') AS ready`);
      if (result.rows[0]?.ready !== true) return false;
      const attrs = (await pool.query(`SELECT c.relname AS table_name,a.attname AS column_name,
        format_type(a.atttypid,a.atttypmod) AS type,a.attnotnull AS required FROM pg_attribute a
        JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname=current_schema() AND c.relname=ANY($1::text[]) AND a.attnum>0 AND NOT a.attisdropped`, [tables])).rows;
      return tables.every((name, i) => {
        const found = attrs.filter(a => a.table_name === name);
        return found.length === columns[i].length && columns[i].every(column => {
          const a = found.find(v => v.column_name === column);
          const type = ['id', 'store_id', 'owner_id', 'checkout_id', 'offer_id', 'flow_id', 'session_id', 'request_id', 'idempotency_key'].includes(column)
            ? 'uuid' : column.endsWith('_at') ? 'timestamp with time zone' : column === 'read_count' ? 'integer' : column === 'allow_off_session' ? 'boolean' : 'text';
          const nullable = [['state_hash', 'nonce_hash', 'started_at', 'consumed_at'], ['revoked_at'], ['native_id', 'member_id', 'payment_method_id', 'submitted_at']][i];
          return a?.type === type && a.required === !nullable.includes(column);
        });
      });
    } catch { return false; }
  }
  async function requireReady() { if (!(await ready())) unavailable(); }
  async function transaction(work) {
    const client = await pool.connect();
    try { await client.query('BEGIN'); await client.query("SET LOCAL lock_timeout='5s'"); const value = await work(client); await client.query('COMMIT'); return value; }
    catch (e) { try { await client.query('ROLLBACK'); } catch {} throw e; } finally { client.release(); }
  }
  async function insert(db, table, row) {
    const keys = Object.keys(row);
    return (await db.query(`INSERT INTO ${table}(${keys.join(',')}) VALUES(${keys.map((_, i) => `$${i + 1}`).join(',')}) RETURNING *`, keys.map(k => row[k]))).rows[0];
  }
  function cookie(req) {
    const values = (req.headers.cookie || '').split(';').map(s => s.trim()).filter(s => s.startsWith(`${COOKIE}=`));
    if (values.length !== 1 || !token(values[0].slice(COOKIE.length + 1))) return null;
    return sha(values[0].slice(COOKIE.length + 1));
  }
  function setCookie(res, value, seconds) { res.setHeader('Set-Cookie', `${COOKIE}=${value}; Max-Age=${seconds}; Path=/; HttpOnly; Secure; SameSite=Lax`); }
  function origin(req) { if (req.headers.origin !== appOrigin) fail('csrf_invalid', 'Exact application origin required.', 403); }
  function privateData(row, kind) { try { return vault.open(row.private_ciphertext, `mulch-customer-${kind}:${row.id}`); } catch { denied(); } }
  function csrf(req, row) { if (!token(req.headers['x-mulch-customer-csrf']) || !equal(sha(req.headers['x-mulch-customer-csrf']), row.csrf_hash)) fail('csrf_invalid', 'Current customer CSRF required.', 403); }
  async function byCookie(req, kind) {
    const hash = cookie(req); if (!hash) return null;
    const row = (await pool.query(`SELECT * FROM mulch_customer_auth_${kind === 'flow' ? 'flows' : 'sessions'} WHERE cookie_hash=$1`, [hash])).rows[0];
    return row && Number.isFinite(time(row.expires_at)) && time(row.expires_at) > Date.now()
      && !(kind === 'flow' ? row.consumed_at : row.revoked_at) ? row : null;
  }
  async function fresh(row, checkout, ownership) {
    checkout ??= (await pool.query('SELECT * FROM mulch_shopper_checkouts WHERE id=$1', [row.checkout_id])).rows[0];
    if (!checkout || checkout.id !== row.checkout_id || checkout.store_id !== row.store_id || checkout.owner_id !== row.owner_id
      || checkout.account_id !== row.account_id || checkout.shop_id !== row.shop_id
      || !equal(checkout.capability_hash, row.capability_hash) || time(checkout.capability_expires_at) <= Date.now()
      || !Number.isFinite(time(checkout.capability_expires_at)) || row.app_id !== APP || row.account_id === PARENT || !prefix(row.account_id, 'biz')) conflict();
    const snapshot = openOrderSnapshot(checkout, settings.PAYLOAD_ENCRYPTION_KEY);
    if (snapshot.binding.shopDomain !== row.shop_domain) conflict();
    const context = ownership ?? await authority.context(row.store_id), model = await models.storeRow(row.owner_id, row.store_id);
    for (const s of [context.row, model]) {
      premium(s?.plan);
      if (s.id !== row.store_id || s.owner_id !== row.owner_id || s.shop_domain !== row.shop_domain || s.consent !== true) conflict();
    }
    const check = current => {
      const b = current.binding, s = current.row;
      if (s?.id !== row.store_id || s.owner_id !== row.owner_id || s.shop_domain !== row.shop_domain || s.consent !== true
        || b?.storeId !== row.store_id || b.ownerId !== row.owner_id || b.accountId !== row.account_id || b.shopId !== row.shop_id
        || b.shopDomain !== row.shop_domain || b.parentAccountId !== PARENT || !Number.isFinite(b.expiresAt) || b.expiresAt <= Date.now()) conflict();
      if (['storeId', 'ownerId', 'shopDomain', 'shopId', 'parentAccountId', 'accountId', 'email', 'registeredCountry'].some(k => b[k] !== snapshot.binding[k])) conflict();
      premium(s.plan);
    };
    if (ownership) {
      // Server-only context from the concrete payer's current ownership guard.
      // That guard already revalidated native ownership under its Shopify lock;
      // taking another lock here is not reentrant and would strand the payment.
      if (ownership.user?.id !== row.owner_id || ownership.native?.shop !== row.shop_domain
        || ownership.native.shopId !== row.shop_id || typeof ownership.native.read !== 'function'
        || typeof ownership.assertCurrent !== 'function' || !Number.isFinite(ownership.native.deadline)
        || ownership.native.deadline <= Date.now()) conflict();
      check(ownership);
    } else await authority.withStore(row.store_id, async scope => check(await scope.assertCurrent()));
  }
  async function native(path, credential, body, idempotencyKey, version = VERSION) {
    try {
      const { result, outcome } = await customerNativeRequest({ fetcher, path, credential, body, idempotencyKey, version });
      nativeOutcomes.set(result, outcome); return result;
    } catch (error) {
      if (error instanceof CustomerNativeRequestError) {
        const operation = path === '/api/v1/setup_intents' ? 'setup_create'
          : path.startsWith('/api/v1/setup_intents/') ? 'setup_read'
          : path === '/api/v1/accounts/me' ? 'reader_identity'
          : path === '/oauth/token' ? 'token_exchange' : path === '/oauth/userinfo' ? 'user_identity' : 'token_revoke';
        console.warn(JSON.stringify({ event: 'customer_whop_request_failed', operation, ...error.outcome }));
        throw error;
      }
      unavailable();
    }
  }
  async function verifySession(req, expected, ownership) {
    const row = await byCookie(req, 'session'); if (!row || !prefix(row.subject, 'user')) denied();
    if (expected && (row.store_id !== expected.storeId || (expected.accountId !== undefined && row.account_id !== expected.accountId))) denied();
    await fresh(row, undefined, ownership); const data = privateData(row, 'session');
    if (!token(data.csrf) || !equal(sha(data.csrf), row.csrf_hash) || typeof data.accessToken !== 'string') denied();
    const info = await native('/oauth/userinfo', data.accessToken);
    if (info.sub !== row.subject || time(row.expires_at) <= Date.now()) denied();
    if (ownership) await fresh(row, undefined, ownership);
    // Revocation/expiry/session replacement during provider IO is authoritative.
    const current = await byCookie(req, 'session');
    if (!current || current.id !== row.id || current.private_ciphertext !== row.private_ciphertext
      || ['subject','account_id','store_id','owner_id','checkout_id','offer_id','csrf_hash','capability_hash'].some(k => current[k] !== row[k])
      || time(current.expires_at) !== time(row.expires_at)) denied();
    return { row, data };
  }
  function checkCapability(req, row) {
    const cap = req.headers['x-mulch-checkout-token'];
    if (cap !== undefined && (!token(cap) || !equal(sha(cap), row.capability_hash))) denied();
  }
  async function authenticate(req, expected) {
    await requireReady(); if (!expected?.storeId || !expected.accountId) denied();
    const { row } = await verifySession(req, expected);
    if (req.method !== 'GET') { origin(req); csrf(req, row); }
    checkCapability(req, row);
    return { provider: 'whop', subject: row.subject, accountId: row.account_id, expiresAt: new Date(row.expires_at).toISOString() };
  }
  // Private composition only: no HTTP route accepts an ownership context or
  // browser-selected identity. Keep the real cookie, encrypted session, native
  // userinfo, exact checkout/offer, capability, origin and CSRF checks live.
  async function authenticateForCheckout(req, expected, ownership) {
    await requireReady();
    if (req.method !== 'POST' || !expected?.storeId || !expected.accountId || !expected.checkoutId
      || !expected.offerId || !prefix(expected.subject, 'user') || !ownership) denied();
    const { row } = await verifySession(req, expected, ownership);
    if (row.checkout_id !== expected.checkoutId || row.offer_id !== expected.offerId || row.subject !== expected.subject) denied();
    origin(req); csrf(req, row);
    if (!token(req.headers['x-mulch-checkout-token'])) denied();
    checkCapability(req, row);
    return { provider: 'whop', subject: row.subject, accountId: row.account_id, expiresAt: new Date(row.expires_at).toISOString() };
  }
  async function portalProof(req, expected) {
    await requireReady(); object(expected, ['storeId'], ['storeId']); uuid(expected.storeId);
    const session = await verifySession(req, expected); checkCapability(req, session.row); return session;
  }
  // Server-only identity bridge. No portal session is issued here; the portal must
  // separately require its current explicit consent before creating that session.
  async function verify(req, expected) {
    const { row } = await portalProof(req, expected);
    const identity = Object.freeze({ verified: true, storeId: row.store_id, customerId: row.subject,
      expiresAt: new Date(row.expires_at).toISOString() });
    portalIdentities.set(identity, { req, sessionId: row.id, cookieHash: row.cookie_hash, accountId: row.account_id });
    return identity;
  }
  async function verifyCsrf(req, identity) {
    try {
      const proof = identity && typeof identity === 'object' ? portalIdentities.get(identity) : null;
      if (!proof || proof.req !== req || !equal(cookie(req), proof.cookieHash)) return false;
      const { row } = await portalProof(req, { storeId: identity.storeId });
      if (row.id !== proof.sessionId || row.account_id !== proof.accountId || row.subject !== identity.customerId
        || new Date(row.expires_at).toISOString() !== identity.expiresAt) return false;
      origin(req); csrf(req, row); return true;
    } catch { return false; }
  }
  async function portalSession(req, expected) {
    const { row, data } = await portalProof(req, expected);
    return { authenticated: true, csrfToken: data.csrf, expiresAt: new Date(row.expires_at).toISOString() };
  }
  async function checkoutScope(req, id, offerId) {
    uuid(id); uuid(offerId); const cap = req.headers['x-mulch-checkout-token']; if (!token(cap)) denied();
    const c = await shopperCheckout.authorize(id, cap);
    const snapshot = openOrderSnapshot(c, settings.PAYLOAD_ENCRYPTION_KEY);
    const binding = { store_id: c.store_id, owner_id: c.owner_id, checkout_id: id, offer_id: offerId,
      account_id: c.account_id, shop_id: c.shop_id, shop_domain: snapshot.binding.shopDomain, app_id: APP, capability_hash: sha(cap) };
    await fresh(binding, c);
    const offer = (await pool.query("SELECT * FROM mulch_app_resources WHERE id=$1 AND store_id=$2 AND kind='subscription-rule'", [offerId, c.store_id])).rows[0];
    if (!offer || offer.id !== offerId || offer.store_id !== c.store_id || offer.kind !== 'subscription-rule' || offer.status !== 'active') conflict();
    return { binding, c, offer, cap };
  }
  function match(row, scope) { if (Object.keys(scope.binding).some(k => row[k] !== scope.binding[k])) denied(); }
  async function sessionFor(req, scope) { const value = await verifySession(req, { storeId: scope.binding.store_id, accountId: scope.binding.account_id }); match(value.row, scope); return value; }
  async function terms(scope) {
    const offer = (await pool.query("SELECT * FROM mulch_app_resources WHERE id=$1 AND store_id=$2 AND kind='subscription-rule'", [scope.offer.id, scope.c.store_id])).rows[0];
    const value = subscriptionTerms ? await subscriptionTerms(scope.c.id, scope.offer.id, scope.cap)
      : { terms: customerSubscriptionTerms(offer, scope.c, openOrderSnapshot(scope.c, settings.PAYLOAD_ENCRYPTION_KEY)) };
    if (!value?.terms || value.terms.storeId !== scope.c.store_id || value.terms.initialCheckoutId !== scope.c.id || value.terms.offerId !== scope.offer.id
      || (value.termsHash && !equal(value.termsHash, digest(value.terms)))) conflict();
    return digest(value.terms);
  }
  async function recovery(session) {
    const r = session.row;
    const found = (await pool.query(`SELECT * FROM mulch_customer_setup_intents WHERE checkout_id=$1 AND offer_id=$2 AND subject=$3`, [r.checkout_id, r.offer_id, r.subject])).rows[0];
    return found && found.store_id === r.store_id && found.owner_id === r.owner_id && found.account_id === r.account_id ? { setupId: found.id } : {};
  }
  const dto = (row, clientSecret) => ({ setupId: row.id, termsHash: row.terms_hash, status: ['reserved', 'submitting'].includes(row.state) ? 'unknown' : row.state,
    ...(row.state === 'succeeded' ? { nativeSetupIntentId: row.native_id } : {}),
    ...(row.state === 'requires_action' && clientSecret ? { clientSecret } : {}) });
  const failureReason = outcome => outcome?.kind === 'http_error'
    ? outcome.httpStatus >= 400 && outcome.httpStatus < 500 ? 'provider_refused' : 'provider_unavailable'
    : ['timeout', 'transport_error'].includes(outcome?.kind) ? 'provider_unavailable' : 'response_invalid';
  const failureReasons = new Set(['provider_refused', 'provider_unavailable', 'response_invalid', 'identity_mismatch', 'method_unverified', 'evidence_unavailable']);
  async function retainOutcome(row, outcome, reason) {
    const evidence = { ...outcome, ...(reason ? { reason } : {}) };
    // Only fixed classifications and sanitized native fields, never request bodies,
    // credentials, confirmation tokens, client secrets or provider messages.
    console.warn(JSON.stringify({ event: 'customer_saved_setup_outcome', setupId: row.id, ...evidence }));
    await pool.query('INSERT INTO mulch_customer_setup_outcomes(setup_id,outcome) VALUES($1,$2) ON CONFLICT DO NOTHING', [row.id, JSON.stringify(evidence)]);
  }
  async function setupDto(row, clientSecret) {
    const value = dto(row, clientSecret);
    if (!['unknown', 'reserved', 'submitting', 'review', 'rejected'].includes(row.state)) return value;
    const stored = (await pool.query('SELECT outcome FROM mulch_customer_setup_outcomes WHERE setup_id=$1', [row.id])).rows[0];
    let reason = 'evidence_unavailable';
    try { const evidence = JSON.parse(stored?.outcome); if (failureReasons.has(evidence.reason)) reason = evidence.reason; } catch {}
    return { ...value, failureReason: reason, canCheckStatus: !!row.native_id && !terminal(row.state) && row.read_count < 12 };
  }
  async function accept(row, result, creating = false) {
    let state = result.status, id = result.id, member = null, method = null;
    let reason;
    if (!prefix(id, 'sint') || (row.native_id && id !== row.native_id) || result.account_id !== row.account_id || result.user?.id !== row.subject) {
      state = 'review'; id = row.native_id; reason = 'identity_mismatch';
    } else if (!['succeeded', 'processing', 'requires_action', 'canceled'].includes(state)) { state = 'review'; reason = 'response_invalid'; }
    if (state === 'succeeded') {
      if (result.payment_method_type !== 'card' || !prefix(result.member_id, 'mber') || !prefix(result.payment_method_id, 'payt')) { state = 'review'; reason = 'method_unverified'; }
      else { member = result.member_id; method = result.payment_method_id; }
    }
    if (creating) await retainOutcome(row, nativeOutcomes.get(result), reason);
    const clientSecret = state === 'requires_action' && typeof result.client_secret === 'string'
      && /^[A-Za-z0-9_.:-]{1,2000}$/.test(result.client_secret) ? result.client_secret : undefined;
    const saved = (await pool.query(`UPDATE mulch_customer_setup_intents SET state=$2,native_id=COALESCE(native_id,$3),
      member_id=COALESCE(member_id,$4),payment_method_id=COALESCE(payment_method_id,$5),updated_at=clock_timestamp()
      WHERE id=$1 AND state NOT IN ('succeeded','canceled','review','rejected') RETURNING *`, [row.id, state, id || null, member, method])).rows[0];
    return setupDto(saved ?? (await pool.query('SELECT * FROM mulch_customer_setup_intents WHERE id=$1', [row.id])).rows[0], clientSecret);
  }
  async function setup(req, scope, input) {
    object(input, ['requestId', 'termsHash', 'confirmationToken', 'accepted', 'allowOffSession'], ['requestId', 'termsHash', 'confirmationToken', 'accepted', 'allowOffSession']);
    uuid(input.requestId);
    if (input.accepted !== true || input.allowOffSession !== true || !prefix(input.confirmationToken, 'ctok')) fail('customer_setup_consent_required', 'Explicit saved-method consent required.', 400);
    const session = await sessionFor(req, scope); csrf(req, session.row);
    if (!Array.isArray(session.data.scopes) || SCOPE.split(' ').some(s => !session.data.scopes.includes(s))) {
      fail('customer_setup_scope_required', 'Native openid and member:payment_methods:use authorization is required to save a method. Sign in again with the setup scope.', 403);
    }
    if (!equal(input.termsHash, await terms(scope))) fail('customer_setup_terms_changed', 'Accept current server terms.', 409);
    const requestHash = digest({ input, ...scope.binding, subject: session.row.subject });
    const reserved = await transaction(async db => {
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`customer-setup:${scope.c.store_id}:${session.row.subject}:${input.requestId}`]);
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`customer-setup:${scope.c.id}:${scope.offer.id}:${session.row.subject}`]);
      const old = (await db.query(`SELECT * FROM mulch_customer_setup_intents WHERE (store_id=$1 AND subject=$2 AND request_id=$3)
        OR (checkout_id=$4 AND offer_id=$5 AND subject=$2)`, [scope.c.store_id, session.row.subject, input.requestId, scope.c.id, scope.offer.id])).rows[0];
      if (old) { if (!equal(old.request_hash, requestHash)) conflict(); return { row: old, created: false }; }
      const row = await insert(db, tables[2], { id: randomUUID(), session_id: session.row.id, store_id: scope.c.store_id, owner_id: scope.c.owner_id,
        checkout_id: scope.c.id, offer_id: scope.offer.id, account_id: scope.c.account_id, subject: session.row.subject, request_id: input.requestId,
        request_hash: requestHash, terms_hash: input.termsHash, allow_off_session: true, idempotency_key: randomUUID(), api_date: VERSION,
        return_url: appOrigin + cleanPage(scope.binding), state: 'reserved' });
      return { row, created: true };
    });
    if (!reserved.created) return setupDto(reserved.row); // Including a pre-marker crash: never resubmit on replay.
    await fresh(session.row); if (time(session.row.expires_at) <= Date.now() || !equal(input.termsHash, await terms(scope))) conflict();
    const row = (await pool.query(`UPDATE mulch_customer_setup_intents SET state='submitting',submitted_at=clock_timestamp(),updated_at=clock_timestamp()
      WHERE id=$1 AND state='reserved' AND submitted_at IS NULL RETURNING *`, [reserved.row.id])).rows[0];
    if (!row) return setupDto(reserved.row); // Marker COMMITTED before the single network POST.
    let result;
    try { result = await native('/api/v1/setup_intents', session.data.accessToken, { account_id: row.account_id, currency: 'usd',
      confirmation_token: input.confirmationToken, return_url: row.return_url, metadata: { mulch_setup_id: row.id } }, row.idempotency_key); }
    catch (error) {
      const outcome = error instanceof CustomerNativeRequestError ? error.outcome : { version: 1, kind: 'transport_error' };
      await retainOutcome(row, outcome, failureReason(outcome));
      const unknown = (await pool.query("UPDATE mulch_customer_setup_intents SET state='unknown',updated_at=clock_timestamp() WHERE id=$1 AND state='submitting' RETURNING *", [row.id])).rows[0]; return setupDto(unknown ?? row);
    }
    if (!prefix(result.id, 'sint')) {
      await retainOutcome(row, { ...nativeOutcomes.get(result), kind: 'missing_setup_id' }, 'response_invalid');
      const unknown = (await pool.query("UPDATE mulch_customer_setup_intents SET state='unknown',updated_at=clock_timestamp() WHERE id=$1 AND state='submitting' RETURNING *", [row.id])).rows[0]; return setupDto(unknown ?? row);
    }
    return accept(row, result, true);
  }
  async function readSetup(req, id) {
    uuid(id); const row = (await pool.query('SELECT * FROM mulch_customer_setup_intents WHERE id=$1', [id])).rows[0]; if (!row) denied();
    const scope = await checkoutScope(req, row.checkout_id, row.offer_id), session = await sessionFor(req, scope);
    if (row.subject !== session.row.subject || row.account_id !== session.row.account_id || row.store_id !== session.row.store_id || row.owner_id !== session.row.owner_id) denied();
    if (!row.native_id || terminal(row.state)) return setupDto(row);
    // The reader is intentionally independent of buyer OAuth and every app key.
    // Verify the exact root on every read before touching a child setup or budget.
    try {
      if (!readerConfigured) return { ...dto(row), failureReason: 'provider_unavailable', canCheckStatus: false };
      const parent = await native('/api/v1/accounts/me', readKey, undefined, undefined, '2026-12-01');
      if (parent.id !== PARENT) return { ...dto(row), failureReason: 'identity_mismatch', canCheckStatus: false };
    } catch { return { ...dto(row), failureReason: 'provider_unavailable', canCheckStatus: false }; }
    const claimed = (await pool.query(`UPDATE mulch_customer_setup_intents SET read_count=read_count+1,updated_at=clock_timestamp()
      WHERE id=$1 AND read_count<12 AND native_id IS NOT NULL AND state NOT IN ('succeeded','canceled','review','rejected') RETURNING *`, [id])).rows[0];
    if (!claimed) return { ...dto(row), failureReason: 'provider_unavailable', canCheckStatus: false };
    try { return await accept(claimed, await native(`/api/v1/setup_intents/${row.native_id}`, readKey)); }
    catch (error) { return { ...dto(claimed), failureReason: failureReason(error instanceof CustomerNativeRequestError ? error.outcome : null), canCheckStatus: false }; } // READ ONLY; stop this failed check, never POST.
  }
  async function callback(req, res, url) {
    const issue = customerOAuthCallbackIssue(url, req.method); if (issue) callbackDenied(issue);
    const state = url.searchParams.get('state'), code = url.searchParams.get('code');
    if (!token(state)) callbackDenied('state_invalid');
    if (!validCustomerOAuthCode(code)) callbackDenied('code_invalid');
    if (!cookie(req)) {
      const present = typeof req.headers.cookie === 'string' && req.headers.cookie.split(';').some(s => s.trim().startsWith(`${COOKIE}=`));
      callbackDenied(present ? 'state_cookie_invalid' : 'state_cookie_missing');
    }
    const flow = await byCookie(req, 'flow'); if (!flow) callbackDenied('flow_expired_or_used');
    if (!flow.started_at) callbackDenied('flow_not_started');
    if (!equal(flow.state_hash, sha(state))) callbackDenied('state_invalid');
    await fresh(flow);
    const consumed = await transaction(async db => (await db.query(`UPDATE mulch_customer_auth_flows SET consumed_at=clock_timestamp()
      WHERE id=$1 AND cookie_hash=$2 AND state_hash=$3 AND consumed_at IS NULL AND expires_at>clock_timestamp() RETURNING *`, [flow.id, cookie(req), flow.state_hash])).rows[0]);
    if (!consumed) callbackDenied('flow_expired_or_used'); // Committed consumption BEFORE exchange; never retry this code.
    const data = privateData(consumed, 'flow');
    if (!token(data.verifier) || !equal(sha(data.state || ''), consumed.state_hash) || !equal(sha(data.nonce || ''), consumed.nonce_hash)) callbackDenied('flow_binding_invalid');
    const tokenAt = Date.now();
    const result = await native('/oauth/token', null, { grant_type: 'authorization_code', code,
      redirect_uri: `${appOrigin}/api/customer-auth/callback`, client_id: APP, code_verifier: data.verifier });
    const scopes = grantedScopes(result.scope);
    if (typeof result.token_type !== 'string' || result.token_type.toLowerCase() !== 'bearer' || typeof result.access_token !== 'string' || !/^[\x21-\x7e]{1,8000}$/.test(result.access_token)
      || !Number.isFinite(result.expires_in) || result.expires_in <= 0 || scopes === null) callbackDenied('token_response_invalid');
    const info = await native('/oauth/userinfo', result.access_token); if (!prefix(info.sub, 'user')) callbackDenied('native_identity_invalid');
    await fresh(consumed); const id = randomUUID(), value = secret(), sessionCsrf = secret();
    const expires = new Date(tokenAt + Math.min(3600, result.expires_in) * 1000).toISOString(); if (time(expires) <= Date.now()) callbackDenied('session_expired');
    await insert(pool, tables[1], { id, flow_id: consumed.id, store_id: consumed.store_id, owner_id: consumed.owner_id, checkout_id: consumed.checkout_id,
      offer_id: consumed.offer_id, account_id: consumed.account_id, shop_id: consumed.shop_id, shop_domain: consumed.shop_domain, app_id: APP,
      subject: info.sub, cookie_hash: sha(value), csrf_hash: sha(sessionCsrf), capability_hash: consumed.capability_hash, expires_at: expires,
      private_ciphertext: vault.seal({ csrf: sessionCsrf, accessToken: result.access_token, scopes,
        ...(typeof result.refresh_token === 'string' && result.refresh_token.length <= 8000 ? { refreshToken: result.refresh_token } : {}) }, `mulch-customer-session:${id}`) });
    setCookie(res, value, Math.max(1, Math.floor((time(expires) - Date.now()) / 1000)));
    res.writeHead(303, { Location: cleanPage(consumed), 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' }); res.end();
  }
  async function handle(req, res, url) {
    if (!isCustomerWhopAuthPublicPath(url.pathname)) return false;
    try {
      await requireReady();
      if (url.pathname === '/api/customer-auth/callback') { await callback(req, res, url); return true; }
      if (url.search) fail('invalid_input', 'Query parameters are not accepted.', 400);
      if (req.method !== 'GET') origin(req);
      if (typeof shopperCheckout.rateLimit === 'function') await shopperCheckout.rateLimit(`customer-auth:${req.socket?.remoteAddress || 'unknown'}`, req.method === 'GET' ? 120 : 20, 60);
      if (url.pathname === '/api/customer-auth/logout' && req.method === 'GET') {
        const row = await byCookie(req, 'session');
        if (!row) { send(res, 200, { logoutAvailable: false }); return true; }
        // Logout discovery is not identity or checkout authority; never freshen it.
        if (row.app_id !== APP || !prefix(row.subject, 'user')) denied();
        const data = privateData(row, 'session');
        if (!token(data?.csrf) || !equal(sha(data.csrf), row.csrf_hash)) denied();
        send(res, 200, { logoutAvailable: true, csrf: data.csrf }); return true;
      }
      if (url.pathname === '/api/customer-auth/logout' && req.method === 'POST') {
        object(await readBody(req), []); const row = await byCookie(req, 'session'); if (!row) denied(); csrf(req, row);
        await pool.query('UPDATE mulch_customer_auth_sessions SET revoked_at=clock_timestamp() WHERE id=$1 AND revoked_at IS NULL', [row.id]);
        setCookie(res, '', 0); const data = privateData(row, 'session');
        try { await native('/oauth/revoke', null, { token: data.refreshToken || data.accessToken, client_id: APP }); } catch {} // Local revoke is authoritative, best effort ONCE.
        send(res, 200, { signedIn: false }); return true;
      }
      const get = SETUP.exec(url.pathname); if (get && req.method === 'GET') { send(res, 200, await readSetup(req, get[1])); return true; }
      const path = PATH.exec(url.pathname); if (!path || (path[3] === 'session' ? req.method !== 'GET' : req.method !== 'POST')) denied();
      const scope = await checkoutScope(req, path[1], path[2]);
      const input = req.method === 'POST' ? await readBody(req) : null;
      if (path[3] === 'setup') { const result = await setup(req, scope, input); send(res, ['unknown', 'processing', 'requires_action'].includes(result.status) ? 202 : 200, result); return true; }
      if (input) object(input, []);
      const saved = await byCookie(req, 'session');
      if (saved) {
        const session = await sessionFor(req, scope);
        if (path[3] === 'start') csrf(req, session.row);
        if (path[3] === 'start') fail('customer_already_signed_in', 'Customer is already signed in.', 409);
        send(res, 200, { signedIn: true, csrf: session.data.csrf, checkoutId: path[1], offerId: path[2], ...await recovery(session) }); return true;
      }
      let flow = await byCookie(req, 'flow');
      if (flow) match(flow, scope);
      if (!flow && path[3] === 'prepare') {
        const id = randomUUID(), value = secret(), flowCsrf = secret();
        flow = await insert(pool, tables[0], { id, ...scope.binding, cookie_hash: sha(value), csrf_hash: sha(flowCsrf),
          expires_at: new Date(Date.now() + 600000).toISOString(), private_ciphertext: vault.seal({ csrf: flowCsrf }, `mulch-customer-flow:${id}`) });
        setCookie(res, value, 600);
      }
      if (!flow && path[3] === 'session') { send(res, 200, { signedIn: false, csrf: '', checkoutId: path[1], offerId: path[2] }); return true; }
      if (!flow) denied();
      let data = privateData(flow, 'flow'); if (!token(data.csrf) || !equal(sha(data.csrf), flow.csrf_hash)) denied();
      if (path[3] !== 'start') { send(res, 200, { signedIn: false, csrf: data.csrf, checkoutId: path[1], offerId: path[2] }); return true; }
      csrf(req, flow);
      if (!flow.started_at) {
        data = { ...data, state: secret(), nonce: secret(), verifier: secret() };
        const started = (await pool.query(`UPDATE mulch_customer_auth_flows SET state_hash=$2,nonce_hash=$3,started_at=clock_timestamp(),private_ciphertext=$4
          WHERE id=$1 AND started_at IS NULL AND consumed_at IS NULL AND expires_at>clock_timestamp() RETURNING *`,
        [flow.id, sha(data.state), sha(data.nonce), vault.seal(data, `mulch-customer-flow:${flow.id}`)])).rows[0];
        if (!started) denied(); flow = started;
      }
      const authorize = new URL(`${API}/oauth/authorize`);
      for (const [k, v] of Object.entries({ response_type: 'code', client_id: APP, redirect_uri: `${appOrigin}/api/customer-auth/callback`, scope: SCOPE,
        state: data.state, nonce: data.nonce, code_challenge: createHash('sha256').update(data.verifier).digest('base64url'), code_challenge_method: 'S256' })) authorize.searchParams.set(k, v);
      send(res, 200, { authorizeUrl: authorize.href }); return true;
    } catch (e) {
      const reason = e instanceof AppError && e.code === 'customer_auth_required' && Object.hasOwn(CALLBACK_REASONS, e.details?.reason)
        ? e.details.reason : null;
      send(res, e instanceof AppError ? e.status : 503, { error: e instanceof AppError ? e.code : 'customer_auth_unavailable',
        message: reason ? CALLBACK_REASONS[reason] : e instanceof AppError && e.code === 'customer_setup_scope_required' ? e.message : 'Customer authentication request could not be completed. No provider success is implied.',
        ...(reason ? { reason } : {}) }); return true;
    }
  }
  return Object.freeze({ configured, ready, handle, authenticate, authenticateForCheckout, verify, verifyCsrf, portalSession,
    matchesPublic: isCustomerWhopAuthPublicPath, sourceImplemented: true, nativeVerified: false });
}
export default createCustomerWhopAuth;
