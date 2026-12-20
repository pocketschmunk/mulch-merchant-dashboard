import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { discountedGoodsMinor, offerDiscountBasisPoints, offerPricingIdentity, resolveOwnedOfferPricing } from '../src/shopper-offer-pricing.js';

test('discount arithmetic uses exact basis points and aggregate half-up rounding', () => {
  assert.equal(offerDiscountBasisPoints(12.34), 1234);
  assert.equal(offerDiscountBasisPoints('0.01'), 1);
  assert.equal(offerDiscountBasisPoints('100'), 10000);
  assert.deepEqual(discountedGoodsMinor('1001', 5000), { originalGoodsMinor:'1001', discountMinor:'501', goodsMinor:'500' });
  assert.deepEqual(discountedGoodsMinor('9999999999999999', 10000), { originalGoodsMinor:'9999999999999999', discountMinor:'9999999999999999', goodsMinor:'0' });
  for (const value of ['01', '-1', '100.01', '1e2', '1.234', NaN, Infinity]) assert.throws(() => offerDiscountBasisPoints(value));
  for (const value of ['01', '-1', '1.0', 100, '10000000000000000']) assert.throws(() => discountedGoodsMinor(value, 100));
  assert.throws(() => discountedGoodsMinor('100', 10001));
});

test('pricing selectors reject buyer prices and arbitrary discount claims', () => {
  const offerId=randomUUID();
  assert.deepEqual(offerPricingIdentity({offerId,offerVersion:1}),{offerId,offerVersion:1});
  for (const value of [{offerId,offerVersion:1,discountPercent:90},{offerId,offerVersion:0},{offerId:'foreign',offerVersion:1}]) assert.throws(() => offerPricingIdentity(value));
});

function fixture() {
  const offerId=randomUUID(), storeId=randomUUID(), ownerId=randomUUID();
  const context={row:{id:storeId,owner_id:ownerId,plan:'premium'},binding:{accountId:'biz_Fixture',shopId:'gid://shopify/Shop/1',shopDomain:'fixture.myshopify.com'}};
  const resource={id:offerId,store_id:storeId,version:1,status:'active',kind:'subscription-rule',config:{productId:'gid://shopify/Product/1',discountPercent:10}};
  const input={items:[{variantId:'gid://shopify/ProductVariant/1',quantity:2}]};
  const catalog={variants:[{id:input.items[0].variantId,productId:resource.config.productId,priceMinor:'1000'}]};
  const pool={async query(){return{rows:[structuredClone(resource)]};}};
  return {resource,context,input,catalog,pool,identity:{offerId,offerVersion:1}};
}

test('only current owned published Premium subscription terms may price a discount',async()=>{
  const f=fixture(), result=await resolveOwnedOfferPricing(f);
  assert.equal(result.basisPoints,1000);assert.equal(result.offerId,f.resource.id);
  for (const change of [f=>{f.resource.store_id=randomUUID();},f=>{f.resource.version=2;},f=>{f.resource.status='draft';},f=>{f.context.row.plan='standard';},f=>{f.catalog.variants[0].productId='gid://shopify/Product/2';}]) {
    const f=fixture();change(f);await assert.rejects(()=>resolveOwnedOfferPricing(f));
  }
});

test('postpurchase discounts require the exact publication binding and reviewed quantity/price',async()=>{
  const f=fixture();f.resource.kind='offer';
  const publication={id:randomUUID(),owner_id:f.context.row.owner_id,...{account_id:f.context.binding.accountId,shop_id:f.context.binding.shopId,shop_domain:f.context.binding.shopDomain},
    terms:{productId:f.resource.config.productId,variantId:f.input.items[0].variantId,quantity:2,unitPriceMinor:'1000',discountPercent:10}};
  f.pool.query=async sql=>({rows:[structuredClone(sql.includes('mulch_customer_upsell_publications')?publication:f.resource)]});
  assert.equal((await resolveOwnedOfferPricing(f)).publicationId,publication.id);
  publication.account_id='biz_Foreign';await assert.rejects(()=>resolveOwnedOfferPricing(f));
});
