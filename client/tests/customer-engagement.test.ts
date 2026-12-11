import test from 'node:test';
import assert from 'node:assert/strict';
import { createEngagementPublicApi, engagementCheckoutUrl, engagementMerchantApi, parseEngagementRoute } from '../src/lib/customer-engagement';
import type { Requester } from '../src/lib/api';
const id='11111111-1111-4111-8111-111111111111',store='22222222-2222-4222-8222-222222222222';
const origin='https://engagement-client-fixture.example.test';
function cartUrl(items=[{variantId:'gid://shopify/ProductVariant/123',quantity:2}]) { return `${origin}/checkout/store/${store}#cart=${Buffer.from(JSON.stringify({requestId:id,items})).toString('base64url')}`; }
test('engagement client routes are exact and never match merchant or shopper APIs',()=>{
  assert.deepEqual(parseEngagementRoute(`/engage/link/${id}`),{family:'links',id});assert.deepEqual(parseEngagementRoute(`/engage/survey/${id}`),{family:'surveys',id});
  for(const value of [`/engage/link/${id}/pay`,`/engage/link/${id}?native=true`,`/checkout/store/${id}`,`/api/stores/${id}/customer-engagement`,'/engage/link/invalid'])assert.equal(parseEngagementRoute(value),null);
});
test('engagement checkout URL allows one bounded product variant only in same-origin existing Mulch shopper checkout',()=>{
  assert.equal(engagementCheckoutUrl(cartUrl(),origin),cartUrl());
  for(const value of [cartUrl().replace(origin,'https://shop.app'),cartUrl().replace('/checkout/store/','/checkout/shopper/'),`https://fixture.myshopify.com/checkouts/${id}`,'https://shop.app/pay',cartUrl().replace('#cart=','?cart='),cartUrl([{variantId:'gid://shopify/ProductVariant/123',quantity:21}]),cartUrl([{variantId:'gid://shopify/ProductVariant/123',quantity:1},{variantId:'gid://shopify/ProductVariant/124',quantity:1}])])assert.equal(engagementCheckoutUrl(value,origin),null);
});
test('public engagement consent and answers use same-origin cookies and capability headers, never merchant CSRF or payment routes',async()=>{
  const calls:{path:string;options:RequestInit}[]=[];
  const transport:typeof fetch=async (path,options)=>{calls.push({path:String(path),options:options||{}});return new Response(JSON.stringify({capability:'isolated-fixture-only',recorded:true}),{status:200,headers:{'Content-Type':'application/json'}});};
  const api=createEngagementPublicApi(transport);
  await api.consent({family:'surveys',id});await api.answer(id,1,'isolated-fixture-only');await api.visit({family:'links',id},'isolated-fixture-only');
  assert.equal(calls[0].path,`/api/engagement/surveys/${id}/consent`);assert.deepEqual(JSON.parse(String(calls[0].options.body)),{consent:true});
  assert.equal(calls[1].path,`/api/engagement/surveys/${id}/answers`);assert.deepEqual(JSON.parse(String(calls[1].options.body)),{answerIndex:1});
  for(const call of calls){assert.equal(call.options.credentials,'same-origin');assert.equal(call.options.cache,'no-store');assert.equal(call.options.method,'POST');assert.equal(new Headers(call.options.headers).has('X-CSRF-Token'),false);}
  assert.equal(new Headers(calls[1].options.headers).get('X-Mulch-Engagement-Capability'),'isolated-fixture-only');
});
test('merchant client explicitly confirms publication with saved version and session CSRF; no draft save or automatic activation',async()=>{
  const calls:{path:string;options:unknown}[]=[];
  const requester:Requester=async<T>(path,options)=>{calls.push({path,options});return {} as T;};
  const api=engagementMerchantApi(requester,store,'fixture-csrf-only');
  await api.publish({id,kind:'survey',title:'Fixture survey',version:7},{});await api.unpublish(id);
  assert.deepEqual(calls[0],{path:`/api/stores/${store}/customer-engagement/${id}/publish`,options:{method:'POST',csrf:'fixture-csrf-only',body:{version:7,confirmed:true}}});
  assert.deepEqual(calls[1],{path:`/api/stores/${store}/customer-engagement/${id}/unpublish`,options:{method:'POST',csrf:'fixture-csrf-only',body:{confirmed:true}}});
});
