import test from 'node:test';
import assert from 'node:assert/strict';
import { storeOnboardingState } from '../src/store-onboarding.js';
import { Models } from '../src/models.js';
const row = { id: '11111111-1111-4111-8111-111111111111', shop_domain: 'fixture.myshopify.com' };
const core = ['mulch_schema_migrations', 'mulch_shopify_connections', 'mulch_shopify_oauth_states',
  'mulch_app_resources', 'mulch_app_consents', 'mulch_app_attestations', 'mulch_app_products', 'mulch_app_audit', 'mulch_fee_stores'];
const optional = ['mulch_sandbox_customer_checkouts', 'mulch_sandbox_cart_quotes', 'mulch_sandbox_cart_checkouts'];
function client({ missing = [], installedOptional = [], versions = [3], used = false, missingHistoryResult = false } = {}) {
  return { query: async (sql, params) => {
    if (sql.includes('to_regclass')) return { rows: params[0].map(name => ({ name, installed: !missing.includes(name) && (!optional.includes(name) || installedOptional.includes(name)) })) };
    if (sql.startsWith('SELECT version')) { assert.equal(sql, 'SELECT version FROM mulch_schema_migrations WHERE version=3'); return { rows: versions.map(version => ({ version })) }; }
    assert.ok(sql.startsWith('SELECT (EXISTS'));
    assert.match(sql, /mulch_shopify_connections WHERE store_id=\$1::uuid OR shop_domain=\$2/);
    assert.match(sql, /mulch_shopify_oauth_states/);
    assert.match(sql, /action NOT IN \('store.created','store.domain_corrected'\)/);
    assert.match(sql, /mulch_fee_stores WHERE id=\$1::text OR shop_domain=\$2/);
    for (const name of optional) assert.equal(sql.includes(name), installedOptional.includes(name) && !missing.includes(name), name);
    assert.deepEqual(params, [row.id, row.shop_domain]);
    return { rows: missingHistoryResult ? [] : [{ used }] };
  } };
}
test('base production schema through version 3 allows initial correction without any sandbox tables', async () => {
  const state = await storeOnboardingState(client(), row);
  assert.equal(state.canCorrectDomain, true); assert.equal(state.reason, 'unused_onboarding');
  assert.equal(state.shopDomain, row.shop_domain);
});
test('missing each required production history table or production migration marker fails closed', async () => {
  for (const name of core) {
    const state = await storeOnboardingState(client({ missing: [name] }), row);
    assert.equal(state.canCorrectDomain, false, name); assert.equal(state.reason, 'schema_unavailable');
  }
  assert.equal((await storeOnboardingState(client({ versions: [] }), row)).canCorrectDomain, false);
});
test('optional history tables are independently included only when present, without sandbox migration requirements', async () => {
  for (const installedOptional of [[], ...optional.map(name => [name]), optional]) {
    assert.equal((await storeOnboardingState(client({ installedOptional, versions: [3, 4, 5] }), row)).canCorrectDomain, true);
    const state = await storeOnboardingState(client({ installedOptional, used: true }), row);
    assert.equal(state.canCorrectDomain, false); assert.equal(state.reason, 'store_in_use');
  }
});
test('history or absent/unknown history result cannot imply unused; browser readiness is not authority', async () => {
  for (const used of [true, null, undefined]) {
    const fixture = used === undefined ? client({ missingHistoryResult: true }) : client({ used });
    const state = await storeOnboardingState(fixture, { ...row, merchantVerified: true, plan: 'premium' });
    assert.equal(state.canCorrectDomain, false); assert.equal(state.reason, 'store_in_use');
  }
});
test('billing adds only selected-store identity and durable dates; Standard/Premium features remain unchanged', () => {
  const models = new Models({});
  for (const plan of ['standard', 'premium']) {
    const paid = new Date('2030-01-01T00:00:00Z'); const verified = new Date('2029-12-01T00:01:00Z');
    const result = models.billing({ ...row, plan, paid_until: paid, verification_expires_at: verified, payment_id: 'private', provider_membership_id: 'private' });
    assert.deepEqual(Object.keys(result).sort(), ['storeId', 'paidAccessUntil', 'verificationExpiresAt', 'accessSource', 'plan', 'planStatus', 'plans', 'features'].sort());
    assert.equal(result.accessSource, 'paid-membership');
    assert.equal(result.storeId, row.id); assert.equal(result.paidAccessUntil, paid.toISOString());
    assert.equal(result.verificationExpiresAt, verified.toISOString()); assert.equal(result.planStatus, 'active');
    assert.equal(result.features.customerSubscriptions, plan === 'premium');
    assert.equal(result.features.liveOperationsVerified, false);
    assert.doesNotMatch(JSON.stringify(result), /private|invoice|card|provider/i);
  }
});
