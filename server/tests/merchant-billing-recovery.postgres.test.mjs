import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import net from 'node:net';
import pg from 'pg';
import { createEntitlements, SELLER_PLANS } from '../src/entitlements.js';
import { Models } from '../src/models.js';
import { withServer, fakeAuth, fakeEntitlements } from './api-fixtures.mjs';

const connection = process.env.TEST_DATABASE_URL;
const enabled = process.env.TEST_ALLOW_ISOLATED_DATABASE === 'yes' && Boolean(connection);
let database;
if (enabled) {
  database = new URL(connection);
  if (!['postgres:', 'postgresql:'].includes(database.protocol) || database.hostname !== '127.0.0.1' ||
      !/^\/mulch_[a-z0-9_]+_test$/.test(database.pathname) || !database.port || database.search) {
    throw new Error('Only an explicitly owned temporary loopback PostgreSQL test database is allowed.');
  }
}
const env = Object.freeze({
  APP_ORIGIN: 'https://merchant.example.test', WHOP_ENVIRONMENT: 'disabled',
  BILLING_VERIFICATION_ENABLED: 'yes', MULCH_BILLING_ENVIRONMENT: 'production',
  MULCH_BILLING_ACCOUNT_ID: 'biz_OfflineMerchantBilling',
  MULCH_BILLING_API_KEY: 'offline-merchant-billing-token-only'
});
const variants = Object.fromEntries(SELLER_PLANS.map(plan => [plan.code, plan.variantId]));
const money = amount => ({ amount, currency: 'usd', decimals: 2, display_decimals: 2 });
const general = { currency: 'usd', timezone: 'UTC', supportEmail: 'merchant-support@example.test', customDomain: '' };
const iso = value => new Date(value).toISOString();

// This proves only Mulch's source access lifecycle for merchant SaaS payments.
// Whop owns native rebilling/card updates. No provider mutation, shopper payment,
// subscription creation, plan modification, webhook or live credential is used.
test('merchant Standard/Premium billing recovery: real source gates and durable PostgreSQL data only', { skip: !enabled }, async t => {
  const allowedPorts = new Set([Number(database.port)]);
  const socketConnect = net.Socket.prototype.connect;
  t.mock.method(net.Socket.prototype, 'connect', function (...args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const options = typeof first === 'object' && first !== null ? first
      : { port: first, host: typeof args[1] === 'string' ? args[1] : 'localhost' };
    assert.equal(options.host, '127.0.0.1', 'Deny all sockets except the owned loopback database and HTTP fixture');
    assert.ok(allowedPorts.has(Number(options.port)), 'Deny unapproved network ports');
    return socketConnect.apply(this, args);
  });
  const localFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (input, options = {}) => {
    const url = new URL(input instanceof Request ? input.url : input);
    assert.equal(url.protocol, 'http:', 'Unmocked provider HTTP/TLS is forbidden');
    assert.equal(url.hostname, '127.0.0.1');
    assert.ok(allowedPorts.has(Number(url.port)), 'Only the explicit loopback HTTP fixture is allowed');
    assert.notEqual(Number(url.port), Number(database.port));
    return localFetch(input, { ...options, redirect: 'error' });
  });

  const pool = new pg.Pool({ connectionString: connection, max: 4 });
  const models = new Models(pool, env);
  try {
    // Supplied-file test runs do not migrate. Install only the schema needed by
    // real entitlement/store/resource/bootstrap paths into the fresh database.
    for (const file of ['../migrations/000_auth.sql', '../migrations/001_entitlements.sql',
      '../../fee-service/migrations/001_fee_ledger.sql', '../migrations/002_app.sql']) {
      await pool.query(await readFile(new URL(file, import.meta.url), 'utf8'));
    }

    for (const plan of ['standard', 'premium']) await t.test(`${plan} merchant membership access lifecycle`, async tt => {
      const suffix = randomUUID().replaceAll('-', '');
      const user = { id: randomUUID(), email: `merchant-${suffix}@example.test`, name: 'Offline merchant billing fixture' };
      const member = { id: `mber_${suffix}`, account_id: env.MULCH_BILLING_ACCOUNT_ID, email: user.email, user: { id: `user_${suffix}` } };
      await pool.query("INSERT INTO mulch_users(id,email,name,auth_provider,email_verified_at) VALUES($1,$2,$3,'email',now())", [user.id, user.email, user.name]);
      const epoch = Date.now();
      let now = epoch;
      const firstEnd = epoch + 86_400_000;
      const nextEnd = firstEnd + 30 * 86_400_000;
      const membership = { id: `mem_${suffix}`, account: { id: env.MULCH_BILLING_ACCOUNT_ID }, member_id: member.id,
        user_id: member.user.id, variant_id: variants[plan], status: 'active',
        current_period_start: iso(epoch - 29 * 86_400_000), current_period_end: iso(firstEnd), expires_at: null };
      const payment = (item, id, paidAt, overrides = {}) => ({ id, account_id: env.MULCH_BILLING_ACCOUNT_ID,
        member_id: member.id, membership_id: item.id, variant_id: item.variant_id, customer_email: user.email,
        status: 'paid', substatus: 'succeeded', auto_refunded: false, paid_at: iso(paidAt),
        total: money(item.variant_id === variants.standard ? '150.00' : '250.00'),
        refunded_amount: money('0.00'), presentment_refunded_amount: money('0.00'),
        billing_reason: 'subscription_cycle', ...overrides });
      const initialPayment = payment(membership, `pay_Initial${suffix}`, epoch - 60_000, { billing_reason: 'subscription_create' });
      let memberships = [membership];
      const payments = new Map([[membership.id, [initialPayment]]]);
      let failedRead = false;
      const requests = [];
      const transport = async (raw, options) => {
        // The only provider transport is in-memory and strictly read-only.
        const url = new URL(raw);
        requests.push({ method: options.method, pathname: url.pathname, membershipId: url.searchParams.get('membership_id') });
        assert.equal(options.method, 'GET');
        assert.equal(options.body, undefined);
        assert.equal(options.redirect, 'error');
        assert.equal(options.headers.Authorization, `Bearer ${env.MULCH_BILLING_API_KEY}`);
        assert.equal(url.origin, 'https://api.whop.com');
        assert.equal(url.searchParams.get('account_id'), env.MULCH_BILLING_ACCOUNT_ID);
        assert.equal(url.searchParams.get('first'), '100');
        let data;
        if (url.pathname === '/api/v1/members') {
          assert.equal(options.headers['Api-Version-Date'], '2026-11-19-2');
          assert.equal(url.searchParams.get('query'), user.email);
          data = [member];
        } else if (url.pathname === '/api/v1/memberships') {
          assert.equal(options.headers['Api-Version-Date'], '2026-11-23-3');
          assert.equal(url.searchParams.get('member_id'), member.id);
          assert.deepEqual(url.searchParams.getAll('variant_ids'), Object.values(variants));
          data = memberships;
        } else {
          assert.equal(url.pathname, '/api/v1/payments');
          assert.equal(options.headers['Api-Version-Date'], '2026-11-23-3');
          const item = memberships.find(value => value.id === url.searchParams.get('membership_id'));
          assert.ok(item);
          assert.equal(url.searchParams.get('member_id'), member.id);
          assert.equal(url.searchParams.get('variant_id'), item.variant_id);
          if (failedRead) return new Response('{}', { status: 503 });
          data = payments.get(item.id);
        }
        return new Response(JSON.stringify({ data, page_info: { has_next_page: false, end_cursor: null } }));
      };
      const makeBilling = () => createEntitlements({ pool, env, transport, clock: () => now });
      const billing = makeBilling();
      let store, resource, entitlementId, immutableEntitlement, retainedData;
      const row = async () => (await pool.query('SELECT * FROM mulch_entitlements WHERE provider_membership_id=$1', [membership.id])).rows[0];
      const identity = value => ({ id: value.id, userId: value.user_id, membershipId: value.provider_membership_id,
        memberId: value.provider_member_id, providerUserId: value.provider_user_id, accountId: value.provider_account_id,
        variantId: value.provider_variant_id, storeId: value.store_id, plan: value.plan, createdAt: value.created_at });
      const dataSnapshot = async () => ({
        stores: (await pool.query('SELECT * FROM mulch_app_stores WHERE owner_id=$1 ORDER BY id', [user.id])).rows,
        resources: (await pool.query('SELECT r.* FROM mulch_app_resources r JOIN mulch_app_stores s ON s.id=r.store_id WHERE s.owner_id=$1 ORDER BY r.id', [user.id])).rows,
        audit: (await pool.query('SELECT a.* FROM mulch_app_audit a JOIN mulch_app_stores s ON s.id=a.store_id WHERE s.owner_id=$1 ORDER BY a.id', [user.id])).rows
      });
      const expireLease = async () => {
        // Advance only verification cache timestamps, never entitlement activity,
        // plan, payment or store binding; all access transitions come from source.
        await pool.query("UPDATE mulch_billing_checks SET checked_at=now()-interval '20 seconds',expires_at=now()-interval '1 second' WHERE user_id=$1", [user.id]);
        await pool.query("UPDATE mulch_entitlements SET verification_expires_at=now()-interval '1 second' WHERE user_id=$1", [user.id]);
      };
      const withMerchant = (work, extras = {}) => withServer(async (request, server) => {
        const port = server.address().port;
        allowedPorts.add(port);
        try { return await work(request); }
        finally { allowedPorts.delete(port); }
      }, { pool, env, auth: fakeAuth(user), entitlements: makeBilling(), ...extras });
      const denied = async (request, status = 402) => {
        for (const section of ['bootstrap', 'resources/general']) {
          const result = await request(`/api/stores/${store.id}/${section}`);
          assert.equal(result.status, status);
          assert.equal(result.data.error, status === 402 ? 'subscription_required' : 'not_found');
          assert.equal(JSON.stringify(result.data).includes(resource.id), false);
        }
        const billing = await request(`/api/stores/${store.id}/billing`);
        assert.equal(billing.status, status, 'Suspended, failed, or otherwise non-active stores cannot read billing');
        const mutation = await request(`/api/stores/${store.id}/resources/general/${resource.id}`, {
          method: 'DELETE'
        });
        assert.equal(mutation.status, status, 'Suspension also prevents modifying retained data');
        if (status === 402) assert.equal((await request('/api/stores')).status, 402);
        await assert.rejects(models.storeRow(user.id, store.id), { code: 'not_found', status: 404 });
        assert.equal((await row()).active, false);
        assert.deepEqual(identity(await row()), immutableEntitlement);
        assert.deepEqual(await dataSnapshot(), retainedData);
      };
      const accessible = async request => {
        const listing = await request('/api/stores');
        assert.equal(listing.status, 200);
        assert.ok(listing.data.stores.some(item => item.id === store.id && item.plan === plan));
        const bootstrap = await request(`/api/stores/${store.id}/bootstrap`);
        assert.equal(bootstrap.status, 200);
        assert.equal(bootstrap.data.store.id, store.id);
        assert.equal(bootstrap.data.store.plan, plan);
        assert.deepEqual(bootstrap.data.resources.general, [resource]);
        const resources = await request(`/api/stores/${store.id}/resources/general`);
        assert.equal(resources.status, 200);
        assert.deepEqual(resources.data.items, [resource]);
        const billing = await request(`/api/stores/${store.id}/billing`);
        assert.equal(billing.status, 200);
        const current = await models.storeRow(user.id, store.id);
        assert.equal(current.entitlement_id, entitlementId);
        assert.equal(billing.data.storeId, store.id);
        assert.equal(billing.data.paidAccessUntil, iso(current.paid_until));
        assert.equal(billing.data.verificationExpiresAt, iso(current.verification_expires_at));
        assert.equal(billing.data.plan, plan);
        assert.equal(billing.data.planStatus, 'active');
        assert.ok(Array.isArray(billing.data.plans));
        assert.ok(billing.data.features);
        assert.doesNotMatch(JSON.stringify(billing.data), /invoice|card|provider/i);
        assert.deepEqual(identity(await row()), immutableEntitlement);
        assert.deepEqual(await dataSnapshot(), retainedData);
      };

      await tt.test('current captured merchant payment grants one bound store and private API access', async () => withMerchant(async request => {
        const access = await request('/api/access');
        assert.equal(access.status, 200);
        assert.equal(access.data.hasAccess, true);
        assert.equal(access.data.entitlements.length, 1);
        entitlementId = access.data.entitlements[0].id;
        assert.equal(access.data.entitlements[0].plan, plan);
        const created = await request('/api/stores', { method: 'POST', body: {
          name: `${plan} merchant store`, shopDomain: `merchant-${suffix}.myshopify.com`, country: 'US', entitlementId
        } });
        assert.equal(created.status, 201);
        store = created.data.store;
        const saved = await request(`/api/stores/${store.id}/resources/general`, { method: 'POST', body: { title: 'Retained merchant configuration', config: general } });
        assert.equal(saved.status, 201);
        resource = saved.data.item;
        immutableEntitlement = identity(await row());
        retainedData = await dataSnapshot();
        assert.equal((await row()).payment_id, initialPayment.id);
        assert.equal(Number((await pool.query('SELECT extract(epoch FROM verification_expires_at-verified_at) AS seconds FROM mulch_entitlements WHERE id=$1', [entitlementId])).rows[0].seconds), 60);
        await accessible(request);
        const reads = requests.length;
        assert.equal((await billing.access(user)).hasAccess, true);
        assert.equal(requests.length, reads, 'A fresh durable 60-second lease avoids another provider read');
      }));

      await tt.test('billing GET requires authenticated selected-store ownership; no native billing write endpoint exists', async () => {
        const before = await row(); const reads = requests.length;
        await withMerchant(async request => {
          assert.equal((await request(`/api/stores/${store.id}/billing`, { authenticated: false })).status, 401);
          for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
            assert.equal((await request(`/api/stores/${store.id}/billing`, { method, body: {}, csrf: null })).status, 403);
            assert.equal((await request(`/api/stores/${store.id}/billing`, { method, body: {} })).status, 404);
          }
          for (const part of ['recover', 'invoices', 'card', 'cancel', 'change-plan']) {
            assert.equal((await request(`/api/stores/${store.id}/billing/${part}`, { method: 'POST', body: {} })).status, 404);
          }
          for (const extra of [{ csrf: null }, { csrf: 'wrong' }, { origin: null }, { origin: 'https://foreign.example.test' }]) {
            assert.equal((await request('/api/access/refresh', { method: 'POST', body: {}, ...extra })).status, 403);
          }
        });
        await withMerchant(async request => {
          assert.equal((await request(`/api/stores/${store.id}/billing`)).status, 404);
        }, { auth: fakeAuth({ id: randomUUID(), email: 'unrelated@example.test', name: 'Unrelated fixture' }), entitlements: fakeEntitlements(true) });
        assert.equal(requests.length, reads, 'Billing projection/rejected writes do not call native billing');
        assert.deepEqual(await row(), before); assert.deepEqual(await dataSnapshot(), retainedData);
      });

      // Advance the verifier clock across the exact previous period end without
      // sleeping. SQL caches are explicitly expired; new paid-until timestamps
      // remain future to PostgreSQL/Models' real wall clock as well.
      now = firstEnd + 60_000;
      membership.current_period_start = iso(firstEnd);
      membership.current_period_end = iso(nextEnd);
      const failedRenewal = payment(membership, `pay_Failed${suffix}`, firstEnd, { status: 'failed', substatus: 'failed' });
      payments.set(membership.id, [initialPayment, failedRenewal]);
      membership.status = 'past_due';
      await tt.test('next-period failed renewal/past_due revokes expired access without deleting store data', async () => {
        await expireLease();
        await withMerchant(async request => {
          const start = requests.length;
          const access = await request('/api/access');
          assert.equal(access.status, 200);
          assert.equal(access.data.hasAccess, false);
          assert.deepEqual(access.data.entitlements, []);
          assert.ok(requests.slice(start).some(item => item.pathname === '/api/v1/memberships'));
          assert.ok(requests.slice(start).every(item => item.pathname !== '/api/v1/payments'), 'Past-due membership is rejected before any payment could grant access');
          await denied(request);
        });
      });

      membership.status = 'active'; // Simulated Whop card-update return, not a native write.
      await tt.test('card update/active status alone with only old capture and failed renewal does not restore access', async () => {
        await expireLease();
        await withMerchant(async request => {
          const access = await request('/api/access/refresh', { method: 'POST', body: {} });
          assert.equal(access.status, 200);
          assert.equal(access.data.hasAccess, false);
          assert.deepEqual(access.data.entitlements, []);
          await denied(request);
        });
      });

      const renewedPayment = payment(membership, `pay_Renewed${suffix}`, firstEnd);
      const invalidEvidence = [
        ['historical prior-period capture', initialPayment],
        ['future capture inside the current period', { ...renewedPayment, paid_at: iso(now + 1) }],
        ['capture at the exclusive current-period end', { ...renewedPayment, paid_at: iso(nextEnd) }],
        ['wrong member', { ...renewedPayment, member_id: 'mber_Unrelated' }],
        ['wrong paid variant', { ...renewedPayment, variant_id: variants[plan === 'standard' ? 'premium' : 'standard'] }],
        ['wrong provider account', { ...renewedPayment, account_id: 'biz_Unrelated' }],
        ['wrong membership', { ...renewedPayment, membership_id: 'mem_Unrelated' }]
      ];
      await tt.test('unrelated, historical and future payment evidence cannot grant the bound merchant store', async invalid => {
        for (const [label, evidence] of invalidEvidence) await invalid.test(label, async () => {
          payments.set(membership.id, [evidence]);
          await expireLease();
          const access = await makeBilling().refresh(user);
          assert.equal(access.hasAccess, false);
          assert.deepEqual(access.entitlements, []);
          await withMerchant(request => denied(request));
        });
      });

      payments.set(membership.id, [initialPayment, failedRenewal, renewedPayment]);
      await tt.test('successful exact-current-period subscription_cycle restores the same entitlement, binding and data after restart', async () => {
        await expireLease();
        await withMerchant(async request => {
          const access = await request('/api/access/refresh', { method: 'POST', body: {} });
          assert.equal(access.status, 200);
          assert.equal(access.data.hasAccess, true);
          assert.deepEqual(access.data.entitlements, [{ id: entitlementId, plan, status: 'active', storeId: store.id }]);
          assert.equal((await row()).payment_id, renewedPayment.id);
          assert.equal((await row()).paid_until.toISOString(), iso(nextEnd));
          assert.equal((await row()).active, true);
          assert.equal((await pool.query('SELECT count(*)::int AS count FROM mulch_entitlements WHERE user_id=$1', [user.id])).rows[0].count, 1);
          await accessible(request);
        });
        await withMerchant(request => accessible(request));
      });

      await tt.test('failed provider payment read revokes verified merchant access and preserves all data', async () => {
        failedRead = true;
        await expireLease();
        await withMerchant(async request => {
          const access = await request('/api/access');
          assert.equal(access.status, 200);
          assert.equal(access.data.hasAccess, false);
          assert.deepEqual(access.data.entitlements, []);
          assert.match(access.data.verification.message, /could not be verified.*locked/i);
          await denied(request);
        });
        failedRead = false;
        await expireLease();
        assert.equal((await makeBilling().refresh(user)).hasAccess, true);
        await withMerchant(request => accessible(request));
      });

      await tt.test('a second independently paid store remains usable when the first membership renewal fails', async () => {
        const secondPlan = plan === 'standard' ? 'premium' : 'standard';
        const secondMembership = { ...membership, id: `mem_Second${suffix}`, variant_id: variants[secondPlan] };
        memberships = [membership, secondMembership];
        const secondPayment = payment(secondMembership, `pay_Second${suffix}`, firstEnd);
        payments.set(secondMembership.id, [secondPayment]);
        await expireLease();
        let secondStore, secondEntitlementId, secondResource;
        await withMerchant(async request => {
          const access = await request('/api/access');
          assert.equal(access.data.hasAccess, true);
          assert.equal(access.data.entitlements.length, 2);
          secondEntitlementId = access.data.entitlements.find(item => item.id !== entitlementId).id;
          const created = await request('/api/stores', { method: 'POST', body: {
            name: 'Independently paid second merchant store', shopDomain: `second-${suffix}.myshopify.com`, country: 'US', entitlementId: secondEntitlementId
          } });
          assert.equal(created.status, 201);
          secondStore = created.data.store;
          const saved = await request(`/api/stores/${secondStore.id}/resources/general`, { method: 'POST', body: { title: 'Second-store configuration', config: general } });
          assert.equal(saved.status, 201);
          secondResource = saved.data.item;
        });
        retainedData = await dataSnapshot();
        membership.status = 'past_due';
        payments.set(membership.id, [initialPayment, failedRenewal]);
        await expireLease();
        await withMerchant(async request => {
          const access = await request('/api/access');
          assert.equal(access.status, 200);
          assert.equal(access.data.hasAccess, true, 'Merchant access remains for the unrelated paid membership only');
          assert.deepEqual(access.data.entitlements, [{ id: secondEntitlementId, plan: secondPlan, status: 'active', storeId: secondStore.id }]);
          const listing = await request('/api/stores');
          assert.equal(listing.status, 200);
          assert.deepEqual(listing.data.stores.map(item => item.id), [secondStore.id]);
          await denied(request, 404);
          const bootstrap = await request(`/api/stores/${secondStore.id}/bootstrap`);
          assert.equal(bootstrap.status, 200);
          assert.equal(bootstrap.data.store.plan, secondPlan);
          assert.deepEqual(bootstrap.data.resources.general, [secondResource]);
          const resources = await request(`/api/stores/${secondStore.id}/resources/general`);
          assert.equal(resources.status, 200);
          assert.deepEqual(resources.data.items, [secondResource]);
          const secondBilling = await request(`/api/stores/${secondStore.id}/billing`);
          assert.equal(secondBilling.status, 200);
          const secondCurrent = await models.storeRow(user.id, secondStore.id);
          assert.equal(secondCurrent.entitlement_id, secondEntitlementId);
          assert.equal(secondBilling.data.storeId, secondStore.id);
          assert.equal(secondBilling.data.paidAccessUntil, iso(secondCurrent.paid_until));
          assert.equal(secondBilling.data.verificationExpiresAt, iso(secondCurrent.verification_expires_at));
          assert.equal(secondBilling.data.plan, secondPlan);
          assert.equal(secondBilling.data.planStatus, 'active');
          assert.doesNotMatch(JSON.stringify(secondBilling.data), /invoice|card|provider/i);
          assert.deepEqual(await dataSnapshot(), retainedData);
        });
      });
      assert.ok(requests.length > 0);
      assert.ok(requests.every(item => item.method === 'GET' && ['/api/v1/members', '/api/v1/memberships', '/api/v1/payments'].includes(item.pathname)), 'No native charging, rebilling, subscription, plan or hook writes occurred');
    });
  } finally { await pool.end(); }
});
