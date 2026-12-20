import { fail, integer, object, uuid } from './security.js';

const cents = value => {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,15})$/.test(value)) {
    fail('shopper_offer_price_invalid', 'Offer prices must use canonical integer USD cents.', 409);
  }
  return BigInt(value);
};

/** Percent parsing and half-up rounding never use binary floating point. */
export function offerDiscountBasisPoints(percent) {
  const value = String(percent);
  if (!/^(?:0|[1-9][0-9]?|100)(?:\.[0-9]{1,2})?$/.test(value)) {
    fail('shopper_offer_discount_invalid', 'Offer discounts require zero to 100 percent with at most two decimal places.', 409);
  }
  const [whole, fraction = ''] = value.split('.');
  const points = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
  if (points > 10000n) fail('shopper_offer_discount_invalid', 'Offer discounts cannot exceed 100 percent.', 409);
  return Number(points);
}

export function discountedGoodsMinor(goodsMinor, basisPoints) {
  const original = cents(goodsMinor);
  integer(basisPoints, 'Discount basis points', 0, 10000);
  const discount = (original * BigInt(basisPoints) + 5000n) / 10000n;
  return { originalGoodsMinor: original.toString(), discountMinor: discount.toString(), goodsMinor: (original - discount).toString() };
}

export function offerPricingIdentity(input) {
  object(input, ['offerId', 'offerVersion'], ['offerId', 'offerVersion']);
  uuid(input.offerId);
  return { offerId: input.offerId.toLowerCase(), offerVersion: integer(input.offerVersion, 'Offer version', 1, 2147483647) };
}

/** Only called by the server-owned createWithOffer path; public checkout input
 * has no amount, discount percentage or publication fields. */
export async function resolveOwnedOfferPricing({ pool, context, input, catalog, identity }) {
  const selector = offerPricingIdentity(identity);
  const resource = (await pool.query(`SELECT * FROM mulch_app_resources
    WHERE id=$1 AND store_id=$2 AND kind IN ('subscription-rule','offer')`, [selector.offerId, context.row.id])).rows[0];
  if (!resource || resource.store_id !== context.row.id || resource.version !== selector.offerVersion
    || !['subscription-rule', 'offer'].includes(resource.kind)
    || !/^gid:\/\/shopify\/Product\/[1-9][0-9]*$/.test(resource.config?.productId || '')
    || catalog.variants.filter(v => input.items.some(i => i.variantId === v.id)).some(v => v.productId !== resource.config.productId)) {
    fail('shopper_offer_changed', 'The owned offer version or its reviewed catalog changed.', 409);
  }
  let publicationId = null;
  if (resource.kind === 'subscription-rule') {
    if (context.row.plan !== 'premium' || resource.status !== 'active') {
      fail('shopper_offer_unpublished', 'The current Premium subscription offer must be explicitly published.', 409);
    }
  } else {
    const records = (await pool.query(`SELECT * FROM mulch_customer_upsell_publications
      WHERE store_id=$1 AND offer_id=$2 AND offer_version=$3 AND enabled=true AND kind='post_purchase'`,
    [context.row.id, selector.offerId, selector.offerVersion])).rows;
    const publication = records[0];
    if (records.length !== 1 || publication.owner_id !== context.row.owner_id
      || publication.account_id !== context.binding.accountId || publication.shop_id !== context.binding.shopId
      || publication.shop_domain !== context.binding.shopDomain || input.items.length !== 1
      || publication.terms?.variantId !== input.items[0].variantId || publication.terms?.quantity !== input.items[0].quantity
      || publication.terms?.productId !== resource.config.productId
      || String(publication.terms?.discountPercent) !== String(resource.config.discountPercent)
      || publication.terms?.unitPriceMinor !== catalog.variants.find(v => v.id === input.items[0].variantId)?.priceMinor) {
      fail('shopper_offer_unpublished', 'A current exact-store offer publication must match the reviewed item and price.', 409);
    }
    publicationId = publication.id;
  }
  const basisPoints = offerDiscountBasisPoints(resource.config.discountPercent);
  return { ...selector, kind: resource.kind, publicationId, productId: resource.config.productId, basisPoints,
    resourceConfig: resource.config };
}
