import { createHash, randomUUID } from 'node:crypto';
import { fail, uuid } from './security.js';

export const CUSTOMER_PAYMENT_METHOD_API_DATE = '2026-12-18';
export const CUSTOMER_PAYMENT_METHOD_SCOPE = 'member:payment_methods:use';
export const CUSTOMER_PAYMENT_METHOD_CONTRACTS = Object.freeze([
  'https://docs.whop.com/developer/guides/save-payment-methods',
  'https://docs.whop.com/api-reference/setup-intents/create-setup-intent',
  'https://docs.whop.com/api-reference/setup-intents/retrieve-setup-intent',
]);
const INTENTS = 'mulch_customer_method_intents', RECEIPTS = 'mulch_customer_method_receipts', PINS = 'mulch_customer_cycle_methods';
const id = (s, p) => typeof s === 'string' && new RegExp(`^${p}_[A-Za-z0-9]{1,100}$`).test(s);
const canon = v => Array.isArray(v) ? v.map(canon) : v && typeof v === 'object'
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canon(v[k])])) : v;
const digest = v => createHash('sha256').update(JSON.stringify(canon(v))).digest('hex');
const unavailable = () => fail('portal_method_unavailable', 'Saved-card setup could not be verified. No replacement or charge is implied.', 503);
const conflict = () => fail('portal_method_version_conflict', 'The saved method or subscription binding changed. Reload before replacing it.', 409);
const identityFields = 'id store_id owner_id account_id parent_account_id shop_id shop_domain customer_subject member_id setup_intent_id payment_method_id terms_hash provider environment initial_checkout_id'.split(' ');
export const customerPaymentMethodIdentityHash = row => digest(Object.fromEntries(identityFields.map(k => [k, row[k]])));
const same = (a, b) => customerPaymentMethodIdentityHash(a) === customerPaymentMethodIdentityHash(b);
const terminal = s => ['succeeded', 'canceled', 'conflict'].includes(s);

/** Concrete transport uses ONLY a current buyer OAuth token. No API key fallback,
 * membership update, charge, checkout configuration, permission mutation or enrollment.
 * POST is durably claimed once; GET alone may prove success. Native proof is per receipt,
 * not a deployment-level nativeVerified claim. Constructor performs no I/O. */
export function createCustomerPaymentMethods({ pool, vault, fetcher = globalThis.fetch, origin } = {}) {
  let validOrigin = false;
  try { const u = new URL(origin); validOrigin = u.protocol === 'https:' && u.origin === origin && !u.username && !u.password; } catch {}
  const configured = !!pool?.query && !!pool?.connect && !!vault?.seal && !!vault?.open && typeof fetcher === 'function' && validOrigin;
  async function ready() {
    if (!configured) return false;
    try { return (await pool.query(`SELECT EXISTS(SELECT 1 FROM mulch_schema_migrations WHERE version=24)
      AND to_regclass('${INTENTS}') IS NOT NULL AND to_regclass('${RECEIPTS}') IS NOT NULL
      AND to_regclass('${PINS}') IS NOT NULL AS ready`)).rows[0]?.ready === true; } catch { return false; }
  }
  async function requireReady() { if (!await ready()) unavailable(); }
  function open(row, kind) { try { return vault.open(row.private_ciphertext, `mulch-customer-method-${kind}:${row.id}`); } catch { unavailable(); } }
  async function tx(subscriptionId, work) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN'); await client.query("SET LOCAL lock_timeout='5s'");
      if ((await client.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS locked', [`mulch-customer-subscription:${subscriptionId}`])).rows[0]?.locked !== true)
        fail('customer_subscription_busy', 'This subscription is processing. Try again after it finishes.', 409);
      const result = await work(client); await client.query('COMMIT'); return result;
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
  }
  async function current(client, expected) {
    const row = (await client.query('SELECT * FROM mulch_customer_subscriptions WHERE id=$1 FOR UPDATE', [expected.id])).rows[0];
    if (!row || !same(row, expected) || !['enrolled', 'active', 'paused', 'trialing'].includes(row.state) || row.canceled_at || !row.accepted_at
      || !id(row.customer_subject, 'user') || !id(row.member_id, 'mber') || !id(row.payment_method_id, 'payt')
      || !id(row.setup_intent_id, 'sint') || row.provider !== 'whop' || row.environment !== 'production'
      || row.account_id === 'biz_9mMz04b8KEJcd7' || row.parent_account_id !== 'biz_9mMz04b8KEJcd7') conflict();
    return row;
  }
  function original(row) {
    return { version: 0, receiptId: null, originalHash: customerPaymentMethodIdentityHash(row), setupIntentId: row.setup_intent_id,
      paymentMethodId: row.payment_method_id, memberId: row.member_id, customerSubject: row.customer_subject, subject: row.customer_subject,
      accountId: row.account_id, nativeVerified: false };
  }
  async function lookupRenewalMethod(subscription, { client = pool } = {}) {
    await requireReady();
    const receipt = (await client.query(`SELECT * FROM ${RECEIPTS} WHERE subscription_id=$1 ORDER BY version DESC LIMIT 1`, [subscription.id])).rows[0];
    if (!receipt) return original(subscription);
    const result = open(receipt, 'receipt');
    if (receipt.store_id !== subscription.store_id || receipt.owner_id !== subscription.owner_id || receipt.account_id !== subscription.account_id
      || receipt.customer_subject !== subscription.customer_subject || receipt.original_hash !== customerPaymentMethodIdentityHash(subscription)
      || result.originalHash !== receipt.original_hash || result.version !== receipt.version || result.receiptId !== receipt.id
      || result.accountId !== subscription.account_id || result.customerSubject !== subscription.customer_subject || result.memberId !== subscription.member_id
      || !id(result.setupIntentId, 'sint') || !id(result.paymentMethodId, 'payt') || result.nativeVerified !== true) conflict();
    return result;
  }
  // Parent calls inside its pre-submission transaction while holding the SAME
  // subscription advisory lock. Each cycle has immutable method identity. Cycle 0
  // ALWAYS names enrollment's ORIGINAL method; submitted renewals must already have
  // a pin. Never retroactively pin an old uncertain operation to a newer method.
  async function pinRenewalMethod(client, subscription, cycle) {
    uuid(cycle.id);
    const existing = (await client.query(`SELECT * FROM ${PINS} WHERE cycle_id=$1`, [cycle.id])).rows[0];
    if (existing) {
      const result = open(existing, 'cycle');
      if (existing.subscription_id !== subscription.id || existing.original_hash !== customerPaymentMethodIdentityHash(subscription)
        || result.originalHash !== existing.original_hash || result.version !== existing.version) conflict();
      return result;
    }
    if (cycle.subscription_id !== subscription.id || cycle.submission_started_at || cycle.payment_id || cycle.attempt_id) conflict();
    const result = cycle.cycle_number === 0 ? original(subscription) : await lookupRenewalMethod(subscription, { client });
    const saved = (await client.query(`INSERT INTO ${PINS}(id,cycle_id,subscription_id,store_id,owner_id,account_id,customer_subject,original_hash,version,receipt_id,private_ciphertext)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
    [cycle.id, cycle.id, subscription.id, subscription.store_id, subscription.owner_id, subscription.account_id, subscription.customer_subject,
      result.originalHash, result.version, result.receiptId, vault.seal(result, `mulch-customer-method-cycle:${cycle.id}`)])).rows[0];
    if (!saved) unavailable(); return result;
  }
  async function snapshot(subscription) {
    await requireReady(); return tx(subscription.id, async client => {
      const row = await current(client, subscription), method = await lookupRenewalMethod(row, { client });
      return { originalHash: method.originalHash, version: method.version, memberId: row.member_id,
        oldSetupIntentId: method.setupIntentId, oldPaymentMethodId: method.paymentMethodId };
    });
  }
  async function status(subscription) {
    const method = await lookupRenewalMethod(subscription);
    const row = (await pool.query(`SELECT * FROM ${INTENTS} WHERE subscription_id=$1 AND original_hash=$2
      AND state NOT IN ('canceled','conflict') ORDER BY created_at DESC LIMIT 1`, [subscription.id, method.originalHash])).rows[0];
    return { version: method.version, ...(row ? { setup: dto(row) } : {}), nativeVerified: method.version > 0 };
  }
  function dto(row) {
    let data = {};
    if (row.state === 'requires_action' && row.result_ciphertext) {
      try { data = vault.open(row.result_ciphertext, `mulch-customer-method-result:${row.id}`); } catch { unavailable(); }
    }
    return { setupId: row.id, state: row.state, nativeVerified: row.state === 'succeeded', version: row.state === 'succeeded' ? row.base_version + 1 : row.base_version,
      ...(row.state === 'requires_action' && typeof data.clientSecret === 'string' ? { clientSecret: data.clientSecret } : {}) };
  }
  async function transport(path, token, body, key) {
    if (typeof token !== 'string' || !/^[\x21-\x7e]{1,8000}$/.test(token)) unavailable();
    const r = await fetcher(`https://api.whop.com/api/v1${path}`, { method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Api-Version-Date': CUSTOMER_PAYMENT_METHOD_API_DATE,
        ...(body ? { 'Content-Type': 'application/json', 'Idempotency-Key': key } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    if (!r.ok || Number(r.headers?.get('content-length')) > 30000) unavailable();
    const reader = r.body?.getReader(); if (!reader) unavailable();
    const chunks = []; let bytes = 0;
    try { for (;;) { const { done, value } = await reader.read(); if (done) break; bytes += value.byteLength; if (bytes > 30000) unavailable(); chunks.push(Buffer.from(value)); } }
    finally { await reader.cancel().catch(() => {}); }
    let data; try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { unavailable(); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) unavailable(); return data;
  }
  function proof(native, row, data) {
    if (!id(native.id, 'sint') || (row.native_id && native.id !== row.native_id) || native.account_id !== row.account_id
      || native.user?.id !== row.customer_subject || native.member_id !== data.binding.memberId
      || !['processing', 'requires_action', 'succeeded', 'canceled'].includes(native.status)
      || native.return_url !== data.returnUrl || native.metadata?.mulch_method_intent !== row.id
      || native.metadata?.mulch_method_binding !== row.original_hash
      || (native.payment_method_type !== 'card' && !(native.payment_method_type == null && native.status !== 'succeeded'))
      || (native.status === 'succeeded' && !id(native.payment_method_id, 'payt'))) unavailable();
    if (native.client_secret != null && (typeof native.client_secret !== 'string' || native.client_secret.length > 4096
      || !native.client_secret.startsWith(`${native.id}_secret_`) || !/^[\x21-\x7e]+$/.test(native.client_secret))) unavailable();
  }
  // Call only after full native identity proof and the buyer/session recheck.
  // A missing or rotated action secret replaces the previous evidence; never
  // retain a creation secret for processing or a terminal native outcome.
  function actionCiphertext(native, row) {
    return native.status === 'requires_action' && typeof native.client_secret === 'string'
      ? vault.seal({ clientSecret: native.client_secret }, `mulch-customer-method-result:${row.id}`) : null;
  }
  function grant(subscription, binding) {
    if (binding?.originalHash !== customerPaymentMethodIdentityHash(subscription) || !Number.isSafeInteger(binding.version) || binding.version < 0
      || binding.memberId !== subscription.member_id || !id(binding.oldSetupIntentId, 'sint') || !id(binding.oldPaymentMethodId, 'payt')) conflict();
  }
  async function create({ subscription, binding, token, requestId, confirmationToken, expectedVersion, policyVersion, recheck }) {
    await requireReady(); uuid(requestId); grant(subscription, binding);
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion !== binding.version) conflict();
    if (typeof confirmationToken !== 'string' || !/^ctok_[A-Za-z0-9]{1,512}$/.test(confirmationToken)) fail('invalid_input', 'A fresh Whop setup-mode confirmation token is required.');
    const requestHash = digest({ subscriptionId: subscription.id, binding, requestId, confirmationToken, policyVersion });
    const reserved = await tx(subscription.id, async client => {
      const saved = await current(client, subscription);
      const previous = (await client.query(`SELECT * FROM ${INTENTS} WHERE store_id=$1 AND customer_subject=$2 AND request_id=$3`, [saved.store_id, saved.customer_subject, requestId])).rows[0];
      if (previous) {
        if (previous.request_hash !== requestHash || previous.subscription_id !== saved.id) fail('portal_idempotency_conflict', 'Request is bound to another setup.', 409);
        return { row: previous, created: false };
      }
      const method = await lookupRenewalMethod(saved, { client });
      if (method.version !== binding.version || method.paymentMethodId !== binding.oldPaymentMethodId || method.setupIntentId !== binding.oldSetupIntentId) conflict();
      if ((await client.query(`SELECT id FROM ${INTENTS} WHERE subscription_id=$1 AND state NOT IN ('succeeded','canceled','conflict') LIMIT 1`, [saved.id])).rows.length)
        fail('portal_method_unresolved', 'An earlier card setup is unresolved. Check it instead of submitting another.', 409);
      const id = randomUUID(), returnUrl = `${origin}/customer-portal/${saved.store_id}`;
      const data = { confirmationToken, binding, returnUrl, policyVersion, allowOffSession: true, accepted: true };
      const row = (await client.query(`INSERT INTO ${INTENTS}(id,subscription_id,store_id,owner_id,account_id,customer_subject,request_id,request_hash,original_hash,base_version,private_ciphertext)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`, [id, saved.id, saved.store_id, saved.owner_id, saved.account_id,
        saved.customer_subject, requestId, requestHash, binding.originalHash, binding.version, vault.seal(data, `mulch-customer-method-intent:${id}`)])).rows[0];
      if (!row) unavailable(); return { row, created: true };
    });
    if (!reserved.created) return dto(reserved.row);
    const row = reserved.row, data = open(row, 'intent');
    // Recheck buyer/session/current paid store immediately before atomic claim.
    await recheck();
    const claimed = (await pool.query(`UPDATE ${INTENTS} SET submitted_at=clock_timestamp(),state='submitting'
      WHERE id=$1 AND submitted_at IS NULL AND state='reserved' RETURNING *`, [row.id])).rows[0];
    if (!claimed) unavailable();
    try {
      const native = await transport('/setup_intents', token, { account_id: row.account_id, confirmation_token: data.confirmationToken,
        currency: 'usd', return_url: data.returnUrl, metadata: { mulch_method_intent: row.id, mulch_method_binding: row.original_hash } }, row.id);
      proof(native, row, data); await recheck();
      // Even a POST saying succeeded is only creation evidence. Always require GET.
      const result = (await pool.query(`UPDATE ${INTENTS} SET native_id=$2,state=$3,result_ciphertext=$4,updated_at=clock_timestamp()
        WHERE id=$1 AND state='submitting' RETURNING *`, [row.id, native.id, native.status === 'canceled' ? 'canceled' : native.status === 'requires_action' ? 'requires_action' : 'processing',
        actionCiphertext(native, row)])).rows[0];
      if (!result) unavailable(); return dto(result);
    } catch {
      const result = (await pool.query(`UPDATE ${INTENTS} SET state='unknown',updated_at=clock_timestamp() WHERE id=$1 AND state='submitting' RETURNING *`, [row.id])).rows[0];
      return dto(result || claimed);
    }
  }
  async function complete({ subscription, setupId, token, recheck }) {
    await requireReady(); uuid(setupId);
    let row = (await pool.query(`SELECT * FROM ${INTENTS} WHERE id=$1 AND subscription_id=$2 AND store_id=$3 AND owner_id=$4 AND account_id=$5 AND customer_subject=$6`,
      [setupId, subscription.id, subscription.store_id, subscription.owner_id, subscription.account_id, subscription.customer_subject])).rows[0];
    if (!row || row.original_hash !== customerPaymentMethodIdentityHash(subscription)) conflict();
    if (terminal(row.state) || !row.native_id || row.read_count >= 24) return dto(row);
    const claimed = (await pool.query(`UPDATE ${INTENTS} SET read_count=read_count+1 WHERE id=$1 AND read_count<24 AND state NOT IN ('succeeded','canceled','conflict') RETURNING *`, [row.id])).rows[0];
    if (!claimed) return dto(row); row = claimed;
    const data = open(row, 'intent'); await recheck();
    const native = await transport(`/setup_intents/${row.native_id}`, token); proof(native, row, data); await recheck();
    if (native.status !== 'succeeded') {
      const result = (await pool.query(`UPDATE ${INTENTS} SET state=$2,result_ciphertext=$3,updated_at=clock_timestamp()
        WHERE id=$1 AND state NOT IN ('succeeded','canceled','conflict') RETURNING *`, [row.id, native.status, actionCiphertext(native, row)])).rows[0];
      // A concurrent terminal commit wins; do not return this read's stale action.
      const latest = result || (await pool.query(`SELECT * FROM ${INTENTS} WHERE id=$1`, [row.id])).rows[0];
      if (!latest) unavailable(); return dto(latest);
    }
    return tx(subscription.id, async client => {
      await recheck(); const saved = await current(client, subscription);
      const locked = (await client.query(`SELECT * FROM ${INTENTS} WHERE id=$1 FOR UPDATE`, [row.id])).rows[0];
      if (!locked) unavailable(); if (terminal(locked.state)) return dto(locked);
      const method = await lookupRenewalMethod(saved, { client });
      if (method.version !== locked.base_version || method.paymentMethodId !== data.binding.oldPaymentMethodId || method.setupIntentId !== data.binding.oldSetupIntentId
        || native.payment_method_id === method.paymentMethodId) {
        const changed = (await client.query(`UPDATE ${INTENTS} SET state='conflict',result_ciphertext=NULL,updated_at=clock_timestamp() WHERE id=$1 RETURNING *`, [row.id])).rows[0];
        return dto(changed);
      }
      const receiptId = randomUUID(), result = { ...original(saved), version: locked.base_version + 1, receiptId,
        setupIntentId: native.id, paymentMethodId: native.payment_method_id, nativeVerified: true };
      const receipt = (await client.query(`INSERT INTO ${RECEIPTS}(id,intent_id,subscription_id,store_id,owner_id,account_id,customer_subject,original_hash,version,private_ciphertext)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`, [receiptId, row.id, saved.id, saved.store_id, saved.owner_id,
        saved.account_id, saved.customer_subject, result.originalHash, result.version, vault.seal(result, `mulch-customer-method-receipt:${receiptId}`)])).rows[0];
      if (!receipt) unavailable();
      const done = (await client.query(`UPDATE ${INTENTS} SET state='succeeded',result_ciphertext=NULL,updated_at=clock_timestamp() WHERE id=$1 RETURNING *`, [row.id])).rows[0];
      if (!done) unavailable(); return dto(done);
    });
  }
  async function currentMethodForSubscription(row, deadline) {
    if (deadline !== undefined && (!Number.isFinite(deadline) || deadline <= Date.now())) unavailable();
    return lookupRenewalMethod(row);
  }
  return Object.freeze({ configured, ready, snapshot, status, create, complete, lookupRenewalMethod, currentMethodForSubscription,
    pinRenewalMethod, nativeVerified: false });
}
