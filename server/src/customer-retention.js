import { createHash, createHmac, randomUUID } from 'node:crypto';
import { Vault } from '@mulch/merchant-fees/src/vault.js';
import { FeeEngine } from '@mulch/merchant-fees/src/engine.js';
import { WhopProvider, API_VERSION_DATE } from '@mulch/merchant-fees/src/whop.js';
import { WhopPaymentAdapter } from '@mulch/merchant-fees/src/whop-payment-adapter.js';
import { decimalMinor, major, POLICY_VERSION } from '@mulch/merchant-fees/src/policy.js';
import { object, integer, uuid, fail } from './security.js';
import { validateConfig } from './validation.js';
import { MERCHANT_WHOP_PARENT } from './merchant-whop.js';
import { discountedGoodsMinor } from './shopper-offer-pricing.js';
import { openOrderSnapshot, verifyCapturedCheckout, buildShopperOrderPayload, snapshotMac } from './shopper-order-contract.js';
import { productionPaymentApproved } from '@mulch/merchant-fees/src/payment-transport.js';
import { createCustomerPaymentReadiness } from './customer-payment-readiness.js';

// Official contracts visited 2026-12-20:
// https://docs.whop.com/api-reference/payment-quotes/create-payment-quote
// https://docs.whop.com/api-reference/payment-quotes/payment-quote
// https://shopify.dev/docs/api/admin-graphql/latest/input-objects/OrderCreateDiscountCodeInput
// Acceptance is LOCAL consent, not a native discount mutation. At renewal the
// shared checkout prices net goods, and Shopify records ONE fixed goods discount.
const CART_QUERY = `query MulchControlledRetentionCatalog($ids: [ID!]!) {
  shop { id myshopifyDomain currencyCode taxesIncluded taxShipping }
  nodes(ids: $ids) { __typename ... on ProductVariant {
    id price taxable requiresComponents availableForSale inventoryPolicy sellableOnlineQuantity
    inventoryItem { tracked requiresShipping }
    product { id title status publishedAt requiresSellingPlan sellingPlanGroups(first: 1) { nodes { id } } }
  } }
}`;
const canonical = v => Array.isArray(v) ? v.map(canonical) : v && typeof v === 'object'
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])])) : v;
const hash = v => createHash('sha256').update(JSON.stringify(canonical(v))).digest('hex');
const same = (a,b) => hash(a) === hash(b);
const iso = v => v instanceof Date ? v.toISOString() : v;
const time = v => typeof v === 'number' ? v : Date.parse(iso(v));
const permanent = ['store_id','owner_id','shop_domain','shop_id','account_id'];
const sameBinding = (a,b) => permanent.every(k => a?.[k] === b?.[k]);
const bound = context => ({store_id:context.row.id,owner_id:context.row.owner_id,shop_domain:context.binding.shopDomain,
  shop_id:context.binding.shopId,account_id:context.binding.accountId});
const changed = () => fail('customer_retention_changed', 'The accepted next-cycle goods, shipping, tax, total or ownership changed. New explicit consent is required; no charge or replacement checkout is permitted.',409);
const unavailable = () => fail('customer_retention_unavailable', 'Controlled retention requires installed immutable receipts, current Premium ownership and the configured shared checkout/native quote contract.',503);
const moneyKeys = ['originalGoodsMinor','goodsMinor','discountMinor','shippingMinor','priceMinor','taxMinor','grossMinor','taxMode'];
const validMinor = v => typeof v === 'string' && /^(0|[1-9][0-9]{0,15})$/.test(v) && BigInt(v)<=BigInt(Number.MAX_SAFE_INTEGER);

/** Supersede (never stack) the baseline goods discount for one next cycle.
 * Freeze one basis-point rate so the existing aggregate half-up engine
 * and Shopify fixed goods discount agree exactly. Original discount never falls.
 */
export function retentionBasisPoints(original, percent) {
  integer(original,'Original discount basis points',0,9999); integer(percent,'Retention percent',1,90);
  return Math.max(original, percent*100);
}
export const customerRetentionTermsHash = hash;

/** No constructor I/O or auto-start. `provider` is the actual WhopProvider transport,
 * `authority` and `review` are the shared paid-store/read-only native capabilities.
 * No injected payment engine, native membership mutation, charge or fee calculation.
 */
export function createCustomerRetention({pool,env={},models,provider,review,authority,shopperCheckout}={}) {
  const settings=Object.freeze({...env}), key=settings.PAYLOAD_ENCRYPTION_KEY;
  const paymentReadiness=createCustomerPaymentReadiness({env:settings,models});
  const configured=!!pool?.query && !!pool?.connect && /^[a-fA-F0-9]{64}$/.test(key||'') && !/^0{64}$/.test(key)
    && settings.MULCH_CUSTOMER_UPSELLS_ENABLED==='yes' && settings.MULCH_SHOPPER_CHECKOUT_ENABLED==='yes'
    && settings.MULCH_TRANSACTION_FEES_ENABLED==='yes' && settings.MULCH_SHOPIFY_PAID_ORDER_WRITES_ENABLED==='true'
    && productionPaymentApproved(settings) && paymentReadiness.configured
    && provider instanceof WhopProvider && provider.mode==='production' && settings.WHOP_ENVIRONMENT==='production'
    && settings.WHOP_PLATFORM_ACCOUNT_ID===MERCHANT_WHOP_PARENT && typeof provider.readProduct==='function'
    && typeof authority?.withStore==='function' && typeof review?.current==='function' && typeof review?.verify==='function'
    && typeof models?.storeRow==='function' && shopperCheckout?.configured===true;
  let vault;
  const first=async(sql,args=[],client=pool)=>(await client.query(sql,args)).rows[0]??null;
  const seal=(v,id)=>{vault??=new Vault(key);return vault.seal(v,`mulch-retention-quote:${id}`);};
  const open=q=>{vault??=new Vault(key);const receipt=vault.open(q.proof_ciphertext,`mulch-retention-quote:${q.id}`);
    if(hash(receipt.contract)!==q.terms_hash || receipt.contract.publicationId!==q.publication_id
      || receipt.contract.offerId!==q.offer_id || receipt.contract.offerVersion!==q.offer_version
      || receipt.contract.subscriptionId!==q.subscription_id || receipt.contract.cycleNumber!==q.cycle_number
      || receipt.contract.subscriptionTermsHash!==q.subscription_terms_hash || receipt.contract.basisPoints!==q.basis_points
      || !sameBinding(receipt.contract.binding,q)) changed();return receipt;};
  async function ready(){
    if(!configured || !(await paymentReadiness.ready()))return false;
    try {pin();const r=await first(`SELECT to_regclass('mulch_customer_retention_quotes') AS quotes,
      to_regclass('mulch_customer_retention_agreements') AS agreements,to_regclass('mulch_customer_retention_consumptions') AS consumptions,
      EXISTS(SELECT 1 FROM mulch_schema_migrations WHERE version=26) AS installed`);
      return !!r?.quotes && !!r?.agreements && !!r?.consumptions && r.installed===true;}catch{return false;}
  }
  async function requireReady(){if(!(await ready()))unavailable();}
  function pin(){
    if(!configured || provider.mode!=='production' || provider.env.WHOP_API_KEY!==settings.WHOP_API_KEY
      || provider.env.WHOP_PLATFORM_ACCOUNT_ID!==MERCHANT_WHOP_PARENT
      || settings.WHOP_API_KEY===settings.MULCH_MERCHANT_WHOP_API_KEY || settings.WHOP_API_KEY===settings.MULCH_BILLING_API_KEY)unavailable();
    provider.guard();
  }
  function assertSubscription(row,proof){
    if(!row || row.provider!=='whop' || row.environment!=='production' || row.api_date!==API_VERSION_DATE
      || row.parent_account_id!==MERCHANT_WHOP_PARENT || row.account_id===MERCHANT_WHOP_PARENT
      || row.state!=='active' || row.canceled_at || row.issue || hash(row.terms)!==row.terms_hash
      || row.terms.collectionMode!=='mulch-controlled-saved-method' || row.terms.totalChangeRequiresConsent!==true
      || row.terms.noCatchupCharges!==true || row.terms.failedPaymentRetries!==false
      || row.terms.cancelFutureRenewals!==true || !Number.isSafeInteger(row.current_cycle) || row.current_cycle>=120
      || !validMinor(row.terms.catalogUnitMinor) || !validMinor(row.terms.goodsMinor)
      || row.id!==proof.subscriptionId || row.store_id!==proof.storeId || row.owner_id!==proof.ownerId
      || row.shop_id!==proof.shopId || row.shop_domain!==proof.shopDomain || row.account_id!==proof.accountId
      || row.customer_subject!==proof.customerId || row.terms_hash!==proof.termsHash
      || row.current_cycle+1!==proof.cycleNumber || iso(row.next_renewal_at)!==proof.nextRenewalAt)changed();
  }
  async function publication(context,selector,client=pool){
    const q=await first(`SELECT * FROM mulch_customer_upsell_publications WHERE id=$1 AND store_id=$2 AND enabled=true AND kind='retention'`,[selector.publicationId,context.row.id],client);
    const r=await first(`SELECT * FROM mulch_app_resources WHERE id=$1 AND store_id=$2 AND kind='cancel-flow'`,[selector.offerId,context.row.id],client);
    if(!q || !r || context.row.plan!=='premium' || !sameBinding(q,bound(context)) || q.offer_id!==selector.offerId
      || q.offer_version!==selector.offerVersion || r.version!==selector.offerVersion || hash(r.config)!==q.config_hash
      || r.config.retentionDiscountPercent!==selector.discountPercent || q.terms.discountPercent!==selector.discountPercent)changed();
    return {q,r};
  }
  function validateSelection(s){object(s,['offerId','offerVersion','publicationId','discountPercent'],['offerId','offerVersion','publicationId','discountPercent']);
    uuid(s.offerId);uuid(s.publicationId);integer(s.offerVersion,'Offer version',1,2147483647);integer(s.discountPercent,'Retention discount',1,90);}
  async function assertNoDeliveryConflict(subscriptionId,cycleNumber,client=pool){
    const tables=await first("SELECT to_regclass('mulch_customer_delivery_acceptances') AS acceptances,to_regclass('mulch_customer_delivery_consumptions') AS consumptions",[],client);
    if(tables?.acceptances && await first(`SELECT a.action_id FROM mulch_customer_delivery_acceptances a JOIN mulch_customer_delivery_seeds d ON d.delivery_id=a.delivery_id
      WHERE a.subscription_id=$1 AND d.cycle_number=$2 LIMIT 1`,[subscriptionId,cycleNumber],client))changed();
    if(tables?.consumptions && await first('SELECT id FROM mulch_customer_delivery_consumptions WHERE subscription_id=$1 AND cycle_number=$2',[subscriptionId,cycleNumber],client))changed();
  }
  async function fresh(proof,selection){
    validateSelection(selection);await requireReady();pin();
    const row=await first('SELECT * FROM mulch_customer_subscriptions WHERE id=$1',[proof.subscriptionId]);assertSubscription(row,proof);
    await assertNoDeliveryConflict(row.id,proof.cycleNumber);
    if(time(row.next_renewal_at)<=Date.now() || time(proof.expiresAt)<=Date.now())changed();
    if(await first('SELECT id FROM mulch_customer_subscription_cycles WHERE subscription_id=$1 AND cycle_number=$2',[row.id,proof.cycleNumber]))changed();
    return authority.withStore(row.store_id,async context=>{
      if(!sameBinding(row,bound(context)) || context.row.plan!=='premium' || context.row.consent!==true
        || context.binding.parentAccountId!==MERCHANT_WHOP_PARENT || context.native?.shop!==row.shop_domain
        || context.native?.shopId!==row.shop_id || typeof context.native?.read!=='function')changed();
      const {q,r}=await publication(context,selection);
      const approved=await review.current(context.row);
      if(!approved || approved.enabled!==true || !sameBinding(approved,row) || approved.product_id!==row.product_id
        || approved.tax_mode!==row.terms.taxMode || time(approved.expires_at)<=Date.now()
        || !approved.allowed_variants?.includes(row.terms.variantId))changed();
      vault??=new Vault(key);const saved=vault.open(row.snapshot_ciphertext,`mulch-customer-subscription:${row.id}`);
      const input=saved.input,item=input?.items?.[0];
      if(input?.items?.length!==1 || item.variantId!==row.terms.variantId || item.quantity!==row.terms.quantity
        || !input.shippingAddress || !input.billing?.address || !sameBinding(row,{store_id:saved.binding?.storeId,
          owner_id:saved.binding?.ownerId,shop_domain:saved.binding?.shopDomain,shop_id:saved.binding?.shopId,account_id:saved.binding?.accountId}))changed();
      const data=await context.native.read(CART_QUERY,{ids:[item.variantId]}),shop=data?.shop,node=data?.nodes?.[0];
      if(data?.errors || shop?.id!==row.shop_id || shop.myshopifyDomain!==row.shop_domain || shop.currencyCode!=='USD'
        || shop.taxesIncluded!==(row.terms.taxMode==='inclusive') || typeof shop.taxShipping!=='boolean'
        || data.nodes?.length!==1 || node?.id!==item.variantId || node.__typename!=='ProductVariant'
        || node.product?.id!==row.terms.shopifyProductId || node.product.status!=='ACTIVE'
        || !Number.isFinite(time(node.product.publishedAt)) || time(node.product.publishedAt)>Date.now()
        || node.product.requiresSellingPlan!==false || node.product.sellingPlanGroups?.nodes?.length!==0
        || node.taxable!==true || node.requiresComponents!==false || node.inventoryItem?.requiresShipping!==true
        || node.inventoryItem.tracked!==true || node.availableForSale!==true || node.inventoryPolicy!=='DENY'
        || !Number.isSafeInteger(node.sellableOnlineQuantity) || node.sellableOnlineQuantity<item.quantity
        || decimalMinor(node.price).toString()!==row.terms.catalogUnitMinor)changed();
      const shipping=await first(`SELECT * FROM mulch_app_resources WHERE id=$1 AND store_id=$2 AND kind='shipping'`,[approved.shipping_resource_id,row.store_id]);
      if(!shipping || shipping.version!==approved.shipping_version || !['draft','configured','active'].includes(shipping.status))changed();
      const shippingConfig=validateConfig('shipping',shipping.config,'premium');
      const zones=shippingConfig.zones.filter(z=>z.country===input.shippingAddress.country);if(zones.length!==1)changed();
      const basisPoints=retentionBasisPoints(row.terms.discountBasisPoints??0,selection.discountPercent);
      const pricing=discountedGoodsMinor((BigInt(row.terms.catalogUnitMinor)*BigInt(item.quantity)).toString(),basisPoints);
      if(BigInt(pricing.goodsMinor)<=0n || BigInt(pricing.goodsMinor)>=BigInt(row.terms.goodsMinor))changed();
      const zone=zones[0],shippingMinor=zone.freeOverMinor!=='0' && BigInt(pricing.goodsMinor)>=BigInt(zone.freeOverMinor)?'0':zone.rateMinor;
      if(shippingMinor!=='0' && shop.taxShipping!==true)changed();
      const priceMinor=(BigInt(pricing.goodsMinor)+BigInt(shippingMinor)).toString();
      const product=await provider.readProduct(row.product_id,row.account_id,context.native.deadline);
      if(product?.id!==row.product_id || product.accountId!==row.account_id || product.taxCodeId!==approved.tax_code_id || product.collectShippingAddress!==true)changed();
      const consent=await first('SELECT id FROM mulch_app_consents WHERE store_id=$1 AND user_id=$2 AND policy_version=$3',[row.store_id,row.owner_id,POLICY_VERSION]);if(!consent)changed();
      await context.assertCurrent();pin();
      const native=await provider.quote({account_id:row.account_id,variant:{product_id:row.product_id,currency:'usd',billing_type:'one_time',
        initial_price:major(priceMinor),override_tax_type:row.terms.taxMode,title:'Mulch shopper order'},address:input.billing.address,
        shipping_address:input.shippingAddress,presentment_currency:'usd'},`mulch-retention-quote-${randomUUID()}`);
      const normalized=new WhopPaymentAdapter({provider}).normalizeQuote(native);
      new FeeEngine({repository:null,adapter:null,vault:null}).validateQuote(normalized,row.account_id);
      if(!['address','shipping_address'].includes(native.located_by) || native.payment_id!=null || native.promo_code_id!=null
        || native.tax_behavior!=null && native.tax_behavior!==row.terms.taxMode
        || BigInt(normalized.grossMinor)!==BigInt(priceMinor)+(row.terms.taxMode==='exclusive'?BigInt(normalized.taxMinor):0n))changed();
      const nativeAddress=native.located_by==='shipping_address'?native.shipping_address:native.address;
      const actualAddress=native.located_by==='shipping_address'?input.shippingAddress:input.billing.address;
      if(!nativeAddress || ['country','state','postal_code'].some(k=>(nativeAddress[k]??'')!==(actualAddress[k]??'')))changed();
      const reviewProof=await review.verify(context.row,{storeId:row.store_id,ownerId:row.owner_id,shopId:row.shop_id,
        accountId:row.account_id,productId:row.product_id,overrideTaxType:row.terms.taxMode,reviewId:approved.id},context.binding);
      if(reviewProof?.approved!==true || reviewProof.storeId!==row.store_id || reviewProof.ownerId!==row.owner_id
        || reviewProof.shopId!==row.shop_id || reviewProof.accountId!==row.account_id || reviewProof.productId!==row.product_id
        || reviewProof.reference!==`shopper-review:${approved.id}` || time(reviewProof.expiresAt)<=Date.now())changed();
      const latest=await context.assertCurrent();if(latest?.binding && !sameBinding(row,bound({...context,...latest})))changed();
      await publication(context,selection);const latestRow=await first('SELECT * FROM mulch_customer_subscriptions WHERE id=$1',[row.id]);assertSubscription(latestRow,proof);
      if(await first('SELECT id FROM mulch_customer_subscription_cycles WHERE subscription_id=$1 AND cycle_number=$2',[row.id,proof.cycleNumber]))changed();
      if(context.native.deadline<=Date.now())changed();
      const expiresAt=new Date(Math.min(Date.now()+15*60000,time(proof.expiresAt),time(row.next_renewal_at),time(normalized.expiresAt),
        time(approved.expires_at),time(reviewProof.expiresAt),time(context.binding.expiresAt))).toISOString();if(time(expiresAt)<=Date.now())changed();
      const totals={...pricing,shippingMinor,priceMinor,taxMinor:normalized.taxMinor,grossMinor:normalized.grossMinor,taxMode:row.terms.taxMode};
      const contract={version:1,intentId:proof.id,subscriptionId:row.id,cycleNumber:proof.cycleNumber,subscriptionTermsHash:row.terms_hash,
        dueAt:iso(row.next_renewal_at),binding:bound(context),...selection,basisPoints,baselineBasisPoints:row.terms.discountBasisPoints??0,
        resourceConfig:r.config,configHash:q.config_hash,productId:row.terms.shopifyProductId,variantId:item.variantId,quantity:item.quantity,
        inputHash:hash({...input,requestId:null}),shipping:{id:shipping.id,version:shipping.version,status:shipping.status,config:shippingConfig},totals};
      return {contract,expiresAt,native};
    });
  }
  const termsFor=c=>`${c.discountPercent}% goods retention discount (replaces, does not stack with, the original goods discount) on cycle ${c.cycleNumber} only. Goods ${c.totals.goodsMinor}, shipping ${c.totals.shippingMinor}, tax ${c.totals.taxMinor}; total ${c.totals.grossMinor} USD cents. Shipping is not discounted. Existing recurring authorization and subsequent-cycle original rate remain unchanged. Acceptance performs no charge or plan change; any changed total requires new explicit consent.`;
  function present(q){const {contract}=open(q);return {id:q.id,termsHash:q.terms_hash,terms:termsFor(contract),expiresAt:iso(q.expires_at),
    pricing:{...contract.totals,subscriptionId:contract.subscriptionId,cycleNumber:contract.cycleNumber,termsHash:contract.subscriptionTermsHash,
      discountPercent:contract.discountPercent,basisPoints:contract.basisPoints},localControlled:true};}
  async function quoteControlledRetention(proof,selection){
    const receipt=await fresh(proof,selection),c=receipt.contract,id=randomUUID();
    const row={id,intent_id:proof.id,publication_id:c.publicationId,offer_id:c.offerId,offer_version:c.offerVersion,...c.binding,
      subscription_id:c.subscriptionId,cycle_number:c.cycleNumber,subscription_terms_hash:c.subscriptionTermsHash,terms_hash:hash(c),
      discount_percent:c.discountPercent,basis_points:c.basisPoints,proof_ciphertext:seal(receipt,id),due_at:c.dueAt,expires_at:receipt.expiresAt};
    const keys=Object.keys(row);await pool.query(`INSERT INTO mulch_customer_retention_quotes(${keys.join(',')}) VALUES(${keys.map((_,i)=>`$${i+1}`).join(',')})`,keys.map(k=>row[k]));
    return present(row);
  }
  async function validateAcceptance(proof,quote){
    await requireReady();uuid(quote?.id);const q=await first('SELECT * FROM mulch_customer_retention_quotes WHERE id=$1',[quote.id]);
    if(!q || time(q.expires_at)<=Date.now() || q.intent_id!==proof.id || q.terms_hash!==quote.termsHash || !same(present(q),quote))changed();
    const receipt=open(q),c=receipt.contract;
    const selection={offerId:c.offerId,offerVersion:c.offerVersion,publicationId:c.publicationId,discountPercent:c.discountPercent};
    const latest=await fresh(proof,selection);if(hash(latest.contract)!==q.terms_hash)changed();return q;
  }
  async function transaction(work){const client=await pool.connect();try{await client.query('BEGIN');await client.query("SET LOCAL lock_timeout='5s'");
    const result=await work(client);await client.query('COMMIT');return result;}catch(e){try{await client.query('ROLLBACK');}catch{}throw e;}finally{client.release();}}
  async function acceptAgreement(proof,input){
    await requireReady();uuid(input.acceptanceId);uuid(input.quote?.id);
    if(input.accepted!==true || input.expectedGrossMinor!==input.quote.pricing?.grossMinor || input.termsHash!==input.quote.termsHash)changed();
    return transaction(async client=>{
      const locked=await first('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS locked',[`mulch-customer-subscription:${proof.subscriptionId}`],client);
      if(locked?.locked!==true)fail('customer_retention_busy','This subscription is processing; do not create another retention agreement.',409);
      const old=await first('SELECT * FROM mulch_customer_retention_agreements WHERE id=$1',[input.acceptanceId],client);
      if(old){const oldQuote=await first('SELECT * FROM mulch_customer_retention_quotes WHERE id=$1',[old.quote_id],client);
        if(old.quote_id!==input.quote.id || old.terms_hash!==input.termsHash || old.subscription_id!==proof.subscriptionId
          || old.intent_id!==proof.id || old.store_id!==proof.storeId || old.owner_id!==proof.ownerId || !oldQuote
          || oldQuote.account_id!==proof.accountId || !same(present(oldQuote),input.quote))changed();return {status:'pending',agreementId:old.id};}
      const q=await first('SELECT * FROM mulch_customer_retention_quotes WHERE id=$1',[input.quote.id],client);
      if(!q || q.terms_hash!==input.termsHash || time(q.expires_at)<=Date.now() || !same(present(q),input.quote))changed();
      const row=await first('SELECT * FROM mulch_customer_subscriptions WHERE id=$1 FOR UPDATE',[proof.subscriptionId],client);assertSubscription(row,proof);
      await assertNoDeliveryConflict(row.id,proof.cycleNumber,client);
      const a=await first('SELECT * FROM mulch_customer_upsell_acceptances WHERE id=$1',[input.acceptanceId],client);
      if(!a || a.source_id!==proof.id || !a.submission_started_at || !a.consent_hash || a.publication_id!==q.publication_id || !sameBinding(a,q))changed();
      if(await first('SELECT id FROM mulch_customer_subscription_cycles WHERE subscription_id=$1 AND cycle_number=$2',[row.id,proof.cycleNumber],client))changed();
      const agreement=await first(`INSERT INTO mulch_customer_retention_agreements(id,quote_id,intent_id,store_id,owner_id,subscription_id,cycle_number,terms_hash,consent_hash)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,[a.id,q.id,proof.id,row.store_id,row.owner_id,row.id,proof.cycleNumber,q.terms_hash,a.consent_hash],client);
      return {status:'pending',agreementId:agreement.id};
    });
  }
  async function forCycle(subscriptionId,cycleNumber,client=pool){
    uuid(subscriptionId);integer(cycleNumber,'Cycle number',1,120);await requireReady();
    const a=await first('SELECT * FROM mulch_customer_retention_agreements WHERE subscription_id=$1 AND cycle_number=$2',[subscriptionId,cycleNumber],client);
    if(!a)return null;const q=await first('SELECT * FROM mulch_customer_retention_quotes WHERE id=$1',[a.quote_id],client),{contract:c}=open(q);
    if(a.terms_hash!==q.terms_hash || !sameBinding(q,{...q,store_id:a.store_id,owner_id:a.owner_id}) || q.subscription_id!==a.subscription_id || q.cycle_number!==a.cycle_number)changed();
    return {acceptanceId:a.id,intentId:a.intent_id,quoteId:q.id,cycleNumber,discountPercent:q.discount_percent,basisPoints:q.basis_points,
      termsHash:q.subscription_terms_hash,agreementTermsHash:q.terms_hash,offerId:q.offer_id,offerVersion:q.offer_version,publicationId:q.publication_id,
      pricing:c.totals,contract:c,noRetry:true,noCatchup:true};
  }
  async function resolvePricing({context,input,catalog,identity}){
    object(identity,['offerId','offerVersion','retentionAgreementId'],['offerId','offerVersion','retentionAgreementId']);uuid(identity.retentionAgreementId);
    const a=await first('SELECT * FROM mulch_customer_retention_agreements WHERE id=$1',[identity.retentionAgreementId]);if(!a)changed();
    const adjustment=await forCycle(a.subscription_id,a.cycle_number),c=adjustment.contract;
    if(identity.offerId!==c.offerId || identity.offerVersion!==c.offerVersion || !sameBinding(c.binding,bound(context)) || context.row.plan!=='premium'
      || time(c.dueAt)+86400000<Date.now() || hash({...input,requestId:null})!==c.inputHash || input.items.length!==1)changed();
    await publication(context,c);
    const row=await first('SELECT * FROM mulch_customer_subscriptions WHERE id=$1',[a.subscription_id]);
    if(!row || !sameBinding(row,c.binding) || row.terms_hash!==c.subscriptionTermsHash || row.state!=='active' || row.canceled_at || row.issue
      || row.current_cycle+1!==c.cycleNumber || iso(row.next_renewal_at)!==c.dueAt)changed();
    const cycle=await first('SELECT * FROM mulch_customer_subscription_cycles WHERE subscription_id=$1 AND cycle_number=$2',[row.id,c.cycleNumber]);
    if(!cycle || cycle.id!==input.requestId || cycle.submission_started_at || cycle.attempt_id || cycle.payment_id)changed();
    const variant=catalog.variants.find(v=>v.id===c.variantId),item=input.items[0];
    if(item.variantId!==c.variantId || item.quantity!==c.quantity || variant?.productId!==c.productId || variant.priceMinor!==row.terms.catalogUnitMinor)changed();
    return {offerId:c.offerId,offerVersion:c.offerVersion,kind:'cancel-flow',publicationId:c.publicationId,productId:c.productId,
      basisPoints:c.basisPoints,resourceConfig:c.resourceConfig,retentionAgreementId:a.id,retentionQuoteId:adjustment.quoteId,retentionTermsHash:a.terms_hash,
      subscriptionId:a.subscription_id,cycleNumber:a.cycle_number};
  }
  function assertCheckout(row,cycle,checkout,snapshot,adjustment,{allowExpired=false}={}){
    const c=adjustment.contract,p=snapshot.config?.offerPricing;
    if(!sameBinding(row,c.binding) || row.terms_hash!==c.subscriptionTermsHash || checkout.request_id!==cycle.id
      || checkout.id===row.initial_checkout_id || checkout.store_id!==row.store_id || checkout.owner_id!==row.owner_id
      || checkout.account_id!==row.account_id || checkout.shop_id!==row.shop_id || checkout.product_id!==row.product_id
      || !p || p.kind!=='cancel-flow' || p.offerId!==c.offerId || p.offerVersion!==c.offerVersion || p.publicationId!==c.publicationId
      || p.retentionAgreementId!==adjustment.acceptanceId || p.retentionQuoteId!==adjustment.quoteId || p.retentionTermsHash!==adjustment.agreementTermsHash
      || p.subscriptionId!==row.id || p.cycleNumber!==cycle.cycle_number || p.basisPoints!==c.basisPoints
      || !same(p.resourceConfig,c.resourceConfig) || !same(snapshot.config.shipping,c.shipping)
      || hash({...snapshot.input,requestId:null})!==c.inputHash || !allowExpired && time(c.dueAt)+86400000<Date.now()
      || ['originalGoodsMinor','goodsMinor','discountMinor'].some(k=>p[k]!==c.totals[k])
      || ['priceMinor','grossMinor','taxMinor'].some(k=>snapshot.cart[k]!==c.totals[k])
      || snapshot.shippingMinor!==c.totals.shippingMinor || snapshot.goodsMinor!==c.totals.goodsMinor
      || snapshot.discountMinor!==c.totals.discountMinor || snapshot.cart.overrideTaxType!==c.totals.taxMode)changed();
    return adjustment.pricing;
  }
  async function createCycleCheckout(row,cycle,input){
    const adjustment=await forCycle(row.id,cycle.cycle_number);if(!adjustment)return null;
    await assertNoDeliveryConflict(row.id,cycle.cycle_number);
    if(typeof shopperCheckout.createWithOffer!=='function')unavailable();
    const consumed=await first('SELECT * FROM mulch_customer_retention_consumptions WHERE agreement_id=$1',[adjustment.acceptanceId]);
    if(consumed){
      if(consumed.cycle_id!==cycle.id || consumed.subscription_id!==row.id || consumed.cycle_number!==cycle.cycle_number)changed();
      const checkout=await first('SELECT * FROM mulch_shopper_checkouts WHERE id=$1',[consumed.checkout_id]);
      assertCheckout(row,cycle,checkout,openOrderSnapshot(checkout,key),adjustment);
      if(cycle.submission_started_at)return {created:{id:checkout.id,summary:checkout.summary,expiresAt:iso(checkout.expires_at)},adjustment,consumed:true};
    }
    if(cycle.submission_started_at || cycle.attempt_id || cycle.payment_id || input.requestId!==cycle.id)changed();
    const created=await shopperCheckout.createWithOffer(row.store_id,input,{offerId:adjustment.offerId,offerVersion:adjustment.offerVersion,
      retentionAgreementId:adjustment.acceptanceId});
    const checkout=await shopperCheckout.authorize(created.id,created.token),snapshot=openOrderSnapshot(checkout,key);
    assertCheckout(row,cycle,checkout,snapshot,adjustment);
    if(moneyKeys.some(k=>created.summary[k]!==adjustment.pricing[k]))changed();
    await transaction(async client=>{
      const current=await first('SELECT * FROM mulch_customer_subscriptions WHERE id=$1 FOR UPDATE',[row.id],client);
      if(!current || current.state!=='active' || current.canceled_at || current.issue || !sameBinding(current,row)
        || current.terms_hash!==row.terms_hash || current.current_cycle+1!==cycle.cycle_number || iso(current.next_renewal_at)!==adjustment.contract.dueAt)changed();
      const live=await first('SELECT * FROM mulch_customer_subscription_cycles WHERE id=$1 FOR UPDATE',[cycle.id],client);
      if(!live || live.subscription_id!==row.id || live.cycle_number!==cycle.cycle_number || live.submission_started_at
        || live.checkout_id && live.checkout_id!==created.id)changed();
      await client.query('UPDATE mulch_customer_subscription_cycles SET checkout_id=$2,updated_at=clock_timestamp() WHERE id=$1 AND checkout_id IS NULL',[cycle.id,created.id]);
      const old=await first('SELECT * FROM mulch_customer_retention_consumptions WHERE agreement_id=$1',[adjustment.acceptanceId],client);
      if(old){if(old.checkout_id!==created.id || old.cycle_id!==cycle.id || old.snapshot_config_hash!==checkout.config_hash)changed();return;}
      await client.query(`INSERT INTO mulch_customer_retention_consumptions(agreement_id,store_id,owner_id,subscription_id,cycle_number,cycle_id,checkout_id,snapshot_config_hash)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[adjustment.acceptanceId,row.store_id,row.owner_id,row.id,cycle.cycle_number,cycle.id,created.id,checkout.config_hash]);
    });
    return {created,adjustment,consumed:true};
  }
  /** Called before the shared engine quote/POST, using the SAME existing ownership
   * context when already inside its lock. A marker permits only this sealed cycle,
   * not creation, alternate entrypoint takeover or a retry after an unknown result.
   */
  async function guardAcceptedCycle(row,cycle,checkout,snapshot,adjustment,{context,readCatalog=true}={}){
    await requireReady();
    const work=async currentContext=>{
      // With an existing context, parent currentRenewal brackets this hook with
      // native ownership assertions; do not consume its read budget twice.
      const latest=context?{row:await models.storeRow(row.owner_id,row.store_id)}:await currentContext.assertCurrent(),active={...currentContext,...latest};
      if(!sameBinding(row,bound(active)) || active.row.plan!=='premium' || active.row.consent!==true)changed();
      const a=await forCycle(row.id,cycle.cycle_number);
      if(!a || a.acceptanceId!==adjustment.acceptanceId || !same(a,adjustment))changed();
      const c=a.contract;if(time(c.dueAt)>Date.now() || Date.now()-time(c.dueAt)>86400000)changed();
      await publication(active,c);await assertNoDeliveryConflict(row.id,cycle.cycle_number);
      if(readCatalog){
        const data=await active.native.read(CART_QUERY,{ids:[c.variantId]}),node=data?.nodes?.[0];
        if(data?.errors || data?.shop?.id!==row.shop_id || data.shop.myshopifyDomain!==row.shop_domain || data.shop.currencyCode!=='USD'
          || data.shop.taxesIncluded!==(c.totals.taxMode==='inclusive') || data.shop.taxShipping!==snapshot.catalog.shop.taxShipping
          || data.nodes?.length!==1 || node?.id!==c.variantId || node.__typename!=='ProductVariant' || node.product?.id!==c.productId
          || node.product.status!=='ACTIVE' || node.product.requiresSellingPlan!==false || node.product.sellingPlanGroups?.nodes?.length!==0
          || node.taxable!==true || node.requiresComponents!==false || node.inventoryItem?.requiresShipping!==true || node.inventoryItem.tracked!==true
          || node.availableForSale!==true || node.inventoryPolicy!=='DENY' || !Number.isSafeInteger(node.sellableOnlineQuantity)
          || node.sellableOnlineQuantity<c.quantity || decimalMinor(node.price).toString()!==row.terms.catalogUnitMinor)changed();
      }

      const current=await first('SELECT * FROM mulch_customer_subscriptions WHERE id=$1',[row.id]);
      const live=await first('SELECT * FROM mulch_customer_subscription_cycles WHERE id=$1',[cycle.id]);
      const consumed=await first('SELECT * FROM mulch_customer_retention_consumptions WHERE agreement_id=$1',[a.acceptanceId]);
      const original=await first('SELECT * FROM mulch_shopper_checkouts WHERE id=$1',[checkout.id]);
      if(!current || !live || !original || !consumed || !sameBinding(current,row) || current.customer_subject!==row.customer_subject
        || current.terms_hash!==c.subscriptionTermsHash || current.state!=='active' || current.canceled_at || current.issue
        || live.subscription_id!==row.id || live.cycle_number!==cycle.cycle_number || live.checkout_id!==checkout.id
        || consumed.cycle_id!==cycle.id || consumed.checkout_id!==checkout.id || consumed.snapshot_config_hash!==checkout.config_hash
        || original.config_hash!==checkout.config_hash || checkout.command_hash && original.command_hash!==checkout.command_hash
        || time(original.expires_at)<=Date.now() || live.payment_id || live.attempt_id)changed();
      if(live.submission_started_at){
        if(live.state!=='submitting' || current.current_cycle!==live.cycle_number || !original.command_hash || !original.engine_input_ciphertext)changed();
        vault??=new Vault(key);const command=vault.open(original.engine_input_ciphertext,`mulch-shopper-command:${original.id}`);
        if(snapshotMac(key,'engine-command',command)!==original.command_hash || command.credential?.offSession!==true
          || command.orderReference!==`mulch-checkout:${original.id}` || command.priceMinor!==c.totals.priceMinor
          || command.expectedGrossMinor!==c.totals.grossMinor || command.expectedTaxMinor!==c.totals.taxMinor
          || command.taxTreatment!==c.totals.taxMode || !same(command.shippingAddress,snapshot.input.shippingAddress))changed();
      }else if(live.state!=='planned' || current.current_cycle+1!==live.cycle_number || original.command_hash || original.engine_input_ciphertext)changed();
      assertCheckout(current,live,original,openOrderSnapshot(original,key),a);
      if(snapshot.config?.offerPricing?.retentionAgreementId!==a.acceptanceId)changed();
      const final=context?null:await currentContext.assertCurrent();if(final?.binding && !sameBinding(row,bound({...currentContext,...final})))changed();
      return a.pricing;
    };
    return context?work(context):authority.withStore(row.store_id,work);
  }
  async function readAgreement(proof,acceptanceId){
    await requireReady();uuid(acceptanceId);
    const a=await first('SELECT * FROM mulch_customer_retention_agreements WHERE id=$1',[acceptanceId]);
    const base={intentId:proof.id,subscriptionId:proof.subscriptionId,storeId:proof.storeId,accountId:proof.accountId};
    if(!a)return {...base,status:'unknown'};
    const adjustment=await forCycle(a.subscription_id,a.cycle_number),c=adjustment.contract,discountPercent=adjustment.discountPercent;
    if(a.subscription_id!==proof.subscriptionId || a.intent_id!==proof.id || a.store_id!==proof.storeId || a.owner_id!==proof.ownerId
      || c.subscriptionTermsHash!==proof.termsHash || c.binding.account_id!==proof.accountId || c.binding.shop_id!==proof.shopId
      || c.binding.shop_domain!==proof.shopDomain)return {...base,discountPercent,status:'review'};
    const consumed=await first('SELECT * FROM mulch_customer_retention_consumptions WHERE agreement_id=$1',[a.id]);
    if(!consumed)return {...base,discountPercent,status:'pending',agreementAccepted:true,consumed:false};
    const cycle=await first('SELECT * FROM mulch_customer_subscription_cycles WHERE id=$1',[consumed.cycle_id]);
    const order=await first('SELECT * FROM mulch_shopper_orders WHERE checkout_id=$1',[consumed.checkout_id]);
    if(!cycle || cycle.state!=='paid' || !order || order.state!=='recorded' || !order.recorded_at)return {...base,discountPercent,status:'pending',agreementAccepted:true,consumed:true};
    try{
      const checkout=await first('SELECT * FROM mulch_shopper_checkouts WHERE id=$1',[consumed.checkout_id]);
      const attempt=await first('SELECT * FROM mulch_fee_attempts WHERE id=$1',[cycle.attempt_id]);
      const feeStore=await first('SELECT * FROM mulch_fee_stores WHERE id=$1',[a.store_id]);
      const capture=verifyCapturedCheckout(checkout,attempt,feeStore),snapshot=openOrderSnapshot(checkout,key);
      const row=await first('SELECT * FROM mulch_customer_subscriptions WHERE id=$1',[a.subscription_id]);
      await paymentReadiness.assertReserved(checkout,attempt,snapshot,'retention');
      // Receipt verification never depends on current native grant/catalog or expiry.
      assertCheckout(row,cycle,checkout,snapshot,adjustment,{allowExpired:true});
      const payload=buildShopperOrderPayload(checkout,attempt,snapshot);
      const payloadHash=createHmac('sha256',Buffer.from(key,'hex')).update('mulch-shopper-order-v1\0').update(JSON.stringify(payload)).digest('hex');
      if(row.customer_subject!==proof.customerId || capture.accountId!==proof.accountId || attempt.status!=='succeeded' || String(attempt.actual_fee_minor)!==String(attempt.fee_minor)
        || cycle.payment_id!==capture.paymentId || cycle.checkout_id!==checkout.id || order.attempt_id!==attempt.id || order.payment_id!==attempt.payment_id
        || !sameBinding(order,c.binding) || order.payload_hash!==payloadHash || consumed.snapshot_config_hash!==checkout.config_hash
        || !/^gid:\/\/shopify\/Order\/[1-9][0-9]*$/.test(order.shopify_order_id||''))changed();
    }catch{return {...base,discountPercent,status:'review'};}
    return {...base,discountPercent,status:'succeeded',operationId:a.id,agreementAccepted:true,consumed:true};
  }
  return Object.freeze({configured,ready,quoteControlledRetention,validateAcceptance,acceptAgreement,forCycle,resolvePricing,assertCheckout,
    createCycleCheckout,guardAcceptedCycle,readAgreement,externallyVerified:false});
}
