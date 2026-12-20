import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { AppError, fail, object, uuid, integer, readBody, send } from './security.js';
import { minor, moneyMinor } from '@mulch/merchant-fees/src/policy.js';
import { ShopperWhopProvider } from './shopper-whop.js';
import { MERCHANT_WHOP_PARENT } from './merchant-whop.js';
import { paidOrderBinding, assertPaidOrderBinding } from './shopify-paid-order-access.js';
import { CUSTOMER_REFUND_ORDER_QUERY, createCustomerRefundShopifyAdapter, verifyCustomerRefundFinancialProof,
  verifyCustomerRefundFinancialAllocation, refundNativeMoney, NATIVE_FINANCIAL_BLOCKER } from './customer-refunds-provider.js';

/** Whop GET-only contracts retained unchanged. Shopify monetary contracts and
 * the fail-closed no-mutation decision are documented in customer-refunds-provider.js. */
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

export { CUSTOMER_REFUND_SHOPIFY_VERSION, CUSTOMER_REFUND_ORDER_QUERY, createCustomerRefundNativeRecorder,
  createCustomerRefundShopifyAdapter, verifyCustomerRefundFinancialProof } from './customer-refunds-provider.js';

/** Parent retains genuine session, CSRF and paid-Premium owner gates. Whop is
 * GET-only. Shopify uses the original withPaidOrderOwnership read closure.
 * No customer refund route, mutation capability, automatic inventory change,
 * native refundCreate, processor refund, or payment recovery exists here.
 * Monetary reconciliation requires independently existing financial evidence;
 * legacy zero-money records remain immutable and are never promoted to sync.
 */
export function createCustomerRefunds({ pool, env = {}, models, provider = new CustomerRefundWhopReader(env), shopify } = {}) {
  const enabled = env.MULCH_CUSTOMER_REFUND_RECONCILIATION_ENABLED === 'true';
  const refundShopify = typeof shopify?.withCustomerRefundOwnership === 'function' ? shopify
    : createCustomerRefundShopifyAdapter({ pool, env, models, shopify });
  async function schemaReady() {
    try {
      const r = (await pool.query(`SELECT to_regclass('mulch_customer_refunds') AS refunds,
        to_regclass('mulch_customer_refund_reconciliations') AS financial,
        to_regclass('mulch_schema_migrations') AS migrations`)).rows[0];
      return !!r?.refunds && !!r?.financial && !!r?.migrations
        && (await pool.query('SELECT version FROM mulch_schema_migrations WHERE version IN (14,23)')).rows.length === 2;
    } catch { return false; }
  }
  async function ready() {
    if (!enabled || provider?.configured !== true || !pool?.connect || !models?.storeRow
      || !models?.fees?.repository?.capture || !provider?.payment || !provider?.refund || !provider?.refunds || !await schemaReady()) unavailable();
  }
  async function load(reader, attemptId, storeId) {
    const order = (await reader.query('SELECT * FROM mulch_shopper_orders WHERE attempt_id=$1 AND store_id=$2', [attemptId, storeId])).rows[0];
    if (!order || order.state !== 'recorded' || !gid('Order', order.shopify_order_id)) mismatch();
    const binding = paidOrderBinding({ checkoutId: order.checkout_id, attemptId, paymentId: order.payment_id,
      storeId: order.store_id, ownerId: order.owner_id, shopDomain: order.shop_domain, shopId: order.shop_id, accountId: order.account_id });
    await assertPaidOrderBinding(reader, binding);
    const attempt = (await reader.query('SELECT * FROM mulch_fee_attempts WHERE id=$1', [attemptId])).rows[0];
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
      attribution: 'owner-required', nativeMutationSupported: false, message: NATIVE_FINANCIAL_BLOCKER };
  }
  async function reconcileEvent(job) {
    object(job, ['attemptId', 'storeId', 'paymentId', 'accountId'], ['attemptId', 'storeId', 'paymentId', 'accountId']);
    uuid(job.attemptId); uuid(job.storeId); await ready();
    const proof = await load(pool, job.attemptId, job.storeId);
    if (proof.binding.paymentId !== job.paymentId || proof.binding.accountId !== job.accountId) mismatch();
    const value = await truth(proof, Date.now() + 24000);
    return { ...state('verified'), refundedMinor: value.refundedMinor, nativeWrite: false, ownerReconciliationRequired: true };
  }
  const financialRecord = r => ({ ...publicRecord({ ...r, state: 'recorded', issue: null }),
    nativeFinancialPostingVerified: true, verification: 'independently_read_existing_financial_record',
    nativeMutationSupported: false, originalTransactionId: r.original_transaction_id,
    orderRefundedMinorAtReconciliation: String(r.receipt.orderRefundedMinor) });
  async function list(session, row) {
    await owned(session, row);
    if (!await schemaReady()) return { ...state('blocked', 'schema_unavailable'), items: [], available: false };
    const records = (await pool.query('SELECT * FROM mulch_customer_refund_reconciliations WHERE store_id=$1 ORDER BY recorded_at DESC,refund_id LIMIT 100', [row.id])).rows;
    const legacy = (await pool.query('SELECT * FROM mulch_customer_refunds WHERE store_id=$1 ORDER BY created_at DESC,refund_id LIMIT 100', [row.id])).rows;
    await owned(session, row);
    return { ...state('saved'), items: records.map(financialRecord), legacyItems: legacy.map(r => publicRecord({ ...r,
      state: r.state === 'recorded' ? 'review' : r.state, issue: 'legacy_zero_money_record' })), available: false,
      reconciliationConfigured: enabled && provider?.configured === true
        && (typeof shopify?.withCustomerRefundOwnership === 'function' || typeof shopify?.withPaidOrderOwnership === 'function'),
      nativeMutationSupported: false, message: NATIVE_FINANCIAL_BLOCKER };
  }
  async function reconcile(session, row, input) {
    object(input, ['attemptId', 'refundId', 'shopifyRefundId', 'confirmed', 'inventoryPolicy', 'lines', 'goodsMinor', 'taxMinor', 'shippingMinor', 'otherMinor'],
      ['attemptId', 'refundId', 'confirmed', 'inventoryPolicy', 'lines', 'goodsMinor', 'taxMinor', 'shippingMinor', 'otherMinor']);
    uuid(input.attemptId); if (!RF.test(input.refundId || '') || (input.shopifyRefundId !== undefined && !gid('Refund', input.shopifyRefundId))) mismatch();
    if (input.confirmed !== true || input.inventoryPolicy !== 'no_restock') fail('customer_refund_intent_required', 'Explicit owner reconciliation and no-restock policy are required.', 409);
    await ready(); await owned(session, row);
    if (typeof shopify?.withCustomerRefundOwnership !== 'function' && typeof shopify?.withPaidOrderOwnership !== 'function') unavailable();
    const client = await pool.connect(); let locked = false, broken = false;
    try {
      locked = (await client.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked', [`mulch-customer-refund:${input.attemptId}`])).rows[0]?.locked === true;
      if (!locked) return state('pending', 'reconciliation_busy');
      const proof = await load(client, input.attemptId, row.id);
      if (proof.binding.ownerId !== session.user.id || proof.binding.shopDomain !== row.shop_domain) mismatch();
      const value = await truth(proof, Date.now() + 24000), refund = value.refunds.find(r => r.id === input.refundId);
      if (!refund || refund.status !== 'succeeded' || refund.networkInitiated || cents(refund.amountMinor) <= 0n) mismatch();
      const single = normalizedRefund(proof.binding, await provider.refund(refund.id, Date.now() + 8000));
      if (!isDeepStrictEqual(single, refund)) mismatch();
      // Never guess a Shopify refund from amount alone and never create one.
      if (!input.shopifyRefundId) return { ...state('blocked', 'native_financial_evidence_required'), nativeMutationSupported: false, message: NATIVE_FINANCIAL_BLOCKER };
      const intent = Object.freeze({ actorId: session.user.id, confirmed: true, refundId: refund.id, orderId: proof.orderId,
        inventoryPolicy: 'no_restock', moneyMovement: false });
      return await refundShopify.withCustomerRefundOwnership(proof.binding, intent, async native => {
        if (!native || native.shop !== proof.binding.shopDomain || native.shopId !== proof.binding.shopId
          || !Number.isFinite(native.deadline) || native.deadline <= Date.now() || typeof native.read !== 'function') unavailable();
        const readNative = async () => verifyCustomerRefundFinancialProof(await native.read(CUSTOMER_REFUND_ORDER_QUERY, { id: proof.orderId }),
          proof.binding, proof.attempt, proof.orderId, value.refundedMinor);
        const initial = await readNative(), selected = initial.refunds.get(input.shopifyRefundId);
        if (!selected || selected.amountMinor === '0') return { ...state('blocked', 'native_financial_evidence_required'), nativeMutationSupported: false, message: NATIVE_FINANCIAL_BLOCKER };
        if (selected.amountMinor !== refund.amountMinor) mismatch();
        const record = (await client.query('SELECT * FROM mulch_customer_refund_reconciliations WHERE refund_id=$1', [refund.id])).rows[0];
        const prior = (await client.query('SELECT * FROM mulch_customer_refund_reconciliations WHERE attempt_id=$1 AND refund_id<>$2', [input.attemptId, refund.id])).rows;
        const legacy = (await client.query('SELECT * FROM mulch_customer_refunds WHERE attempt_id=$1', [input.attemptId])).rows;
        if (legacy.some(r => r.write_started_at && r.state !== 'recorded')) return { ...state('blocked', 'legacy_native_outcome_unresolved'), message: 'An earlier native write has an unresolved outcome. Only independent read-only investigation is safe; no native mutation or replay was attempted.' };
        const allocations = verifyCustomerRefundFinancialAllocation(input, selected, initial, prior);
        const nativeRefund = { id: input.shopifyRefundId, amountMinor: selected.amountMinor, originalTransactionId: initial.originalTransactionId,
          transactions: selected.transactions.map(t => ({ id: t.id, amountMinor: refundNativeMoney(t.amountSet).toString(),
            parentId: t.parentTransaction.id, gateway: t.gateway, kind: t.kind, status: t.status, manualPaymentGateway: true })).sort((a,b) => a.id.localeCompare(b.id)),
          allocations };
        const identity = { version: 2, binding: proof.binding, orderId: proof.orderId, refundId: refund.id, amountMinor: refund.amountMinor,
          currency: 'usd', inventoryPolicy: 'no_restock', nativeRefund };
        const intentHash = hash(identity);
        if (record && (record.intent_hash !== intentHash || record.receipt_hash !== hash(record.receipt)
          || !isDeepStrictEqual(record.receipt.identity, identity) || cents(String(record.amount_minor)) !== cents(refund.amountMinor)
          || cents(record.receipt.orderRefundedMinor) > cents(initial.orderRefundedMinor))) mismatch();
        // Fresh Whop, Shopify and original tenant binding immediately before the
        // autocommitted immutable local receipt. No provider mutation exists.
        const freshTruth = await truth(proof, native.deadline);
        if (!isDeepStrictEqual(freshTruth.refunds.find(r => r.id === refund.id), refund)) mismatch();
        const secondSingle = normalizedRefund(proof.binding, await provider.refund(refund.id, native.deadline));
        if (!isDeepStrictEqual(secondSingle, refund)) mismatch();
        const final = verifyCustomerRefundFinancialProof(await native.read(CUSTOMER_REFUND_ORDER_QUERY, { id: proof.orderId }),
          proof.binding, proof.attempt, proof.orderId, freshTruth.refundedMinor);
        if (final.orderRefundedMinor !== initial.orderRefundedMinor || !isDeepStrictEqual(final.refunds.get(input.shopifyRefundId), selected)) mismatch();
        await owned(session, row); const latest = await load(client, input.attemptId, row.id);
        if (!isDeepStrictEqual(latest.binding, proof.binding) || latest.orderId !== proof.orderId || native.deadline <= Date.now()) mismatch();
        if (record) return financialRecord(record);
        const receipt = { identity, whopRefund: refund, whopRefundedMinor: freshTruth.refundedMinor,
          orderRefundedMinor: final.orderRefundedMinor, moneyMovement: false, nativeMutation: false, inventoryMutation: false };
        await client.query(`INSERT INTO mulch_customer_refund_reconciliations(refund_id,attempt_id,checkout_id,payment_id,store_id,owner_id,
          account_id,shop_id,shop_domain,shopify_order_id,shopify_refund_id,original_transaction_id,amount_minor,currency,allocations,intent_hash,receipt,receipt_hash)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'usd',$14::jsonb,$15,$16::jsonb,$17) ON CONFLICT(refund_id) DO NOTHING`,
        [refund.id,input.attemptId,proof.binding.checkoutId,proof.binding.paymentId,row.id,session.user.id,proof.binding.accountId,
          proof.binding.shopId,proof.binding.shopDomain,proof.orderId,input.shopifyRefundId,final.originalTransactionId,refund.amountMinor,
          encoded(allocations),intentHash,encoded(receipt),hash(receipt)]);
        const saved = (await client.query('SELECT * FROM mulch_customer_refund_reconciliations WHERE refund_id=$1', [refund.id])).rows[0];
        if (!saved || saved.intent_hash !== intentHash || saved.receipt_hash !== hash(saved.receipt) || !isDeepStrictEqual(saved.receipt, receipt)) unavailable();
        return financialRecord(saved);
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
  return Object.freeze({ handle, inspect, reconcile, reconcileEvent, list, schemaReady, configured: enabled && provider?.configured === true,
    nativeMutationSupported: false });
}
