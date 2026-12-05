import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Models } from '../src/models.js';
import { fail } from '../src/security.js';
import { USER, withServer, fakeEntitlements } from './api-fixtures.mjs';
const storeId=randomUUID();const itemId=randomUUID();const root=`/api/stores/${storeId}/subscriptions/setup`;
const config={name:'Product subscription',productId:'gid://shopify/Product/123',cadence:'monthly',discountPercent:10,trialDays:0,currency:'usd',priceMinor:'10000',taxMode:'exclusive'};
const input={title:'Product subscription',config};
function fixture(plan='premium') {
  const row={id:storeId,owner_id:USER.id,shop_domain:'subscriber-api.myshopify.com',country:'US',plan,consent:true,
    verification_expires_at:new Date(Date.now()+60000),paid_until:new Date(Date.now()+60000)};
  const calls=[];const pool={async query(sql,v){if(/SELECT s\.\*/.test(sql))return {rows:v[0]===USER.id&&v[2]===storeId?[row]:[]};return {rows:[]};},async connect(){throw new Error('No fixture transaction expected');}};
  const subscriberSetup={async status(store){assert.equal(store.id,storeId);calls.push('status');return {storeId,offers:[],products:[],liveEnrollment:false};},
    async save(session,store,body,id){assert.equal(session.user.id,USER.id);assert.equal(store.id,storeId);calls.push(id?'update':'save');if(id&&body.version!==1)fail('version_conflict','Reload saved setup.',409);return {id:id||itemId,kind:'subscription-rule',title:body.title,config:body.config,status:'draft',version:id?2:1};}};
  return {pool,subscriberSetup,calls,row};
}
test('subscriber setup is authenticated, paid, exact-store and Premium only',async()=>{
  const f=fixture();await withServer(async request=>{
    assert.equal((await request(root,{authenticated:false})).status,401);
    assert.equal((await request(`/api/stores/${randomUUID()}/subscriptions/setup`)).status,404);
    const result=await request(root);assert.equal(result.status,200);assert.equal(result.data.liveEnrollment,false);
  },f);assert.deepEqual(f.calls,['status']);
  for(const options of [{...fixture('standard')},{...fixture(),entitlements:fakeEntitlements(false)}])
    await withServer(async request=>{const expected=options.entitlements?402:403;assert.equal((await request(root)).status,expected);assert.equal((await request(root,{method:'POST',body:input})).status,expected);assert.deepEqual(options.calls,[]);},options);
});
test('subscriber setup saves require CSRF, exact origin, declared fields and optimistic versions',async()=>{
  const f=fixture();await withServer(async request=>{
    assert.equal((await request(root,{method:'POST',body:input,csrf:null})).status,403);
    assert.equal((await request(root,{method:'POST',body:input,origin:'https://foreign.example.test'})).status,403);
    assert.equal((await request(`${root}?account_id=biz_Foreign`)).status,400);
    for(const extra of [{accountId:'biz_Foreign'},{whopPlanId:'plan_HchAp18dt8rm5'},{readyForPayments:true}])
      assert.equal((await request(root,{method:'POST',body:{...input,...extra}})).status,400);
    assert.equal((await request(root,{method:'POST',body:input})).status,201);
    assert.equal((await request(`${root}/${itemId}`,{method:'PUT',body:{...input,version:1}})).status,200);
    assert.equal((await request(`${root}/${itemId}`,{method:'PUT',body:{...input,version:0}})).status,409);
    assert.equal((await request(`${root}/activate`,{method:'POST',body:{}})).status,404);
  },f);assert.deepEqual(f.calls,['save','update','update']);
});
test('priced subscription references pin the current connected owned snapshot and ACTIVE source record',async()=>{
  const models=new Models({});let calls=0;
  const client={async query(sql,values){calls++;assert.deepEqual(values,[storeId,config.productId]);
    for(const clause of ['c.store_id=p.store_id AND c.snapshot_id=p.snapshot_id','s.owner_id=c.owner_id','s.shop_domain=c.shop_domain',"c.status='connected'",'c.refresh_expires_at>clock_timestamp()',"p.data->>'id'=p.id","p.data->>'source'='shopify-read-only'","p.data->>'status'='ACTIVE'"])
      assert.ok(sql.includes(clause),clause);return {rows:[{id:config.productId}]};}};
  await models.references(client,storeId,'subscription-rule',config,'premium');assert.equal(calls,1);
  const missing={async query(){return {rows:[]};}};
  await assert.rejects(()=>models.references(missing,storeId,'subscription-rule',config,'premium'),e=>e.code==='subscription_product_unavailable');
});
test('legacy subscription drafts remain valid without new snapshot writes or fabricated prices',async()=>{
  const models=new Models({});let calls=0;const client={async query(){calls++;throw new Error('Unexpected query');}};
  const {priceMinor,currency,taxMode,...legacy}=config;
  await models.references(client,storeId,'subscription-rule',legacy,'premium');assert.equal(calls,0);
});
