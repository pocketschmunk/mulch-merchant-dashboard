import { createHash } from 'node:crypto';
import { API_VERSION_DATE } from '@mulch/merchant-fees/src/whop.js';
import { fail, uuid } from './security.js';
import { premium } from './validation.js';
import { MERCHANT_WHOP_PARENT } from './merchant-whop.js';

const TERMINAL = new Set(['canceled', 'failed', 'review']);
const STATUS = Object.freeze({ enrolled: 'scheduled', trialing: 'trialing', active: 'active', paused: 'active',
  canceling: 'unresolved', canceled: 'canceled', failed: 'past_due', review: 'unresolved' });
const PERIOD = Object.freeze({ weekly: 7, monthly: 30, quarterly: 90 });
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const digest = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const unavailable = () => fail('portal_unavailable', 'The durable controlled subscription binding could not be verified.', 503);
const notFound = () => fail('not_found', 'Subscription or bound customer not found.', 404);
const unsupported = reason => fail('portal_action_unsupported', reason, 409);
const conflict = () => fail('portal_idempotency_conflict', 'This action identity is already bound to a different controlled schedule command.', 409);
const date = value => {
  if (value == null) return null;
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) unavailable();
  return parsed.toISOString();
};

/**
 * Local adapter for already-enrolled controlled saved-card schedules, NOT native
 * Whop memberships. No constructor I/O, credentials, activation switches,
 * provider calls, retries or new enrollment authority. Migration 018 must be
 * operator-installed for changes and exact-action reconciliation.
 *
 * The portal MUST first verify owner-issued customer possession/sign-in and CSRF.
 * A public user_ identifier is SQL record binding, never customer authentication.
 * Models.storeRow retains current paid Premium/owner-admin authority. The portal
 * reserves its action UUID; this adapter atomically receipts the local mutation.
 * deliveryVault is an existing server-only Vault, not a provider credential.
 * futureDeliveryEngine.configured may be true ONLY after the engine seeds and
 * consumes migration020 records under the SAME subscription advisory lock.
 * Dates are fulfillment dates, never renewal due_at/cadence changes. Address
 * replacement remains blocked pending fresh tax/shipping + changed-total consent.
 */
export function createCustomerSubscriptionPortalAdapter({ pool, models, env = {}, deliveryVault, futureDeliveryEngine } = {}) {
  // Schedule changes are independent of financial activation. In particular,
  // stopping a schedule must not require enabling charges or loading credentials.
  void env;
  const configured = Boolean(typeof pool?.query === 'function' && typeof pool?.connect === 'function'
    && typeof models?.storeRow === 'function');

  async function deliveryReady(client = pool) {
    if (!configured || futureDeliveryEngine?.configured !== true || futureDeliveryEngine.executionHooksInstalled !== true
      || !['seedFutureDelivery','prepareCycle','bindCycleCheckout','finalizeOrder','quoteAddressChange','acceptAddressChange','ready']
        .every(key => typeof futureDeliveryEngine[key] === 'function') || typeof deliveryVault?.seal !== 'function'
      || typeof deliveryVault?.open !== 'function') return false;
    try {
      const row = (await client.query(`SELECT to_regclass('mulch_customer_portal_deliveries') AS deliveries,
        to_regclass('mulch_customer_portal_delivery_receipts') AS receipts,
        EXISTS(SELECT 1 FROM mulch_schema_migrations WHERE version=20) AS installed`)).rows[0];
      return Boolean(row?.deliveries && row.receipts && row.installed === true && await futureDeliveryEngine.ready(client));
    } catch { return false; }
  }

  function inputScope(input) {
    if (!configured) unavailable();
    uuid(input?.storeId); uuid(input?.row?.owner_id);
    if (input.row.id !== input.storeId || !/^user_[A-Za-z0-9]{1,100}$/.test(input.customerId || '')) notFound();
  }
  function verifySubscription(saved, context) {
    uuid(saved.id);
    if (saved.store_id !== context.storeId || saved.owner_id !== context.row.owner_id
      || saved.customer_subject !== context.customerId || saved.account_id !== context.accountId
      || saved.shop_domain !== context.row.shop_domain || saved.shop_id !== context.account.shop_id
      || saved.parent_account_id !== MERCHANT_WHOP_PARENT || saved.provider !== 'whop'
      || saved.environment !== 'production' || saved.api_date !== API_VERSION_DATE
      || !/^prod_[A-Za-z0-9]{1,100}$/.test(saved.product_id || '')
      || !/^mber_[A-Za-z0-9]{1,100}$/.test(saved.member_id || '')
      || !/^sint_[A-Za-z0-9]{1,100}$/.test(saved.setup_intent_id || '')
      || !/^payt_[A-Za-z0-9]{1,100}$/.test(saved.payment_method_id || '')
      || !saved.terms || saved.terms.collectionMode !== 'mulch-controlled-saved-method'
      || saved.terms.storeId !== saved.store_id || saved.terms.initialCheckoutId !== saved.initial_checkout_id
      || !/^[a-f0-9]{64}$/.test(saved.terms_hash || '') || digest(saved.terms) !== saved.terms_hash
      || !Number.isSafeInteger(saved.current_cycle) || saved.current_cycle < 0 || saved.current_cycle > 120
      || !Object.hasOwn(STATUS, saved.state) || saved.accepted_at == null) unavailable();
    date(saved.accepted_at); date(saved.next_renewal_at); date(saved.canceled_at);
  }
  async function bound(input, client = pool, lock = false, subscriptionId) {
    inputScope(input);
    // Re-read authoritative paid Premium and ownership inside every mutation.
    // The model lock also fences ownership/entitlement changes until commit.
    const row = await models.storeRow(input.row.owner_id, input.storeId, client, lock);
    if (row?.id !== input.storeId || row.owner_id !== input.row.owner_id
      || row.shop_domain !== input.row.shop_domain) unavailable();
    premium(row.plan);
    const accounts = (await client.query(`SELECT * FROM mulch_merchant_whop_accounts
      WHERE store_id=$1 AND owner_id=$2${lock ? ' FOR SHARE' : ''}`, [input.storeId, row.owner_id])).rows;
    if (accounts.length !== 1) unavailable();
    const account = accounts[0];
    if (account.store_id !== row.id || account.owner_id !== row.owner_id || account.state !== 'bound'
      || account.parent_account_id !== MERCHANT_WHOP_PARENT || account.account_id === MERCHANT_WHOP_PARENT
      || !/^biz_[A-Za-z0-9]{1,100}$/.test(account.account_id || '')
      || account.external_id !== `mulch-store:${row.id}` || account.shop_domain !== row.shop_domain
      || !/^gid:\/\/shopify\/Shop\/[1-9][0-9]*$/.test(account.shop_id || '')
      || (input.accountId !== undefined && input.accountId !== account.account_id)) unavailable();
    const context = { verified: true, row, storeId: row.id, customerId: input.customerId,
      accountId: account.account_id, account };
    const values = [row.id, input.customerId, row.owner_id, account.account_id];
    if (subscriptionId !== undefined) values.push(uuid(subscriptionId));
    const subscriptions = (await client.query(`SELECT * FROM mulch_customer_subscriptions
      WHERE store_id=$1 AND customer_subject=$2 AND owner_id=$3 AND account_id=$4
      ${subscriptionId !== undefined ? 'AND id=$5' : 'ORDER BY created_at DESC,id LIMIT 1001'}${lock ? ' FOR UPDATE' : ''}`, values)).rows;
    if (subscriptions.length > (subscriptionId === undefined ? 1000 : 1)) unavailable();
    for (const saved of subscriptions) {
      if (subscriptionId !== undefined && saved.id !== subscriptionId) unavailable();
      verifySubscription(saved, context);
    }
    return { context, subscriptions };
  }
  const binding = context => ({ verified: true, storeId: context.storeId, customerId: context.customerId, accountId: context.accountId });

  async function periodEnd(saved, client = pool) {
    // A live schedule exposes its next boundary. Pause/cancel clear that column;
    // recover the already-paid period only from immutable cycle/capture evidence.
    if (saved.next_renewal_at != null) return date(saved.next_renewal_at);
    if (saved.current_cycle === 0 && saved.terms.trialDays > 0 && saved.trial_ends_at != null) return date(saved.trial_ends_at);
    const cycles = (await client.query(`SELECT c.*,a.counted_at AS captured_at
      FROM mulch_customer_subscription_cycles c LEFT JOIN mulch_fee_attempts a
      ON a.id=c.attempt_id AND a.store_id=$2::text AND a.payment_id=c.payment_id
      AND a.command_key='mulch-checkout-' || c.checkout_id::text
      WHERE c.subscription_id=$1 AND c.cycle_number<=$3 ORDER BY c.cycle_number DESC`,
    [saved.id, saved.store_id, saved.current_cycle])).rows;
    const paid = cycles.find(c => c.state === 'paid');
    if (!paid) return null;
    if (paid.subscription_id !== saved.id || !Number.isSafeInteger(paid.cycle_number)
      || paid.cycle_number < 0 || paid.cycle_number > saved.current_cycle || !paid.payment_id || !paid.attempt_id) unavailable();
    const days = saved.terms.billingPeriodDays;
    if (!Number.isSafeInteger(days) || days < 1 || days > 90) unavailable();
    const anchor = paid.cycle_number === 0 ? paid.captured_at : paid.due_at;
    if (anchor == null) return null;
    return date(new Date(Date.parse(date(anchor)) + days * 86400000));
  }
  async function resumePlan(saved, client = pool) {
    const denied = reason => ({ reason, at: null });
    if (TERMINAL.has(saved.state)) return denied('terminal_subscription');
    if (saved.canceled_at != null || saved.state === 'canceling') return denied('cancellation_already_requested');
    if (saved.state !== 'paused') return denied('subscription_not_paused');
    if (saved.terms.pauseFutureRenewals !== true) return denied('terms_do_not_allow_pause');
    if (saved.current_cycle >= 120) return denied('cycle_limit');
    const days = saved.terms.billingPeriodDays;
    if (PERIOD[saved.terms.cadence] !== days || saved.terms.maximumCycles !== 120
      || saved.terms.noCatchupCharges !== true || saved.terms.failedPaymentRetries !== false) return denied('accepted_terms_do_not_allow_safe_resume');
    if (saved.issue != null || saved.next_renewal_at != null) return denied('schedule_requires_reconciliation');
    // Advertising resume without the atomic receipt schema would be dishonest.
    let schema;
    try {
      schema = (await client.query(`SELECT to_regclass('mulch_customer_subscription_portal_changes') AS changes,
        EXISTS(SELECT 1 FROM mulch_schema_migrations WHERE version=18) AS installed`)).rows[0];
    } catch { return denied('controlled_schedule_receipts_unavailable'); }
    if (!schema?.changes || schema.installed !== true) return denied('controlled_schedule_receipts_unavailable');
    const cycles = (await client.query(`SELECT c.*,a.counted_at AS captured_at,a.status AS capture_status,
      a.gross_minor::text AS captured_gross_minor,a.tax_minor::text AS captured_tax_minor,
      a.fee_minor::text AS expected_fee_minor,a.actual_fee_minor::text AS captured_fee_minor
      FROM mulch_customer_subscription_cycles c LEFT JOIN mulch_fee_attempts a
      ON a.id=c.attempt_id AND a.store_id=$2::text AND a.payment_id=c.payment_id
      AND a.command_key='mulch-checkout-' || c.checkout_id::text
      AND a.order_reference='mulch-checkout:' || c.checkout_id::text
      WHERE c.subscription_id=$1 ORDER BY c.cycle_number LIMIT 122`, [saved.id, saved.store_id])).rows;
    if (saved.current_cycle === 0 && saved.terms.trialDays > 0) {
      const trial = cycles[0], end = Date.parse(date(saved.trial_ends_at));
      if (!Number.isSafeInteger(saved.terms.trialDays) || saved.terms.trialDays > 90 || cycles.length !== 1
        || trial.subscription_id !== saved.id || trial.cycle_number !== 0 || trial.state !== 'trial'
        || trial.checkout_id || trial.attempt_id || trial.payment_id || trial.submission_started_at
        || end !== Date.parse(date(saved.accepted_at)) + saved.terms.trialDays * 86400000) return denied('original_trial_receipt_unverified');
      const now = Date.parse(date((await client.query('SELECT clock_timestamp() AS observed_at')).rows[0]?.observed_at));
      if (!Number.isFinite(now) || !Number.isFinite(end) || end <= now) return denied('original_trial_expired_new_consent_required');
      return { at: date(saved.trial_ends_at), reason: null };
    }
    // No unresolved, failed, unknown or even pre-created unpaid future cycle can
    // be reused at an old due_at. Resume never alters those immutable cycle dates.
    if (cycles.some(c => c.state !== 'paid')) return denied('unpaid_cycle_requires_reconciliation');
    if (cycles.length !== saved.current_cycle + 1) return denied('missing_paid_cycle_proof');
    for (const [number, cycle] of cycles.entries()) {
      if (cycle.subscription_id !== saved.id || cycle.cycle_number !== number
        || !/^pay_[A-Za-z0-9]{1,100}$/.test(cycle.payment_id || '') || !cycle.attempt_id || !cycle.checkout_id
        || cycle.capture_status !== 'succeeded' || cycle.captured_at == null
        || cycle.captured_gross_minor !== saved.terms.grossMinor || cycle.captured_tax_minor !== saved.terms.taxMinor
        || !/^(0|[1-9][0-9]*)$/.test(cycle.expected_fee_minor || '')
        || cycle.captured_fee_minor !== cycle.expected_fee_minor) return denied('missing_paid_cycle_proof');
      uuid(cycle.id); uuid(cycle.attempt_id); uuid(cycle.checkout_id);
    }
    const first = cycles[0], latest = cycles.at(-1), step = days * 86400000;
    if (first.checkout_id !== saved.initial_checkout_id) return denied('missing_paid_cycle_proof');
    const originalAnchor = Date.parse(date(first.captured_at));
    const paidAnchor = latest.cycle_number === 0 ? originalAnchor : Date.parse(date(latest.due_at));
    // Initial due_at is enrollment time, NOT the first capture. Every later paid
    // due_at must already be on that original captured cadence, including skips.
    if (paidAnchor < originalAnchor || (paidAnchor - originalAnchor) % step !== 0) return denied('paid_cycle_cadence_mismatch');
    let previousDue = originalAnchor;
    for (const cycle of cycles.slice(1)) {
      const due = Date.parse(date(cycle.due_at));
      if (due <= previousDue || (due - originalAnchor) % step !== 0 || due > paidAnchor) return denied('paid_cycle_cadence_mismatch');
      previousDue = due;
    }
    const now = Date.parse(date((await client.query('SELECT clock_timestamp() AS observed_at')).rows[0]?.observed_at));
    if (!Number.isFinite(now) || paidAnchor > now) return denied('paid_cycle_time_unverified');
    if (cycles.some(cycle => {
      const captured = Date.parse(date(cycle.captured_at));
      return captured > now || captured < Date.parse(date(cycle.due_at));
    })) return denied('paid_cycle_time_unverified');
    // Now only chooses which ORIGINAL cadence boundary is still in the future.
    // It is never an anchor; missed boundaries never generate catch-up cycles.
    const next = paidAnchor + (Math.floor((now - paidAnchor) / step) + 1) * step;
    if (!Number.isSafeInteger(next) || next <= now) return denied('paid_cycle_time_unverified');
    return { at: date(new Date(next)), reason: null };
  }
  async function normalize(saved, context, client = pool) {
    const terminal = TERMINAL.has(saved.state);
    const canceled = saved.canceled_at != null || ['canceling', 'canceled'].includes(saved.state);
    const canCancel = !terminal && !canceled && saved.terms.cancelFutureRenewals === true;
    const canPause = !terminal && !canceled && saved.state !== 'paused' && saved.terms.pauseFutureRenewals === true;
    const resume = await resumePlan(saved, client);
    const delivery = !terminal && !canceled && saved.state !== 'paused' && await deliveryReady(client);
    return { ...binding(context), id: saved.id,
      title: typeof saved.terms.title === 'string' ? saved.terms.title : 'Subscription',
      status: saved.state === 'paused' && saved.current_cycle === 0 && saved.terms.trialDays > 0 ? 'trialing' : STATUS[saved.state], currentPeriodEnd: await periodEnd(saved, client),
      cancelAtPeriodEnd: canceled, paused: saved.state === 'paused',
      capabilities: { cancelAtPeriodEnd: canCancel, pause: canPause, resume: resume.at !== null,
        delivery },
      capabilityReasons: {
        ...(!canCancel ? { cancelAtPeriodEnd: terminal ? 'terminal_subscription' : canceled ? 'cancellation_already_requested' : 'terms_do_not_allow_cancellation' } : {}),
        ...(!canPause ? { pause: terminal ? 'terminal_subscription' : canceled ? 'cancellation_already_requested' : saved.state === 'paused' ? 'already_paused' : 'terms_do_not_allow_pause' } : {}),
        ...(resume.reason ? { resume: resume.reason } : {}),
        ...(!delivery ? { delivery: 'future_delivery_engine_or_encrypted_receipts_unavailable_billed_orders_immutable' } : {}),
        address: delivery ? 'fresh_native_quote_and_explicit_total_acceptance_required' : 'fresh_tax_shipping_and_changed_amount_consent_required',
      } };
  }
  async function resolveCustomer(input) {
    const { context, subscriptions } = await bound(input);
    if (!subscriptions.length) notFound();
    return binding(context);
  }
  async function resolveAuthenticatedCustomer(input) {
    // Only the portal calls this after genuine sign-in + issuer-bound CSRF, or
    // after validating an existing customer capability. It grants no enrollment,
    // link-issuance or action authority from a public user_ identifier alone.
    const { context } = await bound(input);
    return binding(context);
  }
  async function listSubscriptions(input) {
    if (!/^biz_[A-Za-z0-9]{1,100}$/.test(input?.accountId || '')) unavailable();
    const { context, subscriptions } = await bound(input);
    const result = [];
    for (const saved of subscriptions) result.push(await normalize(saved, context));
    return result;
  }
  async function getSubscription(input) {
    uuid(input?.subscriptionId);
    if (!/^biz_[A-Za-z0-9]{1,100}$/.test(input?.accountId || '')) unavailable();
    const { context, subscriptions } = await bound(input, pool, false, input.subscriptionId);
    return subscriptions[0] ? normalize(subscriptions[0], context) : null;
  }
  function actionHash(input, type, reconcile = false) {
    inputScope(input); uuid(input.subscriptionId); uuid(input.actionId);
    if (!/^biz_[A-Za-z0-9]{1,100}$/.test(input.accountId || '')) unavailable();
    if (!['cancel', 'pause', 'resume'].includes(type)) unsupported('This controlled schedule action is not supported.');
    const allowed = ['row', 'storeId', 'customerId', 'accountId', 'subscriptionId', 'actionId', 'idempotencyKey', 'type', 'deliveryId', 'cancelAtPeriodEnd'];
    if (Object.keys(input).some(key => !allowed.includes(key)) || input.deliveryId != null
      || (input.type !== undefined && input.type !== type)) unsupported('Only the exact local schedule command is supported.');
    if ((!reconcile || input.idempotencyKey !== undefined) && input.idempotencyKey !== input.actionId) unsupported('A portal-owned durable action identity is required.');
    if (type === 'cancel' ? (!reconcile || input.cancelAtPeriodEnd !== undefined) && input.cancelAtPeriodEnd !== true
      : input.cancelAtPeriodEnd !== undefined) unsupported('Only explicit cancellation of future renewals accepts a cancellation flag.');
    // Hash every supported semantic input. The supplied row's transient plan and
    // timestamps are NOT authority/command inputs; its owner is bound separately.
    return digest({ type, subscriptionId: input.subscriptionId, storeId: input.storeId,
      ownerId: input.row.owner_id, accountId: input.accountId, customerId: input.customerId,
      command: type === 'cancel' ? { cancelAtPeriodEnd: true } : {} });
  }
  async function receipt(input, type, inputHash, client = pool, strict = false) {
    const rows = (await client.query('SELECT * FROM mulch_customer_subscription_portal_changes WHERE action_id=$1', [input.actionId])).rows;
    if (rows.length > 1) unavailable();
    const saved = rows[0];
    if (!saved) return null;
    if (saved.action_id !== input.actionId || saved.subscription_id !== input.subscriptionId
      || saved.store_id !== input.storeId || saved.owner_id !== input.row.owner_id
      || saved.account_id !== input.accountId || saved.customer_subject !== input.customerId
      || saved.type !== type || saved.input_hash !== inputHash) {
      if (strict) conflict();
      return null;
    }
    const result = saved.result, subscription = result?.subscription;
    const matches = value => value?.verified === true && value.storeId === input.storeId
      && value.customerId === input.customerId && value.accountId === input.accountId;
    if (!matches(result) || result.actionId !== input.actionId || !matches(subscription)
      || subscription.id !== input.subscriptionId || digest(result) !== saved.result_hash
      || !['scheduled', 'trialing', 'active', 'unresolved', 'canceled', 'past_due'].includes(subscription.status)
      || (type === 'cancel' ? subscription.cancelAtPeriodEnd !== true
        : type === 'pause' ? subscription.paused !== true
          : subscription.paused !== false || subscription.cancelAtPeriodEnd !== false || !['active','trialing'].includes(subscription.status))) unavailable();
    date(saved.committed_at);
    if (saved.committed_at == null) unavailable();
    return structuredClone(result);
  }
  async function change(input, action) {
    const inputHash = actionHash(input, action);
    const client = await pool.connect();
    let committed = false;
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout='5s'");
      // Exactly the renewal worker's session advisory key, transaction-scoped.
      const locked = (await client.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS locked',
        [`mulch-customer-subscription:${input.subscriptionId}`])).rows[0]?.locked === true;
      if (!locked) fail('customer_subscription_busy', 'The subscription is processing. No duplicate action was submitted.', 409);
      const { context, subscriptions } = await bound(input, client, true, input.subscriptionId);
      let saved = subscriptions[0];
      if (!saved) notFound();
      // Receipt replay precedes lifecycle/capability checks: later resume/cancel
      // must never cause a replayed historical command to mutate the schedule.
      const old = await receipt(input, action, inputHash, client, true);
      if (!old) {
        if (TERMINAL.has(saved.state)) unsupported('Terminal controlled subscriptions cannot be changed.');
        if (action !== 'cancel' && (saved.canceled_at != null || saved.state === 'canceling')) unsupported('Cancellation is already requested; this action cannot reverse it.');
        if (action === 'cancel' ? saved.terms.cancelFutureRenewals !== true : saved.terms.pauseFutureRenewals !== true) unsupported('The accepted controlled subscription terms do not support this action.');
        let updated;
        if (action === 'cancel' && saved.state !== 'canceling') {
          if (saved.canceled_at != null) unsupported('Cancellation is already requested; its state cannot be replaced.');
          const pending = (await client.query(`SELECT id FROM mulch_customer_subscription_cycles
            WHERE subscription_id=$1 AND submission_started_at IS NOT NULL
            AND state IN ('submitting','pending','unknown') LIMIT 1`, [saved.id])).rows.length > 0;
          updated = await client.query(`UPDATE mulch_customer_subscriptions SET state=$2,next_renewal_at=NULL,
            canceled_at=COALESCE(canceled_at,clock_timestamp()),updated_at=clock_timestamp()
            WHERE id=$1 AND store_id=$3 AND customer_subject=$4 AND owner_id=$5 AND account_id=$6
            AND state IN ('enrolled','trialing','active','paused') AND canceled_at IS NULL RETURNING *`,
          [saved.id, pending ? 'canceling' : 'canceled', input.storeId, input.customerId, saved.owner_id, input.accountId]);
        } else if (action === 'pause' && saved.state !== 'paused') {
          updated = await client.query(`UPDATE mulch_customer_subscriptions SET state='paused',next_renewal_at=NULL,updated_at=clock_timestamp()
            WHERE id=$1 AND store_id=$2 AND customer_subject=$3 AND owner_id=$4 AND account_id=$5
            AND state IN ('enrolled','trialing','active') AND canceled_at IS NULL RETURNING *`,
          [saved.id, input.storeId, input.customerId, saved.owner_id, input.accountId]);
        } else if (action === 'resume') {
          const plan = await resumePlan(saved, client);
          if (!plan.at) unsupported(`Controlled schedule resume is unsafe: ${plan.reason}.`);
          updated = await client.query(`UPDATE mulch_customer_subscriptions SET state=CASE WHEN current_cycle=0 AND trial_ends_at IS NOT NULL THEN 'trialing' ELSE 'active' END,next_renewal_at=$2,updated_at=clock_timestamp()
            WHERE id=$1 AND store_id=$3 AND customer_subject=$4 AND owner_id=$5 AND account_id=$6
            AND state='paused' AND canceled_at IS NULL AND next_renewal_at IS NULL AND $2::timestamptz>clock_timestamp() RETURNING *`,
          [saved.id, plan.at, input.storeId, input.customerId, saved.owner_id, input.accountId]);
        }
        if (updated) {
          if (updated.rows.length !== 1 || updated.rowCount !== 1) unavailable();
          saved = updated.rows[0]; verifySubscription(saved, context);
        }
        // Only state/scheduling/cancel timestamps change. Consent, current_cycle,
        // paid cycles, money, immutable snapshots, fee ledger/orders stay untouched.
        const subscription = await normalize(saved, context, client);
        if (action === 'cancel' ? !subscription.cancelAtPeriodEnd : action === 'pause' ? !subscription.paused
          : subscription.paused || subscription.cancelAtPeriodEnd || !['active','trialing'].includes(subscription.status)) unavailable();
        const result = { ...binding(context), actionId: input.actionId, subscription };
        const inserted = await client.query(`INSERT INTO mulch_customer_subscription_portal_changes
          (action_id,subscription_id,store_id,owner_id,account_id,customer_subject,type,input_hash,result,result_hash)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10) ON CONFLICT(action_id) DO NOTHING RETURNING *`,
        [input.actionId, saved.id, input.storeId, saved.owner_id, input.accountId, input.customerId, action, inputHash, JSON.stringify(result), digest(result)]);
        // Another subscription may have raced the same UUID under its own lock.
        // Its receipt wins; rollback THIS mutation, never commit without a receipt.
        if (inserted.rows.length !== 1 || inserted.rowCount !== 1) conflict();
      }
      await client.query('COMMIT'); committed = true;
    } catch (error) {
      if (!committed) { try { await client.query('ROLLBACK'); } catch {} }
      throw error;
    } finally { client.release(); }
    // Never report a pre-commit RETURNING row as success. Re-read the committed
    // exact receipt and current binding, not the potentially changed live state.
    const result = await reconcileAction({ ...input, type: action });
    if (!result) unavailable();
    return result;
  }
  async function listDeliveries(input) {
    const { context, subscriptions } = await bound(input, pool, false, uuid(input.subscriptionId));
    if (!subscriptions.length) notFound();
    if (!(await deliveryReady())) return [];
    const rows = (await pool.query(`SELECT d.*,c.state AS cycle_state,c.checkout_id,c.submission_started_at,c.payment_id,c.attempt_id,
      EXISTS(SELECT 1 FROM mulch_customer_delivery_consumptions x WHERE x.delivery_id=d.id) AS consumed
      FROM mulch_customer_portal_deliveries d LEFT JOIN mulch_customer_subscription_cycles c
      ON c.subscription_id=d.subscription_id AND c.cycle_number=d.cycle_number
      WHERE d.subscription_id=$1 AND d.store_id=$2 AND d.owner_id=$3 AND d.customer_subject=$4 AND d.account_id=$5
      ORDER BY d.cycle_number,d.id LIMIT 1001`, [input.subscriptionId, input.storeId, input.row.owner_id, input.customerId, input.accountId])).rows;
    if (rows.length > 1000) unavailable();
    return rows.map(row => deliveryProjection(row, context, subscriptions[0]));
  }
  function deliveryProjection(row, context, subscription) {
    uuid(row.id);
    if (row.subscription_id !== subscription.id || row.store_id !== context.storeId || row.owner_id !== context.row.owner_id
      || row.customer_subject !== context.customerId || row.account_id !== context.accountId
      || !Number.isSafeInteger(row.cycle_number) || row.cycle_number < 1 || row.cycle_number > 120
      || !Number.isSafeInteger(row.version) || row.version < 1
      || !['scheduled', 'billed', 'fulfilled', 'canceled'].includes(row.state)) unavailable();
    let payload;
    try { payload = deliveryVault.open(row.address_ciphertext, `mulch-customer-portal-delivery:${row.id}`); } catch { unavailable(); }
    if (!payload || !payload.address || typeof payload.address !== 'object') unavailable();
    const cycleBound = row.consumed === true || row.cycle_number <= subscription.current_cycle || Boolean(row.checkout_id || row.submission_started_at
      || row.payment_id || row.attempt_id || row.cycle_state && row.cycle_state !== 'planned');
    const editable = !cycleBound && row.state === 'scheduled' && row.billed_at == null && row.order_reference == null
      && row.cycle_number === subscription.current_cycle + 1 && row.version < 2147483647
      && ['enrolled','trialing','active'].includes(subscription.state) && !subscription.canceled_at
      && Date.parse(date(row.delivery_at)) > Date.now();
    return { ...binding(context), id: row.id, subscriptionId: subscription.id, state: row.state, version: row.version,
      deliveryAt: date(row.delivery_at), addressSummary: { country: payload.address.country, masked: 'Saved shipping address' }, addressEditable: editable,
      dateEditable: editable,
      billed: row.billed_at != null || cycleBound, paid: row.cycle_state === 'paid',
      orderBound: row.order_reference != null || cycleBound };
  }
  function deliveryCommand(input, reconcile = false) {
    inputScope(input); uuid(input.subscriptionId); uuid(input.actionId); uuid(input.deliveryId);
    if (!/^biz_[A-Za-z0-9]{1,100}$/.test(input.accountId || '')) unavailable();
    if (reconcile) return null;
    const allowed = ['row', 'storeId', 'customerId', 'accountId', 'subscriptionId', 'actionId', 'idempotencyKey',
      'deliveryId', 'expectedVersion', 'address', 'deliveryAt', 'onlyFuture'];
    if (Object.keys(input).some(key => !allowed.includes(key)) || input.onlyFuture !== true || input.idempotencyKey !== input.actionId)
      unsupported('An exact portal-owned future-delivery command is required.');
    if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1 || input.expectedVersion >= 2147483647
      || typeof input.deliveryAt !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(input.deliveryAt)
      || !Number.isFinite(Date.parse(input.deliveryAt)) || date(input.deliveryAt) !== input.deliveryAt)
      fail('invalid_input', 'A current delivery version and exact UTC date are required.');
    if (input.address !== undefined && (!input.address || typeof input.address !== 'object' || Array.isArray(input.address)))
      fail('invalid_input', 'A valid delivery address is required.');
    return digest({ storeId: input.storeId, ownerId: input.row.owner_id, customerId: input.customerId, accountId: input.accountId,
      subscriptionId: input.subscriptionId, deliveryId: input.deliveryId, expectedVersion: input.expectedVersion,
      deliveryAt: input.deliveryAt, address: input.address ?? null, onlyFuture: true });
  }
  async function deliveryReceipt(input, client = pool, inputHash) {
    const rows = (await client.query('SELECT * FROM mulch_customer_portal_delivery_receipts WHERE action_id=$1', [input.actionId])).rows;
    if (rows.length > 1) unavailable();
    const saved = rows[0]; if (!saved) return null;
    if (saved.subscription_id !== input.subscriptionId || saved.delivery_id !== input.deliveryId || saved.store_id !== input.storeId
      || saved.owner_id !== input.row.owner_id || saved.account_id !== input.accountId || saved.customer_subject !== input.customerId
      || inputHash && saved.input_hash !== inputHash) {
      if (inputHash) conflict();
      return null;
    }
    let result;
    try { result = deliveryVault.open(saved.result_ciphertext, `mulch-customer-portal-delivery-receipt:${input.actionId}`); } catch { unavailable(); }
    const matches = value => value?.verified === true && value.storeId === input.storeId
      && value.accountId === input.accountId && value.customerId === input.customerId;
    if (!matches(result) || !matches(result.delivery) || result.actionId !== input.actionId || result.delivery.id !== input.deliveryId
      || result.delivery.subscriptionId !== input.subscriptionId || digest(result) !== saved.result_hash || saved.committed_at == null) unavailable();
    date(saved.committed_at);
    return structuredClone(result);
  }
  async function updateFutureDelivery(input) {
    if (input?.proposalId !== undefined) return acceptAddressChange(input);
    const inputHash = deliveryCommand(input);
    if (!(await deliveryReady())) unsupported('The future-delivery engine and encrypted receipts are unavailable.');
    const client = await pool.connect(); let committed = false;
    try {
      await client.query('BEGIN'); await client.query("SET LOCAL lock_timeout='5s'");
      const locked = (await client.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS locked',
        [`mulch-customer-subscription:${input.subscriptionId}`])).rows[0]?.locked === true;
      if (!locked) fail('customer_subscription_busy', 'The subscription is processing. No delivery change was submitted.', 409);
      const { context, subscriptions } = await bound(input, client, true, input.subscriptionId);
      const saved = subscriptions[0]; if (!saved) notFound();
      const old = await deliveryReceipt(input, client, inputHash);
      if (!old) {
        if (TERMINAL.has(saved.state) || saved.canceled_at != null || ['canceling','paused'].includes(saved.state)) unsupported('Only a current active future subscription delivery can be changed.');
        const rows = (await client.query(`SELECT * FROM mulch_customer_portal_deliveries
          WHERE id=$1 AND subscription_id=$2 AND store_id=$3 AND owner_id=$4 AND customer_subject=$5 AND account_id=$6 FOR UPDATE`,
        [input.deliveryId, input.subscriptionId, input.storeId, input.row.owner_id, input.customerId, input.accountId])).rows;
        if (rows.length !== 1) notFound();
        const row = rows[0];
        const cycles = (await client.query(`SELECT * FROM mulch_customer_subscription_cycles
          WHERE subscription_id=$1 AND cycle_number=$2 FOR UPDATE`, [saved.id, row.cycle_number])).rows;
        if (cycles.length > 1) unavailable();
        const cycle = cycles[0];
        const projection = deliveryProjection({ ...row, cycle_state: cycle?.state, checkout_id: cycle?.checkout_id,
          submission_started_at: cycle?.submission_started_at, payment_id: cycle?.payment_id, attempt_id: cycle?.attempt_id }, context, saved);
        const now = Date.parse(date((await client.query('SELECT clock_timestamp() AS observed_at')).rows[0]?.observed_at));
        const consumed = (await client.query('SELECT id FROM mulch_customer_delivery_consumptions WHERE delivery_id=$1', [row.id])).rows.length > 0;
        if (consumed || row.cycle_number !== saved.current_cycle + 1 || row.state !== 'scheduled' || projection.billed || projection.orderBound || Date.parse(projection.deliveryAt) <= now
          || Date.parse(input.deliveryAt) <= now) fail('portal_delivery_immutable', 'Only future unbilled, unordered deliveries can be changed.', 409);
        if (row.version !== input.expectedVersion) fail('portal_delivery_version_conflict', 'This delivery changed. Reload before updating.', 409);
        // Date-only updates preserve address, accepted totals and billing cadence.
        // No quote means NO address change, even if it would look tax-neutral.
        const originalAddress = deliveryVault.open(row.address_ciphertext, `mulch-customer-portal-delivery:${row.id}`).address;
        if (input.address !== undefined && digest(input.address) !== digest(originalAddress))
          fail('portal_delivery_pricing_required', 'Address changes require fresh tax/shipping pricing and explicit consent to changed totals. No address or total was changed.', 409);
        const updated = await client.query(`UPDATE mulch_customer_portal_deliveries
          SET delivery_at=$2,version=version+1,updated_at=clock_timestamp()
          WHERE id=$1 AND version=$3 AND state='scheduled' AND billed_at IS NULL AND order_reference IS NULL
          AND delivery_at>clock_timestamp() AND $2::timestamptz>clock_timestamp() RETURNING *`, [row.id, input.deliveryAt, input.expectedVersion]);
        if (updated.rows.length !== 1 || updated.rowCount !== 1) unavailable();
        const delivery = deliveryProjection(updated.rows[0], context, saved), result = { ...binding(context), actionId: input.actionId, delivery };
        const inserted = await client.query(`INSERT INTO mulch_customer_portal_delivery_receipts
          (action_id,subscription_id,delivery_id,store_id,owner_id,account_id,customer_subject,input_hash,result_ciphertext,result_hash)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(action_id) DO NOTHING RETURNING action_id`,
        [input.actionId, saved.id, row.id, input.storeId, input.row.owner_id, input.accountId, input.customerId, inputHash,
          deliveryVault.seal(result, `mulch-customer-portal-delivery-receipt:${input.actionId}`), digest(result)]);
        if (inserted.rows.length !== 1 || inserted.rowCount !== 1) conflict();
      }
      await client.query('COMMIT'); committed = true;
    } catch (error) { if (!committed) { try { await client.query('ROLLBACK'); } catch {} } throw error; }
    finally { client.release(); }
    const result = await reconcileAction({ ...input, type: 'delivery' }); if (!result) unavailable(); return result;
  }
  async function quoteAddressChange(input) {
    if (!(await deliveryReady())) unsupported('Concrete delivery execution and native pricing are not wired.');
    const { subscriptions } = await bound(input, pool, false, uuid(input?.subscriptionId));
    if (!subscriptions.length) notFound();
    return futureDeliveryEngine.quoteAddressChange(input);
  }
  async function acceptAddressChange(input) {
    if (!(await deliveryReady())) unsupported('Concrete delivery execution and native pricing are not wired.');
    const { subscriptions } = await bound(input, pool, false, uuid(input?.subscriptionId));
    if (!subscriptions.length) notFound();
    return futureDeliveryEngine.acceptAddressChange(input);
  }
  async function scheduleFutureDelivery(input) {
    if (!(await deliveryReady()) || typeof futureDeliveryEngine.seedFutureDelivery !== 'function') unsupported('Concrete future delivery scheduling is unavailable.');
    const { subscriptions } = await bound(input, pool, false, uuid(input?.subscriptionId));
    const saved=subscriptions[0];if(!saved)notFound();
    if (Object.keys(input).some(key=>!['row','storeId','customerId','accountId','subscriptionId','deliveryAt','requestId','confirmed'].includes(key))
      || input.confirmed!==true) unsupported('An explicit requested dispatch date is required.');
    uuid(input.requestId);
    return futureDeliveryEngine.seedFutureDelivery({row:input.row,storeId:input.storeId,customerId:input.customerId,
      accountId:input.accountId,subscriptionId:input.subscriptionId,cycleNumber:saved.current_cycle+1,deliveryAt:input.deliveryAt});
  }
  async function reconcileAction(input) {
    // No transaction, advisory lock, writes, retries or inferred status success.
    if (input?.type === 'delivery') {
      if (input.deliveryId == null) return null;
      deliveryCommand(input, true);
      if (!(await deliveryReady())) return null;
      const { subscriptions } = await bound(input, pool, false, input.subscriptionId);
      if (!subscriptions.length) return null;
      return deliveryReceipt(input);
    }
    if (!['cancel', 'pause', 'resume'].includes(input?.type)) return null;
    const inputHash = actionHash(input, input.type, true);
    const { subscriptions } = await bound(input, pool, false, input.subscriptionId);
    if (!subscriptions.length) return null;
    return receipt(input, input.type, inputHash);
  }
  return Object.freeze({ configured, nativeVerified: false, resolveCustomer, resolveAuthenticatedCustomer, listSubscriptions, getSubscription,
    cancelAtPeriodEnd: input => change(input, 'cancel'), pause: input => change(input, 'pause'),
    resume: input => change(input, 'resume'), listDeliveries, updateFutureDelivery, quoteAddressChange, acceptAddressChange, scheduleFutureDelivery, reconcileAction });
}

export default createCustomerSubscriptionPortalAdapter;
