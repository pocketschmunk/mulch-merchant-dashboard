import { isDeepStrictEqual } from 'node:util';
import { fail, object, integer } from './security.js';
import { minor, moneyMinor } from '@mulch/merchant-fees/src/policy.js';
import { paidOrderBinding, assertPaidOrderBinding } from './shopify-paid-order-access.js';
import { TEST_SHOP } from './shopify-security.js';

/** Official 2026-10 contracts checked 2026-12-20 (no production execution):
 * https://shopify.dev/docs/api/admin-graphql/2026-10/mutations/refundCreate
 * https://shopify.dev/docs/api/admin-graphql/2026-10/input-objects/OrderTransactionInput
 * https://shopify.dev/docs/api/admin-graphql/2026-10/input-objects/RefundInput
 * https://shopify.dev/docs/api/admin-graphql/2026-10/objects/OrderTransaction
 * https://shopify.dev/docs/api/admin-graphql/2026-10/objects/Refund
 * https://shopify.dev/docs/api/admin-graphql/2026-10/objects/Order
 * https://shopify.dev/docs/api/admin-graphql/2026-10/objects/RefundLineItem
 * https://shopify.dev/docs/api/admin-graphql/2026-10/objects/RefundShippingLine
 * Mulch's original SALE gateway is exactly 'Whop' (shopper-order-contract.js).
 * A label is NOT proof of a configured manual/no-transfer payment gateway.
 * RefundInput has no already-issued-external-payment/no-transfer switch.
 * Therefore this provider NEVER invokes refundCreate, even for transactions:[].
 * Only already-existing, successful, manual-gateway monetary records qualify.
 */
export const CUSTOMER_REFUND_SHOPIFY_VERSION = '2026-10';
export const refundGid = (kind, value) => typeof value === 'string' && new RegExp(`^gid://shopify/${kind}/[1-9][0-9]{0,31}$`).test(value);
const mismatch = () => fail('customer_refund_evidence_mismatch', 'Original payment, refund or order evidence does not match. No native write was authorized.', 409);
const unavailable = () => fail('customer_refunds_unavailable', 'Refund reconciliation is unavailable. No refund or payment was issued.', 503);
export const NATIVE_FINANCIAL_BLOCKER = 'Shopify 2026-10 refundCreate has no documented already-issued external refund switch for the original Whop gateway. A monetary gateway transaction may initiate another refund. No Shopify refund was created; an independently existing, successful manual-gateway monetary refund is required.';
export function refuseCustomerRefundMutation() { fail('customer_refund_native_financial_posting_unsupported', NATIVE_FINANCIAL_BLOCKER, 409); }
// Compatibility export for callers of the retired zero-money recorder. Inert,
// including injected transports: there is intentionally no native write seam.
export function createCustomerRefundNativeRecorder() {
  return Object.freeze({ recordExternalRefund: async () => refuseCustomerRefundMutation() });
}
const cents = value => { try { return minor(value); } catch { mismatch(); } };
export function refundNativeMoney(set) {
  const read = value => { try { return moneyMinor({ amount: value?.amount, currency: value?.currencyCode?.toLowerCase(), decimals: 2 }); } catch { mismatch(); } };
  const shop = read(set?.shopMoney), presentment = read(set?.presentmentMoney);
  if (shop !== presentment) mismatch(); return shop;
}
const MONEY_FIELDS = 'shopMoney { amount currencyCode } presentmentMoney { amount currencyCode }';
const TRANSACTION_FIELDS = `id kind status gateway authorizationCode manualPaymentGateway test amountSet { ${MONEY_FIELDS} } parentTransaction { id }`;
export const CUSTOMER_REFUND_ORDER_QUERY = `query MulchCustomerRefundFinancialOrder($id: ID!) {
  shop { id myshopifyDomain plan { partnerDevelopment } }
  order(id: $id) { id sourceIdentifier tags customAttributes { key value } test cancelledAt currencyCode presentmentCurrencyCode
    totalPriceSet { ${MONEY_FIELDS} } totalTaxSet { ${MONEY_FIELDS} }
    totalReceivedSet { ${MONEY_FIELDS} } totalRefundedSet { ${MONEY_FIELDS} } netPaymentSet { ${MONEY_FIELDS} }
    transactions(first: 250) { ${TRANSACTION_FIELDS} } transactionsCount { count precision }
    lineItems(first: 100) { pageInfo { hasNextPage } nodes { id quantity } }
    refunds { id order { id } totalRefundedSet { ${MONEY_FIELDS} }
      transactions(first: 250) { pageInfo { hasNextPage } nodes { ${TRANSACTION_FIELDS} } }
      refundLineItems(first: 100) { pageInfo { hasNextPage } nodes { lineItem { id } quantity restockType restocked
        subtotalSet { ${MONEY_FIELDS} } totalTaxSet { ${MONEY_FIELDS} } } }
      refundShippingLines(first: 100) { pageInfo { hasNextPage } nodes { id subtotalAmountSet { ${MONEY_FIELDS} } taxAmountSet { ${MONEY_FIELDS} } } }
    }
  }
}`;
function nodes(connection, maximum) {
  if (connection?.pageInfo?.hasNextPage !== false || !Array.isArray(connection.nodes) || connection.nodes.length > maximum) mismatch();
  return connection.nodes;
}
export function verifyCustomerRefundFinancialProof(data, binding, attempt, orderId, refundedMinor) {
  const order = data?.order, gross = cents(attempt.gross_minor);
  if (data?.errors || data?.shop?.id !== binding.shopId || data?.shop?.myshopifyDomain !== binding.shopDomain
    || data?.shop?.plan?.partnerDevelopment !== false || binding.shopDomain === TEST_SHOP || !order || order.id !== orderId
    || order.test !== false || order.cancelledAt !== null || order.currencyCode !== 'USD' || order.presentmentCurrencyCode !== 'USD'
    || order.sourceIdentifier !== `mulch-checkout:${binding.checkoutId}` || !order.tags?.includes(`mulch-checkout-${binding.checkoutId}`)
    || refundNativeMoney(order.totalPriceSet) !== gross || refundNativeMoney(order.totalTaxSet) !== cents(attempt.tax_minor)
    || refundNativeMoney(order.totalReceivedSet) !== gross) mismatch();
  if (!Array.isArray(order.customAttributes)) mismatch();
  for (const [key, value] of Object.entries({ mulch_checkout_id: binding.checkoutId, mulch_attempt_id: binding.attemptId,
    mulch_payment_id: binding.paymentId, mulch_store_id: binding.storeId, mulch_account_id: binding.accountId, mulch_shop_id: binding.shopId })) {
    if (order.customAttributes.filter(a => a.key === key).length !== 1 || order.customAttributes.find(a => a.key === key)?.value !== value) mismatch();
  }
  if (!Array.isArray(order.transactions) || order.transactions.length > 250 || order.transactionsCount?.precision !== 'EXACT'
    || order.transactionsCount.count !== order.transactions.length || !Array.isArray(order.refunds) || order.refunds.length > 1000) mismatch();
  const sales = order.transactions.filter(t => ['SALE', 'CAPTURE'].includes(t.kind));
  if (sales.length !== 1) mismatch();
  const sale = sales[0];
  if (!refundGid('OrderTransaction', sale.id) || sale.kind !== 'SALE' || sale.status !== 'SUCCESS' || sale.gateway !== 'Whop'
    || sale.authorizationCode !== binding.paymentId || sale.test !== false || refundNativeMoney(sale.amountSet) !== gross) mismatch();
  if (sale.manualPaymentGateway !== true) fail('customer_refund_native_gateway_unverified', 'The original Whop SALE is not independently verified by Shopify as a manual payment gateway. No native refund was created.', 409);
  const transactions = new Map(); let transactionTotal = 0n;
  for (const t of order.transactions) {
    if (!refundGid('OrderTransaction', t.id) || transactions.has(t.id)) mismatch(); transactions.set(t.id, t);
    if (t.id === sale.id) continue;
    if (t.kind !== 'REFUND' || t.status !== 'SUCCESS' || t.gateway !== 'Whop' || t.manualPaymentGateway !== true
      || t.test !== false || t.parentTransaction?.id !== sale.id || refundNativeMoney(t.amountSet) <= 0n) mismatch();
    transactionTotal += refundNativeMoney(t.amountSet);
  }
  const total = refundNativeMoney(order.totalRefundedSet);
  if (total !== transactionTotal || total > gross || total > cents(refundedMinor) || refundNativeMoney(order.netPaymentSet) !== gross - total) mismatch();
  const lines = new Map();
  for (const line of nodes(order.lineItems, 100)) {
    if (!refundGid('LineItem', line.id) || lines.has(line.id) || !Number.isSafeInteger(line.quantity) || line.quantity < 1) mismatch();
    lines.set(line.id, line);
  }
  const refunds = new Map(), seenTransactions = new Set(); let refundTotal = 0n;
  for (const refund of order.refunds) {
    if (!refundGid('Refund', refund.id) || refund.order?.id !== orderId || refunds.has(refund.id)) mismatch();
    const amount = refundNativeMoney(refund.totalRefundedSet); let actual = 0n;
    const refundTransactions = nodes(refund.transactions, 250);
    for (const t of refundTransactions) {
      const original = transactions.get(t.id);
      if (t.kind !== 'REFUND' || !original || seenTransactions.has(t.id) || !isDeepStrictEqual(original, t)) mismatch();
      seenTransactions.add(t.id); actual += refundNativeMoney(t.amountSet);
    }
    if (amount !== actual) mismatch(); refundTotal += amount;
    refunds.set(refund.id, { refund, amountMinor: amount.toString(), transactions: refundTransactions });
  }
  if (refundTotal !== total || seenTransactions.size !== transactions.size - 1) mismatch();
  return { order, lines, refunds, originalTransactionId: sale.id, orderRefundedMinor: total.toString() };
}
export function verifyCustomerRefundFinancialAllocation(input, refund, native, prior) {
  if (!Array.isArray(input.lines) || input.lines.length > 100) mismatch();
  const seen = new Set(), lines = input.lines.map(line => {
    object(line, ['lineItemId', 'quantity'], ['lineItemId', 'quantity']);
    if (!refundGid('LineItem', line.lineItemId) || seen.has(line.lineItemId)) mismatch(); seen.add(line.lineItemId);
    integer(line.quantity, 'Refund quantity', 1, 100000);
    const original = native.lines.get(line.lineItemId);
    if (!original || line.quantity > original.quantity) mismatch(); return { ...line };
  }).sort((a,b) => a.lineItemId.localeCompare(b.lineItemId));
  const amounts = Object.fromEntries(['goodsMinor','taxMinor','shippingMinor','otherMinor'].map(k => [k, cents(input[k]).toString()]));
  if (Object.values(amounts).reduce((n,v) => n + cents(v), 0n) !== cents(refund.amountMinor) || cents(refund.amountMinor) <= 0n) mismatch();
  const nativeLines = nodes(refund.refund.refundLineItems, 100), shipping = nodes(refund.refund.refundShippingLines, 100);
  let goods = 0n, tax = 0n, shippingMinor = 0n;
  const actual = nativeLines.map(l => {
    if (l.restockType !== 'NO_RESTOCK' || l.restocked !== false) fail('customer_refund_restock_not_authorized', 'Only independently existing NO_RESTOCK refund lines qualify. Inventory changes are not authorized.', 409);
    goods += refundNativeMoney(l.subtotalSet); tax += refundNativeMoney(l.totalTaxSet);
    return { lineItemId: l.lineItem?.id, quantity: l.quantity };
  }).sort((a,b) => String(a.lineItemId).localeCompare(String(b.lineItemId)));
  for (const s of shipping) { shippingMinor += refundNativeMoney(s.subtotalAmountSet); tax += refundNativeMoney(s.taxAmountSet); }
  if (!isDeepStrictEqual(actual, lines) || goods !== cents(amounts.goodsMinor) || tax !== cents(amounts.taxMinor)
    || shippingMinor !== cents(amounts.shippingMinor)) mismatch();
  const allocations = { lines, ...amounts };
  for (const line of lines) {
    const used = prior.reduce((n,r) => n + (r.allocations.lines.find(l => l.lineItemId === line.lineItemId)?.quantity ?? 0), 0);
    if (used + line.quantity > native.lines.get(line.lineItemId).quantity) mismatch();
  }
  if (prior.reduce((n,r) => n + cents(String(r.amount_minor)), cents(refund.amountMinor)) > refundNativeMoney(native.order.totalPriceSet)
    || prior.reduce((n,r) => n + cents(r.allocations.taxMinor), tax) > refundNativeMoney(native.order.totalTaxSet)) mismatch();
  return allocations;
}
/** Reuse the actual existing token-confined connection API. No SDK, decrypted
 * token, generic mutation transport or new OAuth resolver is introduced. */
export function createCustomerRefundShopifyAdapter({ pool, models, shopify, env = {} } = {}) {
  return Object.freeze({ async withCustomerRefundOwnership(value, intent, work) {
    if (env.MULCH_CUSTOMER_REFUND_RECONCILIATION_ENABLED !== 'true' || typeof shopify?.withPaidOrderOwnership !== 'function'
      || typeof models?.storeRow !== 'function' || typeof work !== 'function') unavailable();
    const bound = paidOrderBinding(value);
    if (intent?.actorId !== bound.ownerId || intent.confirmed !== true || !/^rf_[A-Za-z0-9]{1,100}$/.test(intent.refundId || '')
      || !refundGid('Order', intent.orderId) || intent.inventoryPolicy !== 'no_restock' || intent.moneyMovement !== false) mismatch();
    return shopify.withPaidOrderOwnership(bound, async native => {
      if (!native || native.shop !== bound.shopDomain || native.shopId !== bound.shopId || native.shop === TEST_SHOP
        || typeof native.read !== 'function' || !Number.isFinite(native.deadline)) mismatch();
      let active = true, reads = 0;
      const check = async () => {
        if (!active || native.deadline <= Date.now()) unavailable(); await assertPaidOrderBinding(pool, bound);
        const row = await models.storeRow(intent.actorId, bound.storeId);
        if (row.id !== bound.storeId || row.owner_id !== bound.ownerId || row.shop_domain !== bound.shopDomain || row.consent !== true) mismatch();
        if (!active || native.deadline <= Date.now()) unavailable();
      };
      try {
        await check();
        return await work(Object.freeze({ shop: native.shop, shopId: native.shopId, deadline: native.deadline,
          read: async (query, variables) => {
            if (query !== CUSTOMER_REFUND_ORDER_QUERY || !isDeepStrictEqual(variables, { id: intent.orderId }) || ++reads > 3) mismatch();
            await check(); const data = await native.read(query, variables); await check(); return data;
          } }));
      } finally { active = false; }
    });
  } });
}
