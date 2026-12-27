import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { Vault } from '../../fee-service/src/vault.js';
import { ORDER_ADDRESS_VERSION, orderAddressVersion, snapshotMac, openOrderSnapshot,
  buildShopperOrderPayload, verifyCapturedCheckout, verifyNativeOrder } from '../src/shopper-order-contract.js';

const key = '3'.repeat(64), parent = 'biz_9mMz04b8KEJcd7';
const id = n => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
const money = amount => ({ shopMoney: { amount, currencyCode: 'USD' } });
const clone = value => structuredClone(value);
function fixture(version, name = 'Ada Middle Lovelace') {
  const billing = { country:'US',state:'CA',postal_code:'94105',city:'San Francisco',line1:'10 Buyer Street',line2:'Suite 2' };
  const shipping = { ...billing, line1:'20 Shipping Street' };
  const input = { requestId:id(6),items:[{variantId:'gid://shopify/ProductVariant/11',quantity:1}],
    billing:{email:'buyer@example.test',name,address:billing},shippingAddress:shipping };
  const binding = { storeId:id(2),ownerId:id(3),shopDomain:'fixture.myshopify.com',shopId:'gid://shopify/Shop/123',
    accountId:'biz_Fixture',parentAccountId:parent,email:'merchant@example.test',registeredCountry:'US' };
  const review = { id:id(4),store_id:id(2),owner_id:id(3),account_id:'biz_Fixture',shop_id:binding.shopId,
    shop_domain:binding.shopDomain,product_id:'prod_Fixture',tax_mode:'exclusive',allowed_variants:[input.items[0].variantId],
    shipping_resource_id:id(5),shipping_version:1 };
  const config = { shipping:{id:id(5),version:1,status:'configured',config:{currency:'usd',zones:[{country:'US',rateMinor:'0',freeOverMinor:'0'}]}},plan:'standard',
    ...(version === undefined ? {} : {orderAddressVersion:version}) };
  const catalog = { shop:{id:binding.shopId,domain:binding.shopDomain,currency:'USD',taxesIncluded:false,taxShipping:true},
    items:clone(input.items),variants:[{id:input.items[0].variantId,productId:'gid://shopify/Product/1',title:'Physical goods',priceMinor:'1000'}] };
  const cart = { id:id(1),storeId:id(2),ownerId:id(3),accountId:'biz_Fixture',productId:'prod_Fixture',shopId:binding.shopId,
    shopDomain:binding.shopDomain,reviewId:id(4),parentAccountId:parent,currency:'usd',overrideTaxType:'exclusive',
    expiresAt:'2026-12-27T20:00:00.000Z',priceMinor:'1000',grossMinor:'1080',taxMinor:'80',billingAddress:billing,shippingAddress:shipping };
  const snapshot = { input,binding,review,config,catalog,cart };
  const row = { id:cart.id,store_id:cart.storeId,owner_id:cart.ownerId,account_id:cart.accountId,product_id:cart.productId,
    shop_id:cart.shopId,review_id:cart.reviewId,parent_account_id:parent,provider:'whop',environment:'production',api_date:'2026-11-23-3',payload_version:1,
    tax_mode:'exclusive',expires_at:cart.expiresAt,price_minor:'1000',gross_minor:'1080',tax_minor:'80',command_hash:'a'.repeat(64) };
  const attempt = { id:id(7),store_id:row.store_id,command_key:`mulch-checkout-${row.id}`,order_reference:`mulch-checkout:${row.id}`,
    request_hash:row.command_hash,payment_id:'pay_Fixture',quote_id:'pq_Fixture',status:'succeeded',issue:null,
    counted_at:'2026-01-01T00:00:00.000Z',gross_minor:'1080',tax_minor:'80',refunded_minor:'0' };
  const store = { id:row.store_id,merchant_id:row.owner_id,account_id:row.account_id,product_id:row.product_id,shop_domain:binding.shopDomain };
  const seal = () => {
    for (const [domain,value] of Object.entries({binding,review,config,catalog})) row[domain === 'catalog' ? 'cart_hash' : `${domain}_hash`] = snapshotMac(key,domain,value);
    row.snapshot_ciphertext = new Vault(key).seal(snapshot,`mulch-shopper-snapshot:${row.id}`);
  };
  seal();
  return { row,attempt,store,snapshot,seal };
}
const payloadFor = f => buildShopperOrderPayload(f.row,f.attempt,openOrderSnapshot(f.row,key));
function nativeOrder(payload) {
  const p = payload.order, gross = clone(p.transactions[0].amountSet), tax = clone(p.taxLines[0].priceSet);
  const address = value => { const {countryCode,...rest}=value; return {...rest,countryCodeV2:countryCode}; };
  return { id:'gid://shopify/Order/123',name:'#1123',sourceIdentifier:p.sourceIdentifier,tags:clone(p.tags),customAttributes:clone(p.customAttributes),
    test:false,cancelledAt:null,displayFinancialStatus:'PAID',taxesIncluded:p.taxesIncluded,currencyCode:'USD',email:p.email,
    billingAddress:address(p.billingAddress),shippingAddress:address(p.shippingAddress),
    totalPriceSet:gross,currentTotalPriceSet:clone(gross),totalTaxSet:tax,currentTotalTaxSet:clone(tax),totalDiscountsSet:money('0'),
    totalOutstandingSet:money('0'),totalReceivedSet:clone(gross),totalRefundedSet:money('0'),
    lineItems:{pageInfo:{hasNextPage:false},nodes:p.lineItems.map(l=>({variant:{id:l.variantId},quantity:l.quantity,currentQuantity:l.quantity,
      requiresShipping:true,taxable:true,originalUnitPriceSet:clone(l.priceSet)}))},
    shippingLines:{pageInfo:{hasNextPage:false},nodes:p.shippingLines.map(l=>({code:l.code,originalPriceSet:clone(l.priceSet)}))},
    transactionsCount:{count:1,precision:'EXACT'},transactions:[{id:'gid://shopify/OrderTransaction/123',...clone(p.transactions[0])}] };
}
// Independently frozen pre-fix payload, including property order and every field.
const legacyPayload = { order:{currency:'USD',presentmentCurrency:'USD',test:false,sourceIdentifier:`mulch-checkout:${id(1)}`,
  tags:[`mulch-checkout-${id(1)}`],customAttributes:[
    {key:'mulch_checkout_id',value:id(1)},{key:'mulch_attempt_id',value:id(7)},{key:'mulch_payment_id',value:'pay_Fixture'},
    {key:'mulch_store_id',value:id(2)},{key:'mulch_account_id',value:'biz_Fixture'},{key:'mulch_shop_id',value:'gid://shopify/Shop/123'},
    {key:'mulch_quote_id',value:'pq_Fixture'}],email:'buyer@example.test',
  billingAddress:{firstName:'Ada Middle Lovelace',lastName:'',address1:'10 Buyer Street',address2:'Suite 2',city:'San Francisco',provinceCode:'CA',zip:'94105',countryCode:'US'},
  shippingAddress:{firstName:'Ada Middle Lovelace',lastName:'',address1:'20 Shipping Street',address2:'Suite 2',city:'San Francisco',provinceCode:'CA',zip:'94105',countryCode:'US'},
  taxesIncluded:false,lineItems:[{variantId:'gid://shopify/ProductVariant/11',quantity:1,requiresShipping:true,taxable:true,priceSet:money('10.00')}],
  shippingLines:[{title:'Shipping',code:'mulch-frozen-shipping',priceSet:money('0.00')}],
  taxLines:[{title:'Captured tax',rate:'0.08',priceSet:money('0.80')}],
  transactions:[{kind:'SALE',status:'SUCCESS',gateway:'Whop',authorizationCode:'pay_Fixture',test:false,amountSet:money('10.80'),processedAt:'2026-01-01T00:00:00.000Z'}]},
  options:{inventoryBehaviour:'DECREMENT_OBEYING_POLICY',sendReceipt:false,sendFulfillmentReceipt:false} };
const fingerprint = payload => createHmac('sha256',Buffer.from(key,'hex')).update('mulch-shopper-order-v1\0').update(JSON.stringify(payload)).digest('hex');

test('absent and explicit v1 keep exact pre-fix payload bytes, field order, journal fingerprint and captured proof',()=>{
  for (const version of [undefined,1]) {
    const f=fixture(version),payload=payloadFor(f);
    assert.equal(orderAddressVersion(f.snapshot.config),1);
    assert.equal(JSON.stringify(payload),JSON.stringify(legacyPayload));
    assert.equal(fingerprint(payload),fingerprint(legacyPayload));
    assert.equal(verifyCapturedCheckout(f.row,f.attempt,f.store).paymentId,'pay_Fixture');
    assert.equal(verifyNativeOrder(nativeOrder(payload),payload).shopifyOrderId,'gid://shopify/Order/123');
    const missing=nativeOrder(payload);missing.shippingAddress=null;
    assert.throws(()=>verifyNativeOrder(missing,payload),{orderIssue:'native_proof_mismatch'});
  }
});

test('v2 preserves Unicode, every middle token, apostrophes, hyphens and mononyms, normalizing only name whitespace',()=>{
  assert.equal(ORDER_ADDRESS_VERSION,2);
  for (const [name,firstName,lastName] of [
    ['Ada Middle Lovelace','Ada Middle','Lovelace'],['  María\u00a0  José  O’Neill-Smith  ','María José','O’Neill-Smith'],
    ["Jean-Luc René D'Arcy","Jean-Luc René","D'Arcy"],['林 小 明','林 小','明'],['Björk','','Björk'],['王','','王']]) {
    const f=fixture(2,name),payload=payloadFor(f);
    for (const field of ['billingAddress','shippingAddress']) {
      assert.equal(payload.order[field].firstName,firstName);assert.equal(payload.order[field].lastName,lastName);
      assert.ok(payload.order[field].lastName.length>0);
      assert.equal([firstName,lastName].filter(Boolean).join(' '),name.trim().split(/\s+/u).join(' '));
      assert.deepEqual(Object.keys(payload.order[field]),Object.keys(legacyPayload.order[field]));
      for (const key of ['address1','address2','city','provinceCode','zip','countryCode']) assert.equal(payload.order[field][key],legacyPayload.order[field][key]);
    }
    const rest=clone(payload);for(const field of ['billingAddress','shippingAddress']) Object.assign(rest.order[field],{firstName:'Ada Middle Lovelace',lastName:''});
    assert.equal(JSON.stringify(rest),JSON.stringify(legacyPayload),'No tax, source, inventory or physical address changes');
    assert.equal(verifyNativeOrder(nativeOrder(payload),payload).shopifyOrderId,'gid://shopify/Order/123');
  }
});

test('v2 complete native proof rejects missing or wrong names and either dropped address, never waiving address proof',()=>{
  for (const name of ['Ada Middle Lovelace','Björk']) {
    const f=fixture(2,name),payload=payloadFor(f);
    for (const field of ['billingAddress','shippingAddress']) for (const mutate of [
      o=>{o[field]=null;},o=>{delete o[field];},o=>{delete o[field].lastName;},o=>{o[field].lastName=null;},
      o=>{o[field].lastName='';},o=>{o[field].lastName='Wrong';},o=>{o[field].firstName='Wrong';},
      o=>{o[field].address1='Wrong street';},o=>{o[field].countryCodeV2='CA';},o=>{o[field].provinceCode='NY';}]) {
      const order=nativeOrder(payload);mutate(order);
      assert.throws(()=>verifyNativeOrder(order,payload),{orderIssue:'native_proof_mismatch'});
    }
  }
});

test('unsupported or unsealed address version fails closed in snapshot and payload construction',()=>{
  for (const version of [0,3,'2',null,false,{}]) {
    const f=fixture();f.snapshot.config.orderAddressVersion=version;f.seal();
    assert.throws(()=>openOrderSnapshot(f.row,key),{orderIssue:'snapshot_mismatch'});
    assert.throws(()=>buildShopperOrderPayload(f.row,f.attempt,{...f.snapshot,shippingMinor:'0'}),{orderIssue:'snapshot_mismatch'});
  }
  assert.throws(()=>orderAddressVersion({orderAddressVersion:undefined}),{orderIssue:'snapshot_mismatch'});
  const f=fixture(2);f.snapshot.config.orderAddressVersion=1;
  f.row.snapshot_ciphertext=new Vault(key).seal(f.snapshot,`mulch-shopper-snapshot:${f.row.id}`);
  assert.throws(()=>openOrderSnapshot(f.row,key),{orderIssue:'snapshot_mismatch'});
});

test('v2 version remains bound through delivery, payment operation and offer-pricing additions',()=>{
  const f=fixture(2);
  f.snapshot.config.delivery={subscriptionId:id(8),deliveryId:id(9),cycleNumber:2,deliveryVersion:1,requestedDeliveryAt:'2027-02-01T00:00:00.000Z'};
  f.snapshot.config.paymentOperation='subscription';
  f.snapshot.config.offerPricing={offerId:id(8),offerVersion:2,kind:'subscription-rule',basisPoints:0,
    productId:'gid://shopify/Product/1',originalGoodsMinor:'1000',discountMinor:'0',goodsMinor:'1000'};
  f.seal();const payload=payloadFor(f);
  assert.equal(payload.order.billingAddress.lastName,'Lovelace');assert.equal(payload.order.shippingAddress.lastName,'Lovelace');
  assert.equal(payload.order.customAttributes.find(a=>a.key==='mulch_delivery_id').value,id(9));
  assert.equal(verifyNativeOrder(nativeOrder(payload),payload).shopifyOrderId,'gid://shopify/Order/123');
});

test('v2 maps full province names to native codes without rewriting raw sealed addresses; v1 stays byte-compatible',()=>{
  for(const version of [undefined,1,2]) {
    const f=fixture(version);
    f.snapshot.input.billing.address.state='California';
    f.snapshot.input.shippingAddress.state='California';
    f.seal();
    const payload=payloadFor(f);
    assert.equal(f.snapshot.input.billing.address.state,'California');
    assert.equal(f.snapshot.input.shippingAddress.state,'California');
    assert.equal(payload.order.billingAddress.provinceCode,version===2?'CA':'California');
    assert.equal(payload.order.shippingAddress.provinceCode,version===2?'CA':'California');
    assert.equal(verifyNativeOrder(nativeOrder(payload),payload).shopifyOrderId,'gid://shopify/Order/123');
  }
});
