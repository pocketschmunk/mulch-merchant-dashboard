import { createHash } from 'node:crypto';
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
 * A native manualPaymentGateway=true original SALE permits manual accounting;
 * nonmanual gateways NEVER qualify. transactions:[] is NOT monetary posting.
 * Manual payments: https://help.shopify.com/en/manual/payments/manual-payments
 * External recording: https://help.shopify.com/en/manual/payments/shopify-payments/refunds-troubleshooting
 * Required directive: https://shopify.dev/docs/api/usage/idempotent-requests
 */
export const CUSTOMER_REFUND_SHOPIFY_VERSION = '2026-10';
export const refundGid = (kind, value) => typeof value === 'string' && new RegExp(`^gid://shopify/${kind}/[1-9][0-9]{0,31}$`).test(value);
const mismatch = () => fail('customer_refund_evidence_mismatch', 'Original payment, refund or order evidence does not match. No native write was authorized.', 409);
const unavailable = () => fail('customer_refunds_unavailable', 'Refund reconciliation is unavailable. No refund or payment was issued.', 503);
export const NATIVE_FINANCIAL_BLOCKER = 'A nonmanual monetary gateway transaction may initiate another refund. Posting requires Shopify native manualPaymentGateway=true on the exact original Whop SALE, confirmed Whop refund evidence and a durable one-write intent. Otherwise only independently existing monetary records may be reconciled.';
export function refuseCustomerRefundMutation() { fail('customer_refund_native_financial_posting_unsupported', NATIVE_FINANCIAL_BLOCKER, 409); }
// No generic graphql seam. An absent token-confined runtime remains inert.
export function createCustomerRefundNativeRecorder(options = {}) {
  if (!options.shop || !options.accessToken || !options.checkOwnership) {
    return Object.freeze({ recordExternalRefund: async () => refuseCustomerRefundMutation() });
  }
  return Object.freeze({ recordExternalRefund: command => recordManualRefund(options, command) });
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
  order(id: $id) { id taxesIncluded sourceIdentifier tags customAttributes { key value } test cancelledAt currencyCode presentmentCurrencyCode
    totalPriceSet { ${MONEY_FIELDS} } totalTaxSet { ${MONEY_FIELDS} }
    totalReceivedSet { ${MONEY_FIELDS} } totalRefundedSet { ${MONEY_FIELDS} } netPaymentSet { ${MONEY_FIELDS} }
    transactions(first: 50) { ${TRANSACTION_FIELDS} } transactionsCount { count precision }
    lineItems(first: 50) { pageInfo { hasNextPage } nodes { id quantity } }
    refunds { id order { id } totalRefundedSet { ${MONEY_FIELDS} }
      transactions(first: 10) { pageInfo { hasNextPage } nodes { ${TRANSACTION_FIELDS} } }
      refundLineItems(first: 25) { pageInfo { hasNextPage } nodes { lineItem { id } quantity restockType restocked
        subtotalSet { ${MONEY_FIELDS} } totalTaxSet { ${MONEY_FIELDS} } } }
      refundShippingLines(first: 5) { pageInfo { hasNextPage } nodes { id subtotalAmountSet { ${MONEY_FIELDS} } taxAmountSet { ${MONEY_FIELDS} } } }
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
    || typeof order.taxesIncluded !== 'boolean'
    || order.sourceIdentifier !== `mulch-checkout:${binding.checkoutId}` || !order.tags?.includes(`mulch-checkout-${binding.checkoutId}`)
    || refundNativeMoney(order.totalPriceSet) !== gross || refundNativeMoney(order.totalTaxSet) !== cents(attempt.tax_minor)
    || refundNativeMoney(order.totalReceivedSet) !== gross) mismatch();
  if (!Array.isArray(order.customAttributes)) mismatch();
  for (const [key, value] of Object.entries({ mulch_checkout_id: binding.checkoutId, mulch_attempt_id: binding.attemptId,
    mulch_payment_id: binding.paymentId, mulch_store_id: binding.storeId, mulch_account_id: binding.accountId, mulch_shop_id: binding.shopId })) {
    if (order.customAttributes.filter(a => a.key === key).length !== 1 || order.customAttributes.find(a => a.key === key)?.value !== value) mismatch();
  }
  if (!Array.isArray(order.transactions) || order.transactions.length > 50 || order.transactionsCount?.precision !== 'EXACT'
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
  for (const line of nodes(order.lineItems, 50)) {
    if (!refundGid('LineItem', line.id) || lines.has(line.id) || !Number.isSafeInteger(line.quantity) || line.quantity < 1) mismatch();
    lines.set(line.id, line);
  }
  const refunds = new Map(), seenTransactions = new Set(); let refundTotal = 0n;
  for (const refund of order.refunds) {
    if (!refundGid('Refund', refund.id) || refund.order?.id !== orderId || refunds.has(refund.id)) mismatch();
    const amount = refundNativeMoney(refund.totalRefundedSet); let actual = 0n;
    const refundTransactions = nodes(refund.transactions, 10);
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
// Order.taxesIncluded is the native Boolean! field, not an inferred tax rate or
// caller preference. Keep the exact tax separate, removing it once from inclusive
// line/shipping subtotals. Reject each negative component, never net them together.
function exclusiveRefundComponent(subtotalSet, taxSet, taxesIncluded) {
  if (typeof taxesIncluded !== 'boolean') mismatch();
  const tax = refundNativeMoney(taxSet), subtotal = refundNativeMoney(subtotalSet);
  const amount = subtotal - (taxesIncluded ? tax : 0n);
  if (amount < 0n) mismatch();
  return { amount, tax };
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
  const nativeLines = nodes(refund.refund.refundLineItems, 25), shipping = nodes(refund.refund.refundShippingLines, 5);
  if (typeof native.order.taxesIncluded !== 'boolean') mismatch();
  let goods = 0n, tax = 0n, shippingMinor = 0n;
  const actual = nativeLines.map(l => {
    if (l.restockType !== 'NO_RESTOCK' || l.restocked !== false) fail('customer_refund_restock_not_authorized', 'Only independently existing NO_RESTOCK refund lines qualify. Inventory changes are not authorized.', 409);
    const component = exclusiveRefundComponent(l.subtotalSet, l.totalTaxSet, native.order.taxesIncluded);
    goods += component.amount; tax += component.tax;
    return { lineItemId: l.lineItem?.id, quantity: l.quantity };
  }).sort((a,b) => String(a.lineItemId).localeCompare(String(b.lineItemId)));
  for (const s of shipping) {
    const component = exclusiveRefundComponent(s.subtotalAmountSet, s.taxAmountSet, native.order.taxesIncluded);
    shippingMinor += component.amount; tax += component.tax;
  }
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
      let active = true, reads = 0, mutationUsed = false;
      const check = async () => {
        if (!active || native.deadline <= Date.now()) unavailable(); await assertPaidOrderBinding(pool, bound);
        const row = await models.storeRow(intent.actorId, bound.storeId);
        if (row.id !== bound.storeId || row.owner_id !== bound.ownerId || row.shop_domain !== bound.shopDomain || row.consent !== true) mismatch();
        if (!active || native.deadline <= Date.now()) unavailable();
      };
      try {
        await check();
        return await work(Object.freeze({ shop: native.shop, shopId: native.shopId, deadline: native.deadline,
          ...(typeof native.recordExternalRefund === 'function' ? { recordExternalRefund: async command => {
            if (mutationUsed || command?.binding?.ownerId !== intent.actorId || command?.refund?.id !== intent.refundId
              || command?.payload?.input?.orderId !== intent.orderId || !isDeepStrictEqual(command.binding, bound)) mismatch();
            mutationUsed = true; await check(); return native.recordExternalRefund(command);
          } } : {}),
          read: async (query, variables) => {
            if (++reads > 8 || ![CUSTOMER_REFUND_ORDER_QUERY, CUSTOMER_REFUND_POSTING_QUERY].includes(query)
              || variables?.id !== intent.orderId) mismatch();
            if (query === CUSTOMER_REFUND_ORDER_QUERY && !isDeepStrictEqual(variables, { id: intent.orderId })) mismatch();
            if (query === CUSTOMER_REFUND_POSTING_QUERY) postingVariables(variables);
            await check(); const data = await native.read(query, variables); await check(); return data;
          } }));
      } finally { active = false; }
    });
  } });
}

// Posting adds native suggestions while retaining the same explicit order tax mode.
export const CUSTOMER_REFUND_POSTING_QUERY = CUSTOMER_REFUND_ORDER_QUERY
  .replace('($id: ID!)', '($id: ID!, $lines: [RefundLineItemInput!]!, $shipping: Money!)')
  .replace('order(id: $id) { id', `order(id: $id) { subtotalPriceSet { ${MONEY_FIELDS} }
    totalShippingPriceSet { ${MONEY_FIELDS} }
    suggestedRefund(refundLineItems: $lines, shippingAmount: $shipping, refundShipping: false) {
      amountSet { ${MONEY_FIELDS} } totalTaxSet { ${MONEY_FIELDS} }
      maximumRefundableSet { ${MONEY_FIELDS} }
      refundLineItems { lineItem { id } quantity restockType restocked subtotalSet { ${MONEY_FIELDS} } totalTaxSet { ${MONEY_FIELDS} } }
      shipping { amountSet { ${MONEY_FIELDS} } taxSet { ${MONEY_FIELDS} } }
    } id`)
  .replace('refunds { id order', 'refunds { id note order');
const decimal = value => { const n = cents(value); return `${n / 100n}.${String(n % 100n).padStart(2, '0')}`; };
export const customerRefundReference = (binding, refundId) => `mulch-whop-refund:${binding.storeId}:${refundId}`;
export function customerRefundPostingVariables(orderId, allocations) {
  return { id: orderId, lines: allocations.lines.map(l => ({ ...l, restockType: 'NO_RESTOCK' })), shipping: decimal(allocations.shippingMinor) };
}
export function customerRefundInclusiveShippingVariables(variables, native, allocations) {
  if (native.order.taxesIncluded !== true || cents(allocations.shippingMinor) === 0n) return variables;
  const gross = refundNativeMoney(native.order.suggestedRefund.shipping.amountSet), tax = refundNativeMoney(native.order.suggestedRefund.shipping.taxSet);
  const net = gross - tax, desired = cents(allocations.shippingMinor);
  if (net === desired) return variables;
  if (net <= 0n) mismatch();
  // This is only a candidate input. A second native suggestion MUST match every
  // component exactly; rounded/nonproportional taxes are never approximated.
  const candidate = (desired * gross + net / 2n) / net;
  if (candidate > refundNativeMoney(native.order.totalShippingPriceSet)) mismatch();
  return { ...variables, shipping: decimal(candidate.toString()) };
}
function postingVariables(value) {
  object(value, ['id','lines','shipping'], ['id','lines','shipping']);
  if (!refundGid('Order', value.id) || !Array.isArray(value.lines) || value.lines.length > 100
    || typeof value.shipping !== 'string' || !/^(0|[1-9][0-9]{0,15})\.[0-9]{2}$/.test(value.shipping)) mismatch();
  const seen = new Set();
  for (const l of value.lines) {
    object(l, ['lineItemId','quantity','restockType'], ['lineItemId','quantity','restockType']);
    if (!refundGid('LineItem', l.lineItemId) || seen.has(l.lineItemId) || l.restockType !== 'NO_RESTOCK') mismatch();
    seen.add(l.lineItemId); integer(l.quantity, 'Refund quantity', 1, 100000);
  }
}
// A command's identity is independent of line order, never of line contents.
// Reject unknown fields and malformed/duplicate lines before copying or sorting.
export function customerRefundCommandAllocation(input, refund) {
  const keys = ['lines','goodsMinor','taxMinor','shippingMinor','otherMinor'];
  object(input, keys, keys);
  if (!Array.isArray(input.lines) || input.lines.length > 100) mismatch();
  const seen = new Set(), lines = Array.from(input.lines, l => {
    object(l, ['lineItemId','quantity'], ['lineItemId','quantity']);
    if (!refundGid('LineItem', l.lineItemId) || seen.has(l.lineItemId)) mismatch();
    seen.add(l.lineItemId); integer(l.quantity, 'Refund quantity', 1, 100000); return { ...l };
  }).sort((a,b) => a.lineItemId.localeCompare(b.lineItemId));
  const amounts = Object.fromEntries(['goodsMinor','taxMinor','shippingMinor','otherMinor'].map(k => [k, cents(input[k]).toString()]));
  if (Object.values(amounts).reduce((n,v) => n + cents(v), 0n) !== cents(refund.amountMinor) || cents(refund.amountMinor) <= 0n) mismatch();
  return { lines, ...amounts };
}
export function customerRefundPostingAllocation(input, refund, native) {
  const { lines, ...amounts } = customerRefundCommandAllocation(input, refund);
  if (lines.some(l => !native.lines.has(l.lineItemId))) mismatch();
  if (typeof native.order.taxesIncluded !== 'boolean') mismatch();
  const suggestion = native.order.suggestedRefund;
  if (!suggestion || !Array.isArray(suggestion.refundLineItems) || suggestion.refundLineItems.length > 100) mismatch();
  let goods = 0n, tax = 0n;
  const actual = suggestion.refundLineItems.map(l => {
    if (l.restockType !== 'NO_RESTOCK' || l.restocked !== false) mismatch();
    const component = exclusiveRefundComponent(l.subtotalSet, l.totalTaxSet, native.order.taxesIncluded);
    goods += component.amount; tax += component.tax;
    return { lineItemId: l.lineItem?.id, quantity: l.quantity };
  }).sort((a,b) => String(a.lineItemId).localeCompare(String(b.lineItemId)));
  const { amount: shipping, tax: shippingTax } = exclusiveRefundComponent(suggestion.shipping?.amountSet,
    suggestion.shipping?.taxSet, native.order.taxesIncluded);
  tax += shippingTax;
  if (goods < 0n || shipping < 0n || !isDeepStrictEqual(lines, actual) || goods !== cents(amounts.goodsMinor)
    || tax !== cents(amounts.taxMinor) || shipping !== cents(amounts.shippingMinor)
    || refundNativeMoney(suggestion.totalTaxSet) !== tax || refundNativeMoney(suggestion.amountSet) !== goods + tax + shipping
    || cents(refund.amountMinor) > refundNativeMoney(suggestion.maximumRefundableSet)) mismatch();
  const used = { goods: 0n, tax: 0n, shipping: 0n, quantities: new Map() };
  for (const existing of native.refunds.values()) {
    const existingLines = new Set();
    for (const l of nodes(existing.refund.refundLineItems, 25)) {
      if (!native.lines.has(l.lineItem?.id) || existingLines.has(l.lineItem.id)) mismatch();
      existingLines.add(l.lineItem.id); integer(l.quantity, 'Previously refunded quantity', 1, 100000);
      const component = exclusiveRefundComponent(l.subtotalSet, l.totalTaxSet, native.order.taxesIncluded);
      used.tax += component.tax; used.goods += component.amount;
      used.quantities.set(l.lineItem?.id, (used.quantities.get(l.lineItem?.id) ?? 0) + l.quantity);
    }
    for (const s of nodes(existing.refund.refundShippingLines, 5)) {
      const component = exclusiveRefundComponent(s.subtotalAmountSet, s.taxAmountSet, native.order.taxesIncluded);
      used.tax += component.tax; used.shipping += component.amount;
    }
  }
  for (const [id, quantity] of used.quantities) if (quantity > native.lines.get(id).quantity) mismatch();
  if (used.goods < 0n || used.shipping < 0n) mismatch();
  for (const l of lines) if ((used.quantities.get(l.lineItemId) ?? 0) + l.quantity > native.lines.get(l.lineItemId).quantity) mismatch();
  // Component bounds supplement the original monetary/Whop cumulative bounds.
  if (used.tax + tax > refundNativeMoney(native.order.totalTaxSet)
    || used.goods + goods > refundNativeMoney(native.order.subtotalPriceSet)
    || used.shipping + shipping > refundNativeMoney(native.order.totalShippingPriceSet)) mismatch();
  return { lines, ...amounts };
}
export function buildCustomerRefundPostingPayload(binding, orderId, saleId, refund, allocations, native) {
  paidOrderBinding(binding);
  if (!refundGid('Order', orderId) || !refundGid('OrderTransaction', saleId) || !/^rf_[A-Za-z0-9]{1,100}$/.test(refund?.id || '')
    || refund.status !== 'succeeded' || refund.networkInitiated !== false || refund.paymentId !== binding.paymentId
    || refund.accountId !== binding.accountId || cents(refund.amountMinor) <= 0n) mismatch();
  const reference = customerRefundReference(binding, refund.id);
  return { key: createHash('sha256').update(`mulch-refund-post-v1:${binding.shopId}:${orderId}:${reference}`).digest('hex'), input: {
    orderId, currency: 'USD', notify: false, allowOverRefunding: false, note: reference,
    processedAt: refund.processedAt,
    refundLineItems: allocations.lines.map(l => ({ ...l, restockType: 'NO_RESTOCK' })),
    ...(cents(allocations.shippingMinor) > 0n ? { shipping: { amount: decimal(native?.order?.taxesIncluded === true
      ? (cents(allocations.shippingMinor) + refundNativeMoney(native.order.suggestedRefund.shipping.taxSet)).toString() : allocations.shippingMinor) } } : {}),
    transactions: [{ orderId, parentId: saleId, kind: 'REFUND', gateway: 'Whop', amount: decimal(refund.amountMinor) }]
  } };
}
export function findCustomerRefundPosting(native, reference) {
  const found = [...native.refunds.values()].filter(r => r.refund.note === reference);
  if (found.length > 1) mismatch(); return found[0];
}
export function verifyCustomerRefundPostedAllocation(allocations, selected, native) {
  // Reconciliation and posting verify the same untouched independent native proof.
  verifyCustomerRefundFinancialAllocation(allocations, selected, native, []);
  if (selected.amountMinor !== Object.values(allocations).filter(v => typeof v === 'string').reduce((n,v) => n + cents(v), 0n).toString()) mismatch();
  return allocations;
}
export const CUSTOMER_REFUND_CREATE_MUTATION = `mutation MulchRecordExternalManualRefund($input: RefundInput!, $key: String!) {
  refundCreate(input: $input) @idempotent(key: $key) { refund { id } userErrors { field message } }
}`;
async function recordManualRefund({ shop, accessToken, deadline, checkOwnership, fetcher = fetch }, command) {
  const unknown = () => fail('customer_refund_native_outcome_unknown', 'Shopify posting outcome is unknown. Reconcile the immutable reference by read only; never repeat the write.', 409);
  object(command, ['binding','attempt','refund','allocations','payload','refundedMinor'], ['binding','attempt','refund','allocations','payload','refundedMinor']);
  const binding = paidOrderBinding(command.binding);
  if (shop !== binding.shopDomain || shop === TEST_SHOP || !/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shop)
    || typeof accessToken !== 'string' || !Number.isFinite(deadline) || deadline <= Date.now() || typeof checkOwnership !== 'function') unavailable();
  const { createAdminApiClient } = await import('@shopify/admin-api-client');
  const client = createAdminApiClient({ storeDomain: shop, apiVersion: CUSTOMER_REFUND_SHOPIFY_VERSION, accessToken, retries: 0, logger: () => {},
    customFetchApi: async (url, init) => {
      if (url !== `https://${shop}/admin/api/${CUSTOMER_REFUND_SHOPIFY_VERSION}/graphql.json` || deadline <= Date.now()) unavailable();
      const signal = AbortSignal.timeout(Math.max(1, Math.min(7000, deadline - Date.now())));
      const response = await fetcher(url, { ...init, signal, redirect: 'error' });
      if (!response.ok || response.headers.get('x-shopify-api-version') !== CUSTOMER_REFUND_SHOPIFY_VERSION
        || Number(response.headers.get('content-length') || 0) > 2097152) { await response.body?.cancel(); unavailable(); }
      const chunks = []; let size = 0;
      for await (const chunk of response.body) { signal.throwIfAborted(); size += chunk.length; if (size > 2097152) unavailable(); chunks.push(Buffer.from(chunk)); }
      return new Response(Buffer.concat(chunks), { status: response.status, headers: response.headers });
    } });
  let variables = customerRefundPostingVariables(command.payload?.input?.orderId, command.allocations);
  postingVariables(variables);
  await checkOwnership();
  let read = await client.request(CUSTOMER_REFUND_POSTING_QUERY, { variables, retries: 0 });
  if (read.errors) {
    const gql = Array.isArray(read.errors) ? read.errors : read.errors.graphQLErrors;
    console.error(JSON.stringify({ event: 'mulch_customer_refund_native_read_error', stage: 'initial',
      status: read.errors?.networkStatusCode ?? null,
      gqlCodes: Array.isArray(gql) ? gql.map(e => e?.extensions?.code ?? null).slice(0, 5) : null }));
    unavailable();
  }
  let native = verifyCustomerRefundFinancialProof(read.data, binding, command.attempt, variables.id, command.refundedMinor);
  const corrected = findCustomerRefundPosting(native, customerRefundReference(binding, command.refund.id)) ? variables
    : customerRefundInclusiveShippingVariables(variables, native, command.allocations);
  if (!isDeepStrictEqual(corrected, variables)) {
    variables = corrected; await checkOwnership();
    read = await client.request(CUSTOMER_REFUND_POSTING_QUERY, { variables, retries: 0 });
    if (read.errors) {
      const gql = Array.isArray(read.errors) ? read.errors : read.errors.graphQLErrors;
      console.error(JSON.stringify({ event: 'mulch_customer_refund_native_read_error', stage: 'inclusive_shipping',
        status: read.errors?.networkStatusCode ?? null,
        gqlCodes: Array.isArray(gql) ? gql.map(e => e?.extensions?.code ?? null).slice(0, 5) : null }));
      unavailable();
    }
    native = verifyCustomerRefundFinancialProof(read.data, binding, command.attempt, variables.id, command.refundedMinor);
  }
  const found = findCustomerRefundPosting(native, customerRefundReference(binding, command.refund.id));
  if (found) {
    verifyCustomerRefundPostedAllocation(command.allocations, found, native);
    return { refundId: found.refund.id, existing: true };
  }
  const allocations = customerRefundPostingAllocation(command.allocations, command.refund, native);
  const payload = buildCustomerRefundPostingPayload(binding, variables.id, native.originalTransactionId, command.refund, allocations, native);
  if (!isDeepStrictEqual(command.payload, payload) || cents(native.orderRefundedMinor) + cents(command.refund.amountMinor) > cents(command.refundedMinor)) mismatch();
  await checkOwnership(); if (deadline <= Date.now()) unavailable();
  // Exactly one SDK mutation; even explicit rejection consumes the durable attempt.
  let result;
  try { result = await client.request(CUSTOMER_REFUND_CREATE_MUTATION, { variables: payload, retries: 0 }); } catch { unknown(); }
  if (result?.errors) unknown();
  const value = result?.data?.refundCreate;
  if (!value || !Array.isArray(value.userErrors)) unknown();
  if (value.userErrors.length && value.refund === null) return { rejected: true };
  if (value.userErrors.length || !refundGid('Refund', value.refund?.id)) unknown();
  // A mutation ID alone is NOT monetary proof. Controller independently reads it.
  return { refundId: value.refund.id, existing: false };
}
