import { createHash } from 'node:crypto';
import { API_VERSION_DATE } from '@mulch/merchant-fees/src/whop.js';
import { fail, uuid } from './security.js';
import { premium } from './validation.js';
import { MERCHANT_WHOP_PARENT } from './merchant-whop.js';

const TERMINAL = new Set(['canceled', 'failed', 'review']);
const STATUS = Object.freeze({ enrolled: 'scheduled', active: 'active', paused: 'active',
  canceling: 'unresolved', canceled: 'canceled', failed: 'past_due', review: 'unresolved' });
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const digest = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const unavailable = () => fail('portal_unavailable', 'The durable controlled subscription binding could not be verified.', 503);
const notFound = () => fail('not_found', 'Subscription or bound customer not found.', 404);
const unsupported = reason => fail('portal_action_unsupported', reason, 409);
const date = value => {
  if (value == null) return null;
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) unavailable();
  return parsed.toISOString();
};

/**
 * Local adapter for migration 009's already-enrolled controlled saved-card
 * schedules, NOT native Whop memberships. No constructor I/O, credentials,
 * activation gates, provider calls, payment retries or new enrollment authority.
 * `configured` means the injected durable dependencies are present; schema/data
 * verification still happens on every operation. Models.storeRow is the existing
 * paid/owner-admin authority, not a caller-supplied plan assertion.
 *
 * The portal MUST first verify an owner-issued customer capability/sign-in and
 * CSRF. Matching a public user_ identifier to SQL is record binding, never proof
 * that the caller possesses that customer's identity. Do not expose these methods
 * as unauthenticated routes. The portal owns durable action idempotency.
 */
export function createCustomerSubscriptionPortalAdapter({ pool, models, env = {} } = {}) {
  // Deliberately independent of env's charge/start/renewal activation switches.
  // Stopping an existing schedule must not require enabling new charges.
  void env;
  const configured = Boolean(typeof pool?.query === 'function' && typeof pool?.connect === 'function'
    && typeof models?.storeRow === 'function');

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
    // Re-read authoritative paid Premium and ownership, including inside the
    // mutation transaction. The optional model lock fences owner/entitlement changes.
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
    // next_renewal_at is the exact paid-cycle boundary while the schedule is live.
    if (saved.next_renewal_at != null) return date(saved.next_renewal_at);
    // Pause/cancel clear that scheduling column. Recover the already-paid boundary
    // from immutable cycles, never accepted_at/now or an invented billing date.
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
    if (anchor == null) return null; // No exact initial capture proof, no invented date.
    return date(new Date(Date.parse(date(anchor)) + days * 86400000));
  }
  async function normalize(saved, context, client = pool) {
    const terminal = TERMINAL.has(saved.state);
    const canceled = saved.canceled_at != null || ['canceling', 'canceled'].includes(saved.state);
    const canCancel = !terminal && !canceled && saved.terms.cancelFutureRenewals === true;
    const canPause = !terminal && !canceled && saved.state !== 'paused' && saved.terms.pauseFutureRenewals === true;
    return { ...binding(context), id: saved.id,
      title: typeof saved.terms.title === 'string' ? saved.terms.title : 'Subscription',
      status: STATUS[saved.state], currentPeriodEnd: await periodEnd(saved, client),
      cancelAtPeriodEnd: canceled, paused: saved.state === 'paused',
      capabilities: { cancelAtPeriodEnd: canCancel, pause: canPause, resume: false, delivery: false },
      capabilityReasons: {
        ...(!canCancel ? { cancelAtPeriodEnd: terminal ? 'terminal_subscription' : canceled ? 'cancellation_already_requested' : 'terms_do_not_allow_cancellation' } : {}),
        ...(!canPause ? { pause: terminal ? 'terminal_subscription' : canceled ? 'cancellation_already_requested' : saved.state === 'paused' ? 'already_paused' : 'terms_do_not_allow_pause' } : {}),
        resume: 'controlled_schedule_resume_not_implemented',
        delivery: 'controlled_schedule_delivery_updates_not_implemented_billed_orders_immutable',
      } };
  }
  async function resolveCustomer(input) {
    const { context, subscriptions } = await bound(input);
    if (!subscriptions.length) notFound();
    return binding(context);
  }
  async function listSubscriptions(input) {
    if (!/^biz_[A-Za-z0-9]{1,100}$/.test(input?.accountId || '')) unavailable();
    const { context, subscriptions } = await bound(input);
    if (!subscriptions.length) notFound();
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
  async function change(input, action) {
    inputScope(input); uuid(input.subscriptionId); uuid(input.actionId);
    if (!/^biz_[A-Za-z0-9]{1,100}$/.test(input.accountId || '')) unavailable();
    if (input.idempotencyKey !== input.actionId) unsupported('A portal-owned durable action identity is required.');
    if (action === 'cancel' && input.cancelAtPeriodEnd !== true) unsupported('Explicit cancellation of future renewals is required.');
    const client = await pool.connect();
    let committed = false;
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout='5s'");
      // Transaction-scoped and worker session-scoped locks share the SAME key and
      // conflict in PostgreSQL. No cancellation can race a payment-cycle process.
      const locked = (await client.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS locked',
        [`mulch-customer-subscription:${input.subscriptionId}`])).rows[0]?.locked === true;
      if (!locked) fail('customer_subscription_busy', 'The subscription is processing. No duplicate action was submitted.', 409);
      const { subscriptions } = await bound(input, client, true, input.subscriptionId);
      const saved = subscriptions[0];
      if (!saved) notFound();
      if (TERMINAL.has(saved.state)) unsupported('Terminal controlled subscriptions cannot be changed.');
      // Never let a pause turn canceling back into a live/paused schedule, nor
      // finalize canceling early: the original cycle's reconciliation owns that.
      if (action === 'pause' && (saved.canceled_at != null || saved.state === 'canceling')) {
        unsupported('Cancellation is already requested; pause cannot reverse it.');
      }
      if (action === 'cancel' ? saved.terms.cancelFutureRenewals !== true : saved.terms.pauseFutureRenewals !== true) {
        unsupported('The accepted controlled subscription terms do not support this action.');
      }
      if (action === 'cancel' && saved.state !== 'canceling') {
        if (saved.canceled_at != null) unsupported('Cancellation is already requested; its state cannot be replaced.');
        const pending = (await client.query(`SELECT id FROM mulch_customer_subscription_cycles
          WHERE subscription_id=$1 AND submission_started_at IS NOT NULL
          AND state IN ('submitting','pending','unknown') LIMIT 1`, [saved.id])).rows.length > 0;
        await client.query(`UPDATE mulch_customer_subscriptions SET state=$2,next_renewal_at=NULL,
          canceled_at=COALESCE(canceled_at,clock_timestamp()),updated_at=clock_timestamp()
          WHERE id=$1 AND store_id=$3 AND customer_subject=$4 AND owner_id=$5 AND account_id=$6
          AND state IN ('enrolled','active','paused') AND canceled_at IS NULL`,
        [saved.id, pending ? 'canceling' : 'canceled', input.storeId, input.customerId, saved.owner_id, input.accountId]);
      } else if (action === 'pause' && saved.state !== 'paused') {
        await client.query(`UPDATE mulch_customer_subscriptions SET state='paused',next_renewal_at=NULL,updated_at=clock_timestamp()
          WHERE id=$1 AND store_id=$2 AND customer_subject=$3 AND owner_id=$4 AND account_id=$5
          AND state IN ('enrolled','active') AND canceled_at IS NULL`,
        [saved.id, input.storeId, input.customerId, saved.owner_id, input.accountId]);
      }
      // Only state/scheduling/cancellation timestamps change. Current-cycle,
      // consent, money, snapshots, paid cycles, fee ledger and orders are untouched.
      await client.query('COMMIT'); committed = true;
    } catch (error) {
      if (!committed) { try { await client.query('ROLLBACK'); } catch {} }
      throw error;
    } finally { client.release(); }
    // A RETURNING row or a pre-commit value is not proof. Re-read committed state
    // and recheck current paid/store/child/customer binding before reporting success.
    const subscription = await getSubscription(input);
    if (!subscription || (action === 'cancel' ? subscription.cancelAtPeriodEnd !== true : subscription.paused !== true)) unavailable();
    return { ...binding(input), actionId: input.actionId, subscription };
  }
  async function listDeliveries(input) {
    if (!(await getSubscription(input))) notFound();
    // Migration 009 has billing cycles, not an editable future delivery model.
    return [];
  }
  // Migration 009 has no exact portal-action marker. Current canceled/paused
  // state cannot prove WHICH prior action caused it; even after a lost commit
  // response, the portal must retain unknown rather than fabricate reconciliation.
  async function reconcileAction() { return null; }
  return Object.freeze({ configured, nativeVerified: false, resolveCustomer, listSubscriptions, getSubscription,
    cancelAtPeriodEnd: input => change(input, 'cancel'), pause: input => change(input, 'pause'),
    listDeliveries, reconcileAction });
}

export default createCustomerSubscriptionPortalAdapter;
