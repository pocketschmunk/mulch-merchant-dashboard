import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createSandboxCartCompletion } from '../src/sandbox-cart-completion.js';
import { AppError } from '../src/security.js';

const enabled = process.env.TEST_ALLOW_ISOLATED_DATABASE === 'yes' && Boolean(process.env.TEST_DATABASE_URL);
const identity = () => ({ eventId: randomUUID(), checkoutId: randomUUID(), paymentId: `pay_${randomUUID().replaceAll('-', '')}` });
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function safeError(code, status) {
  return error => error instanceof AppError && error.code === code && error.status === status
    && !error.message.includes('private-secret') && error.details === undefined;
}

test('disabled or incomplete configuration does no database/processor I/O', async () => {
  const forbidden = new Proxy({}, { get() { throw new Error('forbidden dependency'); } });
  for (const flag of [undefined, false, 'true', 'yes', 1]) {
    const service = createSandboxCartCompletion({ enabled: flag, pool: forbidden, processJob: forbidden });
    assert.equal(service.configured, false);
    assert.equal(await service.ready(), false);
    assert.equal(await service.drain(), 0);
    assert.equal(service.start(), false);
    service.wake();
    await assert.rejects(service.enqueue(forbidden, identity()), safeError('sandbox_cart_completion_unavailable', 503));
    await service.stop();
  }
  assert.equal(createSandboxCartCompletion().configured, false);
  assert.equal(createSandboxCartCompletion({ enabled: true, pool: { query() {} } }).configured, false);
});

test('enqueue rejects malformed IDs and extra payload fields before any I/O', async () => {
  const pool = { query() { throw new Error('private-secret: forbidden database access'); } };
  const service = createSandboxCartCompletion({ enabled: true, pool, processJob() {} });
  const good = identity();
  for (const input of [null, [], {}, { ...good, eventId: '' }, { ...good, eventId: 'x'.repeat(129) },
    { ...good, eventId: 'event:wrong' }, { ...good, eventId: 'event\n' }, { ...good, checkoutId: 'not-a-uuid' },
    { ...good, checkoutId: '00000000-0000-0000-0000-000000000000' }, { ...good, paymentId: 'pay_' },
    { ...good, paymentId: 'pay_bad-id' }, { ...good, paymentId: `pay_${'x'.repeat(129)}` },
    { ...good, rawBody: 'private-secret' }, { ...good, token: 'private-secret' }]) {
    await assert.rejects(service.enqueue(pool, input), safeError('sandbox_cart_completion_invalid', 400));
  }
  await assert.rejects(service.enqueue(pool, good), safeError('sandbox_cart_completion_unavailable', 503));
  assert.equal(await service.ready(), false);
});

test('isolated PostgreSQL completion queue uses only ID-only mocked processors', { skip: !enabled }, async t => {
  const url = new URL(process.env.TEST_DATABASE_URL);
  assert.equal(url.hostname, '127.0.0.1', 'Only an explicitly authorized isolated localhost PostgreSQL fixture is allowed.');
  assert.equal(process.env.TEST_ALLOW_ISOLATED_DATABASE, 'yes');
  const { Pool } = await import('pg');
  const schema = `cart_completion_fixture_${randomUUID().replaceAll('-', '')}`;
  const pool = new Pool({ connectionString: url.href, max: 10, options: `-c search_path=${schema}` });
  const owner = randomUUID(), store = randomUUID();
  const services = [];
  function service(processJob = async () => ({ state: 'order_created' })) {
    const worker = createSandboxCartCompletion({ enabled: true, pool, processJob });
    services.push(worker); return worker;
  }
  const queue = service();
  async function checkout(id = randomUUID(), mode) {
    const columns = mode ? ',inventory_behaviour' : '';
    const values = [id, store, owner, randomUUID(), 'a'.repeat(64), 'b'.repeat(64), 'biz_offlineCartCompletion'];
    if (mode) values.push(mode);
    await pool.query(`INSERT INTO mulch_sandbox_cart_checkouts
      (id,store_id,owner_id,request_id,request_hash,buyer_token_hash,buyer_expires_at,account_id${columns})
      VALUES($1,$2,$3,$4,$5,$6,clock_timestamp()+interval '1 hour',$7${mode ? ',$8' : ''})`, values);
    return id;
  }
  async function transaction(work) {
    const client = await pool.connect();
    try { await client.query('BEGIN'); const result = await work(client); await client.query('COMMIT'); return result; }
    catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }
  async function receipt(client, job) {
    await client.query('INSERT INTO mulch_sandbox_cart_webhooks(webhook_id,event_hash,checkout_id,payment_id) VALUES($1,$2,$3,$4)',
      [job.eventId, 'c'.repeat(64), job.checkoutId, job.paymentId]);
    await client.query('UPDATE mulch_sandbox_cart_checkouts SET payment_id=$2 WHERE id=$1', [job.checkoutId, job.paymentId]);
  }
  async function queued(changes = {}) {
    const job = { ...identity(), ...changes };
    if (!changes.checkoutId) await checkout(job.checkoutId);
    await transaction(async client => { await receipt(client, job); await queue.enqueue(client, job); });
    return job;
  }
  async function jobRow(eventId) { return (await pool.query('SELECT * FROM mulch_sandbox_cart_completion_jobs WHERE event_id=$1', [eventId])).rows[0]; }
  async function clear() { await pool.query('DELETE FROM mulch_sandbox_cart_completion_jobs'); }

  try {
    await pool.query(`CREATE SCHEMA ${schema}`);
    for (const relative of ['../migrations/000_auth.sql', '../migrations/001_entitlements.sql',
      '../../fee-service/migrations/001_fee_ledger.sql', '../migrations/002_app.sql', '../migrations/003_shopify.sql',
      '../migrations/004_sandbox_customer_checkout.sql', '../migrations/005_sandbox_cart_checkout.sql',
      '../migrations/006_sandbox_merchant_onboarding.sql', '../migrations/007_sandbox_cart_fees.sql']) {
      await pool.query(await readFile(new URL(relative, import.meta.url), 'utf8'));
    }
    await pool.query("INSERT INTO mulch_users(id,email,name,auth_provider,email_verified_at) VALUES($1,'completion@example.invalid','Offline fixture','email',now())", [owner]);
    await pool.query("INSERT INTO mulch_app_stores(id,owner_id,name,shop_domain,country) VALUES($1,$2,'Offline completion fixture','completion-fixture.myshopify.com','US')", [store, owner]);
    const old = await checkout();
    const oldGuard = (await pool.query("SELECT pg_get_functiondef('mulch_sandbox_cart_attempt_immutable()'::regprocedure) AS body")).rows[0].body;
    assert.equal(await queue.ready(), false);
    const migration = await readFile(new URL('../migrations/008_sandbox_cart_completion.sql', import.meta.url), 'utf8');
    await pool.query(migration);
    await pool.query(migration); // Explicit installer reruns are safe, with no startup DDL.
    assert.equal((await pool.query("SELECT pg_get_functiondef('mulch_sandbox_cart_attempt_immutable()'::regprocedure) AS body")).rows[0].body, oldGuard);

    await t.test('schema 8 checks actual objects, inventory defaults and immutable mode even during redaction', async () => {
      assert.equal(await queue.ready(), true);
      assert.equal((await pool.query('SELECT inventory_behaviour FROM mulch_sandbox_cart_checkouts WHERE id=$1', [old])).rows[0].inventory_behaviour, 'BYPASS');
      const obey = await checkout(randomUUID(), 'DECREMENT_OBEYING_POLICY');
      await assert.rejects(pool.query("UPDATE mulch_sandbox_cart_checkouts SET inventory_behaviour='BYPASS' WHERE id=$1", [obey]), { code: '23514' });
      await assert.rejects(pool.query("UPDATE mulch_sandbox_cart_checkouts SET inventory_behaviour='BYPASS',redacted_at=clock_timestamp() WHERE id=$1", [obey]), { code: '23514' });
      await assert.rejects(checkout(randomUUID(), 'DECREMENT_IGNORING_POLICY'), { code: '23514' });
      await pool.query('UPDATE mulch_sandbox_cart_checkouts SET redacted_at=clock_timestamp() WHERE id=$1', [obey]);
      assert.equal((await pool.query('SELECT inventory_behaviour FROM mulch_sandbox_cart_checkouts WHERE id=$1', [obey])).rows[0].inventory_behaviour, 'DECREMENT_OBEYING_POLICY');
      await pool.query('ALTER TABLE mulch_sandbox_cart_checkouts RENAME COLUMN inventory_behaviour TO hidden_inventory_mode');
      assert.equal(await queue.ready(), false);
      await pool.query('ALTER TABLE mulch_sandbox_cart_checkouts RENAME COLUMN hidden_inventory_mode TO inventory_behaviour');
      await pool.query('ALTER TABLE mulch_sandbox_cart_checkouts DISABLE TRIGGER mulch_sandbox_cart_inventory_behaviour_immutable');
      assert.equal(await queue.ready(), false);
      await pool.query('ALTER TABLE mulch_sandbox_cart_checkouts ENABLE ALWAYS TRIGGER mulch_sandbox_cart_inventory_behaviour_immutable');
      await pool.query('ALTER TABLE mulch_sandbox_cart_completion_jobs RENAME TO hidden_completion_jobs');
      assert.equal(await queue.ready(), false);
      await pool.query('ALTER TABLE hidden_completion_jobs RENAME TO mulch_sandbox_cart_completion_jobs');
      await pool.query('DELETE FROM mulch_schema_migrations WHERE version=8');
      assert.equal(await queue.ready(), false);
      await pool.query('INSERT INTO mulch_schema_migrations(version) VALUES(8)');
      assert.equal(await queue.ready(), true);
    });

    await t.test('receipt, exact payment binding and ID-only job commit/rollback together; no precommit processing', async () => {
      const job = identity(); await checkout(job.checkoutId);
      const client = await pool.connect();
      try {
        await client.query('BEGIN'); await receipt(client, job);
        assert.deepEqual(await queue.enqueue(client, { ...job, checkoutId: job.checkoutId.toUpperCase() }), { queued: true, duplicate: false });
        assert.equal(await jobRow(job.eventId), undefined);
        assert.equal((await pool.query('SELECT payment_id FROM mulch_sandbox_cart_checkouts WHERE id=$1', [job.checkoutId])).rows[0].payment_id, null);
        assert.equal(await queue.drain(), 0);
        await client.query('COMMIT');
      } finally { await client.query('ROLLBACK'); client.release(); }
      assert.deepEqual(await transaction(client => queue.enqueue(client, job)), { queued: true, duplicate: true });
      const saved = await jobRow(job.eventId);
      assert.equal(saved.state, 'pending'); assert.equal(saved.attempts, 0);
      assert.deepEqual(Object.keys(saved).sort(), ['id', 'event_id', 'checkout_id', 'payment_id', 'state', 'attempts',
        'next_attempt_at', 'lease_token', 'lease_until', 'last_issue', 'created_at', 'updated_at', 'finished_at'].sort());
      const rolledBack = identity(); await checkout(rolledBack.checkoutId);
      await assert.rejects(transaction(async c => { await receipt(c, rolledBack); await queue.enqueue(c, rolledBack); throw new Error('intentional rollback'); }));
      assert.equal(await jobRow(rolledBack.eventId), undefined);
      assert.equal((await pool.query('SELECT 1 FROM mulch_sandbox_cart_webhooks WHERE webhook_id=$1', [rolledBack.eventId])).rows.length, 0);
      assert.equal((await pool.query('SELECT payment_id FROM mulch_sandbox_cart_checkouts WHERE id=$1', [rolledBack.checkoutId])).rows[0].payment_id, null);
      await clear();
    });

    await t.test('missing/mismatched receipts and conflicting duplicates are sanitized; completed duplicates never reset', async () => {
      const job = identity(); await checkout(job.checkoutId);
      await assert.rejects(transaction(c => queue.enqueue(c, job)), safeError('sandbox_cart_completion_conflict', 409));
      await transaction(async c => {
        await c.query('INSERT INTO mulch_sandbox_cart_webhooks(webhook_id,event_hash,checkout_id,payment_id) VALUES($1,$2,$3,$4)', [job.eventId, 'd'.repeat(64), job.checkoutId, job.paymentId]);
      });
      await assert.rejects(transaction(c => queue.enqueue(c, job)), safeError('sandbox_cart_completion_conflict', 409));
      await transaction(async c => { await c.query('UPDATE mulch_sandbox_cart_checkouts SET payment_id=$2 WHERE id=$1', [job.checkoutId, job.paymentId]); await queue.enqueue(c, job); });
      await assert.rejects(transaction(c => queue.enqueue(c, { ...job, paymentId: 'pay_conflictingIdentity' })), safeError('sandbox_cart_completion_conflict', 409));
      const other = await queued();
      await assert.rejects(transaction(c => queue.enqueue(c, { ...other, eventId: job.eventId })), safeError('sandbox_cart_completion_conflict', 409));
      await pool.query("UPDATE mulch_sandbox_cart_completion_jobs SET state='completed',finished_at=clock_timestamp() WHERE event_id=$1", [job.eventId]);
      const before = await jobRow(job.eventId);
      assert.deepEqual(await transaction(c => queue.enqueue(c, job)), { queued: true, duplicate: true });
      assert.deepEqual(await jobRow(job.eventId), before);
      await clear();
    });

    await t.test('only order_created completes; blocked/uncertain/errors stay pending with sanitized issues', async () => {
      const states = ['order_created', 'blocked', 'order_uncertain', 'error', 'unexpected'];
      const jobs = [];
      for (const state of states) jobs.push({ ...(await queued()), state });
      const processor = service(async input => {
        assert.deepEqual(Object.keys(input).sort(), ['checkoutId', 'eventId', 'paymentId']); assert.ok(Object.isFrozen(input));
        const match = jobs.find(j => j.eventId === input.eventId);
        assert.equal(input.paymentId, match.paymentId); assert.equal(input.checkoutId, match.checkoutId);
        if (match.state === 'error') throw new Error('private-secret raw provider body');
        return { state: match.state, issue: 'private-secret raw provider payload', message: 'private-secret' };
      });
      assert.equal(await processor.drain(), 5);
      const expected = [null, 'cart_blocked', 'order_uncertain', 'processor_unavailable', 'reconciliation_pending'];
      for (const [i, job] of jobs.entries()) {
        const saved = await jobRow(job.eventId);
        assert.equal(saved.state, i === 0 ? 'completed' : 'pending'); assert.equal(saved.last_issue, expected[i]);
        assert.equal(saved.attempts, 1); assert.equal(saved.lease_token, null); assert.equal(saved.lease_until, null);
        assert.equal(JSON.stringify(saved).includes('private-secret'), false);
      }
      await clear();
    });

    await t.test('one drain claims at most five and retries use capped exponential delays through attempt 12', async () => {
      for (let i = 0; i < 6; i++) await queued();
      assert.equal(await queue.drain(), 5); assert.equal(await queue.drain(), 1); await clear();
      const job = await queued();
      const retry = service(async () => ({ state: 'blocked' }));
      for (let attempt = 1; attempt <= 12; attempt++) {
        await pool.query("UPDATE mulch_sandbox_cart_completion_jobs SET next_attempt_at=clock_timestamp()-interval '1 second' WHERE event_id=$1", [job.eventId]);
        assert.equal(await retry.drain(), 1);
        const saved = await jobRow(job.eventId);
        assert.equal(saved.attempts, attempt); assert.equal(saved.state, attempt === 12 ? 'review' : 'pending');
        const delay = (await pool.query('SELECT extract(epoch FROM next_attempt_at-updated_at)::float8 AS delay FROM mulch_sandbox_cart_completion_jobs WHERE event_id=$1', [job.eventId])).rows[0].delay;
        assert.ok(Math.abs(delay - Math.min(3600, 5 * 2 ** (attempt - 1))) < 0.1);
      }
      assert.equal((await jobRow(job.eventId)).last_issue, 'retry_exhausted');
      assert.equal(await retry.drain(), 0); await clear();
    });

    await t.test('expired leases recover, active leases do not, and a final-attempt crash becomes review', async () => {
      const recover = await queued(), active = await queued(), exhausted = await queued();
      for (const [job, attempts, expires] of [[recover, 3, -1], [active, 1, 120], [exhausted, 12, -1]]) {
        await pool.query("UPDATE mulch_sandbox_cart_completion_jobs SET state='running',attempts=$2,lease_token=$3,lease_until=clock_timestamp()+($4::int*interval '1 second') WHERE event_id=$1", [job.eventId, attempts, randomUUID(), expires]);
      }
      assert.equal(await queue.drain(), 1);
      assert.equal((await jobRow(recover.eventId)).state, 'completed'); assert.equal((await jobRow(recover.eventId)).attempts, 4);
      assert.equal((await jobRow(active.eventId)).state, 'running'); assert.equal((await jobRow(active.eventId)).attempts, 1);
      assert.equal((await jobRow(exhausted.eventId)).state, 'review'); assert.equal((await jobRow(exhausted.eventId)).last_issue, 'retry_exhausted');
      await clear();
    });

    await t.test('concurrent drains single-flight; 20-second heartbeat renews; stale finish is fenced', async context => {
      context.mock.timers.enable({ apis: ['setInterval'] });
      const job = await queued(), entered = deferred(), release = deferred();
      const slow = service(async () => { entered.resolve(); await release.promise; return { state: 'order_created' }; });
      const replacement = service(async () => ({ state: 'blocked' }));
      const running = slow.drain(); await entered.promise;
      assert.equal(slow.drain(), running); assert.equal(await replacement.drain(), 0);
      await pool.query("UPDATE mulch_sandbox_cart_completion_jobs SET lease_until=clock_timestamp()+interval '1 second' WHERE event_id=$1", [job.eventId]);
      context.mock.timers.tick(20000);
      let renewed = false;
      for (let i = 0; i < 100; i++) {
        const saved = await jobRow(job.eventId);
        if (new Date(saved.lease_until).getTime() - Date.now() > 110000) { renewed = true; break; }
        await wait(5);
      }
      assert.equal(renewed, true);
      await pool.query("UPDATE mulch_sandbox_cart_completion_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE event_id=$1", [job.eventId]);
      assert.equal(await replacement.drain(), 1);
      const replaced = await jobRow(job.eventId);
      assert.equal(replaced.state, 'pending'); assert.equal(replaced.attempts, 2);
      release.resolve(); assert.equal(await running, 1);
      assert.deepEqual(await jobRow(job.eventId), replaced, 'Old lease cannot finish a newer worker lease.');
      await slow.stop(); assert.equal(await slow.drain(), 0);
      context.mock.timers.reset(); await clear();
    });

    await t.test('cross-event retries keep the cart processor lock/write-marker contract; no replacement write', async () => {
      const first = await queued();
      const second = await queued({ checkoutId: first.checkoutId, paymentId: first.paymentId });
      let writes = 0;
      // Offline stand-in for the existing service.process contract: checkout-wide
      // advisory lock + committed marker BEFORE a simulated unknown order result.
      // The real integration must pass the existing processor, not this fixture.
      const processCart = async ({ checkoutId }) => {
        const client = await pool.connect(); let locked = false;
        try {
          locked = (await client.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS acquired', [`mulch-sandbox-cart:${checkoutId}`])).rows[0].acquired;
          if (!locked) return { state: 'blocked' };
          const cart = (await client.query('SELECT order_write_started_at FROM mulch_sandbox_cart_checkouts WHERE id=$1', [checkoutId])).rows[0];
          if (!cart.order_write_started_at) {
            await client.query("UPDATE mulch_sandbox_cart_checkouts SET payment_verified_at=clock_timestamp(),order_write_started_at=clock_timestamp(),state='order_creating' WHERE id=$1", [checkoutId]);
            writes++;
          }
          return { state: 'order_uncertain' };
        } finally {
          if (locked) await client.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [`mulch-sandbox-cart:${checkoutId}`]);
          client.release();
        }
      };
      const worker = service(processCart), restarted = service(processCart);
      await Promise.all([worker.drain(), restarted.drain()]);
      assert.equal(writes, 1);
      await pool.query("UPDATE mulch_sandbox_cart_completion_jobs SET next_attempt_at=clock_timestamp()-interval '1 second' WHERE event_id=ANY($1::text[])", [[first.eventId, second.eventId]]);
      await restarted.drain(); assert.equal(writes, 1);
      for (const job of [first, second]) assert.equal((await jobRow(job.eventId)).state, 'pending');
      await clear();
    });

    await t.test('start is restartable and unrefed; stop joins existing in-flight work without a separate daemon', async context => {
      context.mock.timers.enable({ apis: ['setInterval'] });
      await queued(); const second = await queued();
      const entered = deferred(), release = deferred(); let calls = 0;
      const worker = service(async () => {
        calls++;
        if (calls === 1) { entered.resolve(); await release.promise; }
        return { state: 'order_created' };
      });
      assert.equal(worker.start(), true); assert.equal(worker.start(), true);
      await entered.promise;
      let stopped = false;
      const stopping = worker.stop().then(() => { stopped = true; });
      await Promise.resolve(); assert.equal(stopped, false);
      release.resolve(); await stopping;
      assert.equal(calls, 1); assert.equal((await jobRow(second.eventId)).state, 'pending');
      assert.equal(await worker.drain(), 0);
      assert.equal(worker.start(), true); await worker.drain(); await worker.stop();
      assert.equal(calls, 2); assert.equal((await jobRow(second.eventId)).state, 'completed');
      context.mock.timers.reset(); await clear();
    });
  } finally {
    for (const worker of services) await worker.stop();
    try { await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); } finally { await pool.end(); }
  }
});
