import { randomUUID } from 'node:crypto';
import { AppError, fail } from './security.js';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const EVENT = /^[A-Za-z0-9_-]{1,128}$/;
const PAYMENT = /^pay_[A-Za-z0-9]{1,128}$/;
const MAX_ATTEMPTS = 12, BATCH = 5, LEASE_SECONDS = 120;
const ISSUES = new Set(['reconciliation_pending', 'processor_unavailable', 'retry_exhausted',
  'cart_blocked', 'order_uncertain']);
const safeIssue = (value, fallback) => ISSUES.has(value) ? value : fallback;
const unavailable = () => fail('sandbox_cart_completion_unavailable', 'Sandbox cart completion is not ready.', 503);
const conflict = () => fail('sandbox_cart_completion_conflict', 'Completion identity conflicts with its durable sandbox receipt and payment binding.', 409);
const invalid = () => fail('sandbox_cart_completion_invalid', 'An exact sandbox event, checkout and payment identity is required.', 400);

/** ID-only wakeups for the existing sandbox cart service, not a payment verifier.
 * enqueue MUST run on the caller's open receipt/payment-binding transaction; it
 * never begins/commits a transaction or wakes a worker before that COMMIT. Call
 * wake() after COMMIT (the poll also recovers a lost wakeup).
 * processJob({ checkoutId, paymentId, eventId }) MUST re-read the original attempt,
 * exact signed receipt and current native payment/fee proof. Delegate to the
 * existing cart processor: its checkout advisory lock and committed irreversible
 * order_write_started_at marker prevent cross-event/restarted order replays.
 * A queue lease alone is NOT authorization or downstream write idempotency.
 */
export function createSandboxCartCompletion({ pool, enabled = false, processJob } = {}) {
  const configured = enabled === true && typeof pool?.query === 'function'
    && typeof processJob === 'function';
  let timer = null, busy = null, stopped = false;

  async function ready() {
    if (!configured) return false; // Disabled installations do absolutely no I/O.
    try {
      const objects = (await pool.query(`SELECT to_regclass('mulch_schema_migrations') AS migrations,
        to_regclass('mulch_sandbox_cart_completion_jobs') AS jobs,
        to_regclass('mulch_sandbox_cart_checkouts') AS checkouts,
        to_regclass('mulch_sandbox_cart_webhooks') AS webhooks,
        to_regclass('mulch_sandbox_cart_completion_due') AS due_index`)).rows[0];
      if (!objects || Object.values(objects).some(value => !value)) return false;
      if (!(await pool.query('SELECT version FROM mulch_schema_migrations WHERE version=8')).rows.length) return false;
      const mode = (await pool.query(`SELECT a.attname FROM pg_attribute a
        JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
        WHERE a.attrelid='mulch_sandbox_cart_checkouts'::regclass
          AND a.attname='inventory_behaviour' AND NOT a.attisdropped AND a.attnotnull
          AND a.atttypid='text'::regtype AND pg_get_expr(d.adbin,d.adrelid)='''BYPASS''::text'
          AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=a.attrelid
            AND conname='mulch_sandbox_cart_inventory_behaviour_check' AND contype='c' AND convalidated)
          AND EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid=a.attrelid
            AND tgname='mulch_sandbox_cart_inventory_behaviour_immutable' AND tgenabled IN ('O','A')
            AND tgfoid=to_regprocedure('mulch_sandbox_cart_inventory_behaviour_immutable()'))`)).rows[0];
      if (!mode) return false;
      // Validate usable actual projections as well as the sandbox migration marker.
      await pool.query(`SELECT j.id,j.event_id,j.checkout_id,j.payment_id,j.state,j.attempts,j.next_attempt_at,
        j.lease_token,j.lease_until,j.last_issue,j.created_at,j.updated_at,j.finished_at,
        c.payment_id,c.order_write_started_at,c.inventory_behaviour,w.webhook_id,w.checkout_id,w.payment_id
        FROM mulch_sandbox_cart_completion_jobs j JOIN mulch_sandbox_cart_checkouts c ON c.id=j.checkout_id
        JOIN mulch_sandbox_cart_webhooks w ON w.webhook_id=j.event_id LIMIT 0`);
      return true;
    } catch { return false; }
  }

  async function enqueue(client, input) {
    if (!configured) unavailable();
    if (!input || Object.getPrototypeOf(input) !== Object.prototype
      || Object.keys(input).length !== 3 || Object.keys(input).some(key => !['eventId', 'checkoutId', 'paymentId'].includes(key))
      || typeof input.eventId !== 'string' || !EVENT.test(input.eventId)
      || typeof input.checkoutId !== 'string' || !UUID.test(input.checkoutId)
      || typeof input.paymentId !== 'string' || !PAYMENT.test(input.paymentId)) invalid();
    if (typeof client?.query !== 'function') unavailable();
    const { eventId, paymentId } = input, checkoutId = input.checkoutId.toLowerCase();
    try {
      // The receipt must already have been inserted and its exact payment bound
      // in THIS transaction. No event body, signatures, tokens or provider JSON.
      const bound = await client.query(`SELECT c.id FROM mulch_sandbox_cart_checkouts c
        JOIN mulch_sandbox_cart_webhooks w ON w.checkout_id=c.id AND w.payment_id=c.payment_id
        WHERE c.id=$1 AND c.payment_id=$2 AND w.webhook_id=$3 FOR SHARE OF c,w`, [checkoutId, paymentId, eventId]);
      if (bound.rows.length !== 1) conflict();
      const saved = await client.query(`INSERT INTO mulch_sandbox_cart_completion_jobs(id,event_id,checkout_id,payment_id)
        VALUES($1,$2,$3,$4) ON CONFLICT(event_id) DO UPDATE
        SET updated_at=mulch_sandbox_cart_completion_jobs.updated_at
        WHERE mulch_sandbox_cart_completion_jobs.checkout_id=EXCLUDED.checkout_id
          AND mulch_sandbox_cart_completion_jobs.payment_id=EXCLUDED.payment_id
        RETURNING id,(xmax<>0) AS duplicate`, [randomUUID(), eventId, checkoutId, paymentId]);
      if (saved.rows.length !== 1) conflict();
      return { queued: true, duplicate: saved.rows[0].duplicate === true };
    } catch (error) {
      if (error instanceof AppError && error.code === 'sandbox_cart_completion_conflict') throw error;
      unavailable();
    }
  }

  function outcome(result) {
    if (result?.state === 'order_created') return { state: 'completed', issue: null };
    const fallback = result?.state === 'order_uncertain' ? 'order_uncertain'
      : result?.state === 'blocked' ? 'cart_blocked' : 'reconciliation_pending';
    return { state: 'pending', issue: safeIssue(result?.issue, fallback) };
  }
  async function perform(row) {
    const job = Object.freeze({ checkoutId: row.checkout_id, paymentId: row.payment_id, eventId: row.event_id });
    // Backported lease heartbeat/fencing: renewal failures never let this worker
    // finish a replacement lease. Existing cart locking/write markers remain mandatory.
    let renewing = false;
    const heartbeat = setInterval(() => {
      if (renewing) return;
      renewing = true;
      void pool.query(`UPDATE mulch_sandbox_cart_completion_jobs
        SET lease_until=clock_timestamp()+($3::int*interval '1 second'),updated_at=clock_timestamp()
        WHERE id=$1 AND state='running' AND lease_token=$2`, [row.id, row.lease_token, LEASE_SECONDS])
        .catch(() => {}).finally(() => { renewing = false; });
    }, 20000);
    heartbeat.unref?.();
    let result;
    try { result = outcome(await processJob(job)); }
    catch { result = { state: 'pending', issue: 'processor_unavailable' }; }
    finally { clearInterval(heartbeat); }
    if (result.state === 'pending' && row.attempts >= MAX_ATTEMPTS) result = { state: 'review', issue: 'retry_exhausted' };
    const delay = Math.min(3600, 5 * (2 ** (row.attempts - 1)));
    await pool.query(`UPDATE mulch_sandbox_cart_completion_jobs SET state=$3,last_issue=$4,
      next_attempt_at=clock_timestamp()+($5::int*interval '1 second'),lease_until=NULL,lease_token=NULL,
      finished_at=CASE WHEN $3 IN ('completed','review') THEN clock_timestamp() ELSE NULL END,updated_at=clock_timestamp()
      WHERE id=$1 AND state='running' AND lease_token=$2`, [row.id, row.lease_token, result.state, result.issue, delay]);
  }
  async function run() {
    if (stopped || !(await ready())) return 0;
    let count = 0;
    try {
      // Recover crashes on the final attempt instead of stranding a running row.
      await pool.query(`UPDATE mulch_sandbox_cart_completion_jobs SET state='review',last_issue='retry_exhausted',
        lease_until=NULL,lease_token=NULL,finished_at=clock_timestamp(),updated_at=clock_timestamp()
        WHERE attempts>=$1 AND (state='pending' OR (state='running' AND lease_until<=clock_timestamp()))`, [MAX_ATTEMPTS]);
      while (!stopped && count < BATCH) {
        const row = (await pool.query(`WITH due AS (
          SELECT id FROM mulch_sandbox_cart_completion_jobs WHERE attempts<$1 AND
          ((state='pending' AND next_attempt_at<=clock_timestamp()) OR (state='running' AND lease_until<=clock_timestamp()))
          ORDER BY next_attempt_at,created_at FOR UPDATE SKIP LOCKED LIMIT 1)
          UPDATE mulch_sandbox_cart_completion_jobs j SET state='running',attempts=j.attempts+1,
            lease_until=clock_timestamp()+($2::int*interval '1 second'),lease_token=$3,updated_at=clock_timestamp()
          FROM due WHERE j.id=due.id RETURNING j.id,j.event_id,j.checkout_id,j.payment_id,j.attempts,j.lease_token`,
        [MAX_ATTEMPTS, LEASE_SECONDS, randomUUID()])).rows[0];
        if (!row) break;
        await perform(row); count++;
      }
    } catch { /* DB failures leave fenced leases recoverable; never log raw errors. */ }
    return count;
  }
  function drain() {
    if (busy) return busy;
    busy = run().catch(() => 0).finally(() => { busy = null; });
    return busy;
  }
  function wake() { if (configured && !stopped) void drain().catch(() => {}); }
  function start() {
    if (!configured) return false;
    stopped = false;
    if (!timer) { timer = setInterval(wake, 30000); timer.unref?.(); }
    wake(); return true;
  }
  async function stop() { stopped = true; if (timer) clearInterval(timer); timer = null; if (busy) await busy; }
  return Object.freeze({ configured, ready, enqueue, drain, start, stop, wake });
}
