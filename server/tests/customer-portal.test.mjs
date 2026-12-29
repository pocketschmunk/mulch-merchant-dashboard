import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Vault } from '../../fee-service/src/vault.js';
import { createCustomerPortal, CustomerPortalRepository, isCustomerPortalPublicPath, CUSTOMER_PORTAL_POLICY } from '../src/customer-portal.js';
import { fail, AppError } from '../src/security.js';
const STORE = randomUUID(); const OTHER = randomUUID(); const OWNER = randomUUID(); const CUSTOMER = randomUUID(); const SUB = randomUUID(); const DELIVERY = randomUUID();
const ORIGIN = 'https://portal.example.test';
const digest = value => createHash('sha256').update(value).digest('hex');
const future = () => new Date(Date.now() + 86400000).toISOString();
const binding = { verified: true, storeId: STORE, customerId: CUSTOMER, accountId: 'biz_portalChildTest' };
const ADDRESS = { name: 'Isolated customer', line1: 'Test address', city: 'Test city', postalCode: '00000', country: 'US' };

// Deliberately isolated test fixture, never exported or used by production source.
class MemoryRepository {
  ready = true; links = new Map(); sessions = new Map(); actions = new Map(); hits = new Map();
  async schemaReady() { return this.ready; }
  async rateLimit(key, limit) { const hits = (this.hits.get(key) || 0) + 1; this.hits.set(key, hits); if (hits > limit) fail('portal_rate_limited', 'Too many portal requests. Try again shortly.', 429); }
  async createLink(value) { this.links.set(value.id, { ...value, consumed: false, revoked: false }); }
  async consumeLink(value) {
    const link = this.links.get(value.linkId);
    if (!link || link.storeId !== value.storeId || link.tokenHash !== value.linkHash || link.consumed || link.revoked || Date.parse(link.expiresAt) <= Date.now()) fail('portal_unauthorized', 'A current customer access capability is required.', 401);
    link.consumed = true; await this.createSession({ ...value, customerId: link.customerId, accountId: link.accountId }); return { customerId: link.customerId, accountId: link.accountId };
  }
  async createSession(value) { this.sessions.set(value.id, { ...value, revoked: false }); }
  async authorize(storeId, tokenHash) { return [...this.sessions.values()].find(value => value.storeId === storeId && value.tokenHash === tokenHash && !value.revoked && Date.parse(value.expiresAt) > Date.now()) || null; }
  async logout(id) { const value = this.sessions.get(id); if (value) value.revoked = true; }
  async revoke(storeId, customerId) { for (const value of [...this.links.values(), ...this.sessions.values()]) if (value.storeId === storeId && value.customerId === customerId) value.revoked = true; }
  async reserve(value) {
    const previous = [...this.actions.values()].find(action => action.store_id === value.storeId && action.customer_key === value.customerId && action.request_id === value.requestId);
    if (previous) return { action: structuredClone(previous), created: false };
    if ([...this.actions.values()].some(action => action.store_id === value.storeId && action.subscription_id === value.subscriptionId && ['submitting', 'unknown'].includes(action.state))) fail('portal_action_unresolved', 'An earlier subscription action is unresolved. Check its status before another action.', 409);
    const action = { id: value.id, store_id: value.storeId, customer_key: value.customerId, subscription_id: value.subscriptionId, delivery_id: value.deliveryId || null,
      account_id: value.accountId, request_id: value.requestId, request_hash: value.requestHash, type: value.type, expected_version: value.expectedVersion ?? null, state: 'submitting', result: null };
    this.actions.set(action.id, action); return { action: structuredClone(action), created: true };
  }
  async getAction(storeId, customerId, id) { const action = this.actions.get(id); return action?.store_id === storeId && action.customer_key === customerId ? structuredClone(action) : null; }
  async finish(id, state, result) { const action = this.actions.get(id); if (['submitting', 'unknown'].includes(action.state)) { action.state = state; action.result = result; } return structuredClone(action); }
}
function setup(options = {}) {
  const db = options.db || new MemoryRepository();
  const row = { id: STORE, owner_id: OWNER, plan: 'premium' };
  const subscription = { ...binding, id: SUB, title: 'Isolated subscription', status: 'active', currentPeriodEnd: future(), cancelAtPeriodEnd: false, paused: false,
    capabilities: { cancelAtPeriodEnd: true, pause: true, resume: true, delivery: true },
    manage_url: 'https://provider.invalid/secret-token', nativeMembershipId: 'mem_private', token: 'provider-secret' };
  const delivery = { ...binding, id: DELIVERY, subscriptionId: SUB, state: 'scheduled', version: 1, deliveryAt: future(), billed: false, address: ADDRESS };
  const calls = []; const observed = new Map();
  const adapter = { configured: true, nativeVerified: false,
    async resolveCustomer(scope) { if (scope.storeId !== STORE || scope.customerId !== CUSTOMER) return { ...binding, verified: false }; return binding; },
    async listSubscriptions() { return [structuredClone(subscription)]; },
    async getSubscription(scope) { return scope.subscriptionId === SUB ? structuredClone(subscription) : null; },
    async listDeliveries() { return [structuredClone(delivery)]; },
    async cancelAtPeriodEnd(scope) { assert.equal(scope.cancelAtPeriodEnd, true); calls.push(['cancel', scope]); subscription.cancelAtPeriodEnd = true; const result = { ...binding, actionId: scope.actionId, subscription: structuredClone(subscription) }; observed.set(scope.actionId, result); return result; },
    async pause(scope) { calls.push(['pause', scope]); subscription.paused = true; const result = { ...binding, actionId: scope.actionId, subscription: structuredClone(subscription) }; observed.set(scope.actionId, result); return result; },
    async resume(scope) { calls.push(['resume', scope]); subscription.paused = false; const result = { ...binding, actionId: scope.actionId, subscription: structuredClone(subscription) }; observed.set(scope.actionId, result); return result; },
    async updateFutureDelivery(scope) { assert.equal(scope.onlyFuture, true); calls.push(['delivery', scope]);
      if (delivery.billed || delivery.state !== 'scheduled' || delivery.orderBound || delivery.version !== scope.expectedVersion) throw new Error('ATOMIC_UNBILLED_GUARD');
      delivery.address = scope.address; delivery.deliveryAt = scope.deliveryAt; delivery.version++;
      const result = { ...binding, actionId: scope.actionId, delivery: structuredClone(delivery) }; observed.set(scope.actionId, result); return result;
    },
    async reconcileAction(scope) { calls.push(['read-only-reconcile', scope]); return observed.get(scope.actionId) || null; },
    ...options.adapter,
  };
  let paid = options.paid !== false;
  const models = { async storeRow(owner, id) { assert.equal(owner, OWNER); if (!paid || ![STORE, OTHER].includes(id)) fail('not_found', 'Store not found or paid entitlement expired.', 404); return { ...row, id, plan: options.plan || 'premium' }; } };
  const pool = { async query(sql, params) { assert.match(sql, /^SELECT owner_id FROM mulch_app_stores/); return { rows: [STORE, OTHER].includes(params[0]) ? [{ owner_id: OWNER }] : [] }; } };
  const create = () => createCustomerPortal({ pool, models, env: { APP_ORIGIN: ORIGIN }, subscriptionAdapter: adapter, customerAuth: options.customerAuth, repository: db });
  return { db, row, adapter, create, subscription, delivery, calls, observed, setPaid: value => { paid = value; } };
}
async function withPortal(options, work) {
  if (typeof options === 'function') { work = options; options = {}; }
  const fixture = setup(options); let portal = fixture.create();
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://loopback.invalid');
    const context = req.headers['x-test-owner'] === 'yes' ? { session: { user: { id: OWNER } }, row: fixture.row } : {};
    if (!await portal.handle(req, res, url, context)) { res.writeHead(404); res.end('{}'); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const request = async (route, { method = 'GET', body, owner = false, session, origin = ORIGIN, csrf = true, headers = {} } = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${route}`, { method,
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(owner ? { 'X-Test-Owner': 'yes' } : {}), ...(origin ? { Origin: origin } : {}),
        ...(session ? { 'X-Mulch-Portal-Token': session.token, ...(csrf ? { 'X-Mulch-Portal-Csrf': session.csrfToken } : {}) } : {}), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, data: await response.json(), headers: response.headers };
  };
  const pub = route => `/api/customer-portal/stores/${STORE}/${route}`;
  const merchant = route => `/api/stores/${STORE}/customer-portal${route ? `/${route}` : ''}`;
  async function link() { return request(merchant('access-links'), { method: 'POST', owner: true, body: { customerId: CUSTOMER, confirmed: true } }); }
  async function enter(access) { return request(pub('exchange'), { method: 'POST', body: { access, accepted: true, policyVersion: CUSTOMER_PORTAL_POLICY } }); }
  async function login() { const issued = await link(); assert.equal(issued.status, 201); const access = new URL(issued.data.url).hash.slice('#access='.length); const exchanged = await enter(access); assert.equal(exchanged.status, 201); return exchanged.data; }
  try { await work({ ...fixture, request, pub, merchant, link, enter, login, restart: () => { portal = fixture.create(); } }); }
  finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}
const actionBody = requestId => ({ requestId: requestId || randomUUID(), confirmed: true });

test('public matcher is exact and never a generic auth bypass', () => {
  assert.equal(isCustomerPortalPublicPath(`/api/customer-portal/stores/${STORE}/subscriptions/${SUB}/cancel`), true);
  for (const path of ['/api/session', '/api/stores', `/api/stores/${STORE}/customer-portal`, `/api/customer-portal/stores/${STORE}/refund`, `/api/customer-portal/stores/${STORE}/subscriptions?email=a`, `/api/customer-portal/stores/${STORE}/subscriptions/${SUB}/cancel/more`]) assert.equal(isCustomerPortalPublicPath(path), false);
});
test('unconfigured factory is safe and optional schema status fails closed', async () => {
  assert.doesNotThrow(() => createCustomerPortal({}));
  await withPortal(async f => { f.db.ready = false;
    const status = await f.request(f.merchant(), { owner: true }); assert.equal(status.status, 200); assert.equal(status.data.configured, false); assert.equal(status.data.nativeVerified, false);
    assert.equal((await f.link()).status, 503); assert.equal((await f.request(f.pub('subscriptions'))).status, 503);
  });
});
test('owner access links are hashed, expiring, single-use and require consent', async () => withPortal(async f => {
  const issued = await f.link(); assert.equal(issued.status, 201); assert.equal(issued.data.singleUse, true);
  const access = new URL(issued.data.url).hash.slice('#access='.length); const token = access.split('.')[1];
  const saved = [...f.db.links.values()][0]; assert.equal(saved.tokenHash, digest(token)); assert.ok(!JSON.stringify(saved).includes(token));
  assert.equal((await f.request(f.pub('exchange'), { method: 'POST', body: { access, accepted: false, policyVersion: CUSTOMER_PORTAL_POLICY } })).status, 400);
  const exchanges = await Promise.all([f.enter(access), f.enter(access)]); assert.deepEqual(exchanges.map(value => value.status).sort(), [201, 401]);
  assert.equal(f.db.sessions.size, 1);
}));
test('expired and wrong-store links fail without creating a session', async () => withPortal(async f => {
  const issued = await f.link(); const access = new URL(issued.data.url).hash.slice('#access='.length);
  assert.equal((await f.request(`/api/customer-portal/stores/${OTHER}/exchange`, { method: 'POST', body: { access, accepted: true, policyVersion: CUSTOMER_PORTAL_POLICY } })).status, 401);
  [...f.db.links.values()][0].expiresAt = new Date(Date.now() - 1).toISOString();
  assert.equal((await f.enter(access)).status, 401); assert.equal(f.db.sessions.size, 0);
}));
test('public email, membership IDs and a merchant context cannot authorize a customer', async () => withPortal(async f => {
  assert.equal((await f.request(f.pub('subscriptions'), { owner: true, headers: { 'X-Customer-Email': 'test@example.invalid', 'X-Membership-Id': 'mem_private' } })).status, 401);
  assert.equal((await f.request(f.pub('exchange'), { method: 'POST', body: { email: 'test@example.invalid', membershipId: 'mem_private', accepted: true, policyVersion: CUSTOMER_PORTAL_POLICY } })).status, 400);
  assert.equal((await f.request(f.merchant())).status, 404);
}));
test('customer listing is exact-bound and strips provider links, IDs and tokens', async () => withPortal(async f => {
  const session = await f.login(); const result = await f.request(f.pub('subscriptions'), { session });
  assert.equal(result.status, 200); assert.equal(result.data.subscriptions[0].id, SUB); assert.equal(result.data.nativeVerified, false);
  assert.doesNotMatch(JSON.stringify(result.data), /provider-secret|secret-token|mem_private|accountId|customerId/);
  assert.equal(result.headers.get('cache-control'), 'private, no-store'); assert.equal(result.headers.get('referrer-policy'), 'no-referrer');
  f.adapter.listSubscriptions = async () => [{ ...f.subscription, customerId: randomUUID() }];
  assert.equal((await f.request(f.pub('subscriptions'), { session })).status, 503);
}));
test('customer session cannot cross stores or survive paid downgrade/expiry', async () => withPortal(async f => {
  const session = await f.login(); assert.equal((await f.request(`/api/customer-portal/stores/${OTHER}/subscriptions`, { session })).status, 401);
  f.setPaid(false); assert.equal((await f.request(f.pub('subscriptions'), { session })).status, 404);
}));
test('Premium gating remains mandatory, including public customer access', async () => withPortal({ plan: 'standard' }, async f => {
  assert.equal((await f.link()).status, 403); assert.equal((await f.request(f.pub('subscriptions'))).status, 403);
}));
test('origin and customer CSRF are mandatory before action submission', async () => withPortal(async f => {
  const session = await f.login(); const route = f.pub(`subscriptions/${SUB}/cancel`);
  assert.equal((await f.request(route, { method: 'POST', session, origin: 'https://attacker.invalid', body: actionBody() })).status, 403);
  assert.equal((await f.request(route, { method: 'POST', session, csrf: false, body: actionBody() })).status, 403);
  assert.equal((await f.request(route, { method: 'POST', session, body: { requestId: randomUUID(), confirmed: false } })).status, 400);
  assert.equal(f.calls.length, 0);
}));
test('cancellation executes explicit period-end provider action once across concurrent replay and controller restart', async () => withPortal(async f => {
  const session = await f.login(); const body = actionBody(); const route = f.pub(`subscriptions/${SUB}/cancel`);
  const results = await Promise.all([f.request(route, { method: 'POST', session, body }), f.request(route, { method: 'POST', session, body })]);
  assert.ok(results.some(value => value.data.state === 'succeeded')); assert.equal(f.calls.filter(([type]) => type === 'cancel').length, 1);
  f.restart(); const replay = await f.request(route, { method: 'POST', session, body }); assert.equal(replay.data.state, 'succeeded');
  assert.equal(replay.data.result.subscription.cancelAtPeriodEnd, true); assert.equal(f.calls.filter(([type]) => type === 'cancel').length, 1);
  assert.equal(f.calls[0][1].idempotencyKey, replay.data.id); assert.equal(f.calls[0][1].accountId, binding.accountId);
}));
test('same request ID cannot bind a different action; historical pause replay never pauses again after resume', async () => withPortal(async f => {
  const session = await f.login(); const pauseBody = actionBody();
  const pause = await f.request(f.pub(`subscriptions/${SUB}/pause`), { method: 'POST', session, body: pauseBody }); assert.equal(pause.data.state, 'succeeded');
  assert.equal((await f.request(f.pub(`subscriptions/${SUB}/resume`), { method: 'POST', session, body: pauseBody })).status, 409);
  const resume = await f.request(f.pub(`subscriptions/${SUB}/resume`), { method: 'POST', session, body: actionBody() }); assert.equal(resume.data.state, 'succeeded'); assert.equal(f.subscription.paused, false);
  const replay = await f.request(f.pub(`subscriptions/${SUB}/pause`), { method: 'POST', session, body: pauseBody }); assert.equal(replay.data.result.subscription.paused, true); assert.equal(f.subscription.paused, false);
  assert.equal(f.calls.filter(([type]) => type === 'pause').length, 1);
}));
test('unsupported pause is precise and cannot fake success or invoke provider', async () => withPortal(async f => {
  const session = await f.login(); f.subscription.capabilities.pause = false;
  const result = await f.request(f.pub(`subscriptions/${SUB}/pause`), { method: 'POST', session, body: actionBody() });
  assert.equal(result.status, 409); assert.equal(result.data.error, 'portal_action_unsupported'); assert.match(result.data.message, /not supported or not verified/); assert.equal(f.calls.length, 0);
}));
test('unknown provider outcome is durable, blocks competitors and reconciles read-only without repeat', async () => withPortal(async f => {
  const session = await f.login(); const native = f.adapter.cancelAtPeriodEnd;
  f.adapter.cancelAtPeriodEnd = async scope => { await native(scope); throw new Error('SECRET raw-provider-token SQL-password'); };
  const body = actionBody(); const route = f.pub(`subscriptions/${SUB}/cancel`);
  const result = await f.request(route, { method: 'POST', session, body }); assert.equal(result.status, 202); assert.equal(result.data.state, 'unknown'); assert.doesNotMatch(JSON.stringify(result.data), /SECRET|password|token/);
  f.restart(); assert.equal((await f.request(route, { method: 'POST', session, body })).data.state, 'unknown');
  assert.equal((await f.request(f.pub(`subscriptions/${SUB}/pause`), { method: 'POST', session, body: actionBody() })).status, 409);
  const reconciled = await f.request(f.pub(`actions/${result.data.id}`), { session }); assert.equal(reconciled.data.state, 'succeeded');
  assert.equal(f.calls.filter(([type]) => type === 'cancel').length, 1); assert.equal(f.calls.filter(([type]) => type === 'read-only-reconcile').length, 1);
}));
test('provider result with foreign binding stays unknown and is never trusted', async () => withPortal(async f => {
  const session = await f.login(); const native = f.adapter.pause;
  f.adapter.pause = async scope => ({ ...await native(scope), storeId: OTHER });
  const result = await f.request(f.pub(`subscriptions/${SUB}/pause`), { method: 'POST', session, body: actionBody() }); assert.equal(result.data.state, 'unknown'); assert.equal(result.status, 202);
}));
test('provider AppError payloads never enter public errors', async () => withPortal(async f => {
  const session = await f.login(); f.adapter.listSubscriptions = async () => { throw new AppError('not_found', 'raw provider SECRET address bearer-token', 404); };
  const result = await f.request(f.pub('subscriptions'), { session }); assert.equal(result.status, 503); assert.doesNotMatch(JSON.stringify(result.data), /SECRET|address|bearer/);
}));
test('future delivery update is atomic, exact-bound, versioned and idempotent without touching billed snapshots', async () => withPortal(async f => {
  const session = await f.login(); const body = { ...actionBody(), expectedVersion: 1, address: { ...ADDRESS, line1: 'Updated isolated address' }, deliveryAt: future() };
  const route = f.pub(`subscriptions/${SUB}/deliveries/${DELIVERY}`); const result = await f.request(route, { method: 'PATCH', session, body });
  assert.equal(result.data.state, 'succeeded'); assert.equal(result.data.result.delivery.version, 2); assert.equal(f.delivery.address.line1, body.address.line1);
  const replay = await f.request(route, { method: 'PATCH', session, body }); assert.equal(replay.data.state, 'succeeded'); assert.equal(f.calls.filter(([type]) => type === 'delivery').length, 1);
  assert.equal([...f.db.actions.values()][0].expected_version, 1); assert.ok(!JSON.stringify([...f.db.actions.values()][0]).includes('provider-secret'));
}));
test('billed, order-bound, past and stale-version deliveries are rejected before provider submission', async () => withPortal(async f => {
  const session = await f.login(); const original = structuredClone(f.delivery);
  for (const changed of [{ billed: true }, { orderBound: true }, { deliveryAt: new Date(Date.now() - 1000).toISOString() }, { version: 2 }]) {
    Object.assign(f.delivery, original, { orderBound: false }, changed);
    const result = await f.request(f.pub(`subscriptions/${SUB}/deliveries/${DELIVERY}`), { method: 'PATCH', session,
      body: { ...actionBody(), expectedVersion: 1, address: ADDRESS, deliveryAt: future() } });
    assert.equal(result.status, 409); assert.equal(f.calls.filter(([type]) => type === 'delivery').length, 0);
  }
}));
test('delivery billed concurrently is protected by adapter atomic guard; portal retains uncertainty', async () => withPortal(async f => {
  const session = await f.login(); const native = f.adapter.updateFutureDelivery;
  f.adapter.updateFutureDelivery = async scope => { f.delivery.billed = true; return native(scope); };
  const result = await f.request(f.pub(`subscriptions/${SUB}/deliveries/${DELIVERY}`), { method: 'PATCH', session,
    body: { ...actionBody(), expectedVersion: 1, address: { ...ADDRESS, line1: 'Must not be applied' }, deliveryAt: future() } });
  assert.equal(result.data.state, 'unknown'); assert.equal(f.delivery.address.line1, ADDRESS.line1); assert.equal(f.delivery.version, 1);
}));
test('owner revocation and customer logout invalidate capability; queries and refunds are rejected', async () => withPortal(async f => {
  const session = await f.login();
  assert.equal((await f.request(f.pub('subscriptions') + '?email=test')).status, 400);
  assert.equal((await f.request(f.pub(`subscriptions/${SUB}/refund`), { method: 'POST', session, body: {} })).status, 404);
  assert.equal((await f.request(f.merchant('revoke'), { owner: true, method: 'POST', body: { customerId: CUSTOMER, confirmed: true } })).status, 200);
  assert.equal((await f.request(f.pub('subscriptions'), { session })).status, 401);
  const fresh = await f.login(); assert.equal((await f.request(f.pub('logout'), { session: fresh, method: 'POST', body: {} })).status, 200);
  assert.equal((await f.request(f.pub('session'), { session: fresh })).status, 401);
}));
test('verified customer sign-in requires real verifier, consent, expiry and verifier CSRF', async () => {
  let csrf = false;
  const customerAuth = { verify: async () => ({ verified: true, storeId: STORE, customerId: CUSTOMER, expiresAt: future() }), verifyCsrf: async () => csrf };
  await withPortal({ customerAuth }, async f => {
    const body = { accepted: true, policyVersion: CUSTOMER_PORTAL_POLICY };
    assert.equal((await f.request(f.pub('sign-in'), { method: 'POST', body })).status, 403);
    csrf = true; const result = await f.request(f.pub('sign-in'), { method: 'POST', body }); assert.equal(result.status, 201);
    assert.equal((await f.request(f.pub('subscriptions'), { session: result.data })).status, 200);
  });
});
test('durable rate limiting fails closed and never trusts forwarded peer identity', async () => withPortal(async f => {
  const result = await f.link(); const access = new URL(result.data.url).hash.slice('#access='.length);
  for (let index = 0; index < 20; index++) await f.request(f.pub('exchange'), { method: 'POST', headers: { 'X-Forwarded-For': `198.51.100.${index}` }, body: { access: 'invalid', accepted: true, policyVersion: CUSTOMER_PORTAL_POLICY } });
  assert.equal((await f.enter(access)).status, 429);
}));
test('schema SQL is additive and encodes bounded authority plus immutable durable action identity', async () => {
  const sql = await readFile(new URL('../migrations/010_customer_portal.sql', import.meta.url), 'utf8');
  assert.match(sql, /UNIQUE\(store_id,customer_key,request_id\)/); assert.match(sql, /WHERE state IN \('submitting','unknown'\)/);
  assert.match(sql, /interval '15 minutes'/); assert.match(sql, /interval '1 hour'/); assert.match(sql, /OLD\.state IN \('succeeded','rejected'\)/);
  assert.doesNotMatch(sql, /^\s*(DROP|DELETE|TRUNCATE|GRANT|REVOKE)\b/im);
  assert.equal(await new CustomerPortalRepository({ query: async () => { throw { code: '42P01' }; }, connect: async () => {} }).schemaReady(), false);
});

test('foreign subscription identifiers cannot reserve or block another customer subscription', async () => withPortal(async f => {
  const session = await f.login();
  const result = await f.request(f.pub(`subscriptions/${randomUUID()}/cancel`), { method: 'POST', session, body: actionBody() });
  assert.equal(result.status, 404); assert.equal(f.db.actions.size, 0); assert.equal(f.calls.length, 0);
  f.adapter.getSubscription = async () => ({ ...f.subscription, customerId: randomUUID() });
  assert.equal((await f.request(f.pub(`subscriptions/${SUB}/cancel`), { method: 'POST', session, body: actionBody() })).status, 503);
  assert.equal(f.db.actions.size, 0);
}));
test('permanent child account binding cannot be silently changed for an existing portal capability', async () => withPortal(async f => {
  const session = await f.login(); assert.equal([...f.db.sessions.values()][0].accountId, binding.accountId);
  f.adapter.resolveCustomer = async () => ({ ...binding, accountId: 'biz_differentChild' });
  assert.equal((await f.request(f.pub('subscriptions'), { session })).status, 503);
  assert.equal((await f.request(f.pub(`subscriptions/${SUB}/cancel`), { method: 'POST', session, body: actionBody() })).status, 503);
  assert.equal(f.db.actions.size, 0); assert.equal(f.calls.length, 0);
}));
test('delivery success must confirm the exact requested address/date digest, not just a newer version', async () => withPortal(async f => {
  const session = await f.login(); const native = f.adapter.updateFutureDelivery;
  f.adapter.updateFutureDelivery = async scope => { const result = await native(scope); result.delivery.address.line1 = 'Different address'; return result; };
  const result = await f.request(f.pub(`subscriptions/${SUB}/deliveries/${DELIVERY}`), { method: 'PATCH', session,
    body: { ...actionBody(), expectedVersion: 1, address: ADDRESS, deliveryAt: future() } });
  assert.equal(result.status, 202); assert.equal(result.data.state, 'unknown');
}));
test('loss of durable success persistence never causes a second provider mutation', async () => withPortal(async f => {
  const session = await f.login(); const finish = f.db.finish.bind(f.db); let interrupted = true;
  f.db.finish = async (...args) => { if (args[1] === 'succeeded' && interrupted) throw new Error('isolated persistence interruption'); return finish(...args); };
  const body = actionBody(); const route = f.pub(`subscriptions/${SUB}/cancel`);
  assert.equal((await f.request(route, { method: 'POST', session, body })).status, 503);
  const replay = await f.request(route, { method: 'POST', session, body }); assert.equal(replay.data.state, 'submitting');
  assert.equal(f.calls.filter(([type]) => type === 'cancel').length, 1);
  interrupted = false;
  assert.equal((await f.request(f.pub(`actions/${replay.data.id}`), { session })).data.state, 'succeeded');
}));

test('provider unsupported pause has a precise static reason and untrusted provider prose is never reflected', async () => withPortal(async f => {
  const session = await f.login(); f.subscription.capabilities.pause = false; f.subscription.capabilityReasons = { pause: 'provider_unsupported' };
  const listed = await f.request(f.pub('subscriptions'), { session }); assert.equal(listed.data.subscriptions[0].pauseReason, 'This provider does not support subscription pause.');
  const result = await f.request(f.pub(`subscriptions/${SUB}/pause`), { method: 'POST', session, body: actionBody() }); assert.equal(result.status, 409); assert.equal(result.data.message, 'This provider does not support subscription pause.');
  f.subscription.capabilityReasons.pause = 'SECRET native bearer token';
  assert.doesNotMatch(JSON.stringify((await f.request(f.pub('subscriptions'), { session })).data), /SECRET|bearer/); assert.equal(f.calls.length, 0);
}));


test('genuine sign-in discovery is read-only and anonymous cookies never create portal sessions', async () => withPortal(async f => {
  assert.equal(isCustomerPortalPublicPath(f.pub('sign-in-session')), true);
  const result = await f.request(f.pub('sign-in-session'));
  assert.equal(result.status, 200); assert.deepEqual(result.data, { authenticated: false });
  assert.equal(f.db.sessions.size, 0); assert.equal(f.db.links.size, 0); assert.equal(f.calls.length, 0);
  assert.equal((await f.request(f.pub('sign-in-session'), { method: 'POST', body: {} })).status, 404);
}));

test('verified buyer discovery returns only short-lived CSRF and never provider identity or tokens', async () => {
  const csrfToken = 'c'.repeat(43);
  await withPortal({ customerAuth: {
    async portalSession(_req, expected) { assert.equal(expected.storeId, STORE); return { authenticated: true, csrfToken, expiresAt: future(), customerId: CUSTOMER, accountId: binding.accountId, accessToken: 'PRIVATE_NATIVE_TOKEN' }; },
  } }, async f => {
    const result = await f.request(f.pub('sign-in-session'));
    assert.equal(result.status, 200); assert.equal(result.data.authenticated, true); assert.equal(result.data.csrfToken, csrfToken);
    assert.deepEqual(Object.keys(result.data).sort(), ['authenticated', 'csrfToken', 'expiresAt']);
    assert.doesNotMatch(JSON.stringify(result.data), /PRIVATE_NATIVE_TOKEN|customerId|accountId/);
    assert.equal(f.db.sessions.size, 0); assert.equal(result.headers.get('cache-control'), 'private, no-store');
  });
});

test('a discovered genuine buyer still must explicitly consent and submit the bound customer CSRF before portal access', async () => {
  const csrfToken = 'd'.repeat(43);
  await withPortal({ customerAuth: {
    async verify(_req, expected) { assert.equal(expected.storeId, STORE); return { verified: true, storeId: STORE, customerId: CUSTOMER, expiresAt: future() }; },
    async verifyCsrf(req) { return req.headers['x-mulch-customer-csrf'] === csrfToken; },
  } }, async f => {
    const body = { accepted: true, policyVersion: CUSTOMER_PORTAL_POLICY };
    assert.equal((await f.request(f.pub('sign-in'), { method: 'POST', body })).status, 403);
    assert.equal((await f.request(f.pub('sign-in'), { method: 'POST', body: { ...body, accepted: false }, headers: { 'X-Mulch-Customer-CSRF': csrfToken } })).status, 400);
    assert.equal(f.db.sessions.size, 0);
    const result = await f.request(f.pub('sign-in'), { method: 'POST', body, headers: { 'X-Mulch-Customer-CSRF': csrfToken } });
    assert.equal(result.status, 201); assert.equal(f.db.sessions.size, 1);
    const listing = await f.request(f.pub('subscriptions'), { session: result.data });
    assert.equal(listing.status, 200); assert.equal(listing.data.subscriptions[0].id, SUB);
  });
});


test('date-only request confirms exact delivery receipt while address updates are explicitly blocked', async () => withPortal(async f => {
  const session = await f.login(); f.delivery.addressEditable = false;
  const body = { ...actionBody(), expectedVersion: 1, deliveryAt: future() }, route = f.pub(`subscriptions/${SUB}/deliveries/${DELIVERY}`);
  const rejected = await f.request(route, { method: 'PATCH', session, body: { ...body, requestId: randomUUID(), address: { ...ADDRESS, city: 'Other city' } } });
  assert.equal(rejected.status, 409); assert.equal(rejected.data.error, 'portal_delivery_pricing_required'); assert.equal(f.calls.length, 0);
  const original = f.adapter.updateFutureDelivery;
  f.adapter.updateFutureDelivery = scope => original({ ...scope, address: f.delivery.address });
  const result = await f.request(route, { method: 'PATCH', session, body });
  assert.equal(result.status, 200); assert.equal(result.data.state, 'succeeded'); assert.equal(result.data.result.delivery.addressEditable, false);
  assert.deepEqual(result.data.result.delivery.address, ADDRESS);
  const saved = f.calls.find(([type]) => type === 'delivery')[1]; assert.equal(saved.deliveryAt, body.deliveryAt);
  f.restart(); assert.equal((await f.request(route, { method: 'PATCH', session, body })).data.state, 'succeeded');
  assert.equal(f.calls.filter(([type]) => type === 'delivery').length, 1);
}));

test('historical delivery receipt reconciliation does not require currently editable dates', async () => withPortal(async f => {
  const session = await f.login(), body = { ...actionBody(), expectedVersion: 1, address: ADDRESS, deliveryAt: future() };
  const native = f.adapter.updateFutureDelivery;
  f.adapter.updateFutureDelivery = async scope => { const result = await native(scope); result.delivery.billed = true; result.delivery.state = 'billed';
    f.observed.set(scope.actionId, result); throw Error('Synthetic lost response'); };
  const result = await f.request(f.pub(`subscriptions/${SUB}/deliveries/${DELIVERY}`), { method: 'PATCH', session, body });
  assert.equal(result.data.state, 'unknown');
  const confirmed = await f.request(f.pub(`actions/${result.data.id}`), { session });
  assert.equal(confirmed.data.state, 'succeeded'); assert.equal(confirmed.data.result.delivery.editable, false);
  assert.equal(f.calls.filter(([type]) => type === 'delivery').length, 1);
}));

test('production repository encrypts delivery action results at rest and opens only with exact action AAD', async () => {
  const vault = new Vault('72'.repeat(32)), id = randomUUID(), result = { delivery: { id: DELIVERY, address: ADDRESS, deliveryAt: future() } };
  let stored;
  const pool = { async query(sql, params) {
    if (sql.startsWith('UPDATE mulch_portal_actions')) { stored = { id: params[0], state: params[1], result: JSON.parse(params[2]) }; return { rows: [stored] }; }
    assert.match(sql, /^SELECT \* FROM mulch_portal_actions/); return { rows: [stored] };
  } };
  const repository = new CustomerPortalRepository(pool, vault);
  assert.deepEqual((await repository.finish(id, 'succeeded', result)).result, result);
  assert.doesNotMatch(JSON.stringify(stored), /Isolated customer|Test address|Test city/);
  assert.deepEqual((await repository.getAction(STORE, CUSTOMER, id)).result, result);
  stored.id = randomUUID(); await assert.rejects(repository.getAction(STORE, CUSTOMER, id));
  await assert.rejects(new CustomerPortalRepository(pool).finish(randomUUID(), 'succeeded', result));
});

test('buyer permission routes are exact, existing-customer bound, CSRF guarded and never expose setup success', async () => {
  const calls = [], customerAuth = { async paymentMethodStatus(req, scope) {
    assert.equal(scope.storeId, STORE); assert.equal(scope.customerId, CUSTOMER); assert.equal(scope.subscriptionId, SUB);
    return { state: 'buyer_oauth_authorized_setup_unavailable', consentAvailable: true, setupCreationAvailable: true,
      replacementImplemented: true, nativeVerified: true, accessToken: 'DO_NOT_EXPOSE' };
  }, async beginPaymentMethodConsent(req, res, scope) { calls.push(scope); assert.equal(scope.accepted, true); assert.equal(scope.allowOffSession, true);
    assert.equal(scope.policyVersion, CUSTOMER_PORTAL_POLICY); return { authorizeUrl: 'https://api.whop.com/oauth/authorize?synthetic=true', accessToken: 'DO_NOT_EXPOSE' }; } };
  await withPortal({ customerAuth }, async f => {
    const route = f.pub(`subscriptions/${SUB}/payment-method`), consent = route + '/consent';
    assert.equal(isCustomerPortalPublicPath(route), true); assert.equal(isCustomerPortalPublicPath(consent), true);
    assert.equal(isCustomerPortalPublicPath(consent + '/more'), false);
    assert.equal((await f.request(route)).status, 401); const session = await f.login();
    const status = await f.request(route, { session });
    assert.deepEqual(status.data, { state: 'buyer_oauth_authorized_setup_unavailable', consentAvailable: true,
      setupCreationAvailable: false, replacementImplemented: false, nativeVerified: false });
    const body = { accepted: true, allowOffSession: true, policyVersion: CUSTOMER_PORTAL_POLICY };
    assert.equal((await f.request(consent, { method: 'POST', session, csrf: false, body })).status, 403);
    assert.equal((await f.request(consent, { method: 'POST', session, body: { ...body, allowOffSession: false } })).status, 400);
    assert.equal((await f.request(consent, { method: 'POST', session, body: { ...body, subscriptionId: SUB } })).status, 400);
    assert.equal(calls.length, 0);
    const started = await f.request(consent, { method: 'POST', session, body });
    assert.equal(started.status, 200); assert.equal(started.data.replacementImplemented, false); assert.equal(started.data.setupCreationAvailable, false);
    assert.equal(calls.length, 1); assert.doesNotMatch(JSON.stringify(started.data), /DO_NOT_EXPOSE/);
    assert.equal((await f.request(f.pub(`subscriptions/${randomUUID()}/payment-method`), { session })).status, 404);
  });
});


test('delivery commands reject invalid calendar rollover and version overflow before reserving an action', async () => withPortal(async f => {
  const session = await f.login(), route = f.pub(`subscriptions/${SUB}/deliveries/${DELIVERY}`);
  for (const change of [{ deliveryAt: '2099-02-31T00:00:00.000Z' }, { expectedVersion: 2147483647 }]) {
    const result = await f.request(route, { method: 'PATCH', session, body: { ...actionBody(), expectedVersion: 1, deliveryAt: future(), ...change } });
    assert.equal(result.status, 400); assert.equal(result.data.error, 'invalid_input');
  }
  assert.equal(f.db.actions.size, 0); assert.equal(f.calls.length, 0);
}));


test('delivery address quotation is authenticated, CSRF guarded, no-charge and masks native binding and PII', async () => withPortal(async f => {
  const session=await f.login(),proposalId=randomUUID(),route=f.pub(`subscriptions/${SUB}/deliveries/${DELIVERY}/quote`);
  const body={requestId:randomUUID(),expectedVersion:1,address:{country:'US',state:'CA',postal_code:'00000',city:'Test',line1:'PRIVATE_LINE'},deliveryAt:future()};
  let quotes=0;f.adapter.quoteAddressChange=async scope=>{quotes++;assert.deepEqual(scope.address,body.address);return {...binding,proposalId,deliveryId:DELIVERY,expectedVersion:1,quoteHash:'a'.repeat(64),
    prices:{currency:'usd',goodsMinor:'1000',shippingMinor:'100',priceMinor:'1100',taxMinor:'88',grossMinor:'1188',taxMode:'exclusive',addedBuyerFeeMinor:'0'},expiresAt:future(),deliveryAt:body.deliveryAt,
    addressSummary:{country:'US',line1:'PRIVATE_LINE'},chargePerformed:false,nativeVerified:false,secret:'PRIVATE_NATIVE'};};
  assert.equal(isCustomerPortalPublicPath(route),true);assert.equal(isCustomerPortalPublicPath(route+'/extra'),false);
  assert.equal((await f.request(route,{method:'POST',body})).status,401);
  assert.equal((await f.request(route,{method:'POST',body,session,csrf:false})).status,403);
  assert.equal(quotes,0);const result=await f.request(route,{method:'POST',body,session});assert.equal(result.status,200);
  assert.equal(result.data.prices.grossMinor,'1188');assert.equal(result.data.chargePerformed,false);assert.equal(f.db.actions.size,0);
  assert.doesNotMatch(JSON.stringify(result.data),/PRIVATE_|accountId|customerId/);
  f.adapter.quoteAddressChange=async()=>fail('shopper_address_region_invalid','raw private message',400);
  const badRegion=await f.request(route,{method:'POST',body,session});
  assert.equal(badRegion.status,400);assert.equal(badRegion.data.error,'portal_delivery_address_invalid');
  assert.doesNotMatch(JSON.stringify(badRegion.data),/raw private message/);
  f.adapter.quoteAddressChange=async()=>{throw Error('secret provider trace');};
  const rawErr=await f.request(route,{method:'POST',body,session});
  assert.equal(rawErr.status,503);assert.equal(rawErr.data.error,'portal_unavailable');
  assert.doesNotMatch(JSON.stringify(rawErr.data),/secret provider trace/);
}));

test('quoted address action confirms exact committed proposal without reconstructing a masked address; lost result is read-only reconciled', async()=>withPortal(async f=>{
  const session=await f.login(),body={...actionBody(),expectedVersion:1,proposalId:randomUUID(),acceptedTotalMinor:'1188',acceptedQuoteHash:'b'.repeat(64)};
  const route=f.pub(`subscriptions/${SUB}/deliveries/${DELIVERY}`);let accepts=0;
  f.delivery.address=null;f.delivery.addressSummary={country:'US',masked:'Saved shipping address'};
  f.adapter.acceptAddressChange=async scope=>{accepts++;assert.equal(scope.idempotencyKey,scope.actionId);assert.equal(scope.accepted,true);assert.equal(scope.address,undefined);
    const result={...binding,actionId:scope.actionId,delivery:{...f.delivery,version:2,addressEditable:true},acceptedPrices:{grossMinor:body.acceptedTotalMinor},
      acceptance:{proposalId:scope.proposalId,acceptedTotalMinor:scope.acceptedTotalMinor,acceptedQuoteHash:scope.acceptedQuoteHash},chargePerformed:false,nativeVerified:false};
    f.observed.set(scope.actionId,result);throw Error('Lost response after durable delivery commit');};
  const result=await f.request(route,{method:'PATCH',body,session});assert.equal(result.status,202);assert.equal(result.data.state,'unknown');
  assert.equal((await f.request(route,{method:'PATCH',body,session})).data.state,'unknown');assert.equal(accepts,1);
  const receipt=await f.request(f.pub(`actions/${result.data.id}`),{session});assert.equal(receipt.data.state,'succeeded');
  assert.equal(receipt.data.result.delivery.address,null);assert.equal(receipt.data.result.delivery.addressSummary.country,'US');assert.equal(receipt.data.result.acceptedPrices.grossMinor,'1188');
  assert.equal(accepts,1);assert.equal((await f.request(route,{method:'PATCH',body:{...body,acceptedTotalMinor:'1189'},session})).status,409);
}));

test('expired concrete address proposal is terminally rejected without blocking a corrected request; altered receipt remains unknown',async()=>withPortal(async f=>{
  const session=await f.login(),route=f.pub(`subscriptions/${SUB}/deliveries/${DELIVERY}`),body={...actionBody(),expectedVersion:1,proposalId:randomUUID(),acceptedTotalMinor:'1188',acceptedQuoteHash:'c'.repeat(64)};
  f.adapter.acceptAddressChange=async()=>fail('portal_delivery_quote_expired','Fresh quote required.',409);
  const rejected=await f.request(route,{method:'PATCH',body,session});assert.equal(rejected.data.state,'rejected');
  f.adapter.acceptAddressChange=async scope=>({...binding,actionId:scope.actionId,delivery:{...f.delivery,version:2,address:null},acceptedPrices:{grossMinor:'1189'},
    acceptance:{proposalId:scope.proposalId,acceptedTotalMinor:'1189',acceptedQuoteHash:scope.acceptedQuoteHash},chargePerformed:false,nativeVerified:false});
  const altered=await f.request(route,{method:'PATCH',body:{...body,requestId:randomUUID()},session});assert.equal(altered.data.state,'unknown');
}));

test('explicit future delivery seeding requires confirmed exact-customer input and never invents a billing-derived date',async()=>withPortal(async f=>{
  const session=await f.login(),route=f.pub(`subscriptions/${SUB}/deliveries`),body={...actionBody(),deliveryAt:future()};let seeds=0;
  f.adapter.scheduleFutureDelivery=async scope=>{seeds++;assert.equal(scope.deliveryAt,body.deliveryAt);assert.equal(scope.confirmed,true);
    f.delivery.deliveryAt=scope.deliveryAt;return {...binding,seeded:true,subscriptionId:SUB,deliveryId:DELIVERY,nativeVerified:false};};
  assert.equal((await f.request(route,{method:'POST',session,body:{...body,confirmed:false}})).status,400);
  assert.equal((await f.request(route,{method:'POST',session,csrf:false,body})).status,403);assert.equal(seeds,0);
  const result=await f.request(route,{method:'POST',session,body});assert.equal(result.status,200);assert.equal(result.data.delivery.deliveryAt,body.deliveryAt);assert.equal(result.data.chargePerformed,false);
}));
