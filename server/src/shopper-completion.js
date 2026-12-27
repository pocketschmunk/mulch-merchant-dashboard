import { createHash, randomUUID } from 'node:crypto';
import { unwrapWebhook } from '@whop/sdk/helpers';
import { WhopPaymentAdapter } from '@mulch/merchant-fees/src/whop-payment-adapter.js';
import { API_VERSION_DATE } from '@mulch/merchant-fees/src/whop.js';
import { MERCHANT_WHOP_PARENT } from './merchant-whop.js';
import { AppError, fail } from './security.js';

const GATES = ['LIVE_PAYMENT_ACTIVATION_APPROVED', 'TAX_INCLUSIVE_SANDBOX_VERIFIED',
  'ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE', 'BUYER_FEES_DISABLED_VERIFIED'];
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const EVENT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/;
const PAYMENT = /^pay_[A-Za-z0-9]{1,100}$/;
const ISSUES = new Set(['reconciliation_pending', 'processor_unavailable', 'retry_exhausted',
  'reconciliation_review', 'identity_mismatch', 'capture_review', 'snapshot_mismatch', 'refund_review',
  'native_access_unavailable', 'native_lookup_unavailable', 'native_lookup_ambiguous', 'native_proof_mismatch',
  'native_outcome_unknown', 'native_rejected', 'development_store_blocked', 'native_identity_mismatch']);
const safeIssue = (value, fallback) => ISSUES.has(value) ? value : fallback;
const unavailable = () => fail('shopper_completion_unavailable', 'Shopper completion is not ready.', 503);
const conflict = () => fail('shopper_completion_conflict', 'Completion identity conflicts with its original durable binding.', 409);
const invalid = () => fail('shopper_completion_invalid', 'A pinned payment event identity is required.', 400);
const sha = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const MAX_ATTEMPTS = 12, BATCH = 5, LEASE_SECONDS = 120;

// Explicit projections only. In particular, no buyer/contact, ciphertext, token,
// signature, provider response or raw webhook JSON is read into the queue.
const RESOLVE = `SELECT c.id AS checkout_id,c.store_id,c.owner_id,c.provider,c.environment,c.parent_account_id,
  c.account_id,c.product_id,c.review_id,c.api_date,c.payload_version,c.shop_id,c.command_hash,c.gross_minor::text,c.tax_minor::text,
  a.id AS attempt_id,a.command_key,a.order_reference,a.request_hash,a.payment_id,a.status AS payment_status,
  a.first_submit_at,a.gross_minor::text AS attempt_gross,a.tax_minor::text AS attempt_tax,
  f.id AS fee_store_id,f.merchant_id,f.account_id AS fee_account,f.product_id AS fee_product,f.shop_domain AS fee_shop,
  s.owner_id AS store_owner,s.shop_domain AS store_shop,
  n.owner_id AS native_owner,n.parent_account_id AS native_parent,n.external_id,n.account_id AS native_account,
  n.shop_id AS native_shop_id,n.shop_domain AS native_shop,n.state AS native_state
  FROM mulch_fee_attempts a JOIN mulch_shopper_checkouts c ON a.store_id=c.store_id::text
    AND (a.command_key='mulch-checkout-' || c.id::text OR a.order_reference='mulch-checkout:' || c.id::text)
  LEFT JOIN mulch_fee_stores f ON f.id=a.store_id
  LEFT JOIN mulch_app_stores s ON s.id=c.store_id
  LEFT JOIN mulch_merchant_whop_accounts n ON n.store_id=c.store_id`;

async function rawJson(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers?.['content-type'] || ''))
    fail('json_required', 'Content-Type must be application/json.', 415);
  if (req.headers?.['content-encoding'] && req.headers['content-encoding'] !== 'identity') invalid();
  const declared = req.headers?.['content-length'];
  if (declared !== undefined && (!/^\d+$/.test(String(declared)) || Number(declared) > 65536))
    fail('body_too_large', 'Body exceeds 64 KiB.', 413);
  const chunks = []; let size = 0;
  for await (const value of req) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
    size += chunk.byteLength;
    if (size > 65536) fail('body_too_large', 'Body exceeds 64 KiB.', 413);
    chunks.push(chunk);
  }
  if (!size) invalid();
  try { return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)); }
  catch { invalid(); }
}
function signedHeaders(req) {
  const result = {};
  for (const key of ['webhook-id', 'webhook-timestamp', 'webhook-signature']) {
    const value = req.headers?.[key];
    if (typeof value !== 'string' || !value || value.length > 4096)
      fail('invalid_signature', 'Webhook signature verification failed.', 401);
    // Node joins duplicate headers; never let a verifier choose among identities.
    if (Array.isArray(req.rawHeaders) && req.rawHeaders.filter((v, i) => i % 2 === 0 && v.toLowerCase() === key).length > 1)
      fail('invalid_signature', 'Webhook signature verification failed.', 401);
    result[key] = value;
  }
  if (!EVENT_ID.test(result['webhook-id']) || !/^[0-9]{1,12}$/.test(result['webhook-timestamp']))
    fail('invalid_signature', 'Webhook signature verification failed.', 401);
  return result;
}

/** Durable receipt + wakeup on the existing Node app, not a separate worker or
 * scheduler. processJob MUST freshly reconcile the original native payment and
 * ledger before any Shopify order operation. A notification is never capture proof.
 * ready() is a safe boolean; webhook() throws sanitized AppError HTTP failures.
 */
export function createShopperCompletion({ pool, env = {}, paymentAuthorization, processJob, verifyWebhook = unwrapWebhook } = {}) {
  const settings = Object.freeze({ ...env });
  const secret = settings.MULCH_SHOPPER_WHOP_WEBHOOK_SECRET;
  const nativeApproved = GATES.every(key => settings[key] === 'true');
  const scoped = !nativeApproved && settings.MULCH_SCOPED_PAYMENT_VERIFICATION_ENABLED === 'yes'
    && typeof paymentAuthorization?.assertReserved === 'function' && typeof paymentAuthorization?.schemaReady === 'function';
  const configured = settings.MULCH_SHOPIFY_PAID_ORDER_WRITES_ENABLED === 'true'
    && settings.MULCH_SHOPPER_CHECKOUT_ENABLED === 'yes' && settings.MULCH_TRANSACTION_FEES_ENABLED === 'yes'
    && settings.WHOP_ENVIRONMENT === 'production' && (nativeApproved || scoped)
    && typeof secret === 'string' && secret.length > 0 && secret.length <= 4096
    && secret !== settings.WHOP_WEBHOOK_SECRET && !!pool?.query && !!pool?.connect
    && typeof processJob === 'function' && typeof verifyWebhook === 'function';
  const adapter = new WhopPaymentAdapter({ provider: null });
  let timer = null, busy = null, stopped = false;

  async function ready() {
    if (!configured) return false; // Disabled installations do absolutely no I/O.
    try {
      if (scoped && !await paymentAuthorization.schemaReady()) return false;
      const row = (await pool.query(`SELECT to_regclass('mulch_schema_migrations') AS migrations,
        to_regclass('mulch_shopper_completion_jobs') AS jobs,to_regclass('mulch_shopper_checkouts') AS checkouts,
        to_regclass('mulch_shopper_orders') AS orders,to_regclass('mulch_fee_attempts') AS attempts,
        to_regclass('mulch_fee_stores') AS fees,to_regclass('mulch_app_stores') AS stores,
        to_regclass('mulch_merchant_whop_accounts') AS accounts`)).rows[0];
      if (!row || Object.values(row).some(value => !value)) return false;
      return (await pool.query('SELECT version FROM mulch_schema_migrations WHERE version=ANY($1::int[])', [[6, 7, 8]])).rows.length === 3;
    } catch { return false; }
  }
  async function transaction(work) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN'); await client.query("SET LOCAL lock_timeout='5s'");
      const result = await work(client); await client.query('COMMIT'); return result;
    } catch (error) { try { await client.query('ROLLBACK'); } catch { /* Preserve safe outer failure. */ } throw error; }
    finally { client.release(); }
  }
  async function resolve(client, event, checkoutId) {
    const found = checkoutId
      ? await client.query(`${RESOLVE} WHERE c.id=$1 FOR SHARE OF a,c`, [checkoutId])
      : await client.query(`${RESOLVE} WHERE (a.payment_id=$1 OR a.id=$2::uuid) FOR SHARE OF a,c`,
        [event.paymentId, UUID.test(event.attemptId || '') ? event.attemptId : null]);
    if (!found.rows.length) return null;
    // A different child account is not a shopper completion for this account.
    const rows = found.rows.filter(row => checkoutId || row.account_id === event.accountId);
    if (!rows.length) return null;
    if (rows.length !== 1) conflict();
    const row = rows[0];
    if (!UUID.test(row.checkout_id) || !UUID.test(row.store_id) || !UUID.test(row.attempt_id)
      || row.provider !== 'whop' || row.environment !== 'production' || row.parent_account_id !== MERCHANT_WHOP_PARENT
      || row.api_date !== API_VERSION_DATE || row.payload_version !== 1
      || row.command_key !== `mulch-checkout-${row.checkout_id}` || row.order_reference !== `mulch-checkout:${row.checkout_id}`
      || !/^[a-f0-9]{64}$/.test(row.command_hash || '') || row.command_hash !== row.request_hash
      || row.gross_minor !== row.attempt_gross || row.tax_minor !== row.attempt_tax
      || !/^[1-9][0-9]*$/.test(row.gross_minor || '') || !/^(0|[1-9][0-9]*)$/.test(row.tax_minor || '')
      || BigInt(row.tax_minor) > BigInt(row.gross_minor)
      || row.fee_store_id !== row.store_id || row.merchant_id !== row.owner_id || row.store_owner !== row.owner_id
      || row.fee_account !== row.account_id || row.fee_product !== row.product_id || row.fee_shop !== row.store_shop
      || row.native_owner !== row.owner_id || row.native_parent !== MERCHANT_WHOP_PARENT
      || row.external_id !== `mulch-store:${row.store_id}` || row.native_account !== row.account_id
      || row.native_shop_id !== row.shop_id || row.native_shop !== row.store_shop || row.native_state !== 'bound') conflict();
    if (scoped) {
      try {
        await paymentAuthorization.assertReserved({storeId:row.store_id,attemptId:row.attempt_id,grossMinor:row.gross_minor,
          ownerId:row.owner_id,shopId:row.shop_id,shopDomain:row.store_shop,parentAccountId:row.parent_account_id,
          accountId:row.account_id,productId:row.product_id,reviewId:row.review_id},client);
      } catch { conflict(); }
    }
    if (checkoutId) {
      if (!PAYMENT.test(row.payment_id || '')) return null;
    } else {
      if (event.attemptId !== undefined && event.attemptId !== row.attempt_id) conflict();
      if (event.storeId !== undefined && event.storeId !== row.store_id) conflict();
      if (row.payment_id && row.payment_id !== event.paymentId) conflict();
      if (!row.payment_id && (event.attemptId !== row.attempt_id || event.storeId !== row.store_id
        || !['unknown', 'submitting'].includes(row.payment_status) || !row.first_submit_at)) return null;
    }
    return row;
  }
  async function persist(client, event, row, source) {
    const paymentId = source === 'internal' ? row.payment_id : event.paymentId;
    const identity = [source, event.id, event.type, row.account_id, paymentId, row.checkout_id,
      row.attempt_id, row.store_id, row.command_hash, row.gross_minor, row.tax_minor];
    const saved = await client.query(`INSERT INTO mulch_shopper_completion_jobs
      (id,event_id,source,event_type,account_id,payment_id,checkout_id,attempt_id,store_id,identity_hash)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(event_id) DO UPDATE
      SET updated_at=mulch_shopper_completion_jobs.updated_at
      WHERE mulch_shopper_completion_jobs.identity_hash=EXCLUDED.identity_hash
      RETURNING id,(xmax<>0) AS duplicate`,
    [randomUUID(), event.id, source, event.type, row.account_id, paymentId, row.checkout_id, row.attempt_id, row.store_id, sha(identity)]);
    if (saved.rows.length !== 1) conflict();
    return { queued: true, duplicate: saved.rows[0].duplicate === true };
  }
  function wake() { if (!stopped) void drain().catch(() => {}); }
  async function webhook(req) {
    if (req.method !== 'POST') fail('method_not_allowed', 'Use POST for shopper webhooks.', 405);
    if (!(await ready())) unavailable();
    const raw = await rawJson(req), headers = signedHeaders(req);
    let envelope;
    try { envelope = await verifyWebhook(raw, { headers, key: secret }); }
    catch { fail('invalid_signature', 'Webhook signature verification failed.', 401); }
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)
      || envelope.api_version_date !== API_VERSION_DATE || envelope.id !== headers['webhook-id']) invalid();
    let event;
    try { event = adapter.normalizeEvent(envelope); } catch { invalid(); }
    if (!event) {
      try {
        if ((await pool.query('SELECT id FROM mulch_shopper_completion_jobs WHERE event_id=$1', [envelope.id])).rows.length) conflict();
      } catch (error) { if (error instanceof AppError) throw error; unavailable(); }
      return { ignored: true };
    }
    if (!EVENT_ID.test(event.id) || !PAYMENT.test(event.paymentId) || !/^biz_[A-Za-z0-9]{1,100}$/.test(event.accountId)) invalid();
    // A malformed present metadata ID must not be silently dropped by normalization.
    if (envelope.data?.metadata?.mulch_attempt_id !== undefined && event.attemptId === undefined) invalid();
    if (envelope.data?.account_id !== undefined && envelope.data.account_id !== event.accountId) conflict();
    try {
      const result = await transaction(async client => {
        const previous = (await client.query(`SELECT source,event_type,account_id,payment_id,attempt_id,store_id
          FROM mulch_shopper_completion_jobs WHERE event_id=$1`, [event.id])).rows[0];
        if (previous && (previous.source !== 'whop' || previous.event_type !== event.type
          || previous.account_id !== event.accountId || previous.payment_id !== event.paymentId
          || (event.attemptId !== undefined && previous.attempt_id !== event.attemptId)
          || (event.storeId !== undefined && previous.store_id !== event.storeId))) conflict();
        const row = await resolve(client, event);
        if (!row) { if (previous) conflict(); return { ignored: true }; }
        return persist(client, event, row, 'whop');
      });
      // COMMIT has finished before receipt/ACK. Duplicates also wake lease recovery.
      if (result.queued) wake();
      return result;
    } catch (error) { if (error instanceof AppError) throw error; unavailable(); }
  }
  async function enqueueCheckout(checkoutId) {
    if (!UUID.test(checkoutId || '') || !(await ready())) return false;
    try {
      const queued = await transaction(async client => {
        const row = await resolve(client, null, checkoutId);
        if (!row) return false;
        await persist(client, { id: `internal:${row.checkout_id}:${row.payment_id}`, type: 'mulch.checkout.reconcile' }, row, 'internal');
        return true;
      });
      if (queued) wake();
      return queued;
    } catch { return false; }
  }
  function outcome(result) {
    if (result?.retry !== true && ['succeeded', 'paid'].includes(result?.paymentStatus) && result?.orderState === 'recorded')
      return { state: 'completed', issue: null };
    if (result?.retry !== true && result?.paymentStatus === 'failed' && ['none', 'not_required', 'absent'].includes(result?.orderState))
      return { state: 'completed', issue: null };
    if (result?.paymentStatus === 'review' || result?.orderState === 'review' || result?.retry === false
      || (result?.paymentStatus === 'failed' && result?.orderState === 'recorded'))
      return { state: 'review', issue: safeIssue(result?.issue, 'reconciliation_review') };
    return { state: 'pending', issue: safeIssue(result?.issue, 'reconciliation_pending') };
  }
  async function perform(row) {
    const job = Object.freeze({ id: row.event_id, type: row.event_type, source: row.source,
      accountId: row.account_id, paymentId: row.payment_id, checkoutId: row.checkout_id,
      attemptId: row.attempt_id, storeId: row.store_id,
      ...(row.source === 'whop' ? { kind: row.event_type === 'payment.succeeded' ? 'succeeded' : 'failed' } : {}) });
    // Renew/fence a long processor. Even on renewal failure a stale worker cannot
    // finish another worker's lease; downstream order idempotency remains required.
    let renewing = false;
    const heartbeat = setInterval(() => {
      if (renewing) return; renewing = true;
      void pool.query(`UPDATE mulch_shopper_completion_jobs SET lease_until=clock_timestamp()+($3::int*interval '1 second'),
        updated_at=clock_timestamp() WHERE id=$1 AND state='running' AND lease_token=$2`,
      [row.id, row.lease_token, LEASE_SECONDS]).catch(() => {}).finally(() => { renewing = false; });
    }, 20000);
    heartbeat.unref?.();
    let result;
    try { result = outcome(await processJob(job)); }
    catch { result = { state: 'pending', issue: 'processor_unavailable' }; }
    finally { clearInterval(heartbeat); }
    if (result.state === 'pending' && row.attempts >= MAX_ATTEMPTS) result = { state: 'review', issue: 'retry_exhausted' };
    const delay = Math.min(3600, 5 * (2 ** (row.attempts - 1)));
    await pool.query(`UPDATE mulch_shopper_completion_jobs SET state=$3,last_issue=$4,
      next_attempt_at=clock_timestamp()+($5::int*interval '1 second'),lease_until=NULL,lease_token=NULL,
      finished_at=CASE WHEN $3 IN ('completed','review') THEN clock_timestamp() ELSE NULL END,updated_at=clock_timestamp()
      WHERE id=$1 AND state='running' AND lease_token=$2`, [row.id, row.lease_token, result.state, result.issue, delay]);
  }
  async function run() {
    if (stopped || !(await ready())) return 0;
    let count = 0;
    try {
      // A crash on the final attempt must not leave an unclaimable running row.
      await pool.query(`UPDATE mulch_shopper_completion_jobs SET state='review',last_issue='retry_exhausted',
        lease_until=NULL,lease_token=NULL,finished_at=clock_timestamp(),updated_at=clock_timestamp()
        WHERE attempts>=$1 AND (state='pending' OR (state='running' AND lease_until<=clock_timestamp()))`, [MAX_ATTEMPTS]);
      while (!stopped && count < BATCH) {
        const row = (await pool.query(`WITH due AS (
          SELECT id FROM mulch_shopper_completion_jobs WHERE attempts<$1 AND
          ((state='pending' AND next_attempt_at<=clock_timestamp()) OR (state='running' AND lease_until<=clock_timestamp()))
          ORDER BY next_attempt_at,created_at FOR UPDATE SKIP LOCKED LIMIT 1)
          UPDATE mulch_shopper_completion_jobs j SET state='running',attempts=j.attempts+1,
            lease_until=clock_timestamp()+($2::int*interval '1 second'),lease_token=$3,updated_at=clock_timestamp()
          FROM due WHERE j.id=due.id RETURNING j.*`, [MAX_ATTEMPTS, LEASE_SECONDS, randomUUID()])).rows[0];
        if (!row) break;
        await perform(row); count++;
      }
    } catch { /* DB/network failures leave the fenced lease recoverable; never log payloads. */ }
    return count;
  }
  function drain() {
    if (busy) return busy;
    busy = run().catch(() => 0).finally(() => { busy = null; });
    return busy;
  }
  function start() {
    if (!configured) return false;
    stopped = false;
    if (!timer) { timer = setInterval(wake, 30000); timer.unref?.(); }
    wake(); return true;
  }
  async function stop() { stopped = true; if (timer) clearInterval(timer); timer = null; if (busy) await busy; }
  return Object.freeze({ configured, webhook, enqueueCheckout, drain, start, stop, ready });
}
