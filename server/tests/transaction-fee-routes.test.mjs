import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { USER, withServer, fakeEntitlements } from './api-fixtures.mjs';
import { FeeError } from '../../fee-service/src/policy.js';
const storeId=randomUUID();
const row={id:storeId,owner_id:USER.id,shop_domain:'fee-api.myshopify.com',country:'US',plan:'standard',consent:true,
  verification_expires_at:new Date(Date.now()+60000),paid_until:new Date(Date.now()+60000)};
const root=`/api/stores/${storeId}/transaction-fees`;
const input={checkoutId:randomUUID(),confirmationToken:'ctok_Fixture'};
function fixture() {
  const calls=[];const pool={async query(sql,v){if(/SELECT s\.\*/.test(sql))return {rows:v[0]===USER.id&&v[2]===storeId?[row]:[]};return {rows:[]};},async connect(){throw new Error('No fixture transaction expected');}};
  const transactionFees={async status(){calls.push('status');return {readyForPayments:false,configured:false};},
    async charge(session,store,body){assert.equal(store.id,storeId);assert.equal(session.user.id,USER.id);assert.deepEqual(body,input);calls.push('charge');throw new FeeError('production_not_approved','Payments disabled.',503);},
    async reconcile(session,store,body){assert.equal(store.id,storeId);assert.equal(session.user.id,USER.id);calls.push('reconcile');return {id:body.attemptId,status:'pending'};}};
  return {pool,transactionFees,calls};
}
test('fee routes enforce authenticated paid exact-store ownership',async()=>{
  const f=fixture();await withServer(async request=>{
    assert.equal((await request(root,{authenticated:false})).status,401);
    assert.equal((await request(`/api/stores/${randomUUID()}/transaction-fees`)).status,404);
    assert.equal((await request(root)).data.readyForPayments,false);
    assert.equal((await request(`${root}?grossMinor=1`)).status,400);
  },f);assert.deepEqual(f.calls,['status']);
  const unpaid=fixture();await withServer(async request=>{assert.equal((await request(root)).status,402);assert.equal((await request(`${root}/charge`,{method:'POST',body:input})).status,402);}, {...unpaid,entitlements:fakeEntitlements(false)});assert.deepEqual(unpaid.calls,[]);
});
test('charge requires CSRF/origin and accepts no shopper money or identity overrides',async()=>{
  const f=fixture();await withServer(async request=>{
    assert.equal((await request(`${root}/charge`,{method:'POST',body:input,csrf:null})).status,403);
    assert.equal((await request(`${root}/charge`,{method:'POST',body:input,origin:'https://foreign.example.test'})).status,403);
    for(const extra of [{grossMinor:'1'},{accountId:'biz_Foreign'},{feeMinor:'0'},{basisPoints:0},{readyForPayments:true}])
      assert.equal((await request(`${root}/charge`,{method:'POST',body:{...input,...extra}})).status,400);
    const result=await request(`${root}/charge`,{method:'POST',body:input});assert.equal(result.status,503);assert.equal(JSON.stringify(result.data).includes(input.confirmationToken),false);
  },f);assert.deepEqual(f.calls,['charge']);
});
test('reconciliation accepts only original attempt ID, never new token or charge payload',async()=>{
  const f=fixture();const body={attemptId:randomUUID()};await withServer(async request=>{
    assert.equal((await request(`${root}/reconcile`,{method:'POST',body,csrf:null})).status,403);
    assert.equal((await request(`${root}/reconcile`,{method:'POST',body:{...body,confirmationToken:input.confirmationToken}})).status,400);
    assert.equal((await request(`${root}/reconcile`,{method:'POST',body})).status,200);
  },f);assert.deepEqual(f.calls,['reconcile']);
});
test('real default controller boots and charge stays disabled without payment configuration',async()=>{
  const f=fixture();await withServer(async request=>{
    const result=await request(root);assert.equal(result.status,200);assert.equal(result.data.integrationImplemented,true);assert.equal(result.data.configured,false);assert.equal(result.data.readyForPayments,false);
    assert.equal((await request(`${root}/charge`,{method:'POST',body:input})).status,503);
  },{pool:f.pool});
});
