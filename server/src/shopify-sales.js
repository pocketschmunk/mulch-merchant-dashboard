import { AppError } from './security.js';
import { SCOPES, PAID_ORDER_SCOPES } from './shopify-security.js';
import { grantedScopes, orderHistoryAccess } from './shopify-provider.js';

const MAX_ORDERS = 1000;
const SOURCE = 'shopify-read-only';
const MONEY_FIELDS = [
  ['currentTotal', 'currentTotalPrice'], ['subtotal', 'currentSubtotalPrice'],
  ['tax', 'currentTotalTax'], ['shipping', 'currentShippingPrice'],
  ['discounts', 'currentTotalDiscounts'], ['received', 'totalReceived'],
  ['refunded', 'totalRefunded'],
];
const invalid = () => { throw new AppError('shopify_sales_invalid', 'Shopify sales snapshot is incomplete or invalid. Refresh the store before reporting sales.', 503); };

function record(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) invalid();
  return value;
}
function text(value, maximum = 300) {
  if (typeof value !== 'string' || value.length > maximum || /[\u0000-\u001f\u007f]/.test(value)) invalid();
  return value;
}
function boolean(value) { if (typeof value !== 'boolean') invalid(); return value; }
function count(value) { if (!Number.isSafeInteger(value) || value < 0 || value > MAX_ORDERS) invalid(); return value; }
function timestamp(value) {
  if (typeof value !== 'string' || value.length > 40 || !/^\d{4}-\d\d-\d\dT/.test(value) || !Number.isFinite(Date.parse(value))) invalid();
  return value;
}
function currency(value) { if (typeof value !== 'string' || !/^[A-Z]{3}$/.test(value)) invalid(); return value; }
function scopes(value) {
  if (!Array.isArray(value)) invalid();
  // No grant is valid for a not-yet-connected status. Otherwise retain only
  // canonical complete native profiles, including write_orders' implied read.
  if (value.length === 0) return [];
  return grantedScopes(value, value.includes('write_orders') ? PAID_ORDER_SCOPES : SCOPES);
}
function gid(value, type) {
  if (typeof value !== 'string' || !new RegExp(`^gid://shopify/${type}/[0-9]{1,32}$`).test(value)) invalid();
  return value;
}
function money(value, code, nullable = false) {
  if (nullable && value == null) return null;
  record(value);
  if (typeof value.amount !== 'string' || value.amount.length > 40 || !/^[+-]?[0-9]+(?:\.[0-9]+)?$/.test(value.amount) || currency(value.currencyCode) !== code) invalid();
  return { amount: value.amount, currencyCode: value.currencyCode };
}

// Coefficients are always BigInt. Number is used only for bounded counts, decimal
// scales, timestamps and Intl's currency metadata, never for money amounts.
function decimal(amount) {
  const negative = amount.startsWith('-');
  const unsigned = /^[+-]/.test(amount) ? amount.slice(1) : amount;
  const [whole, fraction = ''] = unsigned.split('.');
  return { coefficient: BigInt(whole + fraction) * (negative ? -1n : 1n), scale: fraction.length };
}
const power = scale => 10n ** BigInt(scale);
function add(left, right) {
  const scale = Math.max(left.scale, right.scale);
  return { coefficient: left.coefficient * power(scale - left.scale) + right.coefficient * power(scale - right.scale), scale };
}
function subtract(left, right) { return add(left, { coefficient: -right.coefficient, scale: right.scale }); }
function decimalString(value) {
  const negative = value.coefficient < 0n;
  const digits = (negative ? -value.coefficient : value.coefficient).toString().padStart(value.scale + 1, '0');
  return `${negative ? '-' : ''}${value.scale ? `${digits.slice(0, -value.scale)}.${digits.slice(-value.scale)}` : digits}`;
}
function average(received, payments, code) {
  if (received === null || payments === null || payments === 0) return null;
  const scale = new Intl.NumberFormat('en-US', { style: 'currency', currency: code }).resolvedOptions().maximumFractionDigits;
  const numerator = received.coefficient * power(scale);
  const denominator = power(received.scale) * BigInt(payments);
  const negative = numerator < 0n;
  const absolute = negative ? -numerator : numerator;
  let rounded = absolute / denominator;
  // Half-up also retains negative results: a negative tie rounds away from zero.
  if ((absolute % denominator) * 2n >= denominator) rounded += 1n;
  return decimalString({ coefficient: negative ? -rounded : rounded, scale });
}

function statusProjection(snapshot) {
  record(snapshot); record(snapshot.sync);
  const granted = scopes(snapshot.scopes);
  const history = orderHistoryAccess(granted);
  if (snapshot.orderWindowDays !== history.orderWindowDays
    || (Object.hasOwn(snapshot, 'orderHistory') && snapshot.orderHistory !== history.orderHistory)) invalid();
  const result = {
    configured: boolean(snapshot.configured), connected: boolean(snapshot.connected),
    status: text(snapshot.status, 40), shopDomain: text(snapshot.shopDomain, 253),
    apiVersion: text(snapshot.apiVersion, 20), scopes: granted, ...history,
    sync: {
      state: text(snapshot.sync.state, 40),
      lastSyncedAt: snapshot.sync.lastSyncedAt === null ? null : timestamp(snapshot.sync.lastSyncedAt),
      products: count(snapshot.sync.products), orders: count(snapshot.sync.orders),
    },
  };
  if (Object.hasOwn(snapshot, 'shopId')) result.shopId = gid(snapshot.shopId, 'Shop');
  if (Object.hasOwn(snapshot.sync, 'truncated')) result.sync.truncated = boolean(snapshot.sync.truncated);
  if (Object.hasOwn(snapshot.sync, 'message')) result.sync.message = text(snapshot.sync.message, 1000);
  if (Object.hasOwn(snapshot, 'merchantApp')) {
    const app = record(snapshot.merchantApp);
    result.merchantApp = {
      enabled: boolean(app.enabled), ready: boolean(app.ready), saved: boolean(app.saved),
      applicationUrl: text(app.applicationUrl, 2048), callbackUrl: text(app.callbackUrl, 2048), scopes: scopes(app.scopes),
    };
    // Client ID is an existing public status field; secrets/tokens are not.
    if (Object.hasOwn(app, 'clientId')) result.merchantApp.clientId = text(app.clientId, 128);
  }
  return result;
}
function orderProjection(input) {
  const item = record(input); const code = currency(item.currencyCode);
  const test = item.test == null ? null : boolean(item.test);
  return {
    id: gid(item.id, 'Order'), name: text(item.name, 255),
    createdAt: timestamp(item.createdAt), updatedAt: timestamp(item.updatedAt), currencyCode: code,
    displayFinancialStatus: item.displayFinancialStatus === null ? null : text(item.displayFinancialStatus, 40),
    displayFulfillmentStatus: text(item.displayFulfillmentStatus, 40),
    currentTotalPrice: money(item.currentTotalPrice, code),
    currentSubtotalPrice: money(item.currentSubtotalPrice, code), currentTotalTax: money(item.currentTotalTax, code),
    source: SOURCE, mulchPaymentVerified: false, shopifyFulfillmentVerified: false,
    test, cancelledAt: item.cancelledAt == null ? null : timestamp(item.cancelledAt),
    totalReceived: money(item.totalReceived, code, true), totalRefunded: money(item.totalRefunded, code, true),
    currentShippingPrice: money(item.currentShippingPrice, code, true), currentTotalDiscounts: money(item.currentTotalDiscounts, code, true),
  };
}
function currencySummary(code, orders) {
  const totals = Object.fromEntries(MONEY_FIELDS.map(([name]) => [name, { coefficient: 0n, scale: 0 }]));
  let ordersWithPayments = 0;
  for (const order of orders) {
    for (const [name, field] of MONEY_FIELDS) {
      // A missing contributor makes this entire metric unknown; do not report
      // the sum of only the known rows as if it covered all imported orders.
      if (order[field] === null) totals[name] = null;
      else if (totals[name] !== null) totals[name] = add(totals[name], decimal(order[field].amount));
    }
    if (order.totalReceived === null) ordersWithPayments = null;
    else if (ordersWithPayments !== null && decimal(order.totalReceived.amount).coefficient > 0n) ordersWithPayments++;
  }
  const result = { currencyCode: code, orders: orders.length, ordersWithPayments };
  for (const [name] of MONEY_FIELDS) result[name] = totals[name] === null ? null : decimalString(totals[name]);
  // Shopify current totals can already reflect refunds. Net receipts are based
  // only on original receipts minus reported refunds, never currentTotalPrice.
  result.netReceived = totals.received === null || totals.refunded === null ? null : decimalString(subtract(totals.received, totals.refunded));
  result.averageReceived = average(totals.received, ordersWithPayments, code);
  return result;
}

/** Pure reporting projection of the server's paid-owned Shopify order snapshot.
 * No provider/DB access and no mutation; this is never verified Mulch revenue.
 * Completed snapshots survive later error/running states when lastSyncedAt exists.
 */
export function summarizeShopifySales(snapshot, storeId) {
  try {
    const result = statusProjection(snapshot);
    const id = text(storeId, 128); if (!id.length) invalid();
    if (!Array.isArray(snapshot.items) || snapshot.items.length > MAX_ORDERS) invalid();
    const ids = new Set();
    // Array.from visits sparse slots too, so a missing row cannot be silently skipped.
    const items = Array.from(snapshot.items, input => {
      const item = orderProjection(input);
      if (ids.has(item.id)) invalid();
      ids.add(item.id); return item;
    });
    if (result.sync.orders !== items.length) invalid();
    items.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const summary = { importedOrders: items.length, liveOrders: 0, testOrders: 0, unclassifiedOrders: 0, cancelledOrders: 0, currencies: [] };
    const groups = new Map();
    for (const item of items) {
      if (item.test === true) summary.testOrders++;
      else if (item.test === null) summary.unclassifiedOrders++;
      else {
        summary.liveOrders++;
        if (item.cancelledAt !== null) summary.cancelledOrders++;
        if (!groups.has(item.currencyCode)) groups.set(item.currencyCode, []);
        groups.get(item.currencyCode).push(item);
      }
    }
    // Counts may describe imported records, but a never-successful sync must not
    // be rendered as a known zero-revenue report by the caller.
    if (result.sync.lastSyncedAt !== null && result.sync.state !== 'never') {
      summary.currencies = [...groups.keys()].sort().map(code => currencySummary(code, groups.get(code)));
    }
    result.storeId = id; result.source = SOURCE;
    // fullHistory describes the granted selection window, never an unlimited
    // import or Mulch-collected revenue. The cap and truncation remain explicit.
    result.coverage = { windowDays: result.orderWindowDays, maxOrders: MAX_ORDERS, fullHistory: result.orderWindowDays === null, partial: result.sync.truncated === true || result.sync.state === 'partial' };
    result.items = items; result.summary = summary;
    return result;
  } catch {
    // Malformed stored JSON, accessors and unexpected runtime errors share one
    // fixed public failure; never expose a provider row or return partial totals.
    invalid();
  }
}
