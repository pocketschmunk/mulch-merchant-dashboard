import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { AppError, fail, object, uuid, integer, readBody, send } from './security.js';
import { minor, moneyMinor } from '@mulch/merchant-fees/src/policy.js';
import { ShopperWhopProvider } from './shopper-whop.js';
import { MERCHANT_WHOP_PARENT } from './merchant-whop.js';
import { paidOrderBinding, assertPaidOrderBinding } from './shopify-paid-order-access.js';
import { shopifyConfiguration, decryptToken, PAID_ORDER_SCOPES, TEST_SHOP } from './shopify-security.js';
import { grantedScopes, SHOP_QUERY, shopIdentity } from './shopify-provider.js';
import { createMerchantApps, merchantUse } from './shopify-merchant-apps.js';

/** Official contracts inspected 2026-12-10. No refund/charge API exists here.
 * https://docs.whop.com/api-reference/refunds/retrieve-refund (2026-12-09-1)
 * https://docs.whop.com/api-reference/refunds/list-refunds (2026-12-08-5)
 * https://docs.whop.com/api-reference/payments/retrieve-payment (2026-12-07)
 * https://shopify.dev/docs/api/admin-graphql/2026-10/mutations/refundCreate
 * Shopify explicitly documents transactions:[] as a ZERO-MONEY refund record.
 * We record external Whop money in the permanent note and Mulch ledger, never
 * invoke a gateway refund or claim Shopify totalRefundedSet equals that money.
 */
export const CUSTOMER_REFUND_SHOPIFY_VERSION = '2026-10';
const RF = /^rf_[A-Za-z0-9]{1,100}$/;
const PAY = /^pay_[A-Za-z0-9]{1,100}$/;
const BIZ = /^biz_[A-Za-z0-9]{1,100}$/;
const gid = (kind, value) => typeof value === 'string' && new RegExp(`^gid://shopify/${kind}/[1-9][0-9]{0,31}$`).test(value);
const unavailable = () => fail('customer_refunds_unavailable', 'Refund reconciliation is unavailable. No refund or payment was issued.', 503);
const mismatch = () => fail('customer_refund_evidence_mismatch', 'Original payment, refund or order evidence does not match. No native write was authorized.', 409);
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const encoded = value => JSON.stringify(canonical(value));
const hash = value => createHash('sha256').update(encoded(value)).digest('hex');
const cents = value => { try { return minor(value); } catch { mismatch(); } };
const money = value => { try { return moneyMinor(value); } catch { mismatch(); } };
const iso = value => value instanceof Date ? value.toISOString() : value;
const date = value => typeof iso(value) === 'string' && Number.isFinite(Date.parse(iso(value))) && Date.parse(iso(value)) <= Date.now();
const nativeMoney = set => money({ amount: set?.shopMoney?.amount, currency: set?.shopMoney?.currencyCode?.toLowerCase(), decimals: 2 });
const state = (value, issue) => ({ state: value, ...(issue ? { issue } : {}), nativeFinancialPostingVerified: false,
  moneyMovement: false, inventoryPolicy: 'no_restock', earnedMulchFeesPreserved: true });
const publicRecord = row => ({ ...state(row.state, row.issue), refundId: row.refund_id, attemptId: row.attempt_id,
  paymentId: row.payment_id, amountMinor: String(row.amount_minor), currency: row.currency,
  allocations: row.allocations, shopifyOrderId: row.shopify_order_id,
  ...(row.shopify_refund_id ? { shopifyRefundId: row.shopify_refund_id } : {}),
  recordedAt: iso(row.recorded_at) ?? null });
// Explicitly no public route. Customers cannot request or create refunds here.
export function isCustomerRefundPublicPath() { return false; }
export function isCustomerRefundMerchantPath(path) { return /^\/api\/stores\/[^/]+\/customer-refunds(?:\/(?:inspect|reconcile))?$/.test(path); }

/** Strictly GET-only dedicated shopper key, no onboarding/billing credential.
 * Constructor is inert. Each path/version is fixed; pages/cursors/time/bytes bounded.
 */
export class CustomerRefundWhopReader extends ShopperWhopProvider {
  get configured() { return this.readConfigured(); }
  async refundRead(path, version, deadline) {
    // Even this internal transport rejects arbitrary paths/query fields. The
    // dedicated key can never be used as a general Whop proxy.
    if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) mismatch();
    const url = new URL(path, 'https://api.whop.com');
    if (url.origin !== 'https://api.whop.com' || url.hash || url.username || url.password) mismatch();
    if (version === '2026-12-07') {
      if (!/^\/payments\/pay_[A-Za-z0-9]{1,100}$/.test(url.pathname) || url.search) mismatch();
    } else if (version === '2026-12-09-1') {
      if (!/^\/refunds\/rf_[A-Za-z0-9]{1,100}$/.test(url.pathname) || url.search) mismatch();
    } else if (version === '2026-12-08-5') {
      const params = url.searchParams;
      if (url.pathname !== '/refunds' || [...params.keys()].some(k => !['payment_id','account_id','first','after'].includes(k))
        || ['payment_id','account_id','first'].some(k => params.getAll(k).length !== 1) || params.getAll('after').length > 1
        || !PAY.test(params.get('payment_id') || '') || !BIZ.test(params.get('account_id') || '')
        || params.get('account_id') === MERCHANT_WHOP_PARENT || params.get('first') !== '100'
        || (params.has('after') && (!params.get('after') || params.get('after').length > 2048))) mismatch();
    } else mismatch();
    if (!this.configured || !Number.isFinite(deadline) || deadline <= Date.now()) unavailable();
    const signal = AbortSignal.timeout(Math.max(1, Math.min(8000, Math.floor(deadline - Date.now()))));
    try {
      const response = await this.fetcher(`https://api.whop.com/api/v1${path}`, { method: 'GET', redirect: 'error', signal,
        headers: { Authorization: `Bearer ${this.env.WHOP_API_KEY}`, Accept: 'application/json', 'Api-Version-Date': version } });
      if (!response.ok || Number(response.headers.get('content-length') || 0) > 524288) { await response.body?.cancel(); unavailable(); }
      let bytes = 0; const chunks = [];
      for await (const chunk of response.body) { signal.throwIfAborted(); bytes += chunk.length; if (bytes > 524288) unavailable(); chunks.push(Buffer.from(chunk)); }
      const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!value || typeof value !== 'object' || Array.isArray(value) || deadline <= Date.now()) unavailable();
      return value;
    } catch { unavailable(); }
  }
  async payment(paymentId, deadline) {
    if (!PAY.test(paymentId || '')) mismatch();
    return this.refundRead(`/payments/${paymentId}`, '2026-12-07', deadline);
  }
  async refund(refundId, deadline) {
    if (!RF.test(refundId || '')) mismatch();
    return this.refundRead(`/refunds/${refundId}`, '2026-12-09-1', deadline);
  }
  async refunds(paymentId, accountId, deadline) {
    if (!PAY.test(paymentId || '') || !BIZ.test(accountId || '') || accountId === MERCHANT_WHOP_PARENT) mismatch();
    const data = []; const cursors = new Set(); let after;
    for (let page = 0; page < 10; page++) {
      const params = new URLSearchParams({ payment_id: paymentId, account_id: accountId, first: '100' });
      if (after) params.set('after', after);
      const value = await this.refundRead(`/refunds?${params}`, '2026-12-08-5', deadline);
      if (!Array.isArray(value.data) || value.data.length > 100 || typeof value.page_info?.has_next_page !== 'boolean') mismatch();
      data.push(...value.data);
      if (!value.page_info.has_next_page) return data;
      after = value.page_info.end_cursor;
      if (typeof after !== 'string' || after.length < 1 || after.length > 2048 || cursors.has(after)) mismatch();
      cursors.add(after);
    }
    fail('customer_refund_pages_incomplete', 'The complete refund history is required before reconciliation.', 409);
  }
}

function normalizedRefund(binding, item) {
  if (!item || !RF.test(item.id || '') || item.payment_id !== binding.paymentId || item.account_id !== binding.accountId
    || !['pending', 'requires_action', 'succeeded', 'failed', 'canceled'].includes(item.status)
    || typeof item.visa_rdr !== 'boolean' || !date(item.created_at) || !date(item.updated_at)) mismatch();
  const value = { id: item.id, paymentId: item.payment_id, accountId: item.account_id, status: item.status,
    amountMinor: money(item.amount).toString(), originalMinor: money(item.original_amount).toString(),
    networkInitiated: item.visa_rdr, processedAt: item.provider_created_at ?? item.created_at };
  // No FX approximation: this USD-only release requires original = settlement.
  if (value.amountMinor !== value.originalMinor || !date(value.processedAt)) mismatch();
  return value;
}

export function verifyCustomerRefundTruth(binding, attempt, payment, refunds) {
  if (!payment || payment.id !== binding.paymentId || payment.account_id !== binding.accountId || payment.status !== 'paid'
    || payment.quote_id !== attempt.quote_id || !date(payment.paid_at)
    || money(payment.total) !== cents(attempt.gross_minor) || money(payment.presentment_total) !== cents(attempt.gross_minor)
    || money(payment.amount_charged) !== cents(attempt.gross_minor)) mismatch();
  const refunded = money(payment.refunded_amount);
  if (money(payment.presentment_refunded_amount) !== refunded || refunded > cents(attempt.gross_minor)
    || refunded < cents(String(attempt.refunded_minor)) || !Array.isArray(refunds) || refunds.length > 1000) mismatch();
  const unique = new Map(); let total = 0n;
  for (const item of refunds) {
    const value = normalizedRefund(binding, item);
    if (unique.has(item.id)) { if (!isDeepStrictEqual(unique.get(item.id), value)) mismatch(); continue; }
    unique.set(item.id, value);
    if (value.status === 'succeeded') total += cents(value.amountMinor);
  }
  if (total !== refunded) mismatch();
  return { refundedMinor: total.toString(), refunds: [...unique.values()] };
}

export const CUSTOMER_REFUND_ORDER_QUERY = `query MulchCustomerRefundOrder($id: ID!) {
  shop { id myshopifyDomain plan { partnerDevelopment } }
  order(id: $id) { id sourceIdentifier tags customAttributes { key value } test cancelledAt currencyCode presentmentCurrencyCode
    totalPriceSet { shopMoney { amount currencyCode } } totalTaxSet { shopMoney { amount currencyCode } }
    totalShippingPriceSet { shopMoney { amount currencyCode } }
    transactions(first: 250) { id kind status gateway authorizationCode test amountSet { shopMoney { amount currencyCode } } }
    transactionsCount { count precision }
    lineItems(first: 100) { pageInfo { hasNextPage } nodes { id quantity refundableQuantity } }
    refunds { id note totalRefundedSet { shopMoney { amount currencyCode } }
      transactions(first: 1) { pageInfo { hasNextPage } nodes { id } }
      refundLineItems(first: 100) { pageInfo { hasNextPage } nodes { lineItem { id } quantity restockType } } }
  }
}`;
const MUTATION = `mutation MulchRecordExternalCustomerRefund($input: RefundInput!, $key: String!) {
  refundCreate(input: $input) @idempotent(key: $key) { refund { id } userErrors { field message } }
}`;

/** Mount inside the EXISTING token-confined Shopify ownership closure, not a
 * route and not a replacement OAuth/token resolver. graphql is a single-shot
 * SDK request with retries:0; checkOwnership rechecks exact original binding,
 * current app grant/scopes, paid-owned owner intent and deadline. Never expose
 * graphql/token to the controller. One narrowly validated mutation per closure.
 */
export function createCustomerRefundNativeRecorder({ graphql, checkOwnership, shop, shopId, orderId, deadline }) {
  if (typeof graphql !== 'function' || typeof checkOwnership !== 'function' || !gid('Order', orderId) || !gid('Shop', shopId)
    || !/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shop || '') || !Number.isFinite(deadline)) throw new TypeError('Exact verified Shopify ownership closure is required.');
  let used = false;
  return Object.freeze({ async recordExternalRefund({ input, key }) {
    object(input, ['orderId', 'currency', 'notify', 'allowOverRefunding', 'note', 'refundLineItems', 'transactions'],
      ['orderId', 'currency', 'notify', 'allowOverRefunding', 'note', 'refundLineItems', 'transactions']);
    if (used || deadline <= Date.now() || input.orderId !== orderId || input.currency !== 'USD' || input.notify !== false
      || input.allowOverRefunding !== false || !Array.isArray(input.transactions) || input.transactions.length !== 0
      || !/^mulch-external-refund:[a-f0-9]{64}$/.test(key || '') || typeof input.note !== 'string' || input.note.length > 10000
      || !input.note.startsWith('Mulch external Whop refund v1 ') || !Array.isArray(input.refundLineItems) || input.refundLineItems.length > 100) mismatch();
    const seen = new Set();
    for (const line of input.refundLineItems) {
      object(line, ['lineItemId', 'quantity', 'restockType'], ['lineItemId', 'quantity', 'restockType']);
      if (!gid('LineItem', line.lineItemId) || seen.has(line.lineItemId) || line.restockType !== 'NO_RESTOCK') mismatch();
      integer(line.quantity, 'Refund quantity', 1, 100000); seen.add(line.lineItemId);
    }
    const copied = JSON.parse(JSON.stringify({ input, key }));
    used = true; // reserve synchronously before even an ownership await
    await checkOwnership(copied); if (deadline <= Date.now()) unavailable();
    const result = await graphql(MUTATION, copied, { apiVersion: CUSTOMER_REFUND_SHOPIFY_VERSION, retries: 0, deadline });
    if (result?.errors && (!Array.isArray(result.errors) || result.errors.length)) unavailable();
    const payload = result?.data?.refundCreate;
    if (!payload || !Array.isArray(payload.userErrors)) unavailable();
    if (payload.refund === null && payload.userErrors.length) return { refund: null, rejected: true };
    if (payload.userErrors.length || !gid('Refund', payload.refund?.id)) unavailable();
    return { refund: { id: payload.refund.id }, rejected: false };
  } });
}

/** Executable default adapter, reusing the existing per-shop lock, verified
 * offline grant, exact permanent paid-order binding and active merchant app.
 * It never creates an app, connection, payment or refund transaction. Existing
 * OAuth renewal remains owned by Shopify's original ownership wrapper. Tokens
 * are decrypted only INSIDE that verified closure and never leave this layer.
 * Optional transport.graphql is solely for isolated provider tests.
 */
export function createCustomerRefundShopifyAdapter({ pool, models, shopify, env = {}, transport } = {}) {
  const config = shopifyConfiguration(env);
  const merchant = config.merchantApps ? createMerchantApps(pool, config) : null;
  async function connection(storeId) {
    const sql = merchant ? `SELECT c.*,a.client_id AS merchant_client_id,a.secret_ciphertext AS merchant_secret_ciphertext
      FROM mulch_shopify_connections c LEFT JOIN mulch_shopify_app_credentials a
      ON a.store_id=c.store_id AND a.generation=c.active_merchant_generation AND a.owner_id=c.owner_id AND a.shop_domain=c.shop_domain
      WHERE c.store_id=$1` : 'SELECT * FROM mulch_shopify_connections WHERE store_id=$1';
    const records = (await pool.query(sql, [storeId])).rows;
    if (records.length !== 1) unavailable(); return records[0];
  }
  return Object.freeze({ async withCustomerRefundOwnership(binding, intent, work) {
    if (env.MULCH_CUSTOMER_REFUND_RECONCILIATION_ENABLED !== 'true' || !config.configured || !config.orderWriteRequested
      || typeof shopify?.withPaidOrderOwnership !== 'function' || typeof work !== 'function') unavailable();
    const bound = paidOrderBinding(binding);
    if (!intent || intent.actorId !== bound.ownerId || intent.confirmed !== true || !RF.test(intent.refundId || '')
      || !gid('Order', intent.orderId) || intent.inventoryPolicy !== 'no_restock' || intent.moneyMovement !== false) mismatch();
    return shopify.withPaidOrderOwnership(bound, async native => {
      if (!native || native.shop !== bound.shopDomain || native.shopId !== bound.shopId || native.shop === TEST_SHOP
        || typeof native.read !== 'function' || !Number.isFinite(native.deadline) || native.deadline <= Date.now()) mismatch();
      const original = await connection(bound.storeId);
      const deadline = Math.min(native.deadline, new Date(original.access_expires_at).getTime() - 1000);
      if (!Number.isFinite(deadline) || deadline <= Date.now()) unavailable();
      let active = true;
      const baseline = value => ({ generation: value.generation, access: value.access_ciphertext, refresh: value.refresh_ciphertext,
        appGeneration: value.active_merchant_generation, client: value.merchant_client_id, secret: value.merchant_secret_ciphertext });
      async function check(request) {
        if (!active || deadline <= Date.now()) unavailable();
        await assertPaidOrderBinding(pool, bound);
        const owned = await models.storeRow(intent.actorId, bound.storeId);
        if (owned.owner_id !== bound.ownerId || owned.shop_domain !== bound.shopDomain || owned.consent !== true) mismatch();
        const current = await connection(bound.storeId);
        if (current.store_id !== bound.storeId || current.owner_id !== bound.ownerId || current.shop_domain !== bound.shopDomain
          || current.shop_id !== bound.shopId || current.status !== 'connected' || !current.access_ciphertext || !current.refresh_ciphertext
          || new Date(current.access_expires_at).getTime() <= Date.now() + 1000 || new Date(current.refresh_expires_at).getTime() <= Date.now()
          || current.api_version !== CUSTOMER_REFUND_SHOPIFY_VERSION || !isDeepStrictEqual(baseline(current), baseline(original))) mismatch();
        grantedScopes(current.scopes, PAID_ORDER_SCOPES); if (merchant) merchant.active(current);
        const order = (await pool.query('SELECT * FROM mulch_shopper_orders WHERE attempt_id=$1 AND store_id=$2', [bound.attemptId,bound.storeId])).rows[0];
        if (!order || order.state !== 'recorded' || order.shopify_order_id !== intent.orderId || order.payment_id !== bound.paymentId) mismatch();
        if (request) {
          const record = (await pool.query('SELECT * FROM mulch_customer_refunds WHERE refund_id=$1', [intent.refundId])).rows[0];
          if (!record || record.owner_id !== intent.actorId || record.store_id !== bound.storeId || record.attempt_id !== bound.attemptId
            || record.payment_id !== bound.paymentId || record.shopify_order_id !== intent.orderId || !record.write_started_at
            || record.state !== 'submitting' || !isDeepStrictEqual(record.native_payload, request) || record.payload_hash !== hash(request)) mismatch();
        }
      }
      await check();
      const identity = shopIdentity(await native.read(SHOP_QUERY, {}), bound.shopDomain, PAID_ORDER_SCOPES);
      if (identity.id !== bound.shopId) mismatch(); await check();
      const use = merchant ? merchantUse(merchant.active(original), 'access') : 'access';
      const token = decryptToken(config.key, original.access_ciphertext, bound.shopDomain, bound.storeId, use);
      async function graphql(query, variables) {
        const signal = AbortSignal.timeout(Math.max(1, Math.min(7000, Math.floor(deadline - Date.now()))));
        if (transport?.graphql) return transport.graphql({ shop: bound.shopDomain, accessToken: token, query, variables,
          apiVersion: CUSTOMER_REFUND_SHOPIFY_VERSION, retries: 0, signal });
        const { createAdminApiClient } = await import('@shopify/admin-api-client');
        const client = createAdminApiClient({ storeDomain: bound.shopDomain, accessToken: token,
          apiVersion: CUSTOMER_REFUND_SHOPIFY_VERSION, retries: 0, logger: () => {},
          customFetchApi: async (url, init) => {
            if (url !== `https://${bound.shopDomain}/admin/api/${CUSTOMER_REFUND_SHOPIFY_VERSION}/graphql.json`) mismatch();
            const response = await fetch(url, { ...init, signal, redirect: 'error' });
            if ((response.ok && response.headers.get('x-shopify-api-version') !== CUSTOMER_REFUND_SHOPIFY_VERSION)
              || Number(response.headers.get('content-length') || 0) > 2097152) { await response.body?.cancel(); unavailable(); }
            let bytes = 0; const chunks = [];
            for await (const chunk of response.body) { signal.throwIfAborted(); bytes += chunk.length;
              if (bytes > 2097152) unavailable(); chunks.push(Buffer.from(chunk)); }
            return new Response(Buffer.concat(chunks), { status: response.status, statusText: response.statusText, headers: response.headers });
          } });
        return client.request(query, { variables, retries: 0 });
      }
      const recorder = createCustomerRefundNativeRecorder({ shop: bound.shopDomain, shopId: bound.shopId,
        orderId: intent.orderId, deadline, graphql, checkOwnership: async request => {
          await check(request);
          const currentIdentity = shopIdentity(await native.read(SHOP_QUERY, {}), bound.shopDomain, PAID_ORDER_SCOPES);
          if (currentIdentity.id !== bound.shopId) mismatch(); await check(request);
        } });
      try {
        return await work(Object.freeze({ shop: bound.shopDomain, shopId: bound.shopId, deadline,
          read: async (query, variables) => { await check(); const data = await native.read(query, variables); await check(); return data; },
          recordExternalRefund: recorder.recordExternalRefund }));
      } finally { active = false; }
    });
  } });
}

function nativeProof(data, binding, attempt, orderId) {
  const order = data?.order;
  if (data?.errors || data?.shop?.id !== binding.shopId || data?.shop?.myshopifyDomain !== binding.shopDomain
    || data?.shop?.plan?.partnerDevelopment !== false || !order || order.id !== orderId || order.test !== false
    || order.cancelledAt !== null || order.currencyCode !== 'USD' || order.presentmentCurrencyCode !== 'USD'
    || order.sourceIdentifier !== `mulch-checkout:${binding.checkoutId}` || !order.tags?.includes(`mulch-checkout-${binding.checkoutId}`)
    || nativeMoney(order.totalPriceSet) !== cents(attempt.gross_minor) || nativeMoney(order.totalTaxSet) !== cents(attempt.tax_minor)) mismatch();
  const attrs = order.customAttributes;
  if (!Array.isArray(attrs)) mismatch();
  for (const [key, value] of Object.entries({ mulch_checkout_id: binding.checkoutId, mulch_attempt_id: binding.attemptId,
    mulch_payment_id: binding.paymentId, mulch_store_id: binding.storeId, mulch_account_id: binding.accountId, mulch_shop_id: binding.shopId })) {
    if (attrs.filter(a => a.key === key).length !== 1 || attrs.find(a => a.key === key)?.value !== value) mismatch();
  }
  if (!Array.isArray(order.transactions) || order.transactionsCount?.precision !== 'EXACT'
    || order.transactionsCount.count !== order.transactions.length || !Array.isArray(order.refunds) || order.refunds.length > 1000
    || order.lineItems?.pageInfo?.hasNextPage !== false || !Array.isArray(order.lineItems.nodes)) mismatch();
  const sales = order.transactions.filter(t => ['SALE', 'CAPTURE'].includes(t.kind));
  if (sales.length !== 1) mismatch();
  const sale = sales[0];
  if (!gid('OrderTransaction', sale.id) || sale.kind !== 'SALE' || sale.status !== 'SUCCESS' || sale.gateway !== 'Whop'
    || sale.authorizationCode !== binding.paymentId || sale.test !== false || nativeMoney(sale.amountSet) !== cents(attempt.gross_minor)) mismatch();
  const lines = new Map();
  for (const line of order.lineItems.nodes) {
    if (!gid('LineItem', line.id) || lines.has(line.id) || !Number.isSafeInteger(line.quantity) || line.quantity < 1
      || !Number.isSafeInteger(line.refundableQuantity) || line.refundableQuantity < 0 || line.refundableQuantity > line.quantity) mismatch();
    lines.set(line.id, line);
  }
  return { order, transactionId: sale.id, lines, shippingMinor: nativeMoney(order.totalShippingPriceSet).toString() };
}
function allocation(input, truth, native, prior) {
  if (input.confirmed !== true || input.inventoryPolicy !== 'no_restock') fail('customer_refund_intent_required', 'Explicit owner reconciliation and no-restock policy are required.', 409);
  if (!Array.isArray(input.lines) || input.lines.length > 100) mismatch();
  const seen = new Set(); const lines = input.lines.map(line => {
    object(line, ['lineItemId', 'quantity'], ['lineItemId', 'quantity']);
    if (!gid('LineItem', line.lineItemId) || seen.has(line.lineItemId)) mismatch(); seen.add(line.lineItemId);
    integer(line.quantity, 'Refund quantity', 1, 100000);
    const original = native.lines.get(line.lineItemId);
    const used = prior.reduce((n, r) => n + (r.allocations.lines.find(l => l.lineItemId === line.lineItemId)?.quantity ?? 0), 0);
    if (!original || line.quantity > original.refundableQuantity || used + line.quantity > original.quantity) mismatch();
    return { lineItemId: line.lineItemId, quantity: line.quantity };
  }).sort((a, b) => a.lineItemId.localeCompare(b.lineItemId));
  const value = { lines, goodsMinor: cents(input.goodsMinor).toString(), taxMinor: cents(input.taxMinor).toString(),
    shippingMinor: cents(input.shippingMinor).toString(), otherMinor: cents(input.otherMinor).toString() };
  if (['goodsMinor', 'taxMinor', 'shippingMinor', 'otherMinor'].reduce((n, k) => n + cents(value[k]), 0n) !== cents(truth.amountMinor)
    || cents(truth.amountMinor) === 0n || (cents(value.goodsMinor) > 0n && lines.length === 0)) mismatch();
  const sum = k => prior.reduce((n, r) => n + cents(r.allocations[k]), cents(value[k]));
  if (sum('taxMinor') > nativeMoney(native.order.totalTaxSet) || sum('shippingMinor') > cents(native.shippingMinor)
    || sum('goodsMinor') + sum('taxMinor') + sum('shippingMinor') + sum('otherMinor') > nativeMoney(native.order.totalPriceSet)) mismatch();
  return value;
}
function payload(binding, orderId, refund, allocations, transactionId) {
  const note = `Mulch external Whop refund v1 ${encoded({ refundId: refund.id, paymentId: binding.paymentId,
    attemptId: binding.attemptId, amountMinor: refund.amountMinor, currency: 'usd', originalTransactionId: transactionId,
    inventoryPolicy: 'no_restock', allocations })}`;
  return { input: { orderId, currency: 'USD', notify: false, allowOverRefunding: false, note,
    refundLineItems: allocations.lines.map(line => ({ ...line, restockType: 'NO_RESTOCK' })), transactions: [] },
  key: `mulch-external-refund:${hash({ accountId: binding.accountId, paymentId: binding.paymentId, refundId: refund.id })}` };
}
function recovered(order, record) {
  const matches = order.refunds.filter(r => r.note === record.native_payload.input.note);
  if (matches.length > 1) mismatch();
  // A same refund identity with a different note is never a new native write.
  const marker = `\"refundId\":\"${record.refund_id}\"`;
  if (order.refunds.some(r => typeof r.note === 'string' && r.note.includes(marker) && r.note !== record.native_payload.input.note)) mismatch();
  if (!matches.length) return null;
  const value = matches[0];
  if (!gid('Refund', value.id) || nativeMoney(value.totalRefundedSet) !== 0n || value.transactions?.pageInfo?.hasNextPage !== false
    || !Array.isArray(value.transactions.nodes) || value.transactions.nodes.length !== 0
    || value.refundLineItems?.pageInfo?.hasNextPage !== false || !Array.isArray(value.refundLineItems.nodes)) mismatch();
  const actual = value.refundLineItems.nodes.map(line => ({ lineItemId: line.lineItem?.id, quantity: line.quantity, restockType: line.restockType }))
    .sort((a, b) => String(a.lineItemId).localeCompare(String(b.lineItemId)));
  if (!isDeepStrictEqual(actual, record.native_payload.input.refundLineItems)) mismatch();
  return value.id;
}

/** Parent must retain session + CSRF + active paid-owned gate before handle.
 * Inject provider {configured,payment(id,deadline),refund(id,deadline),refunds(paymentId,accountId,deadline)}.
 * Inject the EXISTING shopify.withPaidOrderOwnership; the default scoped adapter
 * adds only a zero-money external refund record under the existing exact grant.
 * Tests may instead inject shopify.withCustomerRefundOwnership(binding,intent,work)
 * with {shop,shopId,deadline,read,recordExternalRefund}. Never generic mutate.
 * Native Shopify refund financial totals remain zero by documented design;
 * exact external refund money is in permanent notes and the shared fee ledger.
 * models.fees.repository.capture is the existing shared exact-money accounting
 * method (only an already-counted attempt); no fee/tier reversal or direct SQL.
 * No constructor I/O, migrations, background workers, public bypass or charges.
 */
export function createCustomerRefunds({ pool, env = {}, models, provider = new CustomerRefundWhopReader(env), shopify } = {}) {
  const enabled = env.MULCH_CUSTOMER_REFUND_RECONCILIATION_ENABLED === 'true';
  const refundShopify = typeof shopify?.withCustomerRefundOwnership === 'function' ? shopify
    : createCustomerRefundShopifyAdapter({ pool, env, models, shopify });
  async function schemaReady() {
    try {
      const r = (await pool.query(`SELECT to_regclass('mulch_customer_refunds') AS refunds,
        to_regclass('mulch_schema_migrations') AS migrations`)).rows[0];
      return !!r?.refunds && !!r?.migrations && (await pool.query('SELECT version FROM mulch_schema_migrations WHERE version=14')).rows.length === 1;
    } catch { return false; }
  }
  async function ready() {
    if (!enabled || provider?.configured !== true || !pool?.connect || !models?.storeRow
      || !models?.fees?.repository?.capture || !provider?.payment || !provider?.refund || !provider?.refunds || !await schemaReady()) unavailable();
  }
  async function load(client, attemptId, storeId) {
    const order = (await client.query('SELECT * FROM mulch_shopper_orders WHERE attempt_id=$1 AND store_id=$2', [attemptId, storeId])).rows[0];
    if (!order || order.state !== 'recorded' || !gid('Order', order.shopify_order_id)) mismatch();
    const binding = paidOrderBinding({ checkoutId: order.checkout_id, attemptId, paymentId: order.payment_id,
      storeId: order.store_id, ownerId: order.owner_id, shopDomain: order.shop_domain, shopId: order.shop_id, accountId: order.account_id });
    await assertPaidOrderBinding(client, binding);
    const attempt = (await client.query('SELECT * FROM mulch_fee_attempts WHERE id=$1', [attemptId])).rows[0];
    if (!attempt?.counted_at || !date(attempt.counted_at) || attempt.id !== attemptId || attempt.payment_id !== binding.paymentId) mismatch();
    return { binding, attempt, orderId: order.shopify_order_id };
  }
  async function truth(proof, deadline) {
    const first = await provider.payment(proof.binding.paymentId, deadline);
    const refunds = await provider.refunds(proof.binding.paymentId, proof.binding.accountId, deadline);
    const latest = await provider.payment(proof.binding.paymentId, deadline);
    const a = verifyCustomerRefundTruth(proof.binding, proof.attempt, first, refunds);
    const b = verifyCustomerRefundTruth(proof.binding, proof.attempt, latest, refunds);
    if (!isDeepStrictEqual(a, b)) mismatch();
    await assertPaidOrderBinding(pool, proof.binding);
    // Common fee service preserves counted volume, basis points and earned fees.
    const counted = await models.fees.repository.capture(proof.binding.attemptId, b.refundedMinor);
    if (!counted || counted.id !== proof.binding.attemptId || String(counted.refunded_minor) !== b.refundedMinor) mismatch();
    return b;
  }
  async function owned(session, row) {
    if (!session?.user?.id || !row || row.owner_id !== session.user.id) fail('not_found', 'Paid-owned store not found.', 404);
    const fresh = await models.storeRow(session.user.id, row.id);
    if (fresh.owner_id !== session.user.id || fresh.id !== row.id || fresh.shop_domain !== row.shop_domain || fresh.consent !== true) mismatch();
    return fresh;
  }
  async function inspect(session, row, input) {
    object(input, ['attemptId'], ['attemptId']); uuid(input.attemptId); await ready(); await owned(session, row);
    const proof = await load(pool, input.attemptId, row.id);
    const value = await truth(proof, Date.now() + 24000); await owned(session, row);
    return { ...state('verified'), attemptId: input.attemptId, refundedMinor: value.refundedMinor,
      refunds: value.refunds.map(r => ({ refundId: r.id, status: r.status, amountMinor: r.amountMinor, networkInitiated: r.networkInitiated })),
      attribution: 'owner-required', message: 'Whop refunds are read-only. Shopify line accounting requires explicit owner reconciliation.' };
  }
  // Trusted signed completion consumer seam only; no event payload amount is used.
  async function reconcileEvent(job) {
    object(job, ['attemptId', 'storeId', 'paymentId', 'accountId'], ['attemptId', 'storeId', 'paymentId', 'accountId']);
    uuid(job.attemptId); uuid(job.storeId); await ready();
    const proof = await load(pool, job.attemptId, job.storeId);
    if (proof.binding.paymentId !== job.paymentId || proof.binding.accountId !== job.accountId) mismatch();
    const value = await truth(proof, Date.now() + 24000);
    return { ...state('verified'), refundedMinor: value.refundedMinor, nativeWrite: false, ownerReconciliationRequired: true };
  }
  async function list(session, row) {
    if (!await schemaReady()) return { ...state('blocked', 'schema_unavailable'), items: [], available: false };
    await owned(session, row);
    const records = (await pool.query('SELECT * FROM mulch_customer_refunds WHERE store_id=$1 ORDER BY created_at DESC,refund_id LIMIT 100', [row.id])).rows;
    await owned(session, row);
    return { ...state('saved'), items: records.map(publicRecord), available: false,
      reconciliationConfigured: enabled && provider?.configured === true
        && (typeof shopify?.withCustomerRefundOwnership === 'function' || typeof shopify?.withPaidOrderOwnership === 'function') };
  }
  async function reconcile(session, row, input) {
    object(input, ['attemptId', 'refundId', 'confirmed', 'inventoryPolicy', 'lines', 'goodsMinor', 'taxMinor', 'shippingMinor', 'otherMinor'],
      ['attemptId', 'refundId', 'confirmed', 'inventoryPolicy', 'lines', 'goodsMinor', 'taxMinor', 'shippingMinor', 'otherMinor']);
    uuid(input.attemptId); if (!RF.test(input.refundId || '')) mismatch();
    if (input.confirmed !== true || input.inventoryPolicy !== 'no_restock') fail('customer_refund_intent_required', 'Explicit owner reconciliation and no-restock policy are required.', 409);
    await ready(); await owned(session, row);
    if (typeof shopify?.withCustomerRefundOwnership !== 'function' && typeof shopify?.withPaidOrderOwnership !== 'function') unavailable();
    const client = await pool.connect(); let locked = false, broken = false;
    try {
      locked = (await client.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked', [`mulch-customer-refund:${input.attemptId}`])).rows[0]?.locked === true;
      if (!locked) return state('pending', 'reconciliation_busy');
      let proof = await load(client, input.attemptId, row.id);
      if (proof.binding.ownerId !== session.user.id || proof.binding.shopDomain !== row.shop_domain) mismatch();
      const value = await truth(proof, Date.now() + 24000);
      const refund = value.refunds.find(r => r.id === input.refundId);
      if (!refund || refund.status !== 'succeeded' || refund.networkInitiated) mismatch();
      const single = await provider.refund(input.refundId, Date.now() + 8000);
      const check = normalizedRefund(proof.binding, single);
      if (!isDeepStrictEqual(check, refund)) mismatch();
      const intent = Object.freeze({ actorId: session.user.id, confirmed: true, refundId: refund.id, orderId: proof.orderId,
        inventoryPolicy: 'no_restock', moneyMovement: false });
      return await refundShopify.withCustomerRefundOwnership(proof.binding, intent, async native => {
        if (!native || native.shop !== proof.binding.shopDomain || native.shopId !== proof.binding.shopId
          || !Number.isFinite(native.deadline) || native.deadline <= Date.now() || typeof native.read !== 'function'
          || typeof native.recordExternalRefund !== 'function') unavailable();
        const readNative = async () => nativeProof(await native.read(CUSTOMER_REFUND_ORDER_QUERY, { id: proof.orderId }), proof.binding, proof.attempt, proof.orderId);
        let external = await readNative();
        let record = (await client.query('SELECT * FROM mulch_customer_refunds WHERE refund_id=$1', [refund.id])).rows[0];
        const prior = (await client.query('SELECT * FROM mulch_customer_refunds WHERE attempt_id=$1 AND refund_id<>$2', [input.attemptId, refund.id])).rows;
        if (prior.some(r => r.state !== 'recorded')) return state('blocked', 'prior_refund_unresolved');
        // Existing intent is immutable. Replay checks input, not refundableQuantity
        // already consumed by its own native refund record.
        let allocations;
        if (record) {
          allocations = { lines: input.lines.map(l => ({ lineItemId: l.lineItemId, quantity: l.quantity })).sort((a,b) => a.lineItemId.localeCompare(b.lineItemId)),
            goodsMinor: cents(input.goodsMinor).toString(), taxMinor: cents(input.taxMinor).toString(), shippingMinor: cents(input.shippingMinor).toString(), otherMinor: cents(input.otherMinor).toString() };
          for (const line of input.lines) object(line, ['lineItemId','quantity'], ['lineItemId','quantity']);
        } else allocations = allocation(input, refund, external, prior);
        const request = payload(proof.binding, proof.orderId, refund, allocations, external.transactionId);
        if (record && (record.attempt_id !== input.attemptId || record.store_id !== row.id || record.owner_id !== session.user.id
          || record.payment_id !== proof.binding.paymentId || record.account_id !== proof.binding.accountId || record.shopify_order_id !== proof.orderId
          || String(record.amount_minor) !== refund.amountMinor || record.payload_hash !== hash(request))) mismatch();
        await owned(session, row);
        const latest = await load(client, input.attemptId, row.id);
        if (!isDeepStrictEqual(latest.binding, proof.binding) || latest.orderId !== proof.orderId) mismatch();
        if (!record) {
          await client.query(`INSERT INTO mulch_customer_refunds(refund_id,attempt_id,checkout_id,payment_id,store_id,owner_id,account_id,
            shop_id,shop_domain,shopify_order_id,original_transaction_id,amount_minor,currency,allocations,native_payload,payload_hash)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'usd',$13::jsonb,$14::jsonb,$15)`,
          [refund.id,input.attemptId,proof.binding.checkoutId,proof.binding.paymentId,row.id,session.user.id,proof.binding.accountId,
            proof.binding.shopId,proof.binding.shopDomain,proof.orderId,external.transactionId,refund.amountMinor,encoded(allocations),encoded(request),hash(request)]);
          record = (await client.query('SELECT * FROM mulch_customer_refunds WHERE refund_id=$1', [refund.id])).rows[0];
          if (!record) unavailable();
        }
        const save = async (s, issue = null, nativeId = null) => {
          const saved = (await client.query(`UPDATE mulch_customer_refunds SET state=$2,issue=$3,
            shopify_refund_id=COALESCE(shopify_refund_id,$4),recorded_at=CASE WHEN $4::text IS NULL THEN recorded_at ELSE COALESCE(recorded_at,clock_timestamp()) END,
            updated_at=clock_timestamp() WHERE refund_id=$1 RETURNING *`, [refund.id,s,issue,nativeId])).rows[0];
          if (!saved) unavailable(); return publicRecord(saved);
        };
        const found = recovered(external.order, record);
        if (found) {
          if (record.shopify_refund_id && record.shopify_refund_id !== found) mismatch();
          return save('recorded', null, found);
        }
        if (record.state === 'recorded') mismatch();
        // A committed write marker NEVER resets, even on explicit rejection or
        // empty lookup. No second financial/accounting POST is automatically safe.
        if (record.write_started_at) return save('unknown', 'native_outcome_unknown');
        await owned(session, row); await assertPaidOrderBinding(client, proof.binding);
        const refreshedTruth = await truth(latest, native.deadline);
        if (!isDeepStrictEqual(refreshedTruth.refunds.find(r => r.id === refund.id), refund)) mismatch();
        external = await readNative();
        const recoveredBeforeWrite = recovered(external.order, record);
        if (recoveredBeforeWrite) return save('recorded', null, recoveredBeforeWrite);
        allocation(input, refund, external, prior); // quantities may change during reads
        const marked = (await client.query(`UPDATE mulch_customer_refunds SET state='submitting',write_started_at=clock_timestamp(),updated_at=clock_timestamp()
          WHERE refund_id=$1 AND write_started_at IS NULL RETURNING *`, [refund.id])).rows[0];
        if (!marked) return save('unknown', 'native_outcome_unknown');
        let result;
        try { result = await native.recordExternalRefund(request); }
        catch { return save('unknown', 'native_outcome_unknown'); }
        if (result?.rejected === true && result.refund === null) return save('review', 'native_rejected');
        if (!gid('Refund', result?.refund?.id)) return save('unknown', 'native_outcome_unknown');
        try {
          const verified = recovered((await readNative()).order, record);
          if (!verified) return save('unknown', 'native_outcome_unknown');
          if (verified !== result.refund.id) return save('review', 'native_proof_mismatch');
          await owned(session, row); await assertPaidOrderBinding(client, proof.binding);
          return save('recorded', null, verified);
        } catch { return save('unknown', 'native_outcome_unknown'); }
      });
    } catch (error) {
      if (error instanceof AppError) throw error;
      broken = true; unavailable();
    } finally {
      if (locked) { try { await client.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [`mulch-customer-refund:${input.attemptId}`]); } catch { broken = true; } }
      client.release(broken);
    }
  }
  async function handle(req, res, url, context = {}) {
    if (!isCustomerRefundMerchantPath(url.pathname)) return false;
    if (url.search) fail('invalid_input', 'Refund reconciliation accepts no query parameters.');
    const match = /^\/api\/stores\/([^/]+)\/customer-refunds(?:\/(inspect|reconcile))?$/.exec(url.pathname);
    uuid(match[1]);
    if (!context.session?.user || context.row?.id !== match[1]) fail('unauthenticated', 'Protected owner context is required.', 401);
    if (!match[2] && req.method === 'GET') { send(res, 200, await list(context.session, context.row)); return true; }
    if (match[2] && req.method === 'POST') {
      const result = await (match[2] === 'inspect' ? inspect : reconcile)(context.session, context.row, await readBody(req));
      send(res, 200, result); return true;
    }
    fail('not_found', 'Refund reconciliation route not found.', 404);
  }
  return Object.freeze({ handle, inspect, reconcile, reconcileEvent, list, schemaReady, configured: enabled && provider?.configured === true });
}
