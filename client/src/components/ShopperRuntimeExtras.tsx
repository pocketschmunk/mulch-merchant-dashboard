import { useEffect, useState } from 'react';
import { Notice, money } from './UI';
import { CUSTOMER_TRACKING_POLICY, customerTrackingBrowser } from '../lib/customer-tracking';
import type { ShopperStatus } from '../lib/shopper-checkout';
import { publishedSubscriptionOffers, type PublishedSubscriptionOffer } from '../lib/customer-subscription-offers';
type PublishedDesign = { heading?: string; accent?: string; background?: string; blocks?: { id:string;type:string;title:string;body:string;visible:boolean }[] };
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export function ShopperRuntimeExtras({checkoutId,token,status}:{checkoutId:string;token:string;status:ShopperStatus|null}){
  const [design,setDesign]=useState<PublishedDesign|null>(null),[storeId,setStoreId]=useState(''),[allowed,setAllowed]=useState(false),[trackingError,setTrackingError]=useState('');
  const [subscriptionOffers,setSubscriptionOffers]=useState<PublishedSubscriptionOffer[]>([]);
  useEffect(()=>{const controller=new AbortController();setSubscriptionOffers([]);if(status!=='prepared')return()=>controller.abort();
    void fetch(`/api/customer-subscriptions/checkouts/${checkoutId}/offers`,{headers:{'X-Mulch-Checkout-Token':token,Accept:'application/json'},credentials:'same-origin',cache:'no-store',redirect:'error',referrerPolicy:'no-referrer',signal:controller.signal}).then(async response=>{if(!response.ok)return;const value:unknown=await response.json();if(!controller.signal.aborted)setSubscriptionOffers(publishedSubscriptionOffers(value,checkoutId,window.location.origin));}).catch(()=>{});
    return()=>controller.abort();},[checkoutId,token,status]);
  useEffect(()=>{const controller=new AbortController();setDesign(null);setStoreId('');setAllowed(false);setTrackingError('');
    void fetch(`/api/customer-presentation/checkouts/${checkoutId}`,{headers:{'X-Mulch-Checkout-Token':token,Accept:'application/json'},credentials:'same-origin',cache:'no-store',signal:controller.signal}).then(async response=>{if(!response.ok)return;const value=await response.json() as {storeId?:unknown;presentation?:{design?:PublishedDesign}|null};if(controller.signal.aborted)return;if(typeof value.storeId==='string'&&UUID.test(value.storeId))setStoreId(value.storeId);if(value.presentation?.design)setDesign(value.presentation.design);}).catch(()=>{});
    return()=>controller.abort();},[checkoutId,token]);
  useEffect(()=>{if(!allowed||!storeId)return;let active=true;const script=document.createElement('script');script.src=`/api/tracking/stores/${storeId}/script.js`;script.async=true;script.referrerPolicy='no-referrer';
    script.onload=()=>{const client=customerTrackingBrowser();if(!active||!client)return;void client.setConsent({policyVersion:CUSTOMER_TRACKING_POLICY,analytics:true,googleAnalytics:false,metaAds:false,adUserData:false,adPersonalization:false}).then(async()=>{if(!active)return;await client.trackCart(checkoutId);await client.trackCheckout(checkoutId,token);}).catch(()=>{if(active)setTrackingError('Optional analytics are unavailable. Payment is unaffected.');});};script.onerror=()=>{if(active)setTrackingError('Optional analytics are unavailable. Payment is unaffected.');};document.head.appendChild(script);
    return()=>{active=false;script.remove();const client=customerTrackingBrowser();if(client)void client.revoke().catch(()=>{});};},[allowed,storeId,checkoutId,token]);
  useEffect(()=>{if(allowed&&['pending','unknown'].includes(status??'')){const client=customerTrackingBrowser();if(client)void client.trackPaymentAttempt(checkoutId,token).catch(()=>{});}},[allowed,status,checkoutId,token]);
  const color=(value:unknown)=>typeof value==='string'&&/^#[0-9a-f]{6}$/i.test(value)?value:undefined;
  return <>{design&&<section aria-label="Published checkout content" style={{background:color(design.background),borderColor:color(design.accent)}}>{design.heading&&<h2>{design.heading}</h2>}{design.blocks?.filter(block=>block.visible&&['text','announcement'].includes(block.type)).map(block=><div key={block.id}><strong>{block.title}</strong><p>{block.body}</p></div>)}</section>}
    {status==='prepared'&&subscriptionOffers.length>0&&<section aria-label="Optional recurring subscriptions"><h2>Subscribe instead</h2><p>Review the recurring terms and authorize saved-card use before any subscription payment.</p>{subscriptionOffers.map(offer=><a className="button" key={offer.offerId} referrerPolicy="no-referrer" href={`${offer.path}#token=${encodeURIComponent(token)}`}>{offer.title} · {offer.requiresOfferCheckout?'Review discounted total':`${money(Number(offer.grossMinor))} USD`} · {offer.cadence}</a>)}</section>}
    {storeId&&<><label className="shopper-check"><input type="checkbox" checked={allowed} onChange={event=>{setTrackingError('');setAllowed(event.target.checked);}}/> Allow anonymous checkout analytics. No advertising sharing.</label>{trackingError&&<Notice>{trackingError}</Notice>}</>}
    {status==='succeeded'&&<a className="button" href={`/customer-offers/checkouts/${checkoutId}#token=${encodeURIComponent(token)}`}>View optional post-purchase offers</a>}
  </>;
}
