import test from 'node:test';
import assert from 'node:assert/strict';
import {createEnrollmentApi, enrollmentRequestId} from '../src/lib/customer-subscription-enrollment';
import {publishedSubscriptionOffers} from '../src/lib/customer-subscription-offers';
const checkoutId='d7350879-45d7-4f18-9f9f-7b6535d5d6bc',offerId='e7350879-45d7-4f18-9f9f-7b6535d5d6bc',childId='f7350879-45d7-4f18-9f9f-7b6535d5d6bc';
const token='a'.repeat(43), route={checkoutId,offerId}, path=`/customer-subscriptions/checkouts/${childId}/offers/${offerId}`;
const reply=(v:unknown)=>new Response(JSON.stringify(v),{headers:{'Content-Type':'application/json'}});
test('explicit offer checkout sends only stable request intent and returns exact child fragment capability',async()=>{
 const calls:{path:string;init:RequestInit}[]=[];
 const api=createEnrollmentApi(route,token,async(url,init)=>{calls.push({path:String(url),init:init!});return reply({id:childId,offerId,token,chargePerformed:false,enrollmentPath:path});});
 assert.equal(await api.offerCheckout(childId,new AbortController().signal),path+'#token='+token);
 assert.deepEqual(JSON.parse(String(calls[0].init.body)),{requestId:childId,confirmed:true});
 assert.equal(calls[0].path,`/api/customer-subscriptions/checkouts/${checkoutId}/offers/${offerId}`);
 assert.equal(calls[0].init.method,'POST');assert.equal(calls[0].init.credentials,'same-origin');
 const storage=new Map<string,string>(),store={getItem:(key:string)=>storage.get(key)??null,setItem:(key:string,v:string)=>{storage.set(key,v);}};
 assert.equal(enrollmentRequestId(route,'offer-checkout',store,()=>childId),childId);
 assert.equal(enrollmentRequestId(route,'offer-checkout',store,()=>{throw Error('Never replace request ID');}),childId);
});
test('offer checkout refuses foreign path, changed offer and claimed charge',async()=>{
 for(const change of [{enrollmentPath:'https://foreign.example'},{offerId:childId},{chargePerformed:true}]){
  const api=createEnrollmentApi(route,token,async()=>reply({id:childId,offerId,token,chargePerformed:false,enrollmentPath:path,...change}));
  await assert.rejects(api.offerCheckout(childId,new AbortController().signal));
 }
});
test('published discount requiring a native quote has no fabricated zero total',()=>{
 const origin='https://mulch.example.test',base={offerId,title:'Discounted subscription',cadence:'monthly',grossMinor:null,requiresOfferCheckout:true,discountPercent:10,trialDays:7,url:`${origin}/customer-subscriptions/checkouts/${checkoutId}/offers/${offerId}`};
 const offers=publishedSubscriptionOffers({available:true,offers:[base]},checkoutId,origin);
 assert.equal(offers.length,1);assert.equal(offers[0].grossMinor,null);assert.equal(offers[0].requiresOfferCheckout,true);
 assert.deepEqual(publishedSubscriptionOffers({available:true,offers:[{...base,requiresOfferCheckout:false}]},checkoutId,origin),[]);
 assert.deepEqual(publishedSubscriptionOffers({available:true,offers:[{...base,grossMinor:'0'}]},checkoutId,origin),[]);
});
