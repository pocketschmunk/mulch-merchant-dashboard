import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp,writeFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { securityHeaders } from '../src/static.js';
import { withServer } from './api-fixtures.mjs';
const enabled={MULCH_CUSTOMER_TRACKING_ENABLED:'yes',MULCH_TRACKING_CAPI_ENABLED:'yes',MULCH_TRACKING_CAPI_APPROVED:'yes'};
function csp(env={},shopper=false,tracking=false){const headers=new Map();securityHeaders({setHeader(k,v){headers.set(k,v);}},env,shopper,tracking);return headers.get('Content-Security-Policy');}
test('advertising transport sources require explicit operator setup and exact checkout-page classification',()=>{
 const policy=csp(enabled,true,true);assert.match(policy,/https:\/\/connect\.facebook\.net/);assert.match(policy,/https:\/\/www\.googletagmanager\.com/);assert.match(policy,/https:\/\/www\.googleadservices\.com/);assert.match(policy,/https:\/\/region1\.google-analytics\.com/);
 const script=policy.split(';').find(v=>v.trim().startsWith('script-src'));assert.doesNotMatch(script,/unsafe-inline|unsafe-eval|https:\/\/\*/);
 for(const env of [{},{...enabled,MULCH_TRACKING_CAPI_APPROVED:'no'},{...enabled,MULCH_CUSTOMER_TRACKING_ENABLED:'no'}])assert.doesNotMatch(csp(env,true,true),/facebook|googletagmanager|googleadservices/);
 for(const pair of [[false,false],[true,false]])assert.doesNotMatch(csp(enabled,...pair),/facebook|googletagmanager|googleadservices/);
 assert.match(csp(enabled,true,false),/https:\/\/cdn\.whop\.com/);assert.doesNotMatch(csp(enabled,false,false),/whop|facebook|google/);
});
test('actual anonymous shopper and saved-card portal HTML retain distinct narrow CSP; merchant HTML remains self-only',async()=>{
 const root=await mkdtemp(join(tmpdir(),'mulch-csp-test-'));await writeFile(join(root,'index.html'),'<!doctype html><html><body>Isolated CSP test</body></html>\n');
 try{await withServer(async request=>{
  const id=randomUUID(),checkout=await request(`/checkout/store/${id}`,{authenticated:false}),portal=await request(`/customer-portal/${id}`,{authenticated:false}),merchant=await request('/login',{authenticated:false});
  assert.equal(checkout.status,200);assert.equal(portal.status,200);assert.equal(merchant.status,200);
  const checkoutCsp=checkout.headers.get('content-security-policy');assert.match(checkoutCsp,/connect\.facebook\.net/);assert.match(checkoutCsp,/cdn\.whop\.com/);
  const portalCsp=portal.headers.get('content-security-policy');assert.match(portalCsp,/cdn\.whop\.com/);assert.doesNotMatch(portalCsp,/facebook|googletagmanager/);
  assert.doesNotMatch(merchant.headers.get('content-security-policy'),/facebook|googletagmanager|cdn\.whop/);
  assert.equal((await request('/api/bootstrap',{authenticated:false})).status,401);
 },{env:{...enabled,CLIENT_DIST:root}});}finally{await rm(root,{recursive:true,force:true});}
});
