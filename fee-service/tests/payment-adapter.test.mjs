import test from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createHash } from 'node:crypto';
import { FeeEngine } from '../src/engine.js';
import { FeeService } from '../src/service.js';
import { WhopPaymentAdapter } from '../src/whop-payment-adapter.js';
import { FeeError, POLICY_VERSION } from '../src/policy.js';
import { publicAttempt } from '../src/repository.js';
import { Vault } from '../src/vault.js';
import { FakeProvider, money, purchase } from './fixtures.mjs';

// Synthetic ledger only. No database, schema changes, SDK or network calls.
class MemoryRepository {
  constructor({native = false,lifetime = '0'} = {}) {
    this.store = {id:native ? 'Store' : 'merchant/acme:one',account_id:native ? 'biz_Store' : 'connected/acme!',
      product_id:'prod_Test',lifetime_minor:lifetime,earned_basis_points:280,pending_attempt_id:null};
    this.native = native; this.attempts = new Map(); this.events = new Map(); this.starts = 0;
    this.preparations = []; this.failures = []; this.captureCalls = []; this.captureCount = 0; this.records = [];
  }
  async getStore() { return this.store; }
  async start(storeId,key,hash,orderReference) {
    this.starts++;
    const old = [...this.attempts.values()].find(a => a.command_key === key);
    if (old) {
      if (old.request_hash !== hash) throw new FeeError('idempotency_conflict','Changed original input.',409);
      return {store:this.store,attempt:old,created:false};
    }
    if (this.store.pending_attempt_id) throw new FeeError('store_busy','Unresolved command.',409);
    const id = this.native ? '11111111-1111-4111-8111-111111111111' : 'opaque-attempt/one';
    const attempt = {id,store_id:storeId,command_key:key,request_hash:hash,order_reference:orderReference,status:'quoting',refunded_minor:'0'};
    this.attempts.set(id,attempt); this.store.pending_attempt_id = id;
    return {store:this.store,attempt,created:true};
  }
  async getAttempt(id) {
    const attempt = this.attempts.get(id);
    if (!attempt) throw new FeeError('attempt_not_found','Unknown command.',404);
    return attempt;
  }
  async prepare(id,quoteId,taxMinor,calculation,ciphertext,expiresAt) {
    const a = await this.getAttempt(id);
    Object.assign(a,{quote_id:quoteId,tax_minor:taxMinor,gross_minor:calculation.grossMinor,fee_minor:calculation.feeMinor,
      basis_points:calculation.basisPoints,payload_ciphertext:ciphertext,quote_expires_at:expiresAt,status:'prepared'});
    this.preparations.push({id,ciphertext}); return a;
  }
  async claim(id) {
    const a = await this.getAttempt(id);
    if (!['prepared','unknown','submitting'].includes(a.status) || a.payment_id) return null;
    const replayed = Boolean(a.first_submit_at);
    a.first_submit_at ??= new Date().toISOString(); a.status = 'submitting';
    return {...a,replayed};
  }
  async submitted(id,paymentId) {
    const a = await this.getAttempt(id);
    if (a.payment_id && a.payment_id !== paymentId) throw new FeeError('payment_binding_conflict','Second payment.',409);
    if (!a.first_submit_at) throw new FeeError('invalid_submission_phase','Never submitted.',409);
    Object.assign(a,{payment_id:paymentId,status:'pending',payload_ciphertext:null}); return a;
  }
  async unknown(id) { (await this.getAttempt(id)).status = 'unknown'; }
  async expirePayload(id) { return this.getAttempt(id); }
  async fail(id,issue,terminal = false) {
    const a = await this.getAttempt(id); this.failures.push({id,issue,terminal});
    if (a.counted_at) return a;
    if (!terminal && !['quoting','prepared'].includes(a.status)) throw new FeeError('unsafe_release','Unknown outcome.',409);
    Object.assign(a,{status:'failed',issue,payload_ciphertext:null}); this.store.pending_attempt_id = null; return a;
  }
  async capture(id,refunded) {
    const a = await this.getAttempt(id); this.captureCalls.push({id,refunded});
    if (!a.counted_at) {
      this.captureCount++;
      this.store.lifetime_minor = (BigInt(this.store.lifetime_minor) + BigInt(a.gross_minor)).toString();
      this.store.earned_basis_points = Math.min(this.store.earned_basis_points,a.basis_points);
      a.counted_at = new Date().toISOString();
    }
    if (BigInt(refunded) > BigInt(a.refunded_minor)) a.refunded_minor = refunded;
    return a;
  }
  async recordActualFee(id,fee) { this.records.push(fee); (await this.getAttempt(id)).actual_fee_minor = fee; }
  async settle(id,fee) {
    const a = await this.getAttempt(id); assert.ok(a.counted_at,'Capture must precede settlement');
    Object.assign(a,{status:'succeeded',actual_fee_minor:fee}); this.store.pending_attempt_id = null; return a;
  }
  async review(id,issue) { const a = await this.getAttempt(id); Object.assign(a,{status:'review',issue}); this.store.fee_review_required = true; return a; }
  async findPayment(accountId,paymentId) {
    return accountId === this.store.account_id ? [...this.attempts.values()].find(a => a.payment_id === paymentId) ?? null : null;
  }
  async eventBegin(event) {
    const saved = this.events.get(event.id);
    if (saved) {
      if (saved.account_id !== event.account_id || saved.data.id !== event.data.id || saved.type !== event.type) throw new FeeError('event_conflict','Reused event.',409);
      return saved;
    }
    const row = {...event,processed_at:null}; this.events.set(event.id,row); return row;
  }
  async eventDone(id) { this.events.get(id).processed_at = new Date().toISOString(); }
}
class JsonVault {
  constructor() { this.seals = []; }
  seal(payload,id) { this.seals.push({payload:structuredClone(payload),id}); return JSON.stringify(payload); }
  open(payload) { return JSON.parse(payload); }
}

// Deliberately non-Whop IDs, credential and native structures. This is a synthetic
// portability proof, NOT an alternative production route on the current schema.
class DummyAdapter {
  constructor() { this.quoteCalls = []; this.submissions = []; this.feeCalls = []; this.pendingFee = false; this.feeAmount = null; }
  validateIntent(intent) { assert.deepEqual(intent.credential,{opaqueInstrument:'instrument/acme'}); }
  prepare(context) { return context; }
  async nativeQuote(context,key,fee) {
    const native = {offer:'offer/α/'+(fee ? 'allocated' : 'base'),owner:context.store.account_id,
      totals:{cents:'10800',tax:'800'},deadline:new Date(Date.now()+600000).toISOString(),canCollect:true};
    this.quoteCalls.push({native,key,fee});
    const normalized = {id:native.offer,accountId:native.owner,currency:'usd',grossMinor:native.totals.cents,
      taxMinor:native.totals.tax,expiresAt:native.deadline,payable:native.canCollect};
    return this.quoteMutation ? this.quoteMutation(normalized,this.quoteCalls.length) : normalized;
  }
  baseQuote(context,key) { return this.nativeQuote(context,key,null); }
  feeQuote(context,fee,key) { this.expectedFee = fee.feeMinor; return this.nativeQuote(context,key,fee.feeMinor); }
  paymentPayload(context,quote,fee) {
    return {owner:context.store.account_id,offer:quote.id,instrument:context.intent.credential,
      linkage:[context.attempt.id,context.attempt.store_id],allocatedCents:fee.feeMinor};
  }
  async submit(payload,key) {
    this.submissions.push({payload,key});
    this.receipt = {receiptNumber:'receipt/acme:captured',owner:payload.owner,offer:payload.offer,
      linkage:payload.linkage,totalCents:'10800',taxCents:'800',refundCents:'0',phase:'COLLECTED'};
    return this.submitMutation ? this.submitMutation({id:this.receipt.receiptNumber}) : {id:this.receipt.receiptNumber};
  }
  async payment() {
    const p = this.receipt;
    const normalized = {id:p.receiptNumber,accountId:p.owner,quoteId:p.offer,attemptId:p.linkage[0],storeId:p.linkage[1],
      state:p.phase === 'COLLECTED' ? 'paid' : 'pending',paid:p.phase === 'COLLECTED',captured:p.phase === 'COLLECTED',
      grossMinor:p.totalCents,taxMinor:p.taxCents,refundedMinor:p.refundCents};
    return this.paymentMutation ? this.paymentMutation(normalized) : normalized;
  }
  async collectedFee(payment) {
    this.feeCalls.push(payment.id);
    const proof = {paymentId:payment.id,accountId:payment.accountId,quoteId:payment.quoteId,attemptId:payment.attemptId,
      storeId:payment.storeId,collectedFeeMinor:this.pendingFee ? null : (this.feeAmount ?? this.expectedFee)};
    return this.feeMutation ? this.feeMutation(proof) : proof;
  }
}
const normalizedIntent = (extra = {}) => ({credential:{opaqueInstrument:'instrument/acme'},orderReference:'order/acme:one',priceMinor:'10000',
  expectedGrossMinor:'10800',expectedTaxMinor:'800',billingAddress:{country:'US'},taxTreatment:'exclusive',...extra});
function generic(lifetime = '0') {
  const repository = new MemoryRepository({lifetime}); const adapter = new DummyAdapter(); const vault = new JsonVault();
  const engine = new FeeEngine({repository,adapter,vault});
  return {repository,adapter,vault,engine,charge:(intent = normalizedIntent()) => engine.charge(repository.store.id,'generic-command',intent)};
}
const origin = 'https://app.mulchcheckout.com';
function whop() {
  const repository = new MemoryRepository({native:true}); const provider = new FakeProvider(); const vault = new Vault('11'.repeat(32));
  const env = {PUBLIC_APP_ORIGIN:origin}; const service = new FeeService({repository,provider,vault,env});
  return {repository,provider,vault,env,service,charge:(extra = {}) => service.charge('Store','legacy-command',{...purchase('order:one'),...extra})};
}
const rejectsCode = (work,code) => assert.rejects(work,error => error.code === code);
const legacyHash = input => {
  const canonical = x => x && typeof x === 'object' ? Array.isArray(x) ? x.map(canonical)
    : Object.fromEntries(Object.keys(x).sort().map(k => [k,canonical(x[k])])) : x;
  return createHash('sha256').update(JSON.stringify(canonical(input))).digest('hex');
};
function legacyPayload(id) {
  return {account_id:'biz_Store',quote_id:'pq_2',capture:true,confirmation_token:'ctok_Test',
    shipping_address:{country:'US',state:'CA',postal_code:'94105'},return_url:`${origin}/checkout/return`,
    metadata:{mulch_attempt_id:id,mulch_store_id:'Store',mulch_order_reference:'order:one',mulch_fee_policy:POLICY_VERSION,
      mulch_fee_basis_points:'280',mulch_expected_gross_minor:'10800',mulch_expected_fee_minor:'302'}};
}
function historicalCiphertext(payload,id) {
  // Independently reproduce the pre-extraction vault format, with a fixed IV.
  const iv = Buffer.alloc(12,7); const cipher = createCipheriv('aes-256-gcm',Buffer.from('11'.repeat(32),'hex'),iv);
  cipher.setAAD(Buffer.from(id)); const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload),'utf8'),cipher.final()]);
  return [iv,cipher.getAuthTag(),ciphertext].map(v => v.toString('base64url')).join('.');
}

test('common engine supports non-Whop opaque IDs, credentials and native shapes',async () => {
  const f = generic('4995000'); const result = await f.charge();
  assert.equal(result.status,'succeeded'); assert.equal(result.payment_id,'receipt/acme:captured');
  assert.equal(result.quote_id,'offer/α/allocated'); assert.equal(result.fee_minor,'162');
  assert.equal(f.repository.store.lifetime_minor,'5005800'); assert.equal(f.repository.store.earned_basis_points,150);
  assert.deepEqual(f.vault.seals[0].payload,f.adapter.submissions[0].payload);
  assert.deepEqual(f.vault.seals[0].payload.instrument,{opaqueInstrument:'instrument/acme'});
  assert.equal(f.adapter.submissions[0].payload.confirmation_token,undefined);
  assert.deepEqual(f.adapter.quoteCalls.map(c => c.key),['opaque-attempt/one-quote-base','opaque-attempt/one-quote-fee']);
  assert.equal(f.adapter.submissions[0].key,'mulch-payment-opaque-attempt/one');
  assert.equal((await f.charge()).id,result.id); assert.equal(f.adapter.submissions.length,1); assert.equal(f.repository.captureCount,1);
});
test('Whop variant-price restriction is absent from common policy orchestration',async () => {
  const f = generic(); assert.equal((await f.charge(normalizedIntent({priceMinor:'1'}))).status,'succeeded');
});

for (const [label,mutation,code,count] of [
  ['unexpected first gross',(q,n) => n === 1 ? {...q,grossMinor:'10900'} : q,'quote_unexpected_total',1],
  ['unexpected first tax',(q,n) => n === 1 ? {...q,taxMinor:'801'} : q,'quote_unexpected_total',1],
  ['changed final gross',(q,n) => n === 2 ? {...q,grossMinor:'10900'} : q,'quote_changed',2],
  ['changed final tax',(q,n) => n === 2 ? {...q,taxMinor:'801'} : q,'quote_changed',2]
]) test(`common engine stops ${label} before POST`,async () => {
  const f = generic(); f.adapter.quoteMutation = mutation; await rejectsCode(() => f.charge(),code);
  assert.equal(f.adapter.quoteCalls.length,count); assert.equal(f.adapter.submissions.length,0);
  assert.equal(f.repository.store.lifetime_minor,'0'); assert.equal(f.repository.store.pending_attempt_id,null);
});
for (const [label,extra,code] of [
  ['numeric gross',{grossMinor:10800},'invalid_minor'],['negative gross',{grossMinor:'-1'},'invalid_minor'],
  ['fractional tax',{taxMinor:'8.00'},'invalid_minor'],['tax above gross',{taxMinor:'10801'},'invalid_quote'],
  ['numeric quote ID',{id:-1},'invalid_quote'],['missing account',{accountId:null},'invalid_quote'],
  ['wrong account',{accountId:'connected/foreign'},'invalid_quote'],['unsupported currency',{currency:'eur'},'invalid_quote'],
  ['expired',{expiresAt:new Date(0).toISOString()},'quote_expired'],['malformed expiry',{expiresAt:'later'},'quote_expired'],
  ['not payable',{payable:false},'quote_not_payable'],['nonboolean payability',{payable:'yes'},'quote_not_payable']
]) test(`common quote validation rejects ${label}`,async () => {
  const f = generic(); f.adapter.quoteMutation = q => ({...q,...extra}); await rejectsCode(() => f.charge(),code);
  assert.equal(f.adapter.submissions.length,0); assert.equal(f.repository.captureCount,0);
});
test('invalid normalized expected totals stop before all ledger and adapter I/O',async () => {
  for (const extra of [{expectedGrossMinor:'010800'},{expectedTaxMinor:'10801'},{expectedGrossMinor:'0',expectedTaxMinor:'0'},{taxTreatment:'unknown'}]) {
    const f = generic(); await rejectsCode(() => f.charge(normalizedIntent(extra)),'invalid_expected_checkout');
    assert.equal(f.repository.starts,0); assert.equal(f.adapter.quoteCalls.length,0);
  }
});

for (const [label,extra,code] of [
  ['negative gross',{grossMinor:'-1'},'invalid_minor'],['numeric gross',{grossMinor:10800},'invalid_minor'],
  ['negative refund',{refundedMinor:'-1'},'invalid_minor'],['numeric refund',{refundedMinor:0},'invalid_minor'],
  ['malformed refund',{refundedMinor:'0.00'},'invalid_minor'],['excess refund',{refundedMinor:'10801'},'refund_mismatch'],
  ['missing tax',{taxMinor:undefined},'invalid_minor'],['numeric payment ID',{id:-1},'invalid_payment_response'],
  ['malformed state',{captured:'yes'},'invalid_payment_response'],['unpaid capture',{paid:false,captured:true},'invalid_payment_response']
]) test(`common payment validation holds unresolved ${label}`,async () => {
  const f = generic(); f.adapter.paymentMutation = p => ({...p,...extra}); await rejectsCode(() => f.charge(),code);
  assert.equal(f.repository.captureCount,0); assert.equal(f.adapter.feeCalls.length,0); assert.ok(f.repository.store.pending_attempt_id);
});
for (const field of ['id','accountId','quoteId','attemptId','storeId']) test(`payment ${field} mismatch requires review before counting`,async () => {
  const f = generic(); f.adapter.paymentMutation = p => ({...p,[field]:'foreign/identity'});
  const result = await f.charge(); assert.equal(result.status,'review'); assert.equal(result.issue,'provider_identity_mismatch');
  assert.equal(f.repository.captureCount,0); assert.equal(f.adapter.feeCalls.length,0);
});
test('customer gross or tax mismatch requires review without fee retrieval',async () => {
  for (const extra of [{grossMinor:'10801'},{taxMinor:'801'}]) {
    const f = generic(); f.adapter.paymentMutation = p => ({...p,...extra}); const result = await f.charge();
    assert.equal(result.issue,'captured_gross_or_tax_mismatch'); assert.equal(f.repository.captureCount,0); assert.equal(f.adapter.feeCalls.length,0);
  }
});
test('paid without authoritative capture stays pending and cannot collect/count a fee',async () => {
  const f = generic(); f.adapter.paymentMutation = p => ({...p,captured:false}); const result = await f.charge();
  assert.equal(result.status,'pending'); assert.equal(f.repository.captureCount,0); assert.equal(f.adapter.feeCalls.length,0);
});
test('capture counts once before pending fee; refund preserves lifetime and tier',async () => {
  const f = generic('4995000'); f.adapter.pendingFee = true;
  const fee = f.adapter.collectedFee.bind(f.adapter);
  f.adapter.collectedFee = async payment => { assert.equal(f.repository.captureCount,1); return fee(payment); };
  const first = await f.charge(); assert.equal(first.status,'pending'); assert.ok(first.counted_at); assert.equal(first.actual_fee_minor,null);
  assert.equal(f.repository.store.pending_attempt_id,first.id); f.adapter.receipt.refundCents = '10800';
  await f.engine.reconcile(first.id); assert.equal(f.repository.captureCount,1); assert.equal(f.repository.store.lifetime_minor,'5005800');
  f.adapter.pendingFee = false; const result = await f.engine.reconcile(first.id); assert.equal(result.status,'succeeded');
  assert.equal(result.refunded_minor,'10800'); assert.equal(f.repository.store.earned_basis_points,150); assert.equal(f.repository.captureCount,1);
});
for (const amount of ['-1','0302','3.02',302,undefined]) test(`invalid collected fee ${String(amount)} is never recorded or settled`,async () => {
  const f = generic(); f.adapter.feeMutation = p => ({...p,collectedFeeMinor:amount});
  await rejectsCode(() => f.charge(),'invalid_minor'); assert.equal(f.repository.captureCount,1);
  assert.deepEqual(f.repository.records,[]); assert.ok(f.repository.store.pending_attempt_id);
});
for (const field of ['paymentId','accountId','quoteId','attemptId','storeId']) test(`fee proof ${field} must bind to the verified payment`,async () => {
  const f = generic(); f.adapter.feeMutation = p => ({...p,[field]:'foreign/proof'}); const result = await f.charge();
  assert.equal(result.status,'review'); assert.equal(result.issue,'provider_identity_mismatch'); assert.equal(f.repository.captureCount,1);
  assert.deepEqual(f.repository.records,[]); assert.ok(f.repository.store.pending_attempt_id);
});
test('malformed fee reference is rejected, not coerced',async () => {
  const f = generic(); f.adapter.feeMutation = p => ({...p,paymentId:-1}); await rejectsCode(() => f.charge(),'invalid_fee_response');
  assert.deepEqual(f.repository.records,[]); assert.equal(f.repository.captureCount,1);
});
test('valid unequal collected fee is visible and locks review after capture',async () => {
  const f = generic(); f.adapter.feeAmount = '301'; const result = await f.charge();
  assert.equal(result.status,'review'); assert.equal(result.issue,'application_fee_collection_mismatch');
  assert.equal(result.actual_fee_minor,'301'); assert.equal(f.repository.store.lifetime_minor,'10800'); assert.ok(f.repository.store.pending_attempt_id);
});
test('invalid submission ID preserves an uncertain command',async () => {
  const f = generic(); f.adapter.submitMutation = () => ({id:42}); await rejectsCode(() => f.charge(),'invalid_payment_response');
  assert.equal((await f.repository.getAttempt('opaque-attempt/one')).status,'unknown'); assert.ok(f.repository.store.pending_attempt_id);
});

test('Whop legacy quote/payment payload, original hash, keys and historical ciphertext remain exact',async () => {
  const f = whop(); const extra = {shipping_address:{country:'US',state:'CA',postal_code:'94105'},
    expected_gross_minor:'10800',expected_tax_minor:'800',override_tax_type:'exclusive',legacy_extra:{b:2,a:1}};
  const input = {...purchase('order:one'),...extra}; f.provider.failOnce = true;
  await rejectsCode(() => f.charge(extra),'provider_outcome_unknown');
  const a = [...f.repository.attempts.values()][0]; const expected = legacyPayload(a.id);
  assert.equal(a.request_hash,legacyHash(input)); assert.equal(a.status,'unknown');
  assert.deepEqual(f.provider.quoteCalls[0],{key:`${a.id}-quote-base`,body:{account_id:'biz_Store',
    variant:{product_id:'prod_Test',currency:'usd',billing_type:'one_time',initial_price:100,title:'Mulch order order:one',override_tax_type:'exclusive'},
    address:input.billing_address,shipping_address:input.shipping_address,presentment_currency:'usd'}});
  assert.deepEqual(f.provider.quoteCalls[1],{key:`${a.id}-quote-fee`,body:{...f.provider.quoteCalls[0].body,
    variant:{...f.provider.quoteCalls[0].body.variant,application_fee_amount:3.02}}});
  assert.equal(JSON.stringify(f.provider.paymentCalls[0].body),JSON.stringify(expected));
  assert.equal(f.provider.paymentCalls[0].key,`mulch-payment-${a.id}`);
  assert.deepEqual(f.vault.open(a.payload_ciphertext,a.id),expected); assert.ok(!a.payload_ciphertext.includes('ctok_'));
  const oldCiphertext = historicalCiphertext(expected,a.id); a.payload_ciphertext = oldCiphertext;
  assert.deepEqual(f.vault.open(oldCiphertext,a.id),expected);
  const retry = new FeeService({repository:f.repository,provider:f.provider,vault:f.vault,env:f.env});
  const reordered = Object.fromEntries(Object.entries(input).reverse());
  assert.equal((await retry.charge('Store','legacy-command',reordered)).status,'succeeded');
  assert.deepEqual(f.provider.paymentCalls[1],f.provider.paymentCalls[0]); assert.equal(f.provider.chargeCount,1);
  assert.equal(f.repository.preparations.length,1); assert.equal(f.repository.captureCount,1);
  await rejectsCode(() => retry.charge('Store','legacy-command',{...input,legacy_extra:{a:1,b:3}}),'idempotency_conflict');
  assert.equal(f.provider.paymentCalls.length,2);
});
test('FeeService always explicitly selects Whop, never a supplied route or alternate adapter',async () => {
  const f = whop(); const unused = new DummyAdapter();
  const facade = new FeeService({repository:f.repository,provider:f.provider,vault:f.vault,env:f.env,adapter:unused,route:'unknown'});
  assert.ok(facade.adapter instanceof WhopPaymentAdapter);
  const result = await facade.charge('Store','legacy-command',{...purchase('order:one'),route:'future-provider'});
  assert.equal(result.status,'succeeded'); assert.equal(f.provider.chargeCount,1); assert.equal(unused.submissions.length,0);
});
test('legacy facade submit override remains usable for prepared-command recovery',async () => {
  const f = whop(); const submit = f.service.submit; f.service.submit = async id => publicAttempt(await f.repository.getAttempt(id));
  const prepared = await f.charge(); assert.equal(prepared.status,'prepared'); assert.equal(f.provider.paymentCalls.length,0);
  f.service.submit = submit; assert.equal((await f.charge()).status,'succeeded'); assert.equal(f.provider.chargeCount,1);
});
test('Whop ctok validation rejects invalid native credentials before all I/O',async () => {
  for (const credential of ['tok_other',{token:'ctok_Test'},42,'ctok_bad-token',null]) {
    const f = whop(); await rejectsCode(() => f.charge({confirmation_token:credential}),credential === null ? 'unsupported_saved_method' : 'invalid_input');
    assert.equal(f.repository.starts,0); assert.equal(f.provider.quoteCalls.length,0);
  }
});
test('legacy native quote verification remains available on facade',() => {
  const f = whop(); const quote = {id:'pq_Test',account_id:'biz_Store',currency:'usd',total:money(10800),tax_amount:money(800),
    tax_status:'calculated',located_by:'address',expires_at:new Date(Date.now()+600000).toISOString()};
  f.service.verifyQuote(quote,'biz_Store');
  for (const [extra,code] of [[{id:'not_whop'},'invalid_quote'],[{account_id:'biz_Other'},'invalid_quote'],
    [{expires_at:'bad'},'quote_expired'],[{located_by:'ip_address'},'quote_not_payable'],[{tax_status:'unavailable'},'quote_not_payable'],
    [{total:{...money(10800),amount:'-1.00'}},'invalid_money']]) assert.throws(() => f.service.verifyQuote({...quote,...extra},'biz_Store'),e => e.code === code);
});
test('Whop-only fee-less-than-variant guard stops before final native quote',async () => {
  const f = whop(); const quote = f.provider.quote.bind(f.provider);
  f.provider.quote = async (...args) => ({...await quote(...args),total:money(10000),tax_amount:money(9999)});
  await rejectsCode(() => f.charge({subtotal_minor:'1'}),'fee_exceeds_variant_price');
  assert.equal(f.provider.quoteCalls.length,1); assert.equal(f.provider.paymentCalls.length,0);
});
test('fresh proven refusal releases; replayed refusal retains all uncertainty',async () => {
  const fresh = whop(); fresh.provider.prechargeRefused = true; await rejectsCode(() => fresh.charge(),'provider_precharge_refused');
  assert.equal(fresh.repository.store.pending_attempt_id,null); assert.equal(fresh.repository.failures.at(-1).issue,'quote_mismatch');
  const replay = whop(); replay.provider.failOnce = true; await rejectsCode(() => replay.charge(),'provider_outcome_unknown');
  replay.provider.prechargeRefused = true; await rejectsCode(() => replay.charge(),'provider_precharge_refused');
  assert.equal([...replay.repository.attempts.values()][0].status,'unknown'); assert.ok(replay.repository.store.pending_attempt_id);
  assert.deepEqual(replay.repository.failures,[]); assert.equal(replay.provider.chargeCount,1);
});
test('invalid native creation ID is never bound and cannot release uncertainty',async () => {
  const f = whop(); f.provider.createPayment = async () => ({id:'receipt/not-whop'});
  await rejectsCode(() => f.charge(),'invalid_payment_response'); assert.equal([...f.repository.attempts.values()][0].status,'unknown');
  assert.ok(f.repository.store.pending_attempt_id); assert.equal(f.repository.captureCount,0);
});
test('Whop normalization handles native paid/captured, untaxed null and native invalid money safely',async () => {
  const f = whop(); f.provider.noTax = true; const result = await f.charge(); assert.equal(result.status,'succeeded'); assert.equal(result.tax_minor,'0');
  const p = f.provider.payments.get(result.payment_id); const a = f.service.adapter;
  assert.equal(a.normalizePayment({...p,status:'authorized',paid_at:null}).captured,false);
  assert.throws(() => a.normalizePayment({...p,paid_at:'not-a-date'}),e => e.code === 'invalid_payment_response');
  assert.throws(() => a.normalizePayment({...p,presentment_refunded_amount:{...money(0),amount:'-1'}}),e => e.code === 'invalid_money');
  assert.throws(() => a.normalizePayment({...p,amount_charged:{...money(10000),amount:100}}),e => e.code === 'invalid_money');
});
test('Whop adapter uses only unchanged applicationFee transport for collection proof',async () => {
  const f = whop(); const calls = []; const fee = f.provider.applicationFee.bind(f.provider);
  f.provider.applicationFee = async id => { calls.push(id); assert.equal(f.repository.captureCount,1); return fee(id); };
  const result = await f.charge(); assert.deepEqual(calls,[result.payment_id]); assert.equal(result.actual_fee_minor,'302');
});

test('native Whop pending webhook is retryable until fee settlement, then duplicate',async () => {
  const f = whop(); f.provider.feePending = true; const result = await f.charge(); const p = f.provider.payments.get(result.payment_id);
  const event = {id:'msg_PendingFee',type:'payment.succeeded',account_id:p.account_id,data:p};
  await rejectsCode(() => f.service.webhook(event),'reconciliation_pending'); assert.equal(f.repository.events.get(event.id).processed_at,null);
  await rejectsCode(() => f.service.webhook(event),'reconciliation_pending'); assert.equal(f.repository.captureCount,1);
  f.provider.feePending = false; assert.equal((await f.service.webhook(event)).status,'succeeded');
  assert.deepEqual(await f.service.webhook(event),{duplicate:true}); assert.equal(f.repository.captureCount,1);
  assert.deepEqual(await f.service.webhook({type:'account.updated'}),{ignored:true});
});
test('native Whop webhook recovers the original unknown ciphertext command',async () => {
  const f = whop(); f.provider.failOnce = true; await rejectsCode(() => f.charge(),'provider_outcome_unknown');
  const p = [...f.provider.payments.values()][0]; const a = [...f.repository.attempts.values()][0]; a.payload_ciphertext = null;
  const event = {id:'msg_Recovery',type:'payment.succeeded',account_id:p.account_id,data:p};
  assert.equal((await f.service.webhook(event)).status,'succeeded'); assert.equal(a.payment_id,p.id);
  assert.equal(f.provider.paymentCalls.length,1); assert.equal(f.repository.captureCount,1);
});
test('native webhook rejects invalid account/payment and wrong store/account/known payment without binding',async () => {
  const f = whop(); f.provider.failOnce = true; await rejectsCode(() => f.charge(),'provider_outcome_unknown');
  const p = [...f.provider.payments.values()][0]; const event = {id:'msg_Bad',type:'payment.succeeded',account_id:p.account_id,data:p};
  for (const bad of [{...event,account_id:'other/account'},{...event,data:{...p,id:'other/payment'}}]) await rejectsCode(() => f.service.webhook(bad),'invalid_event');
  await rejectsCode(() => f.service.webhook({...event,id:'msg_Foreign',account_id:'biz_Foreign'}),'event_account_mismatch');
  await rejectsCode(() => f.service.webhook({...event,id:'msg_Store',data:{...p,metadata:{...p.metadata,mulch_store_id:'Foreign'}}}),'event_account_mismatch');
  const a = [...f.repository.attempts.values()][0]; assert.equal(a.payment_id,undefined);
  await f.repository.submitted(a.id,p.id);
  await rejectsCode(() => f.service.webhook({...event,id:'msg_Conflict',data:{...p,id:'pay_Other'}}),'event_payment_mismatch');
});
test('native terminal failure webhook releases only verified no-collection payment',async () => {
  const f = whop(); f.provider.pending = true; const result = await f.charge(); const p = f.provider.payments.get(result.payment_id); p.status = 'void';
  const event = {id:'msg_Void',type:'payment.failed',account_id:p.account_id,data:p};
  const final = await f.service.webhook(event); assert.equal(final.status,'failed'); assert.equal(final.issue,'provider_void');
  assert.equal(f.repository.captureCount,0); assert.equal(f.repository.store.pending_attempt_id,null); assert.ok(f.repository.events.get(event.id).processed_at);
});
test('generic webhook supports opaque attempt IDs and different native event labels',async () => {
  const f = generic(); f.adapter.pendingFee = true; const result = await f.charge();
  const event = {id:'event/acme:fee-ready',type:'receipt.COLLECTED',kind:'succeeded',accountId:f.repository.store.account_id,
    paymentId:result.payment_id,attemptId:result.id,storeId:f.repository.store.id};
  await rejectsCode(() => f.engine.webhook(event),'reconciliation_pending'); f.adapter.pendingFee = false;
  assert.equal((await f.engine.webhook(event)).status,'succeeded'); assert.deepEqual(await f.engine.webhook(event),{duplicate:true});
  assert.equal(f.repository.events.get(event.id).type,'receipt.COLLECTED'); assert.equal(f.repository.captureCount,1);
});

for (const timestamp of [false,0,'']) test(`malformed native paid_at ${JSON.stringify(timestamp)} cannot prove terminal no-payment`,async () => {
  const f = whop(); f.provider.pending = true; const result = await f.charge();
  const p = f.provider.payments.get(result.payment_id); p.status = 'void'; p.paid_at = timestamp;
  await rejectsCode(() => f.service.reconcile(result.id),'invalid_payment_response');
  assert.ok(f.repository.store.pending_attempt_id); assert.equal(f.repository.failures.length,0); assert.equal(f.repository.captureCount,0);
});
for (const field of ['id','account_id','quote_id','attempt','store']) test(`native Whop ${field} identity mismatch cannot certify a charge`,async () => {
  const f = whop(); f.provider.pending = true; const result = await f.charge();
  const p = f.provider.payments.get(result.payment_id); p.status = 'paid'; p.paid_at = new Date().toISOString();
  if (field === 'attempt') p.metadata.mulch_attempt_id = '22222222-2222-4222-8222-222222222222';
  else if (field === 'store') p.metadata.mulch_store_id = 'OtherStore';
  else p[field] = {id:'pay_Other',account_id:'biz_Other',quote_id:'pq_Other'}[field];
  const reviewed = await f.service.reconcile(result.id); assert.equal(reviewed.status,'review');
  assert.equal(reviewed.issue,'provider_identity_mismatch'); assert.equal(f.repository.captureCount,0); assert.deepEqual(f.repository.records,[]);
});
test('invalid native quote ID fails preparation without ever submitting a payment',async () => {
  const f = whop(); const quote = f.provider.quote.bind(f.provider);
  f.provider.quote = async (...args) => ({...await quote(...args),id:'quote/not-whop'});
  await rejectsCode(() => f.charge(),'invalid_quote'); assert.equal(f.provider.paymentCalls.length,0);
  assert.equal(f.repository.store.pending_attempt_id,null); assert.equal(f.repository.captureCount,0);
});
test('native malformed applicationFee cannot silently pass through a permissive test repository',async () => {
  const f = whop(); f.provider.applicationFee = async () => '-1';
  await rejectsCode(() => f.charge(),'invalid_minor'); assert.equal(f.repository.captureCount,1);
  assert.deepEqual(f.repository.records,[]); assert.ok(f.repository.store.pending_attempt_id);
});
test('Whop adapter composes the exact guarded native quote/POST transport without bypass',async () => {
  const f = whop(); const sequence = []; const native = f.provider;
  const guarded = {
    quote:async (...args) => { sequence.push('before-quote'); const q = await native.quote(...args); sequence.push('after-quote'); return q; },
    createPayment:async (...args) => { sequence.push('immediately-before-post'); return native.createPayment(...args); },
    payment:native.payment.bind(native),applicationFee:native.applicationFee.bind(native)
  };
  const facade = new FeeService({repository:f.repository,provider:guarded,vault:f.vault,env:f.env});
  assert.equal((await facade.charge('Store','legacy-command',purchase('order:one'))).status,'succeeded');
  assert.deepEqual(sequence,['before-quote','after-quote','before-quote','after-quote','immediately-before-post']);
  assert.equal(native.chargeCount,1);
});
for (const substatus of ['blocked','failed','canceled','price_too_low','uncollectible']) {
  test(`native Whop open payment with terminal substatus ${substatus} fails attempt and releases store lock`,async () => {
    const f = whop(); f.provider.pending = true; const result = await f.charge();
    assert.equal(result.status,'pending'); assert.equal(f.repository.store.pending_attempt_id,result.id);
    const p = f.provider.payments.get(result.payment_id); p.status = 'open'; p.substatus = substatus; p.paid_at = null;
    const final = await f.service.reconcile(result.id);
    assert.equal(final.status,'failed'); assert.equal(final.issue,`provider_${substatus}`);
    assert.equal(f.repository.captureCount,0); assert.equal(f.repository.store.pending_attempt_id,null);
  });
}
test('native Whop paid payment with paid_at is never falsely failed by substatus',async () => {
  const f = whop(); f.provider.pending = true; const result = await f.charge();
  const p = f.provider.payments.get(result.payment_id);
  p.status = 'paid'; p.substatus = 'failed'; p.paid_at = new Date().toISOString();
  const final = await f.service.reconcile(result.id);
  assert.equal(final.status,'succeeded'); assert.equal(f.repository.captureCount,1);
  assert.equal(f.repository.store.pending_attempt_id,null);
});
