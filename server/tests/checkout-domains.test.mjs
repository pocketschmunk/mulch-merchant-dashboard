import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer, request as httpRequest } from 'node:http';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createCheckoutDomains, publicCheckoutDomainPath, CHECKOUT_DOMAIN_BUYER_POLICY,
  APPLE_PAY_ASSOCIATION_PATH, applePayDomainAssociation,
  CHECKOUT_DOMAIN_RENDER_SERVICE as SERVICE, CHECKOUT_DOMAIN_RENDER_OWNER as OWNER } from '../src/checkout-domains.js';
import { securityHeaders } from '../src/static.js';
import { createCheckoutDomainRenderProvider, createCheckoutDomainProbe, checkoutDomainHostname,
  checkoutDomainPublicIPv4 } from '../src/checkout-domains-provider.js';
import { errorResponse } from '../src/security.js';
import { OWNER_ADMIN_USER_ID, OWNER_ADMIN_EMAIL } from '../src/owner-admin.js';

const HOST = 'checkout.domain-merchant.com';
const PRIMARY = 'domain-merchant.com';
const TARGET = 'mulch-domain-runtime.onrender.com';
const ENV = { APP_ORIGIN: 'https://merchant.mulchcheckout.com', MULCH_CHECKOUT_DOMAINS_ENABLED: 'yes',
  MULCH_CHECKOUT_DOMAINS_RENDER_TARGET: TARGET };
  const TLS = { authorized: true, hostname: HOST, notBefore: new Date(Date.now() - 60000).toISOString(),
  notAfter: new Date(Date.now() + 86400000).toISOString(), fingerprint: Array(32).fill('AA').join(':') };
function fixture({ approval = false, timeout = 20000, admin = false, extraEnv = {} } = {}) {
  const user = { id: admin ? OWNER_ADMIN_USER_ID : randomUUID(), email: admin ? OWNER_ADMIN_EMAIL : 'owner@domain-merchant.com' };
  const row = { id: randomUUID(), owner_id: user.id, shop_domain: 'domain-merchant.myshopify.com', country: 'US',
    consent: true, plan: 'standard', owner_admin_access: admin,
    verification_expires_at: new Date(Date.now() + 3600000), paid_until: new Date(Date.now() + 86400000) };
  const state = { saved: null, consents: new Map(), row: { ...row }, user: { ...user }, schema: true, hasAccess: true, primary: PRIMARY,
    renderService: { id: SERVICE, ownerId: OWNER, target: TARGET, type: 'web_service', suspended: 'not_suspended' },
    renderDomain: { id: 'cdm_domainFixture', name: HOST, domainType: 'subdomain', redirectForName: '', verificationStatus: 'verified', server: { id: SERVICE } },
    dns: { ownership: true, target: true, addresses: ['216.24.57.1'] }, certificate: { ...TLS },
    registerHook: null, dnsHook: null, certificateHook: null, nativeHook: null, modelHook: null };
  const calls = { sql: [], native: [], service: 0, domain: 0, register: 0, verify: 0, certificate: 0, release: 0, pay: 0, create: 0, rate: 0 };
  let snapshot;
  const pool = {
    async query(sql, parameters = []) {
      const q = sql.replace(/\s+/g, ' ').trim(); calls.sql.push({ q, parameters });
      if (q === 'BEGIN') { snapshot = structuredClone(state.saved); return { rows: [] }; }
      if (q === 'COMMIT') { snapshot = undefined; return { rows: [] }; }
      if (q === 'ROLLBACK') { if (snapshot !== undefined) state.saved = snapshot; return { rows: [] }; }
      if (q.startsWith('SET LOCAL ')) return { rows: [] };
      if (q.startsWith("SELECT to_regclass('mulch_checkout_domains')")) return { rows: [{ domains: state.schema ? 'domains' : null, migrations: 'migrations', consents: 'consents' }] };
      if (q === 'SELECT 1 FROM mulch_schema_migrations WHERE version=15') return { rows: [{}] };
      if (q.startsWith('SELECT id,store_id,owner_id') && q.endsWith('LIMIT 0')) return { rows: [] };
      if (q.startsWith('SELECT checkout_id,domain_id') && q.endsWith('LIMIT 0')) return { rows: [] };
      if (q.startsWith('SELECT tgname FROM pg_trigger')) return { rows: [{ tgname: 'mulch_checkout_domain_immutable' }] };
      if (q === 'SELECT * FROM mulch_checkout_domains WHERE store_id=$1') return { rows: state.saved?.store_id === parameters[0] ? [structuredClone(state.saved)] : [] };
      if (q === 'SELECT * FROM mulch_checkout_domains WHERE hostname=$1') return { rows: state.saved?.hostname === parameters[0] ? [structuredClone(state.saved)] : [] };
      if (q === 'SELECT * FROM mulch_checkout_domain_buyer_consents WHERE checkout_id=$1') return { rows: state.consents.has(parameters[0]) ? [structuredClone(state.consents.get(parameters[0]))] : [] };
      if (q.startsWith('INSERT INTO mulch_checkout_domain_buyer_consents')) {
        if (state.saved.id === parameters[1] && state.saved.state === 'verified' && !state.consents.has(parameters[0])) {
          const keys = ['checkout_id', 'domain_id', 'store_id', 'owner_id', 'shop_domain', 'policy_version', 'capability_hash'];
          state.consents.set(parameters[0], Object.fromEntries(keys.map((key, i) => [key, parameters[i]])));
        }
        return { rows: [] };
      }
      if (q.startsWith('SELECT id,email FROM mulch_users')) return { rows: state.user?.id === parameters[0] ? [{ ...state.user }] : [] };
      if (q.startsWith('INSERT INTO mulch_checkout_domains')) {
        if (state.saved) return { rows: [] };
        const keys = ['id', 'store_id', 'owner_id', 'shop_domain', 'shop_id', 'primary_domain', 'hostname', 'render_service_id', 'render_owner_id', 'canonical_target', 'challenge'];
        state.saved = { ...Object.fromEntries(keys.map((key, i) => [key, parameters[i]])), state: 'pending', issue: null,
          provider_domain_id: null, registration_started_at: null, verification_nonce: null, next_check_at: new Date(0),
          last_checked_at: null, verified_until: null, ssl_not_before: null, ssl_not_after: null, ssl_fingerprint: null, disabled_at: null };
        return { rows: [{ id: state.saved.id }] };
      }
      if (q.startsWith("UPDATE mulch_checkout_domains SET state='pending'")) {
        if (state.saved?.store_id !== parameters[0] || state.saved.disabled_at || new Date(state.saved.next_check_at).getTime() > Date.now()) return { rows: [] };
        Object.assign(state.saved, { state: 'pending', issue: null, verified_until: null, verification_nonce: parameters[1], next_check_at: new Date(Date.now() + 30000) });
        return { rows: [structuredClone(state.saved)] };
      }
      if (q.startsWith('UPDATE mulch_checkout_domains SET registration_started_at=')) {
        if (state.saved?.id !== parameters[0] || state.saved.verification_nonce !== parameters[1] || state.saved.registration_started_at || state.saved.disabled_at) return { rows: [] };
        state.saved.registration_started_at = new Date(); return { rows: [{ id: state.saved.id }] };
      }
      if (q.startsWith('UPDATE mulch_checkout_domains SET state=$3')) {
        if (state.saved?.id !== parameters[0] || state.saved.verification_nonce !== parameters[1] || state.saved.disabled_at) return { rows: [] };
        Object.assign(state.saved, { state: parameters[2], issue: parameters[3], provider_domain_id: state.saved.provider_domain_id || parameters[4],
          verification_nonce: null, last_checked_at: new Date(), verified_until: parameters[5], ssl_not_before: parameters[6], ssl_not_after: parameters[7], ssl_fingerprint: parameters[8] });
        return { rows: [{ id: state.saved.id }] };
      }
      if (q.startsWith("UPDATE mulch_checkout_domains SET state='disabled'")) {
        Object.assign(state.saved, { state: 'disabled', issue: 'disabled', disabled_at: state.saved.disabled_at || new Date(), verified_until: null, verification_nonce: null });
        return { rows: [] };
      }
      throw new Error(`Unexpected fixture SQL: ${q}`);
    },
    async connect() { return { query: pool.query, release() { calls.release++; } }; }
  };
  const models = { async storeRow(owner, id) {
    if (state.modelHook) await state.modelHook();
    if (owner !== state.row.owner_id || id !== state.row.id || !state.hasAccess) {
      const error = new Error('Store denied'); error.code = 'not_found'; error.status = 404; throw error;
    }
    return { ...state.row };
  } };
  const shopify = { async withCheckoutOwnership(original, authorize, work) {
    await authorize();
    return work({ shop: original.shop_domain, shopId: 'gid://shopify/Shop/123456', deadline: Date.now() + 24000,
      async read(query) { calls.native.push(query); if (state.nativeHook) await state.nativeHook(); return { shop: { id: 'gid://shopify/Shop/123456', myshopifyDomain: original.shop_domain, primaryDomain: { host: state.primary } } }; } });
  } };
  const provider = { configured: true, mutationsApproved: approval,
    async service() { calls.service++; return { ...state.renderService }; },
    async domain() { calls.domain++; return state.renderDomain && structuredClone(state.renderDomain); },
    async register() { calls.register++; if (state.registerHook) return state.registerHook(); return structuredClone(state.renderDomain); },
    async verify() { calls.verify++; return { triggered: true }; } };
  const probe = { async dns(input) { if (state.dnsHook) return state.dnsHook(input); return structuredClone(state.dns); },
    async certificate(input) { calls.certificate++; if (state.certificateHook) return state.certificateHook(input); return { ...state.certificate }; } };
  const checkoutId = randomUUID(); const token = 'isolated-buyer-capability';
  const authorized = { id: checkoutId, store_id: row.id, owner_id: user.id, shop_domain: row.shop_domain, account_id: 'biz_DomainFixture' };
  const summary = { storeName: 'Isolated merchant fixture', currency: 'usd', grossMinor: '1000', taxMinor: '0', goodsMinor: '1000', shippingMinor: '0', items: [] };
  const shopperCheckout = { configured: true, async rateLimit() { calls.rate++; }, async storeInfo() { return { storeName: 'Isolated merchant fixture', paymentsEnabled: false }; },
    async create(storeId, input) { calls.create++; assert.equal(storeId, row.id); assert.deepEqual(input, { requestId: 'fixture' }); return { id: checkoutId, token, summary }; },
    async authorize(id, capability) { assert.equal(id, checkoutId); if (capability !== token) { const error = new Error('Denied'); error.status = 404; error.code = 'not_found'; throw error; } return { ...authorized }; },
    async get() { return { id: checkoutId, summary, status: 'prepared' }; },
    async pay(id, capability, input) { calls.pay++; assert.equal(input.confirmationToken, 'isolated-no-payment'); return { id, summary, status: 'prepared' }; } };
  const env = { ...ENV, ...(approval ? { MULCH_CHECKOUT_DOMAINS_PROVIDER_MUTATIONS_APPROVED: 'yes', MULCH_CHECKOUT_DOMAINS_COST_APPROVED: 'yes' } : {}), ...extraEnv };
  const domains = createCheckoutDomains({ pool, env, models, shopify, entitlements: { access: async () => ({ hasAccess: state.hasAccess }) },
    shopperCheckout, provider, probe, verificationTimeoutMs: timeout });
  const session = { user };
  const claim = () => domains.claim(session, row, { hostname: HOST, confirmed: true });
  const verify = () => { if (state.saved) state.saved.next_check_at = new Date(0); return domains.verify(session, row, {}); };
  const liveFixture = async () => { await claim(); await verify(); assert.equal(state.saved.state, 'verified'); };
  return { domains, pool, models, provider, probe, state, calls, user, row, session, claim, verify, liveFixture, authorized, checkoutId, token };
}
async function loopback(f, work) {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://loopback.invalid');
      const context = req.headers['x-test-merchant'] === 'yes' ? { session: f.session, row: f.row } : {};
      if (!(await f.domains.handle(req, res, url, context))) { res.writeHead(404); res.end(); }
    } catch (error) { errorResponse(res, error); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = async (path, { method = 'GET', body, host = HOST, origin = `https://${host}`, headers = {} } = {}) => {
    return new Promise((resolve, reject) => {
      const transport = httpRequest(`${base}${path}`, { method, headers: { Host: host, Origin: origin,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers } }, response => {
        const chunks = []; response.on('data', chunk => chunks.push(chunk)); response.on('error', reject);
        response.on('end', () => { const text = Buffer.concat(chunks).toString('utf8');
          const isJson = String(response.headers['content-type'] || '').includes('application/json');
          resolve({ status: response.statusCode, headers: response.headers, text, data: text && isJson ? JSON.parse(text) : null }); });
      });
      transport.on('error', reject); transport.end(body !== undefined ? JSON.stringify(body) : undefined);
    });
  };
  try { await work(request); } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}

test('claim is executable, exact Shopify primary-domain scoped, permanent and idempotent, with no provider mutation', async () => {
  const f = fixture();
  const created = await f.claim();
  assert.equal(created.domain.hostname, HOST); assert.equal(created.available, false);
  assert.equal(created.nativeVerified, false); assert.equal(f.calls.register, 0); assert.equal(f.calls.verify, 0);
  assert.match(created.domain.instructions.ownership.value, new RegExp(`^mulch-checkout-v1=${f.state.saved.id}:`));
  assert.equal(created.domain.instructions.routing.value, TARGET);
  const id = f.state.saved.id; await f.claim(); assert.equal(f.state.saved.id, id);
  await assert.rejects(f.domains.claim(f.session, f.row, { hostname: 'checkout.unrelated-merchant.com', confirmed: true }), { code: 'checkout_domain_unrelated' });
  await assert.rejects(f.domains.claim(f.session, f.row, { hostname: PRIMARY, confirmed: true }), { code: 'checkout_domain_unrelated' });
  await assert.rejects(f.domains.claim(f.session, f.row, { hostname: `www.${PRIMARY}`, confirmed: true }), { code: 'checkout_domain_subdomain_required' });
  await assert.rejects(f.domains.claim(f.session, f.row, { hostname: `pay.${PRIMARY}`, confirmed: true }), { code: 'checkout_domain_binding_changed' });
});
test('missing user custom domain, provider and schema produce honest fail-closed status without startup I/O', async () => {
  let calls = 0;
  const disabled = createCheckoutDomains({ pool: { async query() { calls++; throw new Error('PRIVATE_SQL'); } }, env: {} });
  assert.equal(calls, 0); assert.equal(disabled.configured, false); assert.equal(await disabled.schemaReady(), false);
  const f = fixture(); const empty = await f.domains.status(f.session, f.row);
  assert.equal(empty.domain, null); assert.equal(empty.available, false); assert.match(empty.message, /No custom domain/);
  f.state.schema = false;
  const status = await f.domains.status(f.session, f.row); assert.equal(status.schemaReady, false);
  await assert.rejects(f.claim(), { code: 'checkout_domains_unavailable' }); assert.equal(f.calls.native.length, 0);
});
test('DNS ownership, exact canonical target and separate certificate all required before verified host routing', async () => {
  const f = fixture(); await f.claim(); f.state.dns.ownership = false;
  assert.equal((await f.verify()).domain.issue, 'ownership_required'); assert.equal(f.calls.domain, 0);
  f.state.dns = { ownership: true, target: false, addresses: [] };
  assert.equal((await f.verify()).domain.issue, 'dns_target_mismatch'); assert.equal(f.calls.domain, 0);
  f.state.dns = { ownership: true, target: true, addresses: ['127.0.0.1'] };
  assert.equal((await f.verify()).domain.issue, 'dns_target_mismatch');
  f.state.dns.addresses = ['216.24.57.1']; f.state.certificate.authorized = false;
  assert.equal((await f.verify()).domain.issue, 'tls_unhealthy');
  f.state.certificate = { ...TLS }; const result = await f.verify();
  assert.equal(result.domain.verified, true); assert.equal(result.domain.ssl.healthy, true); assert.equal(result.available, true);
  assert.equal((await f.domains.resolveHost(HOST)).storeId, f.row.id);
  assert.equal(f.calls.register, 0); assert.equal(f.calls.verify, 0);
  f.state.saved.verified_until = new Date(0);
  await assert.rejects(f.domains.resolveHost(HOST), { code: 'not_found' });
});
test('Render service/owner pin and merchant primary-domain identity prevent takeover', async () => {
  const f = fixture(); f.state.renderService.id = 'srv_unrelated';
  await assert.rejects(f.claim(), { code: 'checkout_domains_unavailable' }); assert.equal(f.state.saved, null);
  f.state.renderService.id = SERVICE; f.state.renderService.ownerId = 'tea_unrelated';
  await assert.rejects(f.claim(), { code: 'checkout_domains_unavailable' });
  f.state.renderService.ownerId = OWNER; await f.claim(); f.state.primary = 'new-merchant-domain.com';
  const result = await f.verify(); assert.equal(result.domain.issue, 'binding_changed'); assert.equal(result.available, false);
  assert.equal(f.state.saved.primary_domain, PRIMARY);
});
test('paid access is checked for each host lookup; only the existing exact administrator exception survives expired dates', async () => {
  const f = fixture(); await f.liveFixture(); f.state.hasAccess = false;
  await assert.rejects(f.domains.resolveHost(HOST), { code: 'subscription_required' });
  f.state.hasAccess = true; f.state.row.paid_until = new Date(0);
  await assert.rejects(f.domains.resolveHost(HOST), { code: 'subscription_required' });
  const admin = fixture({ admin: true }); admin.state.row.paid_until = new Date(0); admin.state.row.verification_expires_at = new Date(0);
  await admin.liveFixture(); assert.equal((await admin.domains.resolveHost(HOST)).storeId, admin.row.id);
  admin.state.user.email = 'unrelated@domain-merchant.com'; await assert.rejects(admin.domains.resolveHost(HOST), { code: 'subscription_required' });
});
test('Verify is read-only even with mutation approvals; original unknown native write is never retried', async () => {
  const noApproval = fixture(); await noApproval.claim(); noApproval.state.renderDomain = null;
  assert.equal((await noApproval.verify()).domain.issue, 'domain_registration_required'); assert.equal(noApproval.calls.register, 0);
  const approved = fixture({ approval: true }); await approved.claim(); approved.state.renderDomain = null;
  const first = await approved.verify(); assert.equal(first.domain.issue, 'domain_registration_required'); assert.equal(approved.calls.register, 0);
  approved.state.saved.registration_started_at = new Date();
  const second = await approved.verify(); assert.equal(second.domain.issue, 'registration_unknown'); assert.equal(approved.calls.register, 0);
});
test('verification is a single durable cooldown-bounded pass, no polling and no indefinite injected-provider wait', async () => {
  const f = fixture(); await f.claim(); await f.verify();
  await assert.rejects(f.domains.verify(f.session, f.row, {}), { code: 'checkout_domain_rate_limited' });
  const timeout = fixture({ timeout: 15 }); await timeout.claim(); timeout.state.dnsHook = () => new Promise(() => {});
  const before = Date.now(); const result = await timeout.verify();
  assert.equal(result.available, false); assert.equal(result.domain.issue, 'verification_unavailable'); assert.ok(Date.now() - before < 1000);
});
test('disable invalidates routing durably and never deletes/reassigns or removes provider domain', async () => {
  const f = fixture(); await f.liveFixture(); const id = f.state.saved.id;
  await f.domains.disable(f.session, f.row, { confirmed: true });
  await assert.rejects(f.domains.resolveHost(HOST), { code: 'not_found' });
  await assert.rejects(f.verify(), { code: 'checkout_domain_disabled' });
  assert.equal(f.state.saved.id, id); assert.equal(f.calls.register, 0);
  assert.ok(!f.calls.sql.some(({ q }) => /DELETE FROM|DROP TABLE|mulch_fee_attempts/.test(q)));
});
test('host guard rejects arbitrary stores, forwarded-host confusion and merchant/auth APIs on verified domains', async () => {
  const f = fixture(); await f.liveFixture();
  const req = { headers: { host: HOST, 'x-forwarded-host': 'attacker.com' } };
  assert.equal((await f.domains.guardHost(req, new URL('https://placeholder/checkout'))).custom, true);
  await assert.rejects(f.domains.guardHost(req, new URL(`https://placeholder/checkout/store/${randomUUID()}`)), { code: 'not_found' });
  await assert.rejects(f.domains.guardHost(req, new URL('https://placeholder/api/session')), { code: 'not_found' });
  await assert.rejects(f.domains.guardHost(req, new URL(`/api/stores/${f.row.id}/checkout-domain`, 'https://placeholder')), { code: 'not_found' });
  await assert.rejects(f.domains.guardHost({ headers: { host: 'unknown-merchant.com', 'x-forwarded-host': HOST } }, new URL('https://placeholder/checkout')), { code: 'not_found' });
  await assert.rejects(f.domains.guardHost({ headers: { host: `${HOST}:8443` } }, new URL('https://placeholder/checkout')), { code: 'not_found' });
  assert.equal(publicCheckoutDomainPath('/api/session'), false); assert.equal(publicCheckoutDomainPath('/api/shopper/stores/abc'), false);
  assert.equal(publicCheckoutDomainPath('/api/checkout-domain/store'), true);
});
test('in-flight disable and paid expiry cannot be overwritten by late successful TLS verification', async () => {
  const disabled = fixture(); await disabled.claim();
  disabled.state.certificateHook = async () => {
    await disabled.domains.disable(disabled.session, disabled.row, { confirmed: true });
    return { ...TLS };
  };
  await assert.rejects(disabled.verify(), { code: 'checkout_domain_binding_changed' });
  assert.equal(disabled.state.saved.state, 'disabled'); assert.equal(disabled.state.saved.verified_until, null);
  const expired = fixture(); await expired.claim();
  expired.state.certificateHook = async () => { expired.state.row.paid_until = new Date(0); return { ...TLS }; };
  await assert.rejects(expired.verify(), { code: 'subscription_required' });
  assert.notEqual(expired.state.saved.state, 'verified'); assert.equal(expired.state.saved.verified_until, null);
});
test('a valid capability obtained outside this domain does not grant domain checkout consent', async () => {
  const f = fixture(); await f.liveFixture();
  await loopback(f, async request => {
    const response = await request(`/api/checkout-domain/checkouts/${f.checkoutId}/pay`, { method: 'POST',
      headers: { 'X-Mulch-Checkout-Token': f.token }, body: { confirmationToken: 'isolated-no-payment' } });
    assert.equal(response.status, 409); assert.equal(response.data.error, 'buyer_consent_required'); assert.equal(f.calls.pay, 0);
  });
});
test('real loopback controller requires buyer consent, same verified HTTPS origin, and exact capability/store binding', async () => {
  const f = fixture(); await f.liveFixture();
  await loopback(f, async request => {
    const info = await request('/api/checkout-domain/store'); assert.equal(info.status, 200, JSON.stringify(info.data)); assert.equal(info.data.hostname, HOST);
    assert.equal(JSON.stringify(info.data).includes(f.user.email), false);
    const denied = await request('/api/checkout-domain/checkouts', { method: 'POST', body: { checkout: { requestId: 'fixture' }, consent: { accepted: false, policyVersion: CHECKOUT_DOMAIN_BUYER_POLICY } } });
    assert.equal(denied.status, 409); assert.equal(f.calls.create, 0);
    const body = { checkout: { requestId: 'fixture' }, consent: { accepted: true, policyVersion: CHECKOUT_DOMAIN_BUYER_POLICY } };
    const wrongOrigin = await request('/api/checkout-domain/checkouts', { method: 'POST', body, origin: 'https://unrelated-merchant.com' });
    assert.equal(wrongOrigin.status, 403); assert.equal(f.calls.create, 0);
    const created = await request('/api/checkout-domain/checkouts', { method: 'POST', body });
    assert.equal(created.status, 201); assert.match(created.data.checkoutUrl, new RegExp(`^https://${HOST}/checkout/shopper/`));
    const path = `/api/checkout-domain/checkouts/${f.checkoutId}`;
    assert.equal((await request(path)).status, 404);
    assert.equal((await request(path, { headers: { 'X-Mulch-Checkout-Token': f.token } })).status, 200);
    f.authorized.store_id = randomUUID();
    const cross = await request(`${path}/pay`, { method: 'POST', headers: { 'X-Mulch-Checkout-Token': f.token }, body: { confirmationToken: 'isolated-no-payment' } });
    assert.equal(cross.status, 404); assert.equal(f.calls.pay, 0);
    f.authorized.store_id = f.row.id;
    const payment = await request(`${path}/pay`, { method: 'POST', headers: { 'X-Mulch-Checkout-Token': f.token }, body: { confirmationToken: 'isolated-no-payment' } });
    assert.equal(payment.status, 200); assert.equal(payment.data.status, 'prepared'); assert.equal(f.calls.pay, 1);
    // This is an injected no-payment stub: it does not charge or activate anything.
    assert.equal((await request('/checkout')).status, 303);
    assert.equal((await request('/api/checkout-domain/store?storeId=foreign')).status, 400);
  });
});
test('protected handle cannot be invoked without exact owned context and sanitizes unexpected provider errors over loopback', async () => {
  const f = fixture(); const path = `/api/stores/${f.row.id}/checkout-domain`;
  await loopback(f, async request => {
    assert.equal((await request(path, { host: 'merchant.mulchcheckout.com' })).status, 404);
    const status = await request(path, { host: 'merchant.mulchcheckout.com', headers: { 'X-Test-Merchant': 'yes' } });
    assert.equal(status.status, 200); assert.equal(status.data.available, false);
    f.state.renderService.id = 'SECRET_UNRELATED_SERVICE';
    const failed = await request(`${path}/claim`, { method: 'POST', host: 'merchant.mulchcheckout.com', headers: { 'X-Test-Merchant': 'yes' }, body: { hostname: HOST, confirmed: true } });
    assert.equal(failed.status, 503); assert.equal(JSON.stringify(failed.data).includes('SECRET_'), false);
  });
});
test('DNS probe rejects missing challenge, wrong CNAME, AAAA, private-target DNS, loops and unsafe hostnames', async () => {
  for (const host of ['http://attacker.com', 'localhost', '127.0.0.1', 'metadata.internal', 'foo.local', '*.merchant.com', 'foo.com:443', 'foo..com', ' foo.com', 'a.nip.io']) {
    assert.throws(() => checkoutDomainHostname(host));
  }
  for (const ip of ['127.0.0.1', '10.1.1.1', '169.254.169.254', '172.16.1.1', '192.168.1.1', '100.64.0.1', '198.18.0.1', '::1', '203.0.113.1']) assert.equal(checkoutDomainPublicIPv4(ip), false);
  const state = { txt: [['split-', 'challenge']], cname: [TARGET], v6: [], ips: ['216.24.57.1'] };
  const calls = [];
  const resolver = { async resolveTxt(host) { calls.push(host); return state.txt; }, async resolve6() { return state.v6; },
    async resolveCname() { return state.cname; }, async resolve4() { return state.ips; }, async resolveCaa() { return []; } };
  const probe = createCheckoutDomainProbe({ resolver, connect() { throw new Error('No TLS expected'); } });
  const check = () => probe.dns({ hostname: HOST, challenge: 'split-challenge', target: TARGET });
  assert.equal((await check()).target, true); assert.equal(calls[0], `_mulch-checkout.${HOST}`);
  state.txt = [['wrong']]; assert.equal((await check()).ownership, false);
  state.txt = [['split-challenge']]; state.v6 = ['::1']; assert.equal((await check()).target, false);
  state.v6 = []; state.cname = ['unrelated.onrender.com']; assert.equal((await check()).target, false);
  state.cname = [TARGET]; state.ips = ['169.254.169.254']; assert.equal((await check()).target, false);
  state.ips = ['216.24.57.1']; state.cname = [HOST]; assert.equal((await check()).target, false);
});
test('TLS probe pins canonical public IP and exact SNI, never fetches supplied hostname or trusts TLS flags alone', async () => {
  let captured;
  const probe = createCheckoutDomainProbe({ connect(options) {
    captured = options; const socket = new EventEmitter(); socket.authorized = false;
    socket.destroy = () => {}; socket.setTimeout = () => {};
    socket.getPeerCertificate = () => ({}); setImmediate(() => socket.emit('secureConnect')); return socket;
  } });
  await assert.rejects(probe.certificate({ hostname: HOST, addresses: ['216.24.57.1'] }));
  assert.equal(captured.host, '216.24.57.1'); assert.equal(captured.servername, HOST); assert.equal(captured.port, 443); assert.equal(captured.rejectUnauthorized, true);
  await assert.rejects(probe.certificate({ hostname: HOST, addresses: ['127.0.0.1'] }), { code: 'checkout_domain_provider_unavailable' });
});
test('default Render adapter uses official read shapes and fixed service/owner, no mutation even with approval and no redirect following', async () => {
  const requests = [];
  const domain = { id: 'cdm_mock', name: HOST, domainType: 'subdomain', redirectForName: '', verificationStatus: 'verified', server: { id: SERVICE } };
  const fetchImpl = async (url, options) => {
    requests.push({ url, options });
    assert.equal(options.redirect, 'error');
    assert.equal(options.method, 'GET');
    if (url.endsWith(`/services/${SERVICE}`)) return Response.json({ id: SERVICE, ownerId: OWNER, type: 'web_service', suspended: 'not_suspended', serviceDetails: { url: `https://${TARGET}` } });
    return Response.json(domain);
  };
  const env = { ...ENV, MULCH_CHECKOUT_DOMAINS_RENDER_API_KEY: 'isolated-no-real-key',
    MULCH_CHECKOUT_DOMAINS_RENDER_KEY_SERVICE_ID: SERVICE, MULCH_CHECKOUT_DOMAINS_RENDER_READ_ONLY_CONFIRMED: 'yes' };
  const readOnly = createCheckoutDomainRenderProvider({ env, fetchImpl }); await readOnly.domain(HOST);
  assert.equal(readOnly.register, undefined); assert.equal(readOnly.verify, undefined); assert.equal(readOnly.mutationsApproved, false);
  assert.ok(requests.every(({ options }) => options.method === 'GET'));
  const approved = createCheckoutDomainRenderProvider({ env: { ...env, MULCH_CHECKOUT_DOMAINS_PROVIDER_MUTATIONS_APPROVED: 'yes', MULCH_CHECKOUT_DOMAINS_COST_APPROVED: 'yes' }, fetchImpl });
  assert.equal((await approved.domain(HOST)).id, domain.id); assert.equal(approved.mutationsApproved, false);
  assert.equal(approved.register, undefined); assert.equal(approved.verify, undefined);
  assert.ok(requests.every(({ url }) => url.startsWith(`https://api.render.com/v1/services/${SERVICE}`)));
  assert.ok(requests.every(({ options }) => options.body === undefined));
});
test('migration is additive/idempotent, reserves immutable store/domain/owner/service and does not grant privileges or migrate at startup', async () => {
  const sql = await readFile(new URL('../migrations/015_checkout_domains.sql', import.meta.url), 'utf8');
  assert.match(sql, /CREATE TABLE IF NOT EXISTS mulch_checkout_domains/);
  assert.match(sql, /store_id uuid NOT NULL UNIQUE/); assert.match(sql, /hostname text NOT NULL UNIQUE/);
  assert.match(sql, /TG_OP='DELETE'/); assert.match(sql, /Original checkout domain and exact-store bindings are immutable/);
  assert.match(sql, /ON CONFLICT\(version\) DO NOTHING/); assert.match(sql, /IF NOT EXISTS \(SELECT 1 FROM pg_trigger/);
  assert.equal(/\bGRANT\b|\bDROP\s+(?:TABLE|TRIGGER)|\bDELETE\s+FROM/i.test(sql), false);
});

test('domain readiness rechecks DNS after TLS and blocks ownership/address rebinding without reconnecting', async () => {
  for (const changedDns of [
    { ownership: false, target: true, addresses: ['216.24.57.1'] },
    { ownership: true, target: false, addresses: ['216.24.57.1'] },
    { ownership: true, target: true, addresses: ['216.24.57.2'] },
    { ownership: true, target: true, addresses: ['127.0.0.1'] },
    { ownership: true, target: true, addresses: [] }
  ]) {
    const f = fixture(); await f.claim();
    f.state.certificateHook = async () => { f.state.dns = changedDns; return { ...TLS }; };
    const result = await f.verify();
    assert.equal(result.available, false); assert.equal(result.nativeVerified, false);
    assert.equal(result.domain.issue, changedDns.ownership ? 'dns_target_mismatch' : 'ownership_required');
    assert.equal(f.calls.certificate, 1); assert.equal(f.calls.register, 0); assert.equal(f.calls.verify, 0);
    assert.equal(f.state.saved.verified_until, null); assert.equal(f.state.saved.ssl_fingerprint, null);
    await assert.rejects(f.domains.resolveHost(HOST), { code: 'not_found' });
  }
});
test('domain readiness rechecks provider identity/status after TLS and never accepts a replaced domain', async () => {
  for (const mutate of [
    f => { f.state.renderDomain.id = 'cdm_replaced'; },
    f => { f.state.renderDomain.verificationStatus = 'unverified'; },
    f => { f.state.renderDomain.server.id = 'srv_unrelated'; },
    f => { f.state.renderService.ownerId = 'tea_unrelated'; }
  ]) {
    const f = fixture(); await f.claim();
    f.state.certificateHook = async () => { mutate(f); return { ...TLS }; };
    const result = await f.verify();
    assert.equal(result.available, false); assert.equal(result.nativeVerified, false);
    assert.equal(f.state.saved.verified_until, null); assert.equal(f.calls.register, 0);
  }
});
test('TLS transport failures produce actionable sanitized blocked status without a routing lease', async () => {
  const f = fixture(); await f.claim();
  f.state.certificateHook = async () => { throw new Error('PRIVATE_CERTIFICATE_PROVIDER_OBJECT'); };
  const result = await f.verify();
  assert.equal(result.domain.issue, 'tls_unhealthy'); assert.match(result.domain.action, /certificate/);
  assert.equal(result.nativeVerified, false); assert.equal(result.available, false);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_CERTIFICATE/);
});
test('routing target does not become an alternate merchant/customer host; only its exact health check is allowed', async () => {
  const f = fixture(); await f.liveFixture();
  for (const pathname of ['/api/session', '/api/auth/login', '/api/customer-portal/session', `/api/stores/${f.row.id}/checkout-domain`, '/checkout', '/healthz?storeId=foreign']) {
    await assert.rejects(f.domains.guardHost({ method: 'GET', headers: { host: TARGET } }, new URL(pathname, `https://${TARGET}`)), { code: 'not_found' });
  }
  assert.deepEqual(await f.domains.guardHost({ method: 'GET', headers: { host: TARGET } }, new URL(`https://${TARGET}/healthz`)), { custom: false });
  await assert.rejects(f.domains.guardHost({ method: 'POST', headers: { host: TARGET } }, new URL(`https://${TARGET}/healthz`)), { code: 'not_found' });
  await loopback(f, async request => {
    const response = await request(`/api/stores/${f.row.id}/checkout-domain`, { host: TARGET, headers: { 'X-Test-Merchant': 'yes' } });
    assert.equal(response.status, 404);
  });
});
test('status configuration is actionable and filters untrusted provider diagnostics; no constructor I/O or native verification', async () => {
  const f = fixture(); f.provider.requirements = ['PRIVATE_PROVIDER_KEY', 'separate_render_read_key_required']; f.provider.configured = false;
  // Constructor captures provider readiness; use a new runtime with the disabled adapter.
  const runtime = createCheckoutDomains({ env: { ...ENV, MULCH_CHECKOUT_DOMAINS_ENABLED: 'no' }, pool: f.pool, models: f.models, provider: f.provider, probe: f.probe });
  const result = await runtime.status(f.session, f.row);
  assert.equal(result.configured, false); assert.equal(result.nativeVerified, false); assert.equal(result.domain, null);
  assert.equal(result.configuration.readOnly, true); assert.equal(result.configuration.hostnameRequired, true);
  assert.ok(result.configuration.requirements.includes('runtime_disabled'));
  assert.ok(result.configuration.requirements.includes('separate_render_read_key_required'));
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_PROVIDER_KEY/);
  assert.match(result.configuration.hostnameRule, /customer account hostname/);
  assert.equal(f.calls.native.length, 0); assert.equal(f.calls.service, 0);
});

test('foreign merchant sessions and paid-expired status cannot read or mutate domain readiness', async () => {
  const f = fixture(), foreign = { user: { id: randomUUID(), email: 'foreign@domains-fixture.com' } };
  await assert.rejects(f.domains.status(foreign, f.row), { code: 'unauthenticated' });
  await assert.rejects(f.domains.claim(foreign, f.row, { hostname: HOST, confirmed: true }), { code: 'unauthenticated' });
  assert.equal(f.state.saved, null); assert.equal(f.calls.service, 0); assert.equal(f.calls.native.length, 0);
  f.state.row.verification_expires_at = new Date(0);
  await assert.rejects(f.domains.status(f.session, f.row), { code: 'subscription_required' });
  assert.equal(f.calls.service, 0); assert.equal(f.calls.native.length, 0);
});
test('capacity status is owner-admin-only, privacy-preserving, and fail-closed on read failure', async () => {
  const merchant = fixture(); let reads = 0;
  merchant.provider.capacity = async () => { reads++; return { includedLimit: 2, used: 3, scope: 'workspace', conservative: true, inventoryComplete: true }; };
  const ordinary = await merchant.domains.status(merchant.session, merchant.row);
  assert.equal(ordinary.capacity, null); assert.equal(reads, 0);
  const admin = fixture({ admin: true }); admin.provider.capacity = async () => { reads++; throw new Error('PRIVATE_NATIVE_ERROR'); };
  const unavailable = await admin.domains.status(admin.session, admin.row);
  assert.deepEqual(unavailable.capacity, { state: 'unavailable', scope: 'workspace', used: null, includedLimit: 2,
    remaining: null, conservative: true, extraDomainMonthlyUsd: '0.25', estimatedMonthlyOverageUsd: null,
    checkedAt: null, inventoryComplete: false, automaticUpgrade: false });
  assert.doesNotMatch(JSON.stringify(unavailable), /PRIVATE_NATIVE_ERROR/);
});

test('owner capacity reports exact successful counts and decimal estimates without exposing native objects', async () => {
  for (const used of [0, 1, 2, 3, 7, 100]) {
    const f = fixture({ admin: true }); const checkedAt = new Date().toISOString();
    f.provider.capacity = async () => ({ includedLimit: 2, used, scope: 'workspace', conservative: true,
      inventoryComplete: true, checkedAt, nativeObject: 'PRIVATE_NATIVE_OBJECT' });
    const result = await f.domains.status(f.session, f.row), c = result.capacity;
    assert.equal(c.used, used); assert.equal(c.remaining, Math.max(0, 2 - used));
    assert.equal(c.state, used === 0 ? 'ok' : used === 1 ? 'warning' : 'full');
    const minor = Math.max(0, used - 2) * 25;
    assert.equal(c.estimatedMonthlyOverageUsd, `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, '0')}`);
    assert.equal(c.checkedAt, checkedAt); assert.equal(c.automaticUpgrade, false);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_NATIVE_OBJECT/);
  }
  const f = fixture({ admin: true }); f.provider.capacity = async () => {
    f.state.row.owner_id = randomUUID();
    return { includedLimit: 2, used: 1, scope: 'workspace', conservative: true, inventoryComplete: true };
  };
  await assert.rejects(f.domains.status(f.session, f.row));
});

test('verified custom domain serves Apple Pay domain association only when configured and rejects invalid payloads or methods', async () => {
  assert.equal(applePayDomainAssociation({}), null);
  assert.equal(applePayDomainAssociation({ MULCH_APPLE_PAY_DOMAIN_ASSOCIATION: '   ' }), null);
  assert.equal(applePayDomainAssociation({ MULCH_APPLE_PAY_DOMAIN_ASSOCIATION: 'bad\u0000byte' }), null);
  const unconfigured = fixture(); await unconfigured.liveFixture();
  await assert.rejects(unconfigured.domains.guardHost({ method: 'GET', headers: { host: HOST } }, new URL(`https://placeholder${APPLE_PAY_ASSOCIATION_PATH}`)), { code: 'not_found' });
  await loopback(unconfigured, async request => {
    assert.equal((await request(APPLE_PAY_ASSOCIATION_PATH)).status, 404);
  });
  const payload = '7B2276657273696F6E223A312C226D65726368616E74223A2277686F70227D';
  const configured = fixture({ extraEnv: { MULCH_APPLE_PAY_DOMAIN_ASSOCIATION: `  ${payload}\n` } });
  await configured.liveFixture();
  assert.equal((await configured.domains.guardHost({ method: 'GET', headers: { host: HOST } }, new URL(`https://placeholder${APPLE_PAY_ASSOCIATION_PATH}`))).custom, true);
  await assert.rejects(configured.domains.guardHost({ method: 'POST', headers: { host: HOST } }, new URL(`https://placeholder${APPLE_PAY_ASSOCIATION_PATH}`)), { code: 'not_found' });
  await assert.rejects(configured.domains.guardHost({ method: 'GET', headers: { host: HOST } }, new URL(`https://placeholder${APPLE_PAY_ASSOCIATION_PATH}?x=1`)), { code: 'not_found' });
  await loopback(configured, async request => {
    const ok = await request(APPLE_PAY_ASSOCIATION_PATH);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers['content-type'], 'text/plain; charset=utf-8');
    assert.equal(ok.text, payload);
    assert.equal((await request(APPLE_PAY_ASSOCIATION_PATH, { method: 'POST' })).status, 404);
    assert.equal((await request(`${APPLE_PAY_ASSOCIATION_PATH}?extra=1`)).status, 404);
  });
});

test('verified custom domain redirects portal, subscription enrollment, and offer entrypoints cleanly to canonical APP_ORIGIN while blocking foreign stores and APIs', async () => {
  const f = fixture(); await f.liveFixture();
  const offerId = randomUUID();
  const foreignStoreId = randomUUID();
  await loopback(f, async request => {
    const portalRoot = await request('/customer-portal');
    assert.equal(portalRoot.status, 303);
    assert.equal(portalRoot.headers.location, `${ENV.APP_ORIGIN}/customer-portal/${f.row.id}`);
    assert.equal(portalRoot.headers['referrer-policy'], 'no-referrer');
    const portalBound = await request(`/customer-portal/${f.row.id}`);
    assert.equal(portalBound.status, 303);
    assert.equal(portalBound.headers.location, `${ENV.APP_ORIGIN}/customer-portal/${f.row.id}`);
    assert.equal((await request(`/customer-portal/${foreignStoreId}`)).status, 404);
    assert.equal((await request('/customer-portal', { method: 'POST' })).status, 404);
    assert.equal((await request('/customer-portal?foo=bar')).status, 400);
    const offerPath = `/customer-offers/checkouts/${f.checkoutId}`;
    const offerRes = await request(offerPath);
    assert.equal(offerRes.status, 303);
    assert.equal(offerRes.headers.location, `${ENV.APP_ORIGIN}${offerPath}`);
    const subPath = `/customer-subscriptions/checkouts/${f.checkoutId}/offers/${offerId}`;
    const subRes = await request(subPath);
    assert.equal(subRes.status, 303);
    assert.equal(subRes.headers.location, `${ENV.APP_ORIGIN}${subPath}`);
    assert.equal((await request(subPath, { method: 'POST' })).status, 404);
    assert.equal((await request('/api/customer-portal/session')).status, 404);
  });
});

test('Permissions-Policy keeps payment=() by default and allows Whop Elements payment only when MULCH_EXPRESS_WALLETS_VERIFIED=yes on shopper pages', () => {
  const collect = (env, shopper) => {
    const headers = {};
    securityHeaders({ setHeader(k, v) { headers[k] = v; } }, env, shopper, false);
    return headers;
  };
  assert.equal(collect({}, true)['Permissions-Policy'], 'camera=(), microphone=(), geolocation=(), payment=()');
  assert.doesNotMatch(collect({}, true)['Content-Security-Policy'], /pay\.google\.com|applepay\.cdn-apple\.com/);
  assert.equal(collect({ MULCH_EXPRESS_WALLETS_VERIFIED: 'yes' }, false)['Permissions-Policy'], 'camera=(), microphone=(), geolocation=(), payment=()');
  assert.doesNotMatch(collect({ MULCH_EXPRESS_WALLETS_VERIFIED: 'yes' }, false)['Content-Security-Policy'], /pay\.google\.com|applepay\.cdn-apple\.com/);
  const enabled = collect({ MULCH_EXPRESS_WALLETS_VERIFIED: 'yes' }, true);
  assert.equal(enabled['Permissions-Policy'], 'camera=(), microphone=(), geolocation=(), payment=(self "https://cdn.whop.com")');
  assert.match(enabled['Content-Security-Policy'], /https:\/\/pay\.google\.com/);
  assert.match(enabled['Content-Security-Policy'], /https:\/\/applepay\.cdn-apple\.com/);
  assert.doesNotMatch(enabled['Content-Security-Policy'], /paypal\.com|braintree/i);
});
