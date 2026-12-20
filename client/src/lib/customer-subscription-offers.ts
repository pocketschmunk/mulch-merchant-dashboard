const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export type PublishedSubscriptionOffer={offerId:string;title:string;cadence:string;grossMinor:string|null;path:string;requiresOfferCheckout?:boolean;trialDays?:number;discountPercent?:number};
export function publishedSubscriptionOffers(value:unknown,checkoutId:string,origin:string):PublishedSubscriptionOffer[]{
  if(!UUID.test(checkoutId)||!value||typeof value!=='object'||Array.isArray(value))return[];
  const input=value as Record<string,unknown>;if(input.available!==true||!Array.isArray(input.offers)||input.offers.length>100)return[];
  const seen=new Set<string>(),result:PublishedSubscriptionOffer[]=[];
  for(const entry of input.offers){
    if(!entry||typeof entry!=='object'||Array.isArray(entry))continue;const v=entry as Record<string,unknown>;
    if(typeof v.offerId!=='string'||!UUID.test(v.offerId)||seen.has(v.offerId)||typeof v.title!=='string'||!v.title.trim()||v.title.length>200||/[\p{Cc}\p{Cf}]/u.test(v.title)||!['weekly','monthly','quarterly'].includes(String(v.cadence))||typeof v.url!=='string')continue;
    if(v.requiresOfferCheckout===true?v.grossMinor!==null:typeof v.grossMinor!=='string'||!/^(0|[1-9][0-9]{0,14})$/.test(v.grossMinor))continue;
    if(v.trialDays!==undefined&&(typeof v.trialDays!=='number'||!Number.isSafeInteger(v.trialDays)||v.trialDays<0||v.trialDays>90))continue;
    if(v.discountPercent!==undefined&&(typeof v.discountPercent!=='number'||!Number.isFinite(v.discountPercent)||v.discountPercent<0||v.discountPercent>100||!/^\d+(?:\.\d{1,2})?$/.test(String(v.discountPercent))))continue;
    try{const u=new URL(v.url,origin),path=`/customer-subscriptions/checkouts/${checkoutId}/offers/${v.offerId}`;if(u.origin!==origin||u.pathname!==path||u.search||u.hash||u.username||u.password)continue;seen.add(v.offerId);result.push({offerId:v.offerId,title:v.title,cadence:String(v.cadence),grossMinor:v.grossMinor as string|null,path,...(v.requiresOfferCheckout===true?{requiresOfferCheckout:true}:{}),...(v.trialDays!==undefined?{trialDays:v.trialDays as number}:{}),...(v.discountPercent!==undefined?{discountPercent:v.discountPercent as number}:{})});}catch{continue;}
  }
  return result;
}
