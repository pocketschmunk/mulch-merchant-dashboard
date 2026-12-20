import { createHash, createHmac, randomUUID } from 'node:crypto';
import { API_VERSION_DATE } from '@mulch/merchant-fees/src/whop.js';
import { fail, object, text, uuid } from './security.js';
import { premium } from './validation.js';
import { MERCHANT_WHOP_PARENT } from './merchant-whop.js';
import { openOrderSnapshot, snapshotMac, verifyCapturedCheckout, buildShopperOrderPayload } from './shopper-order-contract.js';

const canonical = v => Array.isArray(v) ? v.map(canonical) : v && typeof v === 'object'
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])])) : v;
const hash = v => createHash('sha256').update(JSON.stringify(canonical(v))).digest('hex');
const equal = (a, b) => hash(a) === hash(b);
const iso = v => v instanceof Date ? v.toISOString() : v;
const frozen = value => { if (value && typeof value === 'object') { Object.values(value).forEach(frozen); Object.freeze(value); } return value; };
const unavailable = () => fail('customer_delivery_unavailable', 'Verified delivery execution is unavailable.', 503);
const conflict = () => fail('portal_idempotency_conflict', 'This identity is bound to a different delivery command.', 409);
const immutable = () => fail('portal_delivery_immutable', 'Only the exact future, active, unsubmitted and unconsumed delivery can change.', 409);
const notFound = () => fail('not_found', 'Delivery or bound customer not found.', 404);
const money = v => typeof v === 'string' && /^(0|[1-9][0-9]{0,15})$/.test(v);
const permanent = b => Object.fromEntries(['storeId','ownerId','shopDomain','shopId','parentAccountId','accountId','email','registeredCountry'].map(k => [k,b?.[k]]));
const scopeKeys = ['row','storeId','accountId','customerId','subscriptionId'];
const deliveryAAD = id => `mulch-customer-portal-delivery:${id}`;
const binding = input => ({ verified: true, storeId: input.storeId, customerId: input.customerId, accountId: input.accountId });

export function customerDeliveryAddress(input) {
  object(input, ['country','state','postal_code','city','line1','line2'], ['country','state','postal_code','city','line1']);
  if (Object.values(input).some(v => typeof v !== 'string' || /[\p{Cc}\p{Cf}]/u.test(v))) fail('invalid_input', 'A valid shipping address without control characters is required.');
  const value = Object.fromEntries(Object.keys(input).sort().map(k => [k,text(input[k],k,k === 'country' ? 2 : 250,k === 'state' || k === 'line2')]));
  if (!/^[A-Z]{2}$/.test(value.country) || Object.values(value).some(v => /[\p{Cc}\p{Cf}]/u.test(v))) fail('invalid_input', 'A complete shipping address and uppercase country code are required.');
  return value;
}
function deliveryDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
    || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) fail('invalid_input', 'An exact UTC requested delivery date is required.');
  return value;
}
function prices(value) {
  const out = { currency:'usd',goodsMinor:value.goodsMinor,shippingMinor:value.shippingMinor,priceMinor:value.priceMinor,
    grossMinor:value.grossMinor,taxMinor:value.taxMinor,taxMode:value.taxMode,addedBuyerFeeMinor:'0' };
  if (['goodsMinor','shippingMinor','priceMinor','grossMinor','taxMinor'].some(k => !money(out[k]))
    || !['inclusive','exclusive'].includes(out.taxMode) || BigInt(out.goodsMinor) <= 0n
    || BigInt(out.goodsMinor)+BigInt(out.shippingMinor) !== BigInt(out.priceMinor)
    || BigInt(out.priceMinor)+(out.taxMode === 'exclusive' ? BigInt(out.taxMinor) : 0n) !== BigInt(out.grossMinor)
    || BigInt(out.taxMinor)>BigInt(out.grossMinor)) unavailable();
  return out;
}
export function customerDeliveryOrderAttributes(fulfillment) {
  uuid(fulfillment?.subscriptionId); uuid(fulfillment?.deliveryId);
  if (!Number.isSafeInteger(fulfillment.cycleNumber) || fulfillment.cycleNumber<1 || fulfillment.cycleNumber>120
    || !Number.isSafeInteger(fulfillment.deliveryVersion) || fulfillment.deliveryVersion<1) unavailable();
  deliveryDate(fulfillment.requestedDeliveryAt);
  return Object.entries({ mulch_delivery_id:fulfillment.deliveryId,mulch_delivery_version:String(fulfillment.deliveryVersion),
    mulch_subscription_id:fulfillment.subscriptionId,mulch_subscription_cycle:String(fulfillment.cycleNumber),
    mulch_requested_delivery_at:fulfillment.requestedDeliveryAt }).map(([key,value])=>({key,value}));
}

/** No constructor I/O or financial calls. All pricing is the concrete checkout's
 * owned catalog/shipping/native Whop tax path. Hooks are not advertised until the
 * parent actually installs enrollment, renewal and order integration. A supplied
 * client must be the very session holding the original subscription advisory key. */
export function createCustomerFutureDeliveries({ pool, models, deliveryVault, shopperCheckout, executionHooksInstalled = false } = {}) {
  const configured = Boolean(pool?.connect && pool?.query && models?.storeRow && deliveryVault?.seal && deliveryVault?.open
    && Buffer.isBuffer(deliveryVault.key) && deliveryVault.key.length===32
    && shopperCheckout?.configured===true && typeof shopperCheckout?.quoteForSubscription==='function');
  const key = configured ? deliveryVault.key.toString('hex') : null;
  function command(input, allowed) {
    if (!configured) unavailable();
    if (!input || Object.keys(input).some(k => ![...scopeKeys,...allowed].includes(k))) fail('invalid_input','Only the exact delivery command is supported.');
    uuid(input.storeId); uuid(input.subscriptionId); uuid(input.row?.owner_id);
    if (input.row.id!==input.storeId || !/^user_[A-Za-z0-9]{1,100}$/.test(input.customerId || '')
      || !/^biz_[A-Za-z0-9]{1,100}$/.test(input.accountId || '') || input.accountId===MERCHANT_WHOP_PARENT) notFound();
  }
  async function ready(client=pool) {
    if (!configured) return false;
    try { const r=(await client.query(`SELECT to_regclass('mulch_customer_delivery_seeds') AS seeds,
      to_regclass('mulch_customer_delivery_proposals') AS proposals,to_regclass('mulch_customer_delivery_consumptions') AS consumptions,
      to_regclass('mulch_customer_delivery_checkouts') AS checkouts,to_regclass('mulch_customer_delivery_orders') AS orders,
      EXISTS(SELECT 1 FROM mulch_schema_migrations WHERE version=25) AS installed`)).rows[0];
      return Boolean(r?.installed && r.seeds && r.proposals && r.consumptions && r.checkouts && r.orders); } catch { return false; }
  }
  async function transaction(client, work) {
    await client.query('BEGIN');
    try { await client.query("SET LOCAL lock_timeout='5s'"); const result=await work(); await client.query('COMMIT'); return result; }
    catch(error) { try { await client.query('ROLLBACK'); } catch {} throw error; }
  }
  async function locked(input, work, options={}) {
    if (!(await ready(options.client || pool))) unavailable();
    const client=options.client || await pool.connect(); let held=false, broken=false;
    try {
      held=(await client.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked',
        [`mulch-customer-subscription:${input.subscriptionId}`])).rows[0]?.locked===true;
      if (!held) fail('customer_subscription_busy','The subscription is processing. No delivery command was submitted.',409);
      return await work(client);
    } finally {
      if (held) try { await client.query('SELECT pg_advisory_unlock(hashtextextended($1,0))',[`mulch-customer-subscription:${input.subscriptionId}`]); } catch { broken=true; }
      if (!options.client) client.release(broken);
    }
  }
  async function bound(input,client) {
    const row=await models.storeRow(input.row.owner_id,input.storeId,client,true); premium(row?.plan);
    if (row?.id!==input.storeId || row.owner_id!==input.row.owner_id || row.shop_domain!==input.row.shop_domain) unavailable();
    const accounts=(await client.query('SELECT * FROM mulch_merchant_whop_accounts WHERE store_id=$1 AND owner_id=$2 FOR SHARE',[input.storeId,row.owner_id])).rows;
    if (accounts.length!==1) unavailable(); const account=accounts[0];
    if (account.state!=='bound' || account.account_id!==input.accountId || account.parent_account_id!==MERCHANT_WHOP_PARENT
      || account.external_id!==`mulch-store:${input.storeId}` || account.shop_domain!==row.shop_domain) unavailable();
    const s=(await client.query(`SELECT * FROM mulch_customer_subscriptions WHERE id=$1 AND store_id=$2 AND owner_id=$3
      AND account_id=$4 AND customer_subject=$5 FOR UPDATE`,[input.subscriptionId,input.storeId,row.owner_id,input.accountId,input.customerId])).rows[0];
    if (!s) notFound();
    if (s.provider!=='whop' || s.environment!=='production' || s.api_date!==API_VERSION_DATE || s.parent_account_id!==MERCHANT_WHOP_PARENT
      || s.shop_id!==account.shop_id || s.shop_domain!==row.shop_domain || hash(s.terms)!==s.terms_hash
      || s.terms?.collectionMode!=='mulch-controlled-saved-method' || s.terms.storeId!==s.store_id || s.terms.initialCheckoutId!==s.initial_checkout_id
      || !Number.isSafeInteger(s.current_cycle) || s.current_cycle<0 || s.current_cycle>120 || !s.accepted_at) unavailable();
    let original; try { original=deliveryVault.open(s.snapshot_ciphertext,`mulch-customer-subscription:${s.id}`); } catch { unavailable(); }
    const b=original?.binding;
    if (!original?.input || b?.storeId!==s.store_id || b.ownerId!==s.owner_id || b.accountId!==s.account_id || b.shopId!==s.shop_id
      || b.shopDomain!==s.shop_domain || b.parentAccountId!==MERCHANT_WHOP_PARENT || !Array.isArray(original.input.items)
      || original.input.items.length!==1 || original.input.items[0].variantId!==s.terms.variantId || original.input.items[0].quantity!==s.terms.quantity) unavailable();
    customerDeliveryAddress(original.input.shippingAddress);
    return { s,original };
  }
  async function future(input,client,s,deliveryId,expectedVersion) {
    const d=(await client.query(`SELECT * FROM mulch_customer_portal_deliveries WHERE id=$1 AND subscription_id=$2
      AND store_id=$3 AND owner_id=$4 AND account_id=$5 AND customer_subject=$6 FOR UPDATE`,
    [deliveryId,s.id,input.storeId,input.row.owner_id,input.accountId,input.customerId])).rows[0]; if (!d) notFound();
    const now=Date.parse(iso((await client.query('SELECT clock_timestamp() AS now')).rows[0].now));
    if (!['enrolled','trialing','active'].includes(s.state) || s.canceled_at || d.state!=='scheduled' || d.billed_at || d.order_reference
      || d.cycle_number!==s.current_cycle+1 || Date.parse(iso(d.delivery_at))<=now) immutable();
    if (expectedVersion!==undefined && d.version!==expectedVersion) fail('portal_delivery_version_conflict','Delivery changed. Reload and accept a new quote.',409);
    const cycles=(await client.query('SELECT * FROM mulch_customer_subscription_cycles WHERE subscription_id=$1 AND cycle_number=$2 FOR UPDATE',[s.id,d.cycle_number])).rows;
    if (cycles.length>1) unavailable(); const c=cycles[0];
    if (c && (c.state!=='planned' || c.checkout_id || c.submission_started_at || c.payment_id || c.attempt_id)) immutable();
    if ((await client.query('SELECT id FROM mulch_customer_delivery_consumptions WHERE delivery_id=$1',[d.id])).rows.length) immutable();
    return {d,c,now};
  }
  const scopeValues=input=>[input.storeId,input.row.owner_id,input.accountId,input.customerId];
  function checkReceiptScope(row,input) {
    if (row.store_id!==input.storeId || row.owner_id!==input.row.owner_id || row.account_id!==input.accountId
      || row.customer_subject!==input.customerId || row.subscription_id && row.subscription_id!==input.subscriptionId) conflict();
  }
  function openDelivery(d) { let v; try { v=deliveryVault.open(d.address_ciphertext,deliveryAAD(d.delivery_id || d.id)); } catch { unavailable(); }
    customerDeliveryAddress(v?.address); return v; }
  function safeDelivery(d,input) { const payload=openDelivery(d); return { ...binding(input),id:d.id,subscriptionId:input.subscriptionId,state:d.state,
    version:d.version,deliveryAt:iso(d.delivery_at),addressSummary:{country:payload.address.country,masked:'Saved shipping address'},
    addressEditable:d.state==='scheduled',dateEditable:d.state==='scheduled',billed:Boolean(d.billed_at),orderBound:Boolean(d.order_reference) }; }
  async function seedFutureDelivery(input,options) {
    command(input,['cycleNumber','deliveryAt','source','policyHash']); deliveryDate(input.deliveryAt);
    if (!Number.isSafeInteger(input.cycleNumber) || input.cycleNumber<1 || input.cycleNumber>120) fail('invalid_input','An exact future cycle is required.');
    return locked(input,client=>transaction(client,async()=> {
      const {s,original}=await bound(input,client);
      const source=input.source ?? 'explicit-customer-fulfillment-date';
      if (!['explicit-customer-fulfillment-date','accepted-subscription-delivery-policy'].includes(source)
        || (source==='accepted-subscription-delivery-policy' ? !s.terms.deliveryPolicy || input.policyHash!==hash(s.terms.deliveryPolicy)
          : input.policyHash!==undefined)) fail('portal_delivery_policy_required','An explicit fulfillment date or the exact accepted delivery policy is required.',409);
      const inputHash=hash({subscriptionId:s.id,cycleNumber:input.cycleNumber,deliveryAt:input.deliveryAt,source,policyHash:input.policyHash ?? null,
        snapshot:s.snapshot_ciphertext,termsHash:s.terms_hash,...binding(input),ownerId:s.owner_id});
      const old=(await client.query('SELECT * FROM mulch_customer_delivery_seeds WHERE subscription_id=$1 AND cycle_number=$2',[s.id,input.cycleNumber])).rows[0];
      if (old) { checkReceiptScope(old,input); if(old.input_hash!==inputHash) conflict(); return frozen({...binding(input),deliveryId:old.delivery_id,subscriptionId:s.id,cycleNumber:old.cycle_number,seeded:true,nativeVerified:false}); }
      if (!['enrolled','trialing','active'].includes(s.state) || s.canceled_at || input.cycleNumber!==s.current_cycle+1) immutable();
      const expected=prices({...s.terms,taxMode:s.terms.taxMode});
      const id=randomUUID(),payload={address:customerDeliveryAddress(original.input.shippingAddress),prices:expected};
      await client.query(`INSERT INTO mulch_customer_portal_deliveries(id,subscription_id,cycle_number,store_id,owner_id,account_id,customer_subject,delivery_at,address_ciphertext)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[id,s.id,input.cycleNumber,...scopeValues(input),input.deliveryAt,deliveryVault.seal(payload,deliveryAAD(id))]);
      await client.query(`INSERT INTO mulch_customer_delivery_seeds(delivery_id,subscription_id,cycle_number,store_id,owner_id,account_id,customer_subject,input_hash,source,policy_hash)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,[id,s.id,input.cycleNumber,...scopeValues(input),inputHash,source,input.policyHash ?? null]);
      return frozen({...binding(input),deliveryId:id,subscriptionId:s.id,cycleNumber:input.cycleNumber,seeded:true,nativeVerified:false});
    }),options);
  }
  function proposalResult(p,input) { return frozen({...binding(input),proposalId:p.id,deliveryId:p.delivery_id,expectedVersion:p.expected_version,
    quoteHash:p.proposal_hash,prices:structuredClone(p.prices),expiresAt:iso(p.expires_at),deliveryAt:iso(p.delivery_at),
    addressSummary:{country:openDelivery({...p,id:p.delivery_id}).address.country,masked:'Proposed shipping address'},chargePerformed:false,nativeVerified:false}); }
  function snapshotPrices(snapshot,s,original,address) {
    const cart=snapshot?.cart;
    if (!cart || !equal(snapshot.input?.items,original.input.items) || !equal(snapshot.input.billing,original.input.billing)
      || !equal(snapshot.input.shippingAddress,address) || !equal(cart.shippingAddress,address)
      || !equal(permanent(snapshot.binding),permanent(original.binding)) || cart.storeId!==s.store_id || cart.ownerId!==s.owner_id
      || cart.accountId!==s.account_id || cart.shopId!==s.shop_id || cart.productId!==s.product_id
      || cart.overrideTaxType!==s.terms.taxMode) unavailable();
    const shippingMinor=snapshot.shippingMinor ?? (BigInt(cart.priceMinor)-BigInt(s.terms.goodsMinor)).toString();
    const result=prices({...cart,goodsMinor:snapshot.goodsMinor ?? s.terms.goodsMinor,shippingMinor,taxMode:cart.overrideTaxType});
    if (result.goodsMinor!==s.terms.goodsMinor) fail('portal_delivery_pricing_required','Only shipping and tax may change with an address. Merchandise terms changed.',409);
    return result;
  }
  async function quoteAddressChange(input,options) {
    command(input,['deliveryId','expectedVersion','requestId','address','deliveryAt']); uuid(input.deliveryId); uuid(input.requestId);
    const address=customerDeliveryAddress(input.address); deliveryDate(input.deliveryAt);
    if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion<1 || input.expectedVersion>=2147483647) fail('invalid_input','A current delivery version is required.');
    const inputHash=hash({...binding(input),ownerId:input.row.owner_id,subscriptionId:input.subscriptionId,deliveryId:input.deliveryId,
      version:input.expectedVersion,requestId:input.requestId,address,deliveryAt:input.deliveryAt});
    return locked(input,async client=> {
      let prepared;
      const replay=await transaction(client,async()=> {
        const {s,original}=await bound(input,client);
        const old=(await client.query('SELECT * FROM mulch_customer_delivery_proposals WHERE store_id=$1 AND customer_subject=$2 AND request_id=$3',
          [input.storeId,input.customerId,input.requestId])).rows[0];
        if (old) { checkReceiptScope(old,input); if(old.input_hash!==inputHash) conflict(); return proposalResult(old,input); }
        const futureRow=await future(input,client,s,input.deliveryId,input.expectedVersion);
        if (Date.parse(input.deliveryAt)<=futureRow.now) immutable();
        prepared={s,original}; return null;
      });
      if (replay) return replay;
      const {s,original}=prepared;
      const quoted=await shopperCheckout.quoteForSubscription(input.storeId,{...structuredClone(original.input),requestId:input.requestId,shippingAddress:address},
        s.terms.discountBasisPoints>0 ? {offerId:s.offer_id,offerVersion:s.offer_version} : null);
      if (quoted?.nativeQuoteVerified!==true || quoted.chargePerformed!==false || quoted.storeId!==s.store_id || quoted.ownerId!==s.owner_id
        || quoted.accountId!==s.account_id || quoted.shopId!==s.shop_id || quoted.currency!=='usd' || quoted.taxMode!==s.terms.taxMode
        || !/^[a-f0-9]{64}$/.test(quoted.quoteHash || '') || !Number.isFinite(Date.parse(iso(quoted.expiresAt)))) unavailable();
      const expected=prices(quoted);
      if(expected.goodsMinor!==s.terms.goodsMinor) fail('portal_delivery_pricing_required','Only shipping and tax may change with an address. Merchandise terms changed.',409);
      return transaction(client,async()=> {
        const current=await bound(input,client); const f=await future(input,client,current.s,input.deliveryId,input.expectedVersion);
        if (!equal(current.original,original) || current.s.terms_hash!==s.terms_hash || Date.parse(iso(quoted.expiresAt))<=f.now
          || Date.parse(input.deliveryAt)<=f.now) immutable();
        const id=randomUUID(); const expiresAt=new Date(Math.min(Date.parse(iso(quoted.expiresAt)),f.now+15*60000)).toISOString();
        const proposalHash=hash({id,inputHash,prices:expected,quoteHash:quoted.quoteHash,expiresAt});
        const cipher=deliveryVault.seal({address,prices:expected,proposalId:id},deliveryAAD(input.deliveryId));
        const p=(await client.query(`INSERT INTO mulch_customer_delivery_proposals(id,request_id,delivery_id,subscription_id,store_id,owner_id,account_id,customer_subject,
          expected_version,input_hash,proposal_hash,quote_hash,quote_ciphertext,delivery_at,address_ciphertext,prices,expires_at)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::jsonb,$17) RETURNING *`,
        [id,input.requestId,input.deliveryId,s.id,...scopeValues(input),input.expectedVersion,inputHash,proposalHash,quoted.quoteHash,
          deliveryVault.seal({quote:quoted,input:{...original.input,shippingAddress:address},binding:original.binding},`mulch-customer-delivery-proposal:${id}`),
          input.deliveryAt,cipher,JSON.stringify(expected),expiresAt])).rows[0];
        return proposalResult(p,input);
      });
    },options);
  }
  async function reconcileAddressChange(input,options={}) {
    command(input,['deliveryId','actionId']); uuid(input.deliveryId);uuid(input.actionId);
    if (!(await ready(options.client || pool))) return null;
    const client=options.client || pool;
    // Reconciliation is deliberately read-only, without advisory locks or provider I/O.
    const current=await models.storeRow(input.row.owner_id,input.storeId,client,false);premium(current?.plan);
    if(current?.id!==input.storeId || current.owner_id!==input.row.owner_id || current.shop_domain!==input.row.shop_domain) unavailable();
    const accounts=(await client.query('SELECT * FROM mulch_merchant_whop_accounts WHERE store_id=$1 AND owner_id=$2',[input.storeId,current.owner_id])).rows;
    if(accounts.length!==1 || accounts[0].account_id!==input.accountId || accounts[0].state!=='bound'
      || accounts[0].parent_account_id!==MERCHANT_WHOP_PARENT || accounts[0].shop_domain!==current.shop_domain) unavailable();
    const subscriptions=(await client.query(`SELECT id FROM mulch_customer_subscriptions WHERE id=$1 AND store_id=$2 AND owner_id=$3
      AND account_id=$4 AND customer_subject=$5`,[input.subscriptionId,input.storeId,current.owner_id,input.accountId,input.customerId])).rows;
    if(subscriptions.length!==1) notFound();
    const rows=(await client.query(`SELECT r.*,a.input_hash AS acceptance_input_hash FROM mulch_customer_portal_delivery_receipts r
      JOIN mulch_customer_delivery_acceptances a ON a.action_id=r.action_id WHERE r.action_id=$1`,[input.actionId])).rows;
    const r=rows[0]; if(!r) return null; checkReceiptScope(r,input);if(r.delivery_id!==input.deliveryId) conflict();
    let result;try {result=deliveryVault.open(r.result_ciphertext,`mulch-customer-portal-delivery-receipt:${input.actionId}`);} catch {unavailable();}
    if(hash(result)!==r.result_hash || result.actionId!==input.actionId || result.delivery?.id!==input.deliveryId || !r.committed_at) unavailable();
    return frozen(result);
  }
  async function acceptAddressChange(input,options) {
    command(input,['deliveryId','expectedVersion','proposalId','actionId','idempotencyKey','onlyFuture','accepted','acceptedTotalMinor','acceptedQuoteHash']);
    uuid(input.deliveryId);uuid(input.proposalId);uuid(input.actionId);
    if(input.idempotencyKey!==input.actionId || input.onlyFuture!==true || input.accepted!==true || !money(input.acceptedTotalMinor)
      || !/^[a-f0-9]{64}$/.test(input.acceptedQuoteHash || '') || !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion<1) fail('portal_delivery_consent_required','Explicitly accept the exact quoted total and quote hash.',409);
    const inputHash=hash({...binding(input),ownerId:input.row.owner_id,subscriptionId:input.subscriptionId,deliveryId:input.deliveryId,
      actionId:input.actionId,proposalId:input.proposalId,expectedVersion:input.expectedVersion,accepted:true,onlyFuture:true,
      acceptedTotalMinor:input.acceptedTotalMinor,acceptedQuoteHash:input.acceptedQuoteHash});
    const result=await locked(input,client=>transaction(client,async()=> {
      const {s}=await bound(input,client);
      const old=(await client.query('SELECT * FROM mulch_customer_delivery_acceptances WHERE action_id=$1',[input.actionId])).rows[0];
      if(old) {checkReceiptScope(old,input);if(old.input_hash!==inputHash) conflict();return reconcileAddressChange(Object.fromEntries([...scopeKeys,'deliveryId','actionId'].map(k=>[k,input[k]])),{client});}
      const f=await future(input,client,s,input.deliveryId,input.expectedVersion);
      const p=(await client.query('SELECT * FROM mulch_customer_delivery_proposals WHERE id=$1 FOR SHARE',[input.proposalId])).rows[0];if(!p) notFound();
      checkReceiptScope(p,input);
      if(p.delivery_id!==input.deliveryId || p.expected_version!==input.expectedVersion || p.proposal_hash!==input.acceptedQuoteHash
        || p.prices.grossMinor!==input.acceptedTotalMinor) fail('portal_delivery_consent_required','The accepted quote and total must match exactly.',409);
      if(Date.parse(iso(p.expires_at))<=f.now || Date.parse(iso(p.delivery_at))<=f.now) fail('portal_delivery_quote_expired','Request and accept a fresh address quote.',409);
      let proof;try {proof=deliveryVault.open(p.quote_ciphertext,`mulch-customer-delivery-proposal:${p.id}`);}catch{unavailable();}
      const proposed=openDelivery({...p,id:p.delivery_id});
      if(proof?.quote?.quoteHash!==p.quote_hash || proof.quote.nativeQuoteVerified!==true || proof.quote.chargePerformed!==false
        || !equal(prices(proof.quote),p.prices) || !equal(proposed.prices,p.prices)
        || !equal(proof.input?.shippingAddress,proposed.address)) unavailable();
      await client.query(`INSERT INTO mulch_customer_delivery_acceptances(action_id,proposal_id,delivery_id,subscription_id,store_id,owner_id,account_id,customer_subject,
        expected_version,accepted_total_minor,accepted_quote_hash,input_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [input.actionId,p.id,p.delivery_id,s.id,...scopeValues(input),input.expectedVersion,input.acceptedTotalMinor,input.acceptedQuoteHash,inputHash]);
      const d=(await client.query(`UPDATE mulch_customer_portal_deliveries SET address_ciphertext=$2,delivery_at=$3,version=version+1,updated_at=clock_timestamp()
        WHERE id=$1 AND version=$4 RETURNING *`,[f.d.id,p.address_ciphertext,p.delivery_at,input.expectedVersion])).rows[0];if(!d) unavailable();
      const answer={...binding(input),actionId:input.actionId,delivery:safeDelivery(d,input),acceptedPrices:structuredClone(p.prices),
        acceptance:{proposalId:p.id,acceptedTotalMinor:input.acceptedTotalMinor,acceptedQuoteHash:input.acceptedQuoteHash},chargePerformed:false,nativeVerified:false};
      await client.query(`INSERT INTO mulch_customer_portal_delivery_receipts(action_id,subscription_id,delivery_id,store_id,owner_id,account_id,customer_subject,input_hash,result_ciphertext,result_hash)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,[input.actionId,s.id,d.id,...scopeValues(input),inputHash,
          deliveryVault.seal(answer,`mulch-customer-portal-delivery-receipt:${input.actionId}`),hash(answer)]);
      return null;
    }),options);
    if(result) return result;
    // After COMMIT re-read the immutable receipt, not an uncommitted RETURNING row.
    return reconcileAddressChange(Object.fromEntries([...scopeKeys,'deliveryId','actionId'].map(k=>[k,input[k]])),options);
  }
  function overlay(x,original,checkoutId) {
    const payload=openDelivery(x);const expected=prices(x.prices);
    return frozen({consumptionId:x.id,...(checkoutId ? {checkoutId}:{}),
      input:{...structuredClone(original.input),requestId:x.cycle_id,shippingAddress:payload.address},shippingAddress:payload.address,
      expectedPrices:expected,fulfillment:{subscriptionId:x.subscription_id,cycleNumber:x.cycle_number,deliveryId:x.delivery_id,
        deliveryVersion:x.delivery_version,requestedDeliveryAt:iso(x.delivery_at)}});
  }
  async function prepareCycle(input,options) {
    command(input,['cycleId','cycleNumber']);uuid(input.cycleId);
    if(!Number.isSafeInteger(input.cycleNumber) || input.cycleNumber<1 || input.cycleNumber>120) fail('invalid_input','An exact future cycle is required.');
    return locked(input,client=>transaction(client,async()=> {
      const {s,original}=await bound(input,client);
      if(!['enrolled','trialing','active'].includes(s.state) || s.canceled_at) immutable();
      const old=(await client.query('SELECT * FROM mulch_customer_delivery_consumptions WHERE cycle_id=$1',[input.cycleId])).rows[0];
      if(old) {
        checkReceiptScope(old,input);if(old.cycle_number!==input.cycleNumber) conflict();
        const c=(await client.query('SELECT * FROM mulch_customer_subscription_cycles WHERE id=$1',[input.cycleId])).rows[0];
        if(!c || c.subscription_id!==s.id || c.state!=='planned' || c.submission_started_at || c.payment_id || c.attempt_id
          || Date.parse(iso(old.delivery_at))<=Date.parse(iso((await client.query('SELECT clock_timestamp() AS now')).rows[0].now))) immutable();
        return overlay(old,original);
      }
      const d=(await client.query('SELECT id FROM mulch_customer_portal_deliveries WHERE subscription_id=$1 AND cycle_number=$2',[s.id,input.cycleNumber])).rows[0];if(!d) return null;
      const f=await future(input,client,s,d.id);
      if(!f.c || f.c.id!==input.cycleId || f.c.cycle_number!==input.cycleNumber) immutable();
      const payload=openDelivery(f.d);const expected=prices(payload.prices);
      const x=(await client.query(`INSERT INTO mulch_customer_delivery_consumptions(id,delivery_id,subscription_id,cycle_id,cycle_number,store_id,owner_id,account_id,customer_subject,
        delivery_version,delivery_at,address_ciphertext,prices) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb) RETURNING *`,
      [randomUUID(),f.d.id,s.id,input.cycleId,input.cycleNumber,...scopeValues(input),f.d.version,f.d.delivery_at,f.d.address_ciphertext,JSON.stringify(expected)])).rows[0];
      return overlay(x,original);
    }),options);
  }
  async function hasDelivery(input,options) {
    command(input,['cycleNumber']);
    if(!Number.isSafeInteger(input.cycleNumber) || input.cycleNumber<1 || input.cycleNumber>120) fail('invalid_input','An exact future cycle is required.');
    return locked(input,client=>transaction(client,async()=> {
      const {s}=await bound(input,client);
      return (await client.query('SELECT id FROM mulch_customer_portal_deliveries WHERE subscription_id=$1 AND cycle_number=$2',[s.id,input.cycleNumber])).rows.length===1;
    }),options);
  }
  async function bindCycleCheckout(input,options) {
    command(input,['cycleId','checkoutId']);uuid(input.cycleId);uuid(input.checkoutId);
    return locked(input,client=>transaction(client,async()=> {
      const {s,original}=await bound(input,client);
      const x=(await client.query('SELECT * FROM mulch_customer_delivery_consumptions WHERE cycle_id=$1',[input.cycleId])).rows[0];if(!x) unavailable();checkReceiptScope(x,input);
      const previous=(await client.query('SELECT * FROM mulch_customer_delivery_checkouts WHERE consumption_id=$1',[x.id])).rows[0];
      if(previous) {checkReceiptScope(previous,input);if(previous.checkout_id!==input.checkoutId) conflict();return overlay(x,original,input.checkoutId);}
      const c=(await client.query('SELECT * FROM mulch_customer_subscription_cycles WHERE id=$1 FOR UPDATE',[input.cycleId])).rows[0];
      if(!c || c.subscription_id!==s.id || c.cycle_number!==x.cycle_number || c.submission_started_at || c.payment_id || c.attempt_id
        || c.state!=='planned' || c.checkout_id && c.checkout_id!==input.checkoutId || !['active','trialing','enrolled'].includes(s.state)
        || s.canceled_at || s.current_cycle+1!==x.cycle_number) immutable();
      const row=(await client.query('SELECT * FROM mulch_shopper_checkouts WHERE id=$1 FOR SHARE',[input.checkoutId])).rows[0];if(!row) unavailable();
      const snap=openOrderSnapshot(row,key);const result=overlay(x,original,input.checkoutId);
      if(row.request_id!==input.cycleId || row.store_id!==input.storeId || row.owner_id!==input.row.owner_id || row.account_id!==input.accountId
        || row.command_hash || row.engine_input_ciphertext || !equal(snapshotPrices(snap,s,original,result.shippingAddress),result.expectedPrices)
        || !equal(snap.config?.delivery,result.fulfillment)) fail('portal_delivery_pricing_required','Fresh checkout must exactly match the consumed shipping address, metadata and accepted total.',409);
      if((await client.query('SELECT id FROM mulch_fee_attempts WHERE store_id=$1 AND command_key=$2',[input.storeId,`mulch-checkout-${input.checkoutId}`])).rows.length) immutable();
      if(!c.checkout_id) await client.query('UPDATE mulch_customer_subscription_cycles SET checkout_id=$2,updated_at=clock_timestamp() WHERE id=$1 AND checkout_id IS NULL',[c.id,input.checkoutId]);
      await client.query(`INSERT INTO mulch_customer_delivery_checkouts(consumption_id,checkout_id,store_id,owner_id,account_id,customer_subject,snapshot_hash)
        VALUES($1,$2,$3,$4,$5,$6,$7)`,[x.id,input.checkoutId,...scopeValues(input),snapshotMac(key,'delivery-checkout',snap)]);
      return result;
    }),options);
  }
  async function finalizeOrder(input,options) {
    command(input,['checkoutId','shopifyOrderId']);uuid(input.checkoutId);
    if(!/^gid:\/\/shopify\/Order\/[1-9][0-9]*$/.test(input.shopifyOrderId || '')) fail('invalid_input','A verified original Shopify order is required.');
    return locked(input,client=>transaction(client,async()=> {
      const {s,original}=await bound(input,client);
      const link=(await client.query(`SELECT b.*,x.subscription_id,x.delivery_id,x.cycle_id,x.cycle_number,x.delivery_version,x.delivery_at,x.address_ciphertext,x.prices
        FROM mulch_customer_delivery_checkouts b JOIN mulch_customer_delivery_consumptions x ON x.id=b.consumption_id WHERE b.checkout_id=$1`,[input.checkoutId])).rows[0];
      if(!link) unavailable();checkReceiptScope(link,input);
      const old=(await client.query('SELECT * FROM mulch_customer_delivery_orders WHERE consumption_id=$1',[link.consumption_id])).rows[0];
      if(old) {checkReceiptScope(old,input);if(old.shopify_order_id!==input.shopifyOrderId) conflict();return frozen({...binding(input),checkoutId:input.checkoutId,deliveryId:link.delivery_id,shopifyOrderId:old.shopify_order_id,consumed:true,nativeVerified:false});}
      const c=(await client.query('SELECT * FROM mulch_customer_subscription_cycles WHERE id=$1 FOR SHARE',[link.cycle_id])).rows[0];
      const o=(await client.query('SELECT * FROM mulch_shopper_orders WHERE checkout_id=$1 FOR SHARE',[input.checkoutId])).rows[0];
      const row=(await client.query('SELECT * FROM mulch_shopper_checkouts WHERE id=$1 FOR SHARE',[input.checkoutId])).rows[0];
      const attempts=(await client.query('SELECT * FROM mulch_fee_attempts WHERE store_id=$1 AND command_key=$2',[input.storeId,`mulch-checkout-${input.checkoutId}`])).rows;
      const store=(await client.query('SELECT * FROM mulch_fee_stores WHERE id=$1',[input.storeId])).rows[0];
      if(attempts.length!==1 || !c || c.subscription_id!==s.id || c.checkout_id!==input.checkoutId || !o || o.state!=='recorded'
        || o.shopify_order_id!==input.shopifyOrderId || !o.recorded_at || o.store_id!==input.storeId || o.owner_id!==input.row.owner_id
        || o.account_id!==input.accountId || o.payment_id!==c.payment_id || o.attempt_id!==c.attempt_id) unavailable();
      const attempt=attempts[0];verifyCapturedCheckout(row,attempt,store);
      if(attempt.id!==c.attempt_id || attempt.payment_id!==c.payment_id || attempt.status!=='succeeded' || !attempt.counted_at
        || attempt.actual_fee_minor!==attempt.fee_minor) unavailable();
      const snap=openOrderSnapshot(row,key);
      if(snapshotMac(key,'delivery-checkout',snap)!==link.snapshot_hash) unavailable();
      const ov=overlay({...link,id:link.consumption_id},original,input.checkoutId);
      if(!equal(snapshotPrices(snap,s,original,ov.shippingAddress),ov.expectedPrices) || !equal(snap.config.delivery,ov.fulfillment)) unavailable();
      const payload=buildShopperOrderPayload(row,attempt,snap);
      // Supports parent's upgraded builder as well as explicit attribute merge;
      // identical keys with different values are never silently overwritten.
      for(const attr of customerDeliveryOrderAttributes(ov.fulfillment)) {
        const existing=payload.order.customAttributes.filter(a=>a.key===attr.key);
        if(existing.length>1 || existing.length===1 && existing[0].value!==attr.value) unavailable();
        if(!existing.length) payload.order.customAttributes.push(attr);
      }
      const payloadHash=createHmac('sha256',deliveryVault.key).update('mulch-shopper-order-v1\0').update(JSON.stringify(payload)).digest('hex');
      if(payloadHash!==o.payload_hash) unavailable();
      const delivery=(await client.query('SELECT * FROM mulch_customer_portal_deliveries WHERE id=$1 FOR UPDATE',[link.delivery_id])).rows[0];
      if(!delivery || delivery.state!=='scheduled' || delivery.billed_at || delivery.order_reference || delivery.version!==link.delivery_version
        || delivery.address_ciphertext!==link.address_ciphertext || iso(delivery.delivery_at)!==iso(link.delivery_at)) unavailable();
      await client.query(`INSERT INTO mulch_customer_delivery_orders(consumption_id,checkout_id,store_id,owner_id,account_id,customer_subject,shopify_order_id,payload_hash)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[link.consumption_id,input.checkoutId,...scopeValues(input),input.shopifyOrderId,payloadHash]);
      const marked=await client.query(`UPDATE mulch_customer_portal_deliveries SET state='billed',billed_at=$2,order_reference=$3,updated_at=clock_timestamp()
        WHERE id=$1 AND state='scheduled' AND billed_at IS NULL AND order_reference IS NULL RETURNING id`,[link.delivery_id,attempt.counted_at,`mulch-checkout:${input.checkoutId}`]);
      if(marked.rowCount!==1 || marked.rows.length!==1) unavailable();
      return frozen({...binding(input),checkoutId:input.checkoutId,deliveryId:link.delivery_id,shopifyOrderId:input.shopifyOrderId,consumed:true,nativeVerified:false});
    }),options);
  }
  return Object.freeze({configured,executionHooksInstalled:executionHooksInstalled===true,nativeVerified:false,ready,
    seedFutureDelivery,quoteAddressChange,acceptAddressChange,reconcileAddressChange,hasDelivery,prepareCycle,bindCycleCheckout,finalizeOrder});
}

export default createCustomerFutureDeliveries;
