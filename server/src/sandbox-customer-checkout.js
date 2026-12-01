import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { AppError, fail, uuid } from './security.js';
import { sandboxCustomerEnabled, sandboxWhopConfiguration, createSandboxWhop, matchingMetadata, SANDBOX_FLOW, SANDBOX_WHOP_VERSION, SANDBOX_TITLE_V2_CREATING } from './sandbox-whop.js';
import { createSandboxShopifyOrders } from './sandbox-shopify-orders.js';
import { sandboxShopifyDiagnosticMessage } from './sandbox-shopify-diagnostics.js';

const OWNER_EMAIL = 'main@mulchcheckout.com';
const messages = Object.freeze({
  waiting: 'Waiting for a signed Whop sandbox payment notification. A checkout return is not proof of payment.',
  uncertain: 'Shopify may have created the test order. Reconcile this attempt; do not start a replacement purchase.',
  unknown: 'The sandbox operation could not be verified. Retry this same attempt; no live fallback or real charge was used.',
});
const digest = value => createHash('sha256').update(value).digest('hex');
export function customerAttemptView(row) {
  return { id: row.id, state: row.state, ...(row.purchase_url ? { purchaseUrl: row.purchase_url } : {}),
    ...(row.payment_id ? { paymentId: row.payment_id } : {}), ...(row.order_data ? { order: row.order_data } : {}),
    ...(row.safe_message ? { message: row.safe_message } : {}) };
}
export async function verifyCustomerWebhook(req, config, now = Date.now()) {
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
  if (body?.api_version !== 'v1' || body.api_version_date !== SANDBOX_WHOP_VERSION || body.account_id !== config.accountId || body.type !== 'payment.succeeded') invalid();
  // Billing subscriptions and unrelated account events are acknowledged but
  // ignored, so this new endpoint cannot write orders for existing tier sales.
  if (body.data?.metadata?.mulch_flow !== SANDBOX_FLOW) return { ignored: true };
  const paymentId = body.data?.id; const checkoutId = body.data?.metadata?.mulch_checkout_id;
  if (!/^pay_[A-Za-z0-9]+$/.test(paymentId || '') || body.data.account_id !== config.accountId) invalid();
  uuid(checkoutId);
  return { id, paymentId, checkoutId, metadata: body.data.metadata, hash: digest(JSON.stringify([body.type, body.account_id, paymentId, checkoutId, body.data.checkout_configuration_id, body.data.metadata])) };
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
        const saved = (await client.query("UPDATE mulch_sandbox_customer_checkouts SET state='order_created',order_id=$2,order_data=$3::jsonb,safe_message=NULL,updated_at=clock_timestamp() WHERE id=$1 RETURNING *", [id,result.id,JSON.stringify(result)])).rows[0];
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
  async function receive(req) {
    requireReady(); const event = await verifyCustomerWebhook(req, config);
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
  return Object.freeze({ enabled, configured: config.configured, status, create, process, receive });
}
