import test from 'node:test';
import assert from 'node:assert/strict';
import { FeeService } from '../src/service.js';
import { FeeError, POLICY_VERSION } from '../src/policy.js';
import { FakeProvider, money, purchase } from './fixtures.mjs';

class MemoryRepository {
  constructor(lifetime='0') { this.store={id:'Store',account_id:'biz_Store',product_id:'prod_Test',lifetime_minor:lifetime,earned_basis_points:280}; this.attempts=new Map(); this.starts=0; }
  async getStore() { return this.store; }
  async start(storeId,key,requestHash,orderReference) { this.starts++; const old=[...this.attempts.values()].find(a=>a.command_key===key); if(old)return {store:this.store,attempt:old,created:false}; const attempt={id:`attempt-${this.attempts.size+1}`,store_id:storeId,command_key:key,order_reference:orderReference,status:'quoting'}; this.attempts.set(attempt.id,attempt); return {store:this.store,attempt,created:true}; }
  async prepare(id,quoteId,taxMinor,calculation,ciphertext,expiresAt) { const a=this.attempts.get(id); Object.assign(a,{quote_id:quoteId,tax_minor:taxMinor,gross_minor:calculation.grossMinor,fee_minor:calculation.feeMinor,basis_points:calculation.basisPoints,payload_ciphertext:ciphertext,quote_expires_at:expiresAt,status:'prepared'}); return a; }
  async claim(id) { const a=this.attempts.get(id); if(!a || a.status!=='prepared' || a.payment_id)return null; a.status='submitting'; return {...a,replayed:false}; }
  async submitted(id,paymentId) { const a=this.attempts.get(id); Object.assign(a,{payment_id:paymentId,status:'pending',payload_ciphertext:null}); return a; }
  async getAttempt(id) { return this.attempts.get(id); }
  async fail(id,issue) { Object.assign(this.attempts.get(id),{status:'failed',issue}); return this.attempts.get(id); }
  async unknown(id) { this.attempts.get(id).status='unknown'; }
  async capture(id) { this.attempts.get(id).counted_at=new Date().toISOString(); return this.attempts.get(id); }
  async recordActualFee(id,fee) { this.attempts.get(id).actual_fee_minor=fee; }
  async settle(id,fee) { Object.assign(this.attempts.get(id),{status:'succeeded',actual_fee_minor:fee}); return this.attempts.get(id); }
  async review(id,issue) { Object.assign(this.attempts.get(id),{status:'review',issue}); return this.attempts.get(id); }
  async expirePayload(id) { return this.attempts.get(id); }
}
class Vault { seal(data) { return JSON.stringify(data); } open(data) { return JSON.parse(data); } }
function setup(lifetime='0') { const repository=new MemoryRepository(lifetime); const provider=new FakeProvider(); const service=new FeeService({repository,provider,vault:new Vault(),env:{PUBLIC_APP_ORIGIN:'https://app.mulchcheckout.com'}}); return {repository,provider,service}; }
const input=(extra={})=>({...purchase('order'),...extra});

test('tax-inclusive expected checkout propagates override and preserves customer gross',async()=>{const {service,provider}=setup();const result=await service.charge('Store','inclusive',input({expected_gross_minor:'10800',expected_tax_minor:'800',override_tax_type:'inclusive'}));assert.equal(result.status,'succeeded');assert.equal(result.gross_minor,'10800');assert.equal(provider.quoteCalls[0].body.variant.override_tax_type,'inclusive');assert.equal(provider.paymentCalls[0].body.metadata.mulch_expected_gross_minor,'10800');});
test('whole-payment threshold crossing uses the lower earned rate',async()=>{const {service}=setup('4995000');const result=await service.charge('Store','cross',input({expected_gross_minor:'10800',expected_tax_minor:'800'}));assert.equal(result.basis_points,150);assert.equal(result.fee_minor,'162');});
test('unexpected first quote stops before final quote or payment',async()=>{const {service,provider}=setup();await assert.rejects(()=>service.charge('Store','first',input({expected_gross_minor:'10900',expected_tax_minor:'800'})),e=>e.code==='quote_unexpected_total');assert.equal(provider.quoteCalls.length,1);assert.equal(provider.paymentCalls.length,0);});
test('changed final quote stops before payment',async()=>{const {service,provider}=setup();provider.changedQuote=true;await assert.rejects(()=>service.charge('Store','final',input({expected_gross_minor:'10800',expected_tax_minor:'800'})),e=>e.code==='quote_changed');assert.equal(provider.quoteCalls.length,2);assert.equal(provider.paymentCalls.length,0);});
test('invalid expected fields fail before repository or provider I/O',async()=>{const {service,repository,provider}=setup();await assert.rejects(()=>service.charge('Store','invalid',input({expected_gross_minor:'0100'})),e=>e.code==='invalid_expected_checkout');await assert.rejects(()=>service.charge('Store','invalid2',input({expected_gross_minor:'100',expected_tax_minor:'101'})),e=>e.code==='invalid_expected_checkout');await assert.rejects(()=>service.charge('Store','invalid3',input({override_tax_type:'unspecified'})),e=>e.code==='invalid_expected_checkout');assert.equal(repository.starts,0);assert.equal(provider.quoteCalls.length,0);});
test('legacy input remains compatible',async()=>{const {service}=setup();assert.equal((await service.charge('Store','legacy',input())).status,'succeeded');});
test('exact application fee mismatch stays review',async()=>{const {service,provider}=setup();provider.feeDifference=-1n;const result=await service.charge('Store','fee-mismatch',input());assert.equal(result.status,'review');assert.equal(result.issue,'application_fee_collection_mismatch');});
test('missing actual fee remains pending',async()=>{const {service,provider}=setup();provider.feePending=true;const result=await service.charge('Store','fee-pending',input());assert.equal(result.status,'pending');assert.equal(result.actual_fee_minor,null);});
test('tax override without expected totals and zero expected gross fail before all I/O',async()=>{const {service,repository,provider}=setup();for(const fields of [{override_tax_type:'inclusive'},{expected_gross_minor:'0',expected_tax_minor:'0'}])await assert.rejects(()=>service.charge('Store','edge',input(fields)),e=>e.code==='invalid_expected_checkout');assert.equal(repository.starts,0);assert.equal(provider.quoteCalls.length,0);});
