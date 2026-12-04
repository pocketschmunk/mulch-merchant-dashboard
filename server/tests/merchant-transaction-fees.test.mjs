import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createMerchantTransactionFees, transactionCheckout } from '../src/merchant-transaction-fees.js';
import { FeeService } from '../../fee-service/src/service.js';
import { FeeError } from '../../fee-service/src/policy.js';
import { FakeProvider, money } from '../../fee-service/tests/fixtures.mjs';
import { fail } from '../src/security.js';

const parent = 'biz_9mMz04b8KEJcd7';
const live = { MULCH_TRANSACTION_FEES_ENABLED:'yes', WHOP_ENVIRONMENT:'production', WHOP_PLATFORM_ACCOUNT_ID:parent,
  WHOP_API_KEY:'SYNTHETIC_PAYMENT_ONLY', PAYLOAD_ENCRYPTION_KEY:'1'.repeat(64),
  LIVE_PAYMENT_ACTIVATION_APPROVED:'true', TAX_INCLUSIVE_SANDBOX_VERIFIED:'true',
  ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE:'true', BUYER_FEES_DISABLED_VERIFIED:'true' };
class MemoryLedger {
  constructor(store) { this.store=store; this.attempts=new Map(); this.starts=0; }
  async transaction(work) { return work(this.client); }
  async getStore() { return this.store; }
  async start(storeId,key,requestHash,orderReference) {
    this.starts++; const old=[...this.attempts.values()].find(a=>a.command_key===key);
    if(old) { if(old.request_hash!==requestHash) throw new FeeError('idempotency_conflict','Changed original input.',409); return {store:this.store,attempt:old,created:false}; }
    const attempt={id:randomUUID(),store_id:storeId,command_key:key,request_hash:requestHash,order_reference:orderReference,status:'quoting'};
    this.attempts.set(attempt.id,attempt); this.store.pending_attempt_id=attempt.id; return {store:this.store,attempt,created:true};
  }
  async prepare(id,quote,tax,calculation,ciphertext,expiresAt) { Object.assign(this.attempts.get(id),{quote_id:quote,tax_minor:tax,gross_minor:calculation.grossMinor,fee_minor:calculation.feeMinor,basis_points:calculation.basisPoints,payload_ciphertext:ciphertext,quote_expires_at:expiresAt,status:'prepared'}); }
  async claim(id) { const a=this.attempts.get(id); if(!a || !['prepared','unknown'].includes(a.status) || a.payment_id)return null; const replayed=a.status==='unknown';a.status='submitting';return {...a,replayed}; }
  async submitted(id,paymentId) { Object.assign(this.attempts.get(id),{payment_id:paymentId,status:'pending',payload_ciphertext:null}); }
  async getAttempt(id) { const a=this.attempts.get(id);if(!a)throw new FeeError('attempt_not_found','Attempt not found.',404);return a; }
  async fail(id,issue) { Object.assign(this.attempts.get(id),{status:'failed',issue});return this.attempts.get(id); }
  async unknown(id) { this.attempts.get(id).status='unknown'; }
  async capture(id) { const a=this.attempts.get(id);if(!a.counted_at){a.counted_at=new Date().toISOString();this.store.lifetime_minor=(BigInt(this.store.lifetime_minor)+BigInt(a.gross_minor)).toString();this.store.earned_basis_points=Math.min(this.store.earned_basis_points,a.basis_points);}return a; }
  async recordActualFee(id,fee) { this.attempts.get(id).actual_fee_minor=fee; }
  async settle(id,fee) { Object.assign(this.attempts.get(id),{status:'succeeded',actual_fee_minor:fee});this.store.pending_attempt_id=null;return this.attempts.get(id); }
  async review(id,issue) { Object.assign(this.attempts.get(id),{status:'review',issue});this.store.fee_review_required=true;return this.attempts.get(id); }
  async expirePayload(id) { return this.attempts.get(id); }
}
function fixture(extraEnv={}) {
  const row={id:randomUUID(),owner_id:randomUUID(),shop_domain:'fee-fixture.myshopify.com',country:'US',consent:true};
  const session={user:{id:row.owner_id}}; const expiresAt=new Date(Date.now()+60000).toISOString();
  const binding={storeId:row.id,ownerId:row.owner_id,shopDomain:row.shop_domain,shopId:'gid://shopify/Shop/123',
    parentAccountId:parent,accountId:'biz_FeeFixture',email:'fixture@example.test',registeredCountry:'US',expiresAt:Date.now()+60000};
  const cart={id:randomUUID(),storeId:row.id,ownerId:row.owner_id,shopDomain:row.shop_domain,shopId:binding.shopId,
    accountId:binding.accountId,parentAccountId:parent,currency:'usd',priceMinor:'10000',grossMinor:'10800',taxMinor:'800',
    overrideTaxType:'exclusive',productId:'prod_Fixture',productVerified:true,taxVerified:true,locationVerified:true,
    billingAddress:{country:'US',postal_code:'94105'},expiresAt};
  const review={approved:true,storeId:row.id,ownerId:row.owner_id,shopId:binding.shopId,accountId:binding.accountId,productId:cart.productId,reference:'review:fixture-123',expiresAt};
  const ledger=new MemoryLedger({id:row.id,merchant_id:row.owner_id,shop_domain:row.shop_domain,login_email:binding.email,country:'US',
    account_id:binding.accountId,product_id:cart.productId,lifetime_minor:'4995000',earned_basis_points:280,pending_attempt_id:null,fee_review_required:false});
  const calls={sql:[],native:0,binding:0,checkout:0,review:0,vault:0};
  const pool={async query(sql) { calls.sql.push(sql);if(sql.startsWith('SELECT * FROM mulch_merchant_whop_accounts'))return {rows:[{store_id:row.id,owner_id:row.owner_id,shop_domain:row.shop_domain,parent_account_id:parent,external_id:`mulch-store:${row.id}`,account_id:binding.accountId}]};return {rows:[{id:'consent-fixture-123'}]}; }};
  ledger.client={async query(sql,values){calls.sql.push(sql);if(sql.startsWith('SELECT * FROM mulch_fee_stores'))return {rows:[ledger.store]};if(sql.startsWith('UPDATE mulch_fee_stores'))Object.assign(ledger.store,{account_id:values[1],product_id:values[2]});return {rows:[{id:'consent-fixture-123'}]};}};
  const provider=new FakeProvider();provider.guard=()=>{};
  const vault={seal:data=>JSON.stringify(data),open:data=>JSON.parse(data)};
  const fees={repository:ledger,provider,summary:async()=>({lifetimeGrossMinor:ledger.store.lifetime_minor,readyForPayments:true,secret:'NOT_PUBLIC'}),
    paymentService(p=provider){calls.vault++;return new FeeService({repository:ledger,provider:p,vault,env:{PUBLIC_APP_ORIGIN:'https://merchant.example.test'}});}};
  fees.service=fees.paymentService();calls.vault=0;
  const models={fees,async storeRow(){return {...row};}};
  const deps={pool,models,env:{...live,...extraEnv},shopify:{async withVerifiedOwnership(s,r,work){calls.native++;return work({shop:row.shop_domain,shopId:binding.shopId,deadline:Date.now()+60000});}},
    merchantOnboarding:{async paymentBinding(){calls.binding++;return {...binding};}},
    checkout:{async resolve(){calls.checkout++;return {...cart};}},review:{async verify(){calls.review++;return {...review};}}};
  return {row,session,binding,cart,review,ledger,calls,provider,fees,deps,bridge:createMerchantTransactionFees(deps),input:{checkoutId:cart.id,confirmationToken:'ctok_Fixture'}};
}

test('disabled default and missing adapter/key/Vault cause zero charge, native or binding I/O',async()=>{
  for(const mode of ['disabled','checkout','review','key','vault','reused']) {
    const f=fixture();const d={...f.deps,env:{...f.deps.env}};
    if(mode==='disabled')d.env.MULCH_TRANSACTION_FEES_ENABLED='no';if(mode==='checkout')delete d.checkout;
    if(mode==='review')delete d.review;if(mode==='key')delete d.env.WHOP_API_KEY;
    if(mode==='vault')d.env.PAYLOAD_ENCRYPTION_KEY='invalid';if(mode==='reused')d.env.MULCH_MERCHANT_WHOP_API_KEY=d.env.WHOP_API_KEY;
    await assert.rejects(()=>createMerchantTransactionFees(d).charge(f.session,f.row,f.input),e=>e.code==='transaction_fees_unavailable');
    assert.equal(f.calls.native,0);assert.deepEqual(f.calls.sql,[]);assert.equal(f.ledger.starts,0);assert.equal(f.provider.chargeCount,0);
  }
  const f=fixture();f.fees.paymentService=()=>{throw new FeeError('invalid_payload_key','Synthetic Vault rejection.',503);};
  await assert.rejects(()=>f.bridge.charge(f.session,f.row,f.input));assert.equal(f.calls.native,0);assert.deepEqual(f.calls.sql,[]);
});
test('strict public inputs cannot provide money, rate, merchant identity or readiness',async()=>{
  const f=fixture();for(const key of ['grossMinor','feeMinor','accountId','basisPoints','readyForPayments','productId'])
    await assert.rejects(()=>f.bridge.charge(f.session,f.row,{...f.input,[key]:true}),e=>e.status===400);
  assert.equal(f.calls.native,0);assert.equal(f.provider.chargeCount,0);
});
test('bound existing merchant account is reused, whole crossing rate applied, no buyer surcharge or volume reset',async()=>{
  const f=fixture();const result=await f.bridge.charge(f.session,f.row,f.input);
  assert.equal(result.status,'succeeded');assert.equal(result.gross_minor,'10800');assert.equal(result.tax_minor,'800');assert.equal(result.fee_minor,'162');assert.equal(result.basis_points,150);
  assert.equal(f.ledger.store.lifetime_minor,'5005800');assert.equal(f.ledger.store.earned_basis_points,150);
  assert.equal(f.provider.accountCalls.length,0);assert.equal(f.provider.paymentCalls[0].body.account_id,f.binding.accountId);
  assert.ok(f.calls.sql.filter(sql=>sql.startsWith('UPDATE mulch_fee_stores')).every(sql=>!/(lifetime_minor|earned_basis_points|pending_attempt_id|fee_review_required)=/.test(sql)));
  assert.equal(JSON.stringify(result).includes('ctok_'),false);
});
test('inclusive tax price stays identical to buyer gross while fee includes the tax',async()=>{
  const f=fixture();f.cart.priceMinor='10800';f.cart.overrideTaxType='inclusive';
  const original=f.provider.quote.bind(f.provider);f.provider.quote=async(body,key)=>{
    const result=await original(body,key);result.total=money(10800);result.tax_amount=money(800);
    Object.assign(f.provider.quotes.get(result.id),{total:result.total,tax_amount:result.tax_amount});return result;
  };
  const result=await f.bridge.charge(f.session,f.row,f.input);assert.equal(result.gross_minor,'10800');assert.equal(result.fee_minor,'162');
  assert.equal(f.provider.quoteCalls[0].body.variant.initial_price,108);assert.equal(f.provider.quoteCalls[1].body.variant.application_fee_amount,1.62);
});
test('foreign or expired cart/binding/review fails before quote or payment',async()=>{
  for(const mode of ['account','shop','cart','expiry','review']) {
    const f=fixture();if(mode==='account')f.binding.accountId='biz_Foreign';if(mode==='shop')f.binding.shopId='gid://shopify/Shop/999';
    if(mode==='cart')f.cart.ownerId=randomUUID();if(mode==='expiry')f.cart.expiresAt=new Date(0).toISOString();if(mode==='review')f.review.approved=false;
    await assert.rejects(()=>f.bridge.charge(f.session,f.row,f.input));assert.equal(f.provider.quoteCalls.length,0);assert.equal(f.provider.chargeCount,0);assert.equal(f.ledger.starts,0);
  }
});
test('changed checkout, consent loss or review loss after first quote blocks submission',async()=>{
  for(const mode of ['cart','consent','review']) {
    const f=fixture();const original=f.provider.quote.bind(f.provider);f.provider.quote=async(body,key)=>{
      const result=await original(body,key);if(mode==='cart')f.cart.grossMinor='10900';if(mode==='consent')f.row.consent=false;if(mode==='review')f.review.approved=false;return result;
    };
    await assert.rejects(()=>f.bridge.charge(f.session,f.row,f.input));assert.equal(f.provider.quoteCalls.length,1);assert.equal(f.provider.chargeCount,0);
  }
});
test('payment timeout keeps original checkout command and replay submits exactly one native charge',async()=>{
  const f=fixture();f.provider.failOnce=true;await assert.rejects(()=>f.bridge.charge(f.session,f.row,f.input),e=>e.code==='provider_outcome_unknown');
  const attempt=[...f.ledger.attempts.values()][0];assert.equal(attempt.status,'unknown');assert.equal(f.ledger.store.pending_attempt_id,attempt.id);
  const result=await f.bridge.charge(f.session,f.row,f.input);assert.equal(result.status,'succeeded');assert.equal(f.provider.chargeCount,1);
  assert.equal(f.ledger.attempts.size,1);assert.equal(f.provider.paymentCalls[0].key,f.provider.paymentCalls[1].key);
  assert.equal(attempt.command_key,`mulch-checkout-${f.cart.id}`);
});
test('fee missing remains pending; reconciliation ignores expired cart and never submits payment',async()=>{
  const f=fixture();f.provider.feePending=true;const first=await f.bridge.charge(f.session,f.row,f.input);assert.equal(first.status,'pending');
  f.cart.expiresAt=new Date(0).toISOString();f.review.approved=false;f.provider.feePending=false;const before=f.provider.paymentCalls.length;
  const result=await f.bridge.reconcile(f.session,f.row,{attemptId:first.id});assert.equal(result.status,'succeeded');assert.equal(f.provider.paymentCalls.length,before);
  assert.equal(f.ledger.store.lifetime_minor,'5005800');
});
test('foreign recovery attempt or account cannot be reconciled and does not call provider',async()=>{
  const f=fixture();const id=randomUUID();f.ledger.attempts.set(id,{id,store_id:randomUUID(),status:'unknown'});
  await assert.rejects(()=>f.bridge.reconcile(f.session,f.row,{attemptId:id}),e=>e.code==='transaction_fee_binding_conflict');assert.equal(f.provider.paymentCalls.length,0);
});
test('fee mismatch stays on review, and status cannot be overridden by summary fields',async()=>{
  const f=fixture();f.provider.feeDifference=-1n;const result=await f.bridge.charge(f.session,f.row,f.input);assert.equal(result.status,'review');assert.equal(f.ledger.store.fee_review_required,true);
  const state=await f.bridge.status(f.row);assert.equal(state.readyForPayments,false);assert.equal(state.addedBuyerFeeMinor,'0');assert.equal(state.secret,undefined);
});
test('authoritative cart validates integer cents, tax arithmetic and verified location',()=>{
  const f=fixture();for(const extra of [{grossMinor:'010800'},{taxMinor:'10801'},{grossMinor:'10900'},{currency:'eur'},{locationVerified:false},{billingAddress:undefined}])
    assert.throws(()=>transactionCheckout({...f.cart,...extra},f.row,f.binding,f.cart.id));
});

test('native, binding, checkout or review expiry during final consent await prevents payment POST',async t=>{
  const base=Date.now();let clock=base;t.mock.method(Date,'now',()=>clock);
  for(const mode of ['native','binding','checkout','review']) {
    clock=base;const f=fixture();
    if(mode==='native')f.deps.shopify.withVerifiedOwnership=async(s,r,work)=>work({shop:f.row.shop_domain,shopId:f.binding.shopId,deadline:base+1000});
    if(mode==='binding')f.binding.expiresAt=base+1000;
    if(mode==='checkout')f.cart.expiresAt=new Date(base+1000).toISOString();
    if(mode==='review')f.review.expiresAt=new Date(base+1000).toISOString();
    let finalConsent=0;const original=f.deps.pool.query;
    f.deps.pool.query=async(sql,...args)=>{const result=await original(sql,...args);
      if(sql.startsWith('SELECT id FROM mulch_app_consents WHERE store_id') && f.provider.quoteCalls.length===2 && ++finalConsent===2)clock=base+1001;
      return result;};
    await assert.rejects(()=>createMerchantTransactionFees(f.deps).charge(f.session,f.row,f.input),e=>e.code==='transaction_fee_binding_conflict');
    assert.equal(f.provider.quoteCalls.length,2);assert.equal(f.provider.paymentCalls.length,0);assert.equal(f.provider.chargeCount,0);
  }
});
