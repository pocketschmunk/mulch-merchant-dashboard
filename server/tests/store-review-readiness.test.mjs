import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Models } from '../src/models.js';
import { OWNER_ADMIN_USER_ID } from '../src/owner-admin.js';
const row = { id: randomUUID(), owner_id: randomUUID(), shop_domain: 'review-readiness.myshopify.com', country: 'US', name: 'Fixture', plan: 'standard', consent: true };
const review = { enabled: true, store_id: row.id, owner_id: row.owner_id, shop_domain: row.shop_domain, approved_by: OWNER_ADMIN_USER_ID, expires_at: new Date(Date.now()+60000).toISOString() };
function fixture(value) {
  const model = new Models({ query() { assert.fail('No provider or extra database write allowed'); } });
  model.fees = { summary: async () => ({ lifetimeGrossMinor:'0', earnedBasisPoints:280 }) };
  model.shopify = { status: async () => ({ connected:true }) };
  model.shopperReview = { current: async store => { assert.equal(store,row); if(value instanceof Error)throw value; return value; } };
  return model;
}
test('fresh exact-store owner-admin approval is reflected while payments remain unconnected', async () => {
  const value=await fixture(review).publicStore(row);assert.equal(value.readiness.storeReview,'approved');assert.equal(value.readiness.payments,'unconnected');assert.equal(value.accessSource,'paid-membership');
});
test('wrong owner, store, shop, approver, expired/malformed or unavailable review remains pending', async () => {
  for(const patch of [{enabled:false},{enabled:'true'},{store_id:randomUUID()},{owner_id:randomUUID()},{shop_domain:'other.myshopify.com'},{approved_by:randomUUID()},{expires_at:new Date(0)},{expires_at:'invalid'}]) {
    const value=await fixture({...review,...patch}).publicStore(row);assert.equal(value.readiness.storeReview,'pending');assert.equal(value.readiness.payments,'unconnected');
  }
  for(const value of [null,undefined,new Error('PRIVATE_PROVIDER')])assert.equal((await fixture(value).publicStore(row)).readiness.storeReview,'pending');
});
