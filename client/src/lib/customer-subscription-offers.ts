const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export type PublishedSubscriptionOffer={offerId:string;title:string;cadence:string;grossMinor:string;path:string};
export function publishedSubscriptionOffers(value:unknown,checkoutId:string,origin:string):PublishedSubscriptionOffer[]{
  if(!UUID.test(checkoutId)||!value||typeof value!=='object'||Array.isArray(value))return[];
  const input=value as Record<string,unknown>;if(input.available!==true||!Array.isArray(input.offers)||input.offers.length>100)return[];
  const seen=new Set<string>(),result:PublishedSubscriptionOffer[]=[];
  for(const entry of input.offers){
    if(!entry||typeof entry!=='object'||Array.isArray(entry))continue;const v=entry as Record<string,unknown>;
    if(typeof v.offerId!=='string'||!UUID.test(v.offerId)||seen.has(v.offerId)||typeof v.title!=='string'||!v.title.trim()||v.title.length>200||/[\p{Cc}\p{Cf}]/u.test(v.title)||!['weekly','monthly','quarterly'].includes(String(v.cadence))||typeof v.grossMinor!=='string'||!/^(0|[1-9][0-9]{0,14})$/.test(v.grossMinor)||typeof v.url!=='string')continue;
    try{const u=new URL(v.url,origin),path=`/customer-subscriptions/checkouts/${checkoutId}/offers/${v.offerId}`;if(u.origin!==origin||u.pathname!==path||u.search||u.hash||u.username||u.password)continue;seen.add(v.offerId);result.push({offerId:v.offerId,title:v.title,cadence:String(v.cadence),grossMinor:v.grossMinor,path});}catch{continue;}
  }
  return result;
}
