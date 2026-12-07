import { fail, uuid } from './security.js';
import { MERCHANT_WHOP_PARENT } from './merchant-whop.js';

const changed = () => fail('shopify_paid_order_binding_invalid', 'The original captured checkout, merchant account or Shopify binding changed. Reconcile the original payment.', 409);
const minor = value => typeof value === 'string' && /^(?:0|[1-9][0-9]{0,17})$/.test(value);
export function paidOrderBinding(value) {
  const keys = ['checkoutId', 'attemptId', 'paymentId', 'storeId', 'ownerId', 'shopDomain', 'shopId', 'accountId'];
  if (!value || Object.getPrototypeOf(value) !== Object.prototype || Object.keys(value).length !== keys.length
    || keys.some(key => !Object.hasOwn(value, key))) changed();
  const bound = Object.fromEntries(keys.map(key => [key, value[key]]));
  if (keys.some(key => typeof bound[key] !== 'string')) changed();
  for (const key of ['checkoutId', 'attemptId', 'storeId', 'ownerId']) uuid(bound[key]);
  if (!/^pay_[A-Za-z0-9]{1,100}$/.test(bound.paymentId || '') || !/^biz_[A-Za-z0-9]{1,100}$/.test(bound.accountId || '')
    || bound.accountId === MERCHANT_WHOP_PARENT || !/^gid:\/\/shopify\/Shop\/[1-9][0-9]{0,31}$/.test(bound.shopId || '')) changed();
  return Object.freeze(bound);
}

/** Existing durable facts only. No owner browser, shopper capability, cart lease,
 * KYC refresh or merchant SaaS subscription is necessary to finish a capture.
 * Every query projects identity/amount fields, never customer data or secrets.
 */
export async function assertPaidOrderBinding(reader, bound) {
  const one = async (sql, params) => {
    const result = await reader.query(sql, params);
    if (result.rows.length !== 1) changed();
    return result.rows[0];
  };
  const checkout = await one(`SELECT id,store_id,owner_id,provider,environment,parent_account_id,account_id,product_id,
    shop_id,gross_minor,tax_minor,command_hash FROM mulch_shopper_checkouts WHERE id=$1`, [bound.checkoutId]);
  if (checkout.id !== bound.checkoutId || checkout.store_id !== bound.storeId || checkout.owner_id !== bound.ownerId
    || checkout.provider !== 'whop' || checkout.environment !== 'production' || checkout.parent_account_id !== MERCHANT_WHOP_PARENT
    || checkout.account_id !== bound.accountId || checkout.shop_id !== bound.shopId || !minor(checkout.gross_minor)
    || checkout.gross_minor === '0' || !minor(checkout.tax_minor) || BigInt(checkout.tax_minor) > BigInt(checkout.gross_minor)
    || !/^[a-f0-9]{64}$/.test(checkout.command_hash || '')) changed();
  const attempt = await one(`SELECT id,store_id,command_key,request_hash,order_reference,payment_id,gross_minor,tax_minor,counted_at
    FROM mulch_fee_attempts WHERE id=$1`, [bound.attemptId]);
  if (attempt.id !== bound.attemptId || attempt.store_id !== bound.storeId || attempt.payment_id !== bound.paymentId
    || attempt.command_key !== `mulch-checkout-${bound.checkoutId}` || attempt.order_reference !== `mulch-checkout:${bound.checkoutId}`
    || attempt.request_hash !== checkout.command_hash || attempt.gross_minor !== checkout.gross_minor || attempt.tax_minor !== checkout.tax_minor
    || !attempt.counted_at || !Number.isFinite(new Date(attempt.counted_at).getTime()) || new Date(attempt.counted_at).getTime() > Date.now()) changed();
  const store = await one('SELECT id,owner_id,shop_domain FROM mulch_app_stores WHERE id=$1', [bound.storeId]);
  if (store.id !== bound.storeId || store.owner_id !== bound.ownerId || store.shop_domain !== bound.shopDomain) changed();
  const fee = await one('SELECT id,merchant_id,shop_domain,account_id,product_id FROM mulch_fee_stores WHERE id=$1', [bound.storeId]);
  if (fee.id !== bound.storeId || fee.merchant_id !== bound.ownerId || fee.shop_domain !== bound.shopDomain
    || fee.account_id !== bound.accountId || fee.product_id !== checkout.product_id) changed();
  const account = await one(`SELECT store_id,owner_id,parent_account_id,external_id,shop_domain,shop_id,account_id,state
    FROM mulch_merchant_whop_accounts WHERE store_id=$1`, [bound.storeId]);
  if (account.store_id !== bound.storeId || account.owner_id !== bound.ownerId || account.parent_account_id !== MERCHANT_WHOP_PARENT
    || account.external_id !== `mulch-store:${bound.storeId}` || account.shop_domain !== bound.shopDomain || account.shop_id !== bound.shopId
    || account.account_id !== bound.accountId || account.state !== 'bound') changed();
}
