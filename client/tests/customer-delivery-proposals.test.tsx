import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createCustomerPortalClient,customerPortalPolicy,readPortalDeliveryProposal,CustomerPortalError } from '../src/lib/customer-portal';
import { CustomerPortalDelivery,CustomerPortalDeliverySchedule } from '../src/pages/CustomerPortal';
import type { PortalTransport,PortalDeliveryProposal } from '../src/lib/customer-portal';
const storeId=randomUUID(),subscriptionId=randomUUID(),deliveryId=randomUUID();
const session={token:'p'.repeat(43),csrfToken:'q'.repeat(43),expiresAt:'2099-01-01T00:00:00.000Z',policyVersion:customerPortalPolicy};
const proposal:PortalDeliveryProposal={proposalId:randomUUID(),deliveryId,expectedVersion:1,quoteHash:'a'.repeat(64),prices:{currency:'usd',goodsMinor:'1000',shippingMinor:'100',priceMinor:'1100',taxMinor:'88',grossMinor:'1188',taxMode:'exclusive',addedBuyerFeeMinor:'0'},expiresAt:'2099-01-01T00:00:00.000Z',deliveryAt:'2099-01-01T00:00:00.000Z',addressSummary:{country:'US',masked:'Proposed shipping address'},chargePerformed:false,nativeVerified:false};
test('delivery proposal rejects expired, altered, mismatched and financially inconsistent responses',()=>{
  assert.deepEqual(readPortalDeliveryProposal({...proposal,secret:'PRIVATE'},deliveryId,1),proposal);
  for(const value of [{...proposal,deliveryId:randomUUID()},{...proposal,expectedVersion:2},{...proposal,nativeVerified:true},{...proposal,chargePerformed:true},{...proposal,expiresAt:'2000-01-01T00:00:00.000Z'},{...proposal,quoteHash:'short'},{...proposal,prices:{...proposal.prices,grossMinor:'1189'}}])assert.throws(()=>readPortalDeliveryProposal(value,deliveryId,1),CustomerPortalError);
});
test('genuine quote uses exact authenticated CSRF scope; accepted action contains only proposal and exact totals/hash',async()=>{
 const calls:{url:string;options:RequestInit}[]=[];
 const transport=(async(url,options)=>{calls.push({url:String(url),options:options||{}});return new Response(JSON.stringify(calls.length===1?proposal:{state:'unknown'}),{status:200});}) as PortalTransport;
 const client=createCustomerPortalClient(storeId,transport),input={requestId:randomUUID(),expectedVersion:1,address:{country:'US',state:'CA',postal_code:'00000',city:'Test',line1:'Private'},deliveryAt:proposal.deliveryAt};
 assert.deepEqual(await client.quoteDelivery(session,subscriptionId,deliveryId,input),proposal);assert.match(calls[0].url,/\/quote$/);
 const headers=calls[0].options.headers as Record<string,string>;assert.equal(headers['X-Mulch-Portal-Csrf'],session.csrfToken);assert.equal(calls[0].options.referrerPolicy,'no-referrer');
 const action={subscriptionId,deliveryId,type:'delivery' as const,requestId:randomUUID(),expectedVersion:1,proposalId:proposal.proposalId,acceptedTotalMinor:proposal.prices.grossMinor,acceptedQuoteHash:proposal.quoteHash,confirmed:true as const};
 await client.perform(session,action);await client.perform(session,action);assert.equal(calls[1].options.body,calls[2].options.body);
 const body=JSON.parse(String(calls[1].options.body));assert.equal(body.address,undefined);assert.equal(body.deliveryAt,undefined);assert.equal(body.acceptedQuoteHash,proposal.quoteHash);assert.equal(body.acceptedTotalMinor,'1188');
});
test('delivery UI defaults to no address change and explains explicit requested dispatch rather than promised arrival',()=>{
 const delivery={id:deliveryId,subscriptionId,state:'scheduled',version:1,deliveryAt:proposal.deliveryAt,editable:true,address:null,addressSummary:{country:'US'}};
 const html=renderToStaticMarkup(<CustomerPortalDelivery delivery={delivery} disabled={false} onQuote={async()=>proposal} onSubmit={()=>assert.fail('SSR must not mutate')}/>);
 assert.match(html,/Change shipping address/);assert.match(html,/not a promised arrival/);assert.match(html,/full address is not disclosed/);assert.doesNotMatch(html,/value="Private"|Get address quote/);
 const schedule=renderToStaticMarkup(<CustomerPortalDeliverySchedule disabled={false} onSchedule={async()=>delivery}/>);assert.match(schedule,/explicit future dispatch date/);assert.match(schedule,/No charge occurs now/);assert.match(schedule,/disabled=""/);
});
