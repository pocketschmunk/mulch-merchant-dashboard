import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { AppError, fail, uuid } from './security.js';
import { sandboxCustomerEnabled, sandboxWhopConfiguration, createSandboxWhop, matchingMetadata, SANDBOX_FLOW, SANDBOX_WHOP_VERSION, SANDBOX_TITLE_V2_CREATING } from './sandbox-whop.js';
import { createSandboxShopifyOrders, sandboxCheckoutOrderTag } from './sandbox-shopify-orders.js';
import { sandboxShopifyDiagnosticMessage } from './sandbox-shopify-diagnostics.js';

const OWNER_EMAIL = 'main@mulchcheckout.com';
const messages = Object.freeze({
  waiting: 'Waiting for a signed Whop sandbox payment notification. A checkout return is not proof of payment.',
  uncertain: 'Shopify may have created the test order. Reconcile this attempt; do not start a replacement purchase.',
  unknown: 'The sandbox operation could not be verified. Retry this same attempt; no live fallback or real charge was used.',
});
// Explicit owner approval received December 1, 2026. This is not a generic retry permission.
export const APPROVED_ORDER_RECOVERY = Object.freeze({
  attemptId: '21e35542-3137-4b1f-87f5-3ad1240f06d8',
  storeId: '4d34a430-95c6-4ca2-9612-bbc841597cb4',
  paymentId: 'pay_AY5Ux7Vs3ZCXNx', accountId: 'biz_ErfFBxmtTYn871',
  approval: 'owner-2026-12-01T21:39:24Z',
});
export const APPROVED_DIAGNOSTIC_RECOVERY = Object.freeze({
  ...APPROVED_ORDER_RECOVERY, approval: 'owner-2026-12-01T22:40:24Z',
});
export const APPROVED_TAG_CORRECTION = Object.freeze({
  ...APPROVED_ORDER_RECOVERY, approval: 'owner-2026-12-01T23:11:28Z',
  orderTag: 'mulch-sbx-81e180a1ba299614696e63a4',
});
function approvedRecoveryTarget(row) {
  return row.id === APPROVED_ORDER_RECOVERY.attemptId && row.store_id === APPROVED_ORDER_RECOVERY.storeId
    && row.payment_id === APPROVED_ORDER_RECOVERY.paymentId && row.account_id === APPROVED_ORDER_RECOVERY.accountId;
}
function recoveryAvailable(row) {
  return approvedRecoveryTarget(row) && row.state === 'order_uncertain' && Boolean(row.order_write_started_at)
    && Boolean(row.payment_verified_at) && !row.order_id && row.order_data == null;
}
function diagnosticRecoveryAvailable(row) {
  const original = row.order_data?.operatorRecovery;
  return approvedRecoveryTarget(row) && row.state === 'order_uncertain' && Boolean(row.order_write_started_at)
    && Boolean(row.payment_verified_at) && !row.order_id && row.order_data?.test === true
    && original?.version === 1 && original.approval === APPROVED_ORDER_RECOVERY.approval
    && original.outcome === 'known_rejection' && !Object.hasOwn(row.order_data, 'operatorDiagnosticRecovery');
}
function tagCorrectionAvailable(row) {
  const original = row.order_data?.operatorRecovery;
  const diagnostic = row.order_data?.operatorDiagnosticRecovery;
  return approvedRecoveryTarget(row) && row.state === 'order_uncertain' && Boolean(row.order_write_started_at)
    && Boolean(row.payment_verified_at) && !row.order_id && row.order_data?.test === true
    && original?.version === 1 && original.approval === APPROVED_ORDER_RECOVERY.approval && original.outcome === 'known_rejection'
    && diagnostic?.version === 1 && diagnostic.approval === APPROVED_DIAGNOSTIC_RECOVERY.approval && diagnostic.outcome === 'known_rejection'
    && typeof diagnostic.diagnostic === 'string' && diagnostic.diagnostic.includes('Order Order tags is invalid.')
    && !Object.hasOwn(row.order_data, 'operatorTagCorrection');
}
const digest = value => createHash('sha256').update(value).digest('hex');
export function customerAttemptView(row) {
  const recovery = row.order_data?.operatorRecovery;
  return { id: row.id, state: row.state, ...(row.purchase_url ? { purchaseUrl: row.purchase_url } : {}),
    ...(row.payment_id ? { paymentId: row.payment_id } : {}),
    ...(row.state === 'order_created' && row.order_id && row.order_data?.id === row.order_id ? { order: row.order_data } : {}),
    ...(approvedRecoveryTarget(row) ? { recovery: { available: recoveryAvailable(row), used: Boolean(recovery),
      ...(['started', 'order_verified', 'known_rejection', 'stopped_before_write', 'uncertain'].includes(recovery?.outcome) ? { outcome: recovery.outcome } : {}) } } : {}),
    ...(approvedRecoveryTarget(row) ? { diagnosticRecovery: { available: diagnosticRecoveryAvailable(row), used: Boolean(row.order_data?.operatorDiagnosticRecovery),
      ...(['started', 'order_verified', 'known_rejection', 'stopped_before_write', 'uncertain'].includes(row.order_data?.operatorDiagnosticRecovery?.outcome) ? { outcome: row.order_data.operatorDiagnosticRecovery.outcome } : {}) } } : {}),
    ...(approvedRecoveryTarget(row) && Object.hasOwn(row.order_data || {}, 'operatorTagCorrection') ? { tagCorrection: { used: true,
      ...(['started', 'order_verified', 'known_rejection', 'stopped_before_write', 'uncertain'].includes(row.order_data?.operatorTagCorrection?.outcome) ? { outcome: row.order_data.operatorTagCorrection.outcome } : {}) } } : {}),
    ...(row.safe_message ? { message: row.safe_message } : {}) };
}
export async function verifyCustomerWebhook(req, config, now = Date.now(), allowedFlows = [SANDBOX_FLOW]) {
  if (!config.configured) fail('sandbox_checkout_unconfigured', 'Sandbox webhook is not configured.', 503);
  const invalid = () => fail('sandbox_webhook_invalid', 'The Whop sandbox webhook signature or envelope is invalid.', 401);
  for (const name of ['webhook-id','webhook-timestamp','webhook-signature','content-type']) {
    if (typeof req.headers[name] !== 'string' || (req.rawHeaders || []).filter((value,index) => index % 2 === 0 && value.toLowerCase() === name).length > 1) invalid();
  }
  const id = req.headers['webhook-id']; const timestamp = req.headers['webhook-timestamp'];
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id) || !/^[1-9][0-9]{9}$/.test(timestamp) || Math.abs(now - Number(timestamp) * 1000) > 300000) invalid();
  if (!/^application\/json(?:\s*;.*)?$/i.test(req.headers['content-type'])) invalid();
  if (req.headers['content-length'] !== undefined && (!/^[0-9]+$/.test(req.headers['content-length']) || Number(req.headers['content-length']) > 262144)) fail('body_too_large', 'Whop webhook exceeds 256 KiB.', 413);
  const chunks = []; let size = 0;
  for await (const chunk of req) { const bytes = Buffer.from(chunk); size += bytes.length; if (size > 262144) fail('body_too_large', 'Whop webhook exceeds 256 KiB.', 413); chunks.push(bytes); }
  const raw = Buffer.concat(chunks);
  const expected = createHmac('sha256', config.webhookSecret).update(`${id}.${timestamp}.`).update(raw).digest();
  const signatures = req.headers['webhook-signature'].split(' ');
  if (signatures.length > 5 || !signatures.some(value => {
    if (!/^v1,[A-Za-z0-9+/]{43}=$/.test(value)) return false;
    const supplied = Buffer.from(value.slice(3), 'base64'); return supplied.length === expected.length && timingSafeEqual(expected, supplied);
  })) invalid();
  let body; try { body = JSON.parse(raw.toString('utf8')); } catch { invalid(); }
  const childOnly = config.childResourceEvents === true && allowedFlows.length === 1
    && allowedFlows[0] === 'mulch-sandbox-merchant-cart-v1';
  if (body?.api_version !== 'v1' || body.api_version_date !== SANDBOX_WHOP_VERSION || body.type !== 'payment.succeeded') invalid();
  if (childOnly ? (!/^biz_[A-Za-z0-9]+$/.test(body.account_id || '')
    || [config.accountId, 'biz_9mMz04b8KEJcd7'].includes(body.account_id)) : body.account_id !== config.accountId) invalid();
  // Billing subscriptions and unrelated account events are acknowledged but
  // ignored, so this new endpoint cannot write orders for existing tier sales.
  const flow = body.data?.metadata?.mulch_flow;
  if (!allowedFlows.includes(flow)) return { ignored: true };
  const paymentId = body.data?.id; const checkoutId = body.data?.metadata?.mulch_checkout_id;
  if (!/^pay_[A-Za-z0-9]+$/.test(paymentId || '') || body.data.account_id !== body.account_id) invalid();
  if (childOnly && (typeof body.data.checkout_configuration_id !== 'string' || !/^ch_[A-Za-z0-9]+$/.test(body.data.checkout_configuration_id))) invalid();
  uuid(checkoutId);
  return { id, paymentId, checkoutId, metadata: body.data.metadata, ...(allowedFlows.length > 1 || childOnly ? { flow } : {}),
    ...(childOnly ? { accountId: body.account_id, checkoutConfigurationId: body.data.checkout_configuration_id } : {}),
    hash: digest(JSON.stringify([body.type, body.account_id, paymentId, checkoutId, body.data.checkout_configuration_id, body.data.metadata])) };
}
export function createSandboxCustomerCheckout({ pool, env, models, shopify, entitlements, whop: suppliedWhop, orders: suppliedOrders } = {}) {
  const enabled = sandboxCustomerEnabled(env); const config = sandboxWhopConfiguration(env);
  const whop = suppliedWhop || createSandboxWhop(config);
  const orders = suppliedOrders || createSandboxShopifyOrders();
  const inFlight = new Set();
  function requireReady() { if (!enabled || !config.configured) fail('sandbox_checkout_unconfigured', 'A separate sandbox checkout key and signed webhook must be configured. Live payments remain disabled.', 503); }
  async function owned(row, client = pool) {
    if (!enabled || row.shop_domain !== 'mulch-integration-test.myshopify.com') fail('sandbox_checkout_disabled', 'Customer checkout is restricted to the approved sandbox test store.', 409);
    const owner = (await client.query('SELECT id,email FROM mulch_users WHERE id=$1', [row.owner_id])).rows[0];
    if (owner?.email?.toLowerCase() !== OWNER_EMAIL) fail('sandbox_account_restricted', 'Only the approved sandbox owner can use customer checkout tests.', 403);
    return models.storeRow(row.owner_id, row.id, client);
  }
  async function locked(key, work) {
    const client = await pool.connect(); let acquired = false;
    try {
      acquired = (await client.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS acquired', [`mulch-sandbox-checkout:${key}`])).rows[0]?.acquired === true;
      if (!acquired) fail('sandbox_checkout_busy', 'This sandbox attempt is already being processed. Refresh its status.', 409);
      return await work(client);
    } finally {
      let discard = false;
      if (acquired) { try { await client.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [`mulch-sandbox-checkout:${key}`]); } catch { discard = true; } }
      client.release(discard);
    }
  }
  async function status(row) {
    await owned(row);
    const current = await shopify.status(row);
    const rows = (await pool.query('SELECT * FROM mulch_sandbox_customer_checkouts WHERE store_id=$1 ORDER BY created_at DESC LIMIT 20', [row.id])).rows;
    return { enabled, configured: config.configured, shopifyWriteReady: current.connected && current.shopId === 'gid://shopify/Shop/84411351291' && current.scopes.includes('write_orders'),
      attempts: rows.map(customerAttemptView), ...(!config.configured ? { message: 'Separate Whop sandbox customer-checkout credentials are required. Your existing billing key remains unchanged.' } : {}) };
  }
  async function create(row, requestId) {
    requireReady(); uuid(requestId); await owned(row);
    return locked(`create:${row.id}`, async client => {
      await owned(row, client);
      let attempt = (await client.query('SELECT * FROM mulch_sandbox_customer_checkouts WHERE store_id=$1 AND request_id=$2', [row.id,requestId])).rows[0];
      if (!attempt) {
        const count = (await client.query('SELECT count(*)::int AS count FROM mulch_sandbox_customer_checkouts WHERE store_id=$1', [row.id])).rows[0].count;
        if (count >= 20) fail('sandbox_attempt_limit', 'The temporary sandbox is limited to 20 checkout attempts.', 409);
        const current = await shopify.status(row);
        if (!current.connected || !current.scopes.includes('write_orders')) fail('sandbox_write_scope_required', 'Approve write_orders on the test store and reconnect Shopify before creating a checkout.', 409);
        attempt = (await client.query('INSERT INTO mulch_sandbox_customer_checkouts(id,store_id,owner_id,request_id,account_id,safe_message) VALUES($1,$2,$3,$4,$5,$6) RETURNING *', [randomUUID(),row.id,row.owner_id,requestId,config.accountId,SANDBOX_TITLE_V2_CREATING])).rows[0];
      }
      if (attempt.state !== 'creating') return customerAttemptView(attempt);
      const revision = attempt.safe_message === SANDBOX_TITLE_V2_CREATING ? 2 : 1;
      let checkout;
      try { checkout = await whop.create(attempt, revision); }
      catch (error) {
        // A successful or uncertain legacy request is never re-keyed. Whop
        // caches 4xx responses, so only this definitive validation refusal
        // permits a corrected request, durably marked BEFORE its provider I/O.
        if (revision !== 1 || !(error instanceof AppError) || error.code !== 'sandbox_checkout_title_rejected') throw error;
        attempt = (await client.query("UPDATE mulch_sandbox_customer_checkouts SET safe_message=$2,updated_at=clock_timestamp() WHERE id=$1 AND state='creating' AND payment_id IS NULL AND checkout_configuration_id IS NULL RETURNING *", [attempt.id,SANDBOX_TITLE_V2_CREATING])).rows[0];
        if (!attempt) fail('sandbox_checkout_busy', 'This attempt changed during recovery. Refresh its status.', 409);
        checkout = await whop.create(attempt, 2);
      }
      const saved = (await client.query("UPDATE mulch_sandbox_customer_checkouts SET state='checkout_ready',checkout_configuration_id=$2,variant_id=$3,purchase_url=$4,safe_message=$5,updated_at=clock_timestamp() WHERE id=$1 RETURNING *", [attempt.id,checkout.id,checkout.variantId,checkout.purchaseUrl,messages.waiting])).rows[0];
      return customerAttemptView(saved);
    });
  }
  async function process(row, id) {
    requireReady(); uuid(id); await owned(row);
    return locked(id, async client => {
      await owned(row, client);
      const attempt = (await client.query('SELECT * FROM mulch_sandbox_customer_checkouts WHERE id=$1 AND store_id=$2', [id,row.id])).rows[0];
      if (!attempt) fail('not_found', 'Sandbox checkout attempt not found.', 404);
      if (attempt.state === 'order_created') return customerAttemptView(attempt);
      // Recover only this durable creation request. create() acquires the same
      // store-create lock and reuses its stored identity/body/provider key.
      if (attempt.state === 'creating' && !attempt.payment_id) return create(row, attempt.request_id);
      if (!attempt.payment_id) return customerAttemptView(attempt);
      try {
        const payment = await whop.payment(attempt, Date.now() + 12000);
        await client.query("UPDATE mulch_sandbox_customer_checkouts SET state=CASE WHEN order_write_started_at IS NULL THEN 'payment_verified' ELSE state END,payment_verified_at=clock_timestamp(),safe_message=NULL,updated_at=clock_timestamp() WHERE id=$1", [id]);
        const result = await shopify.withSandboxOrderAccess(row, async access => {
          const options = { ...access, checkoutId: id, paymentId: payment.id };
          // A query is not a native uniqueness guarantee. Once a mutation was
          // sent, absence in a subsequent index lookup NEVER permits replay.
          if (attempt.order_write_started_at) {
            const found = await orders.reconcile(options);
            if (!found) fail('sandbox_order_uncertain', messages.uncertain, 409, { stage: 'lookup', reason: 'no_match' });
            return found;
          }
          await owned(row, client);
          await client.query("UPDATE mulch_sandbox_customer_checkouts SET state='order_creating',order_write_started_at=clock_timestamp(),safe_message=$2,updated_at=clock_timestamp() WHERE id=$1", [id,messages.uncertain]);
          return orders.create(options);
        });
        const proof = attempt.order_data?.operatorRecovery ? { ...result, operatorRecovery: attempt.order_data.operatorRecovery } : result;
        if (attempt.order_data?.operatorDiagnosticRecovery) proof.operatorDiagnosticRecovery = attempt.order_data.operatorDiagnosticRecovery;
        if (attempt.order_data?.operatorTagCorrection) proof.operatorTagCorrection = attempt.order_data.operatorTagCorrection;
        const saved = (await client.query("UPDATE mulch_sandbox_customer_checkouts SET state='order_created',order_id=$2,order_data=$3::jsonb,safe_message=NULL,updated_at=clock_timestamp() WHERE id=$1 RETURNING *", [id,result.id,JSON.stringify(proof)])).rows[0];
        return customerAttemptView(saved);
      } catch (error) {
        const latest = (await client.query('SELECT * FROM mulch_sandbox_customer_checkouts WHERE id=$1', [id])).rows[0];
        const uncertain = Boolean(latest.order_write_started_at);
        const diagnostic = sandboxShopifyDiagnosticMessage(error);
        const safeMessage = uncertain
          ? [messages.uncertain, diagnostic, attempt.order_write_started_at ? 'This reconciliation was read-only; no order was resubmitted.' : ''].filter(Boolean).join(' ')
          : error instanceof AppError ? error.message : messages.unknown;
        await client.query('UPDATE mulch_sandbox_customer_checkouts SET state=$2,safe_message=$3,updated_at=clock_timestamp() WHERE id=$1', [id,uncertain ? 'order_uncertain' : 'blocked',safeMessage]);
        return customerAttemptView((await client.query('SELECT * FROM mulch_sandbox_customer_checkouts WHERE id=$1', [id])).rows[0]);
      }
    });
  }
  async function recoverOnce(row, id, diagnostic = false, corrected = false, serverOwner = null) {
    requireReady(); uuid(id);
    if (!corrected) await owned(row);
    else if (serverOwner?.id !== row.owner_id || serverOwner?.email?.toLowerCase() !== OWNER_EMAIL
      || row.shop_domain !== 'mulch-integration-test.myshopify.com') fail('sandbox_account_restricted', 'The exact approved owner and test store are required.', 403);
    const approval = corrected ? APPROVED_TAG_CORRECTION : diagnostic ? APPROVED_DIAGNOSTIC_RECOVERY : APPROVED_ORDER_RECOVERY;
    const key = corrected ? 'operatorTagCorrection' : diagnostic ? 'operatorDiagnosticRecovery' : 'operatorRecovery';
    if (id !== approval.attemptId || row.id !== approval.storeId
      || config.accountId !== approval.accountId) fail('sandbox_recovery_not_approved', 'Recovery is approved only for the exact existing paid sandbox attempt.', 409);
    return locked(id, async client => {
      if (!corrected) await owned(row, client);
      const attempt = (await client.query('SELECT * FROM mulch_sandbox_customer_checkouts WHERE id=$1 AND store_id=$2', [id,row.id])).rows[0];
      if (!attempt || !approvedRecoveryTarget(attempt) || (corrected && attempt.owner_id !== serverOwner.id)) fail('sandbox_recovery_not_approved', 'This attempt does not match the approved recovery.', 409);
      // A duplicate/lost response/restart cannot repeat the approval. Normal process() still only reconciles.
      if (Object.hasOwn(attempt.order_data || {}, key) || attempt.state === 'order_created') return customerAttemptView(attempt);
      if (!(corrected ? tagCorrectionAvailable(attempt) : diagnostic ? diagnosticRecoveryAvailable(attempt) : recoveryAvailable(attempt))) fail('sandbox_recovery_not_ready', 'Keep this attempt read-only. The exact paid uncertain attempt is required.', 409);
      const marker = { ...(diagnostic || corrected ? attempt.order_data : {}), test: true, [key]: { version: 1, approval: approval.approval,
        ...(corrected ? { orderTag: approval.orderTag } : {}),
        startedAt: new Date().toISOString(), outcome: 'started', originalWriteStartedAt: attempt.order_write_started_at } };
      const pendingMessage = corrected ? 'The approved corrected-tag verification has been reserved and cannot be repeated. Both consumed recovery records are preserved.' : diagnostic
        ? 'The separately approved diagnostic recovery has been reserved and cannot be repeated. The original consumed recovery remains unchanged.'
        : 'The one approved recovery has been reserved and cannot be repeated. Its outcome is unconfirmed; use read-only reconciliation if interrupted.';
      const reservation = corrected
        ? "UPDATE mulch_sandbox_customer_checkouts SET order_data=$2::jsonb,safe_message=$3,updated_at=clock_timestamp() WHERE id=$1 AND store_id=$4 AND payment_id=$5 AND account_id=$6 AND state='order_uncertain' AND order_id IS NULL AND order_write_started_at IS NOT NULL AND payment_verified_at IS NOT NULL AND order_data->>'test'='true' AND order_data->'operatorRecovery'->>'approval'=$7 AND order_data->'operatorRecovery'->>'version'='1' AND order_data->'operatorRecovery'->>'outcome'='known_rejection' AND order_data->'operatorDiagnosticRecovery'->>'approval'=$8 AND order_data->'operatorDiagnosticRecovery'->>'version'='1' AND order_data->'operatorDiagnosticRecovery'->>'outcome'='known_rejection' AND order_data->'operatorDiagnosticRecovery'->>'diagnostic' LIKE $9 AND NOT (order_data ? 'operatorTagCorrection') RETURNING *"
        : diagnostic
        ? "UPDATE mulch_sandbox_customer_checkouts SET order_data=$2::jsonb,safe_message=$3,updated_at=clock_timestamp() WHERE id=$1 AND store_id=$4 AND payment_id=$5 AND account_id=$6 AND state='order_uncertain' AND order_id IS NULL AND order_write_started_at IS NOT NULL AND payment_verified_at IS NOT NULL AND order_data->>'test'='true' AND order_data->'operatorRecovery'->>'approval'=$7 AND order_data->'operatorRecovery'->>'version'='1' AND order_data->'operatorRecovery'->>'outcome'='known_rejection' AND NOT (order_data ? 'operatorDiagnosticRecovery') RETURNING *"
        : "UPDATE mulch_sandbox_customer_checkouts SET order_data=$2::jsonb,safe_message=$3,updated_at=clock_timestamp() WHERE id=$1 AND store_id=$4 AND payment_id=$5 AND account_id=$6 AND state='order_uncertain' AND order_data IS NULL AND order_id IS NULL AND order_write_started_at IS NOT NULL RETURNING *";
      const values = [id,JSON.stringify(marker),pendingMessage,row.id,approval.paymentId,approval.accountId];
      if (corrected) values.push(APPROVED_ORDER_RECOVERY.approval, APPROVED_DIAGNOSTIC_RECOVERY.approval, '%Order Order tags is invalid.%');
      else if (diagnostic) values.push(APPROVED_ORDER_RECOVERY.approval);
      const reserved = (await client.query(reservation, values)).rows[0];
      if (!reserved) fail('sandbox_checkout_busy', 'Recovery was already consumed or the attempt changed. Refresh status; do not resubmit an order.', 409);
      let writerInvoked = false;
      try {
        if (corrected) {
          // Reserve before native billing reads, too: failed paid checks must not
          // become a later automatic write after restart. All normal binding gates still apply.
          const access = await entitlements.access(serverOwner);
          if (access?.hasAccess !== true) fail('subscription_required', 'An active paid owner membership is required.', 402);
          await owned(row, client);
        }
        const payment = await whop.payment(reserved, Date.now() + 12000);
        if (payment.id !== approval.paymentId) fail('sandbox_recovery_payment_invalid', 'Current native payment did not match the approved recovery.', 409);
        const result = await shopify.withSandboxOrderAccess(row, async access => {
          await owned(row, client);
          writerInvoked = true;
          // The fixed writer itself rechecks native identity + exact reference BEFORE any mutation,
          // reuses a matching verified order and stops on read failure/ambiguity. No duplicate preflight.
          return orders.create({ ...access, checkoutId: id, paymentId: payment.id });
        });
        const proof = { ...result, ...(marker.operatorRecovery ? { operatorRecovery: marker.operatorRecovery } : {}),
          ...(marker.operatorDiagnosticRecovery ? { operatorDiagnosticRecovery: marker.operatorDiagnosticRecovery } : {}),
          [key]: { ...marker[key], outcome: 'order_verified', finishedAt: new Date().toISOString() } };
        const saved = (await client.query("UPDATE mulch_sandbox_customer_checkouts SET state='order_created',order_id=$2,order_data=$3::jsonb,safe_message=NULL,updated_at=clock_timestamp() WHERE id=$1 RETURNING *", [id,result.id,JSON.stringify(proof)])).rows[0];
        return customerAttemptView(saved);
      } catch (caught) {
        const latest = (await client.query('SELECT * FROM mulch_sandbox_customer_checkouts WHERE id=$1', [id])).rows[0];
        if (latest?.state === 'order_created') return customerAttemptView(latest);
        const knownRejection = caught instanceof AppError && caught.details?.noCreation === true;
        const beforeWrite = !writerInvoked || (caught instanceof AppError && ['identity','lookup'].includes(caught.details?.stage));
        const outcome = knownRejection ? 'known_rejection' : beforeWrite ? 'stopped_before_write' : 'uncertain';
        const diagnostic = sandboxShopifyDiagnosticMessage(caught);
        const detail = knownRejection ? 'Shopify rejected this recovery before order creation.' : beforeWrite
          ? 'Recovery stopped during payment/access/preflight checks; this recovery did not submit an order.'
          : 'The recovery outcome remains unconfirmed.';
        const consumed = key === 'operatorTagCorrection' ? 'The approved corrected-tag verification has been consumed and will not be repeated. Both recovery records are preserved.' : key === 'operatorDiagnosticRecovery' ? 'The separately approved diagnostic recovery has been consumed and will not be repeated. The original recovery history is preserved.' : 'The one approved recovery has been consumed and will not be repeated.';
        const message = [messages.uncertain, consumed, detail, diagnostic].filter(Boolean).join(' ');
        const data = { ...marker, [key]: { ...marker[key], outcome, finishedAt: new Date().toISOString(), ...(diagnostic ? { diagnostic } : {}) } };
        await client.query("UPDATE mulch_sandbox_customer_checkouts SET state='order_uncertain',order_data=$2::jsonb,safe_message=$3,updated_at=clock_timestamp() WHERE id=$1 AND order_id IS NULL", [id,JSON.stringify(data),message]);
        return customerAttemptView((await client.query('SELECT * FROM mulch_sandbox_customer_checkouts WHERE id=$1', [id])).rows[0]);
      }
    });
  }
  // Internal owner-approved maintenance action, never an unauthenticated HTTP route.
  async function runCorrectedVerification() {
    requireReady();
    const a = APPROVED_TAG_CORRECTION;
    if (config.accountId !== a.accountId || sandboxCheckoutOrderTag(a.attemptId) !== a.orderTag) fail('sandbox_recovery_not_approved', 'The approved sandbox account and corrected tag must match.', 409);
    const attempt = (await pool.query('SELECT * FROM mulch_sandbox_customer_checkouts WHERE id=$1 AND store_id=$2', [a.attemptId,a.storeId])).rows[0];
    if (!attempt || !approvedRecoveryTarget(attempt)) fail('sandbox_recovery_not_approved', 'The exact paid attempt is required.', 409);
    const user = (await pool.query('SELECT id,email,name FROM mulch_users WHERE id=$1', [attempt.owner_id])).rows[0];
    if (user?.email?.toLowerCase() !== OWNER_EMAIL) fail('sandbox_account_restricted', 'Only the approved sandbox owner may run this verification.', 403);
    if (Object.hasOwn(attempt.order_data || {}, 'operatorTagCorrection') || attempt.state === 'order_created') return customerAttemptView(attempt);
    if (!tagCorrectionAvailable(attempt)) fail('sandbox_recovery_not_ready', 'Both consumed recovery records and the exact tag rejection must match.', 409);
    const row = (await pool.query('SELECT * FROM mulch_app_stores WHERE id=$1 AND owner_id=$2', [a.storeId,user.id])).rows[0];
    if (!row) fail('sandbox_account_restricted', 'The approved owner must own the exact test store.', 403);
    return recoverOnce(row,a.attemptId,false,true,user);
  }
  async function receive(req) {
    return receiveVerified(await verifyCustomerWebhook(req, config));
  }
  async function receiveVerified(event) {
    requireReady();
    if (event.ignored) return { ignored: true };
    return locked(event.checkoutId, async client => {
      const attempt = (await client.query('SELECT * FROM mulch_sandbox_customer_checkouts WHERE id=$1', [event.checkoutId])).rows[0];
      if (!attempt || attempt.account_id !== config.accountId || !matchingMetadata(event.metadata,attempt)) fail('sandbox_webhook_binding_invalid', 'Webhook does not match a durable sandbox checkout.', 401);
      if (attempt.payment_id && attempt.payment_id !== event.paymentId) fail('sandbox_payment_conflict', 'A second payment for this checkout needs manual resolution; no second Shopify order will be created.', 409);
      const previous = (await client.query('SELECT * FROM mulch_sandbox_customer_webhooks WHERE webhook_id=$1', [event.id])).rows[0];
      if (previous && previous.event_hash !== event.hash) fail('sandbox_webhook_conflict', 'Conflicting webhook delivery identifier.', 409);
      await client.query('BEGIN');
      try {
        await client.query('INSERT INTO mulch_sandbox_customer_webhooks(webhook_id,event_hash,checkout_id,payment_id) VALUES($1,$2,$3,$4) ON CONFLICT(webhook_id) DO NOTHING', [event.id,event.hash,attempt.id,event.paymentId]);
        await client.query("UPDATE mulch_sandbox_customer_checkouts SET payment_id=$2,state=CASE WHEN state IN ('creating','checkout_ready','blocked') THEN 'payment_received' ELSE state END,updated_at=clock_timestamp() WHERE id=$1", [attempt.id,event.paymentId]);
        await client.query('COMMIT');
      } catch (error) { await client.query('ROLLBACK'); throw error; }
      // Only durable storage is acknowledged. No provider I/O delays the signed
      // intake response; the owner can explicitly process after a restart.
      setImmediate(() => { void kick(attempt.id).catch(() => {}); });
      return { accepted: true, duplicate: Boolean(previous) };
    });
  }
  async function kick(id) {
    if (inFlight.has(id)) return;
    inFlight.add(id);
    try {
      const attempt = (await pool.query('SELECT * FROM mulch_sandbox_customer_checkouts WHERE id=$1', [id])).rows[0];
      if (!attempt || attempt.state === 'order_created') return;
      const user = (await pool.query('SELECT id,email,name FROM mulch_users WHERE id=$1', [attempt.owner_id])).rows[0];
      if (user?.email?.toLowerCase() !== OWNER_EMAIL) return;
      const verified = await entitlements.refresh(user);
      if (verified?.hasAccess !== true) return;
      await process(await models.storeRow(user.id,attempt.store_id),id);
    } finally { inFlight.delete(id); }
  }
  return Object.freeze({ enabled, configured: config.configured, status, create, process, recoverOnce, runCorrectedVerification,
    diagnoseOnce: (row, id) => recoverOnce(row, id, true), receive, receiveVerified });
}
