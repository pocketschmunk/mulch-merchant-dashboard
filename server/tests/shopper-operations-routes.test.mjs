import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { USER, fakeAuth, fakeEntitlements } from './api-fixtures.mjs';
const storeId = '123e4567-e89b-42d3-a456-426614174000';
const root = `/api/stores/${storeId}/shopper-operations`;
async function fixture(t, { paid = true, owned = true, expireAfterStatus = false } = {}) {
  let statusCalls = 0, starts = 0, stops = 0;
  const row = { id: storeId, owner_id: USER.id, plan: 'standard', verification_expires_at: new Date(Date.now()+60000), paid_until: new Date(Date.now()+60000) };
  const pool = { async query(sql, values) { assert.match(sql, /SELECT s\.\*/); return { rows: owned && values[0] === USER.id && values[2] === storeId ? [row] : [] }; }, connect() { assert.fail('No database mutation allowed'); } };
  const status = { storeId, available: true, counts: { missingOrders: 0 }, incidents: [] };
  const operations = { async status(store) { assert.equal(store, row); statusCalls++; if(expireAfterStatus)row.paid_until = new Date(0); return status; }, start() { starts++; }, async stop() { stops++; } };
  const server = createApp({ pool, env: { APP_ORIGIN: 'https://merchant.example.test', WHOP_ENVIRONMENT: 'disabled' }, auth: fakeAuth(), entitlements: fakeEntitlements(paid),
    shopify: {}, merchantOnboarding: {}, shopperReview: {}, shopperCheckout: { configured: false }, shopperAuthority: {}, shopperProvider: {}, shopperOrders: {}, subscriberSetup: {},
    shopperCompletion: { start() {}, stop() {} }, shopperOperations: operations });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await server.stopBackgroundTasks(); server.closeAllConnections(); await new Promise(resolve=>server.close(resolve)); });
  const send = async (path = root, { authenticated = true, method = 'GET' } = {}) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers: { ...(authenticated ? { 'x-test-auth': 'yes' }:{}), Origin:'https://merchant.example.test', 'x-csrf-token':'test-only-csrf-not-a-production-session' } });
    return { status:r.status, data:await r.json(), cache:r.headers.get('cache-control') };
  };
  return { send, calls: () => ({statusCalls,starts,stops}), server, status };
}
test('owned active paid Standard store receives read-only private operations status', async t => {
  const f=await fixture(t);const r=await f.send();assert.equal(r.status,200);assert.deepEqual(r.data,f.status);assert.match(r.cache,/no-store/);assert.equal(f.calls().statusCalls,1);
  assert.equal(f.calls().starts,1);await f.server.stopBackgroundTasks();assert.equal(f.calls().stops,1);
});
test('anonymous, unpaid and foreign callers cannot inspect incident data', async t => {
  for(const [options,request,expected] of [[{}, {authenticated:false},401],[{paid:false},{},402],[{owned:false},{},404]]) {const f=await fixture(t,options);assert.equal((await f.send(root,request)).status,expected);assert.equal(f.calls().statusCalls,0);}
});
test('queries, extra segments, invalid identities and mutations cannot trigger monitoring or recovery', async t => {
  const f=await fixture(t);
  for(const [path,options,expected] of [[root+'?storeId=foreign',{},400],[root+'/replay',{},404],['/api/stores/not-uuid/shopper-operations',{},404],[root,{method:'POST'},404],[root,{method:'DELETE'},404]])assert.equal((await f.send(path,options)).status,expected);
  assert.equal(f.calls().statusCalls,0);
});
test('expiry during monitoring prevents delivery of the prepared status', async t => {const f=await fixture(t,{expireAfterStatus:true});assert.equal((await f.send()).status,404);assert.equal(f.calls().statusCalls,1);});
