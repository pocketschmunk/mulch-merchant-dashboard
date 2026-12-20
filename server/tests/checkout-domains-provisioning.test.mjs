import test from 'node:test';
import assert from 'node:assert/strict';
import { createCheckoutDomainRenderProvider, CHECKOUT_DOMAIN_RENDER_SERVICE as SERVICE,
  CHECKOUT_DOMAIN_RENDER_OWNER as OWNER } from '../src/checkout-domains-provider.js';
const HOST = 'checkout.domains-transport.com', TARGET = 'mulch-domains-transport.onrender.com';
const OTHER = 'srv-aaaaaaaaaaaaaaaaaaaa';
const ENV = { MULCH_CHECKOUT_DOMAINS_RENDER_TARGET: TARGET,
  MULCH_CHECKOUT_DOMAINS_RENDER_API_KEY: 'synthetic-read-key', MULCH_CHECKOUT_DOMAINS_RENDER_KEY_SERVICE_ID: SERVICE,
  MULCH_CHECKOUT_DOMAINS_RENDER_READ_ONLY_CONFIRMED: 'yes',
  MULCH_CHECKOUT_DOMAINS_RENDER_PROVISION_API_KEY: 'synthetic-provision-key',
  MULCH_CHECKOUT_DOMAINS_RENDER_PROVISION_KEY_SERVICE_ID: SERVICE,
  MULCH_CHECKOUT_DOMAINS_RENDER_PROVISION_PERMISSIONS_CONFIRMED: 'yes',
  MULCH_CHECKOUT_DOMAINS_RENDER_CAPACITY_EXCLUSIVE_WRITER_CONFIRMED: 'yes',
  MULCH_CHECKOUT_DOMAINS_PROVIDER_MUTATIONS_APPROVED: 'yes', MULCH_CHECKOUT_DOMAINS_COST_APPROVED: 'yes' };
const service = id => ({ id, ownerId: OWNER, type: 'web_service', suspended: 'not_suspended', serviceDetails: { url: `https://${TARGET}` } });
const domain = () => ({ id: 'cdm_transport', name: HOST, domainType: 'subdomain', redirectForName: '',
  publicSuffix: 'com', createdAt: new Date().toISOString(), verificationStatus: 'unverified', server: { id: SERVICE } });
function fixture({ env = ENV, alter = () => undefined, timeout = 100 } = {}) {
  const state = { exists: false, domains: 0, otherDomains: 0, serviceOwner: OWNER };
  const calls = [];
  const provider = createCheckoutDomainRenderProvider({ env, requestTimeoutMs: timeout,
    fetchImpl: async (url, options) => {
      calls.push({ url, options }); const changed = alter(url, options, state, calls);
      if (changed !== undefined) return changed;
      const path = new URL(url).pathname;
      if (path === '/v1/services') return Response.json([SERVICE, OTHER].map(id => ({ service: service(id), cursor: id })));
      if (path === `/v1/services/${SERVICE}`) return Response.json({ ...service(SERVICE), ownerId: state.serviceOwner });
      if (path === `/v1/services/${OTHER}/custom-domains`) return Response.json(Array.from({ length: state.otherDomains }, (_, i) => ({
        cursor: `other_${i}`, customDomain: { ...domain(), id: `cdm_other_${i}`, name: `other-${i}.domains-transport.com`, server: { id: OTHER } } })));
      if (path === `/v1/services/${SERVICE}/custom-domains` && options.method === 'GET') return Response.json(Array.from({ length: state.domains }, (_, i) => ({
        cursor: `domain_${i}`, customDomain: { ...domain(), id: `cdm_existing_${i}` } })));
      if (path === `/v1/services/${SERVICE}/custom-domains` && options.method === 'POST') {
        state.exists = true; state.domains++; return Response.json([domain()], { status: 201 });
      }
      if (path === `/v1/services/${SERVICE}/custom-domains/${HOST}/verify`) return new Response(null, { status: 202 });
      if (path === `/v1/services/${SERVICE}/custom-domains/${HOST}`) return state.exists ? Response.json(domain()) : new Response(null, { status: 404 });
      throw new Error(`Unexpected transport path ${path}`);
    } });
  return { provider, calls, state };
}
test('concrete transport adds one chosen hostname with official 201 array and separate credential; 202 is not readiness', async () => {
  const f = fixture(); assert.equal(f.provider.configured, true); assert.equal(f.provider.mutationsApproved, true);
  assert.equal(f.calls.length, 0);
  const created = await f.provider.register(HOST); assert.equal(created.id, 'cdm_transport'); assert.equal(created.verificationStatus, 'unverified');
  const accepted = await f.provider.verify(HOST, { domainId: created.id });
  assert.deepEqual(accepted, { triggered: true, domainId: created.id });
  const posts = f.calls.filter(c => c.options.method === 'POST'); assert.equal(posts.length, 2);
  assert.equal(posts[0].url, `https://api.render.com/v1/services/${SERVICE}/custom-domains`);
  assert.deepEqual(JSON.parse(posts[0].options.body), { name: HOST });
  assert.equal(posts[0].options.headers['Content-Type'], 'application/json');
  assert.equal(posts[1].url, `https://api.render.com/v1/services/${SERVICE}/custom-domains/${HOST}/verify`);
  assert.equal(posts[1].options.body, undefined);
  for (const { options, url } of f.calls) {
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, `Bearer ${options.method === 'POST' ? ENV.MULCH_CHECKOUT_DOMAINS_RENDER_PROVISION_API_KEY : ENV.MULCH_CHECKOUT_DOMAINS_RENDER_API_KEY}`);
    if (options.method === 'POST') assert.ok(url.startsWith(`https://api.render.com/v1/services/${SERVICE}/custom-domains`));
  }
});
test('native workspace inventory counts other services, aliases and unverified domains; minimum included allowance blocks overage', async () => {
  for (const [domains, otherDomains] of [[2, 0], [1, 1], [0, 2]]) {
    const f = fixture(); Object.assign(f.state, { domains, otherDomains });
    const snapshot = await f.provider.capacity();
    assert.deepEqual({ ...snapshot, checkedAt: undefined }, { includedLimit: 2, used: 2, canAdd: false,
      scope: 'workspace', conservative: true, inventoryComplete: true, checkedAt: undefined });
    assert.ok(Number.isFinite(Date.parse(snapshot.checkedAt)));
    await assert.rejects(f.provider.register(HOST), { code: 'checkout_domain_free_capacity_exhausted' });
    assert.equal(f.calls.some(c => c.options.method === 'POST'), false);
  }
  const free = fixture(); free.state.otherDomains = 1; assert.equal((await free.provider.capacity()).canAdd, true);
  const inventoryCall = free.calls.find(c => new URL(c.url).pathname === '/v1/services');
  assert.equal(new URL(inventoryCall.url).searchParams.get('ownerId'), OWNER);
  assert.equal(new URL(inventoryCall.url).searchParams.get('includePreviews'), 'true');
});
test('incomplete/malformed/out-of-workspace native capacity inventory never authorizes a paid domain', async () => {
  for (const inventory of [[], {}, Array(100).fill({ service: service(SERVICE), cursor: 'full' }),
    [{ service: { ...service(SERVICE), ownerId: 'tea_other' }, cursor: 'wrong-owner' }],
    [{ service: service(OTHER), cursor: 'missing-exact' }],
    [{ service: service(SERVICE), cursor: 'one' }, { service: service(SERVICE), cursor: 'duplicate' }]]) {
    const f = fixture({ alter: url => new URL(url).pathname === '/v1/services' ? Response.json(inventory) : undefined });
    await assert.rejects(f.provider.register(HOST), { code: 'checkout_domain_provider_unavailable' });
    assert.equal(f.calls.some(c => c.options.method === 'POST'), false);
  }
});
test('read-only capacity remains available without mutation approvals and follows finite cursor pages', async () => {
  const f = fixture({ env: { ...ENV, MULCH_CHECKOUT_DOMAINS_PROVIDER_MUTATIONS_APPROVED: undefined,
    MULCH_CHECKOUT_DOMAINS_COST_APPROVED: undefined, MULCH_CHECKOUT_DOMAINS_RENDER_CAPACITY_EXCLUSIVE_WRITER_CONFIRMED: undefined },
    alter: url => {
      const parsed = new URL(url);
      if (parsed.pathname === '/v1/services' && parsed.searchParams.has('cursor')) {
        return Response.json([{ service: service(SERVICE), cursor: 'service-final' }]);
      }
      return undefined;
    } });
  assert.equal(f.provider.mutationsApproved, false);
  assert.equal(typeof f.provider.register, 'undefined');
  const snapshot = await f.provider.capacity();
  assert.equal(snapshot.inventoryComplete, true);
  assert.equal(snapshot.used, 0);
  assert.equal(f.calls.some(call => call.options.method === 'POST'), false);
});
test('create rejects object/paired alias/wrong status and never retries an uncertain add', async () => {
  for (const [body, status] of [[domain(), 201], [[domain(), { ...domain(), name: 'www.domains-transport.com' }], 201],
    [[{ ...domain(), server: { id: OTHER } }], 201], [[{ ...domain(), createdAt: 'invalid' }], 201], [[domain()], 200], [[domain()], 402], [[domain()], 409]]) {
    const f = fixture({ alter: (url, options) => options.method === 'POST' ? Response.json(body, { status }) : undefined });
    await assert.rejects(f.provider.register(HOST), { code: 'checkout_domain_provider_unavailable' });
    assert.equal(f.calls.filter(c => c.options.method === 'POST').length, 1);
  }
  const timeout = fixture({ timeout: 20, alter: (url, options) => options.method === 'POST' ? new Promise(() => {}) : undefined });
  const before = Date.now(); await assert.rejects(timeout.provider.register(HOST), { code: 'checkout_domain_provider_unavailable' });
  assert.ok(Date.now() - before < 500); assert.equal(timeout.calls.filter(c => c.options.method === 'POST').length, 1);
});
test('existing Render access is accepted only via explicit configuration and capability review, never fallback or permission escalation', async () => {
  const existing = 'synthetic-existing-render-key';
  const env = { ...ENV, RENDER_API_KEY: existing, MULCH_CHECKOUT_DOMAINS_RENDER_API_KEY: existing,
    MULCH_CHECKOUT_DOMAINS_RENDER_PROVISION_API_KEY: existing, MULCH_CHECKOUT_DOMAINS_RENDER_READ_ONLY_CONFIRMED: undefined,
    MULCH_CHECKOUT_DOMAINS_RENDER_READ_AND_PROVISION_CONFIRMED: 'yes', MULCH_CHECKOUT_DOMAINS_RENDER_EXISTING_KEY_APPROVED: 'yes' };
  assert.equal(fixture({ env }).provider.mutationsApproved, true);
  assert.equal(fixture({ env: { ...env, MULCH_CHECKOUT_DOMAINS_RENDER_EXISTING_KEY_APPROVED: undefined } }).provider.configured, false);
  const broadOnly = fixture({ env: { ...env, MULCH_CHECKOUT_DOMAINS_RENDER_API_KEY: undefined,
    MULCH_CHECKOUT_DOMAINS_RENDER_PROVISION_API_KEY: undefined } });
  assert.equal(broadOnly.provider.configured, false); assert.equal(broadOnly.provider.register, undefined); assert.equal(broadOnly.calls.length, 0);
  for (const name of ['MULCH_CHECKOUT_DOMAINS_RENDER_CAPACITY_EXCLUSIVE_WRITER_CONFIRMED',
    'MULCH_CHECKOUT_DOMAINS_RENDER_PROVISION_PERMISSIONS_CONFIRMED','MULCH_CHECKOUT_DOMAINS_COST_APPROVED',
    'MULCH_CHECKOUT_DOMAINS_PROVIDER_MUTATIONS_APPROVED']) {
    const f = fixture({ env: { ...ENV, [name]: undefined } }); assert.equal(f.provider.configured, true);
    assert.equal(f.provider.mutationsApproved, false); assert.equal(f.provider.register, undefined); assert.equal(f.calls.length, 0);
  }
});
test('verify rejects changed native domain identity and any status other than documented 202', async () => {
  const identity = fixture(); identity.state.exists = true;
  await assert.rejects(identity.provider.verify(HOST, { domainId: 'cdm_original' }), { code: 'checkout_domain_provider_unavailable' });
  assert.equal(identity.calls.some(c => c.options.method === 'POST'), false);
  for (const status of [200, 201, 301, 401, 403, 429, 500]) {
    const f = fixture({ alter: (url, options) => options.method === 'POST' ? new Response('PRIVATE_PROVIDER', { status }) : undefined });
    f.state.exists = true;
    await assert.rejects(f.provider.verify(HOST), e => e.code === 'checkout_domain_provider_unavailable' && !e.message.includes('PRIVATE_'));
    assert.equal(f.calls.filter(c => c.options.method === 'POST').length, 1);
  }
});
test('paid-store pre-mutation reauthorization runs after provider preflight; rejection prevents any native POST', async () => {
  for (const operation of ['register', 'verify']) {
    const f = fixture(); f.state.exists = operation === 'verify'; let checked = 0;
    await assert.rejects(f.provider[operation](HOST, { beforeMutation: async () => {
      checked++; assert.ok(f.calls.some(c => c.options.method === 'GET'));
      throw Object.assign(new Error('Paid store expired'), { code: 'subscription_required' });
    } }), { code: 'subscription_required' });
    assert.equal(checked, 1); assert.equal(f.calls.some(c => c.options.method === 'POST'), false);
  }
});

test('read-only inventory actually follows full service and domain cursor pages and rejects repeated cursors', async () => {
  const firstServices = [{ service: service(SERVICE), cursor: 'target-service' },
    ...Array.from({ length: 49 }, (_, i) => ({ service: { ...service(`srv-${String(i).padStart(20, '0')}`), type: 'private_service' }, cursor: `private-${i}` }))];
  const targetDomains = Array.from({ length: 51 }, (_, i) => ({ cursor: `domain-page-${i}`,
    customDomain: { ...domain(), id: `cdm_paged_${i}`, name: `checkout-${i}.domains-transport.com` } }));
  const otherDomains = [{ cursor: 'other-final', customDomain: { ...domain(), id: 'cdm_other_final', server: { id: OTHER } } }];
  for (const repeated of [false, true]) {
    const f = fixture({ env: { ...ENV, MULCH_CHECKOUT_DOMAINS_PROVIDER_MUTATIONS_APPROVED: undefined },
      alter: url => {
        const u = new URL(url), cursor = u.searchParams.get('cursor');
        if (u.pathname === '/v1/services') return Response.json(cursor ? [{ service: service(OTHER), cursor: 'other-service' }] : firstServices);
        if (u.pathname === `/v1/services/${SERVICE}/custom-domains`) return Response.json(cursor && !repeated ? targetDomains.slice(50) : targetDomains.slice(0, 50));
        if (u.pathname === `/v1/services/${OTHER}/custom-domains`) return Response.json(otherDomains);
        return undefined;
      } });
    if (repeated) await assert.rejects(f.provider.capacity(), { code: 'checkout_domain_provider_unavailable' });
    else {
      const snapshot = await f.provider.capacity(); assert.equal(snapshot.used, targetDomains.length + otherDomains.length);
      assert.equal(snapshot.inventoryComplete, true); assert.equal(snapshot.canAdd, false);
    }
    assert.ok(f.calls.some(c => new URL(c.url).pathname === '/v1/services' && new URL(c.url).searchParams.get('cursor') === 'private-48'));
    assert.ok(f.calls.some(c => new URL(c.url).pathname === `/v1/services/${SERVICE}/custom-domains` && new URL(c.url).searchParams.get('cursor') === 'domain-page-49'));
    assert.equal(f.calls.some(c => c.options.method !== 'GET'), false);
  }
});
