import test from 'node:test';
import assert from 'node:assert/strict';
import { storeOnboardingState } from '../src/store-onboarding.js';
const row = { id: '11111111-1111-4111-8111-111111111111', shop_domain: 'fixture.myshopify.com' };
function client({ missing = [], versions = [3,4,5], used = false, missingHistoryResult = false } = {}) {
  return { query: async (sql, params) => {
    if (sql.includes('to_regclass')) return { rows: params[0].map(name => ({ name, installed: !missing.includes(name) })) };
    if (sql.startsWith('SELECT version')) return { rows: versions.map(version => ({ version })) };
    assert.ok(sql.startsWith('SELECT (EXISTS'));
    assert.match(sql, /mulch_shopify_connections/); assert.match(sql, /mulch_shopify_oauth_states/);
    assert.match(sql, /action NOT IN \('store.created','store.domain_corrected'\)/); assert.match(sql, /mulch_fee_stores/);
    assert.deepEqual(params, [row.id]);
    return { rows: missingHistoryResult ? [] : [{ used }] };
  } };
}
test('only complete installed history checks with no evidence allow initial correction', async () => {
  assert.equal((await storeOnboardingState(client(), row)).canCorrectDomain, true);
  assert.equal((await storeOnboardingState(client({ missing: ['mulch_sandbox_customer_checkouts','mulch_sandbox_cart_quotes','mulch_sandbox_cart_checkouts'], versions: [3] }), row)).canCorrectDomain, true);
});
test('missing core schema or previously installed sandbox history schema fails closed', async () => {
  for (const name of ['mulch_schema_migrations','mulch_shopify_connections','mulch_shopify_oauth_states','mulch_app_audit','mulch_fee_stores','mulch_sandbox_customer_checkouts','mulch_sandbox_cart_quotes','mulch_sandbox_cart_checkouts']) {
    const state = await storeOnboardingState(client({ missing: [name] }), row);
    assert.equal(state.canCorrectDomain, false, name); assert.equal(state.reason, 'schema_unavailable');
  }
  assert.equal((await storeOnboardingState(client({ versions: [] }), row)).canCorrectDomain, false);
});
test('history or absent history result cannot imply unused; no actor/plan/fee input is trusted', async () => {
  for (const used of [true, null]) {
    const state = await storeOnboardingState(client({ used }), row);
    assert.equal(state.canCorrectDomain, false); assert.equal(state.reason, 'store_in_use');
  }
  assert.equal((await storeOnboardingState(client({ missingHistoryResult: true }), row)).canCorrectDomain, false);
});
