import test from 'node:test';
import assert from 'node:assert/strict';
import { createShopperOperations } from '../src/shopper-operations.js';

const id = value => `${value.toString(16).padStart(8, '0')}-1111-4111-8111-111111111111`;
const row = Object.freeze({ id: id(1), owner_id: id(2), email: 'DO_NOT_EXPOSE@example.test', shop_domain: 'DO_NOT_EXPOSE.myshopify.com' });
const time = '2026-12-08T12:00:00.000Z';
const clock = () => Date.parse(time);
const env = Object.freeze({ RENDER_SERVICE_ID: 'srv-dc3mffl9el5s738v1960', APP_ORIGIN: 'https://mulch-merchant-dashboard.onrender.com',
  MULCH_SHOPPER_CHECKOUT_ENABLED: 'no', MULCH_TRANSACTION_FEES_ENABLED: 'no', LIVE_PAYMENT_ACTIVATION_APPROVED: 'false' });
const keys = ['feeReview', 'feePending', 'orderReview', 'missingOrders', 'completionReview', 'stalledJobs'];
const kinds = ['fee_review', 'fee_pending', 'order_review', 'missing_order', 'completion_review', 'stalled_job'];
const zeros = () => Object.fromEntries(keys.map(key => [key, 0]));
const schemas = () => Object.fromEntries(['migrations', 'stores', 'reviews', 'checkouts', 'limits', 'orders', 'jobs', 'fees', 'attempts'].map(key => [key, key]));
const incident = (kind = 'fee_review', value = 10, overrides = {}) => ({ id: id(value), checkoutId: id(3), attemptId: id(4),
  kind, issue: 'operator_review', observedAt: time, ...overrides });
function result(items = [], owned = row) {
  const counts = zeros();
  for (const item of items) counts[keys[kinds.indexOf(item.kind)]]++;
  return { store_id: owned.id, owner_id: owned.owner_id, counts, incidents: items.slice(0, 50) };
}
function fixture({ tables = schemas(), versions = [6, 7, 8], stores = [row], attention = () => result(), handler } = {}) {
  const calls = [];
  return { calls, pool: { connect: () => assert.fail('Read-only observer may not open transactions'),
    query: async config => {
      assert.equal(typeof config.text, 'string'); assert.ok(Array.isArray(config.values));
      assert.equal(config.query_timeout, 3000);
      assert.match(config.text, /^(SELECT|WITH)\b/);
      assert.doesNotMatch(config.text, /\b(?:INSERT|UPDATE|DELETE|ALTER|CREATE|DROP|SET|BEGIN|COMMIT|ROLLBACK)\b/i);
      assert.doesNotMatch(config.text, /SELECT\s+\*/i);
      calls.push(config);
      if (handler) { const found = await handler(config); if (found !== undefined) return found; }
      if (config.text.includes('to_regclass')) return { rows: [tables] };
      if (config.text.includes('FROM mulch_schema_migrations')) return { rows: versions.map(version => ({ version })) };
      if (config.text.startsWith('SELECT id,owner_id FROM mulch_app_stores')) return { rows: stores };
      if (config.text.startsWith('WITH owned')) return { rows: await attention(config.values) };
      assert.fail('Unexpected SQL');
    } } };
}
const module = options => createShopperOperations({ clock, ...options });
const goodFixture = options => fixture({ attention: () => [result()], ...options });
const flush = () => new Promise(resolve => setImmediate(resolve));
function fakeTimers() {
  let callback, unrefs = 0, clears = 0, intervals = 0;
  const timer = { unref: () => { unrefs++; } };
  return { timers: { setInterval(fn, delay) { assert.equal(delay, 60000); callback = fn; intervals++; return timer; },
    clearInterval(handle) { assert.equal(handle, timer); clears++; } },
    tick() { callback?.(); }, get unrefs() { return unrefs; }, get clears() { return clears; }, get intervals() { return intervals; } };
}
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { resolve, promise }; };
function assertUnavailable(found) {
  assert.equal(found.available, false); assert.deepEqual(found.counts, zeros()); assert.deepEqual(found.incidents, []);
  assert.equal(found.truncated, false); assert.match(found.message, /unavailable.*No all-clear/);
  assert.equal(found.checkedAt, time); assert.equal(JSON.stringify(found).includes('DO_NOT_EXPOSE'), false);
}

test('constructor has no I/O; public interface and valid status stay read-only with payments disabled', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('Provider/network calls forbidden'));
  const f = goodFixture(), logs = [], c = module({ pool: f.pool, env, logger: value => logs.push(value) });
  assert.deepEqual(Object.keys(c).sort(), ['start', 'status', 'stop']); assert.ok(Object.isFrozen(c)); assert.equal(f.calls.length, 0);
  const found = await c.status(row);
  assert.equal(found.available, true); assert.equal(found.storeId, row.id); assert.equal(found.checkedAt, time);
  assert.deepEqual(found.counts, zeros()); assert.deepEqual(found.incidents, []); assert.equal(found.truncated, false);
  assert.match(found.message, /does not verify provider readiness or payment activation/);
  assert.equal(f.calls.length, 3); assert.deepEqual(f.calls[1].values, [[6, 7, 8]]);
  assert.deepEqual(f.calls[2].values, [row.id, row.owner_id, time]); assert.deepEqual(logs, []); await c.stop();
});

test('malformed, noncanonical, missing store/owner identities fail before any DB read', async () => {
  const c = module({ pool: { query: () => assert.fail('Malformed identity caused DB access') } });
  for (const value of [null, {}, { id: row.id }, { id: row.id, owner_id: 'DO_NOT_EXPOSE@example.test' },
    { id: 'DO_NOT_EXPOSE', owner_id: row.owner_id }, { id: id(171).toUpperCase(), owner_id: row.owner_id },
    { get id() { throw new Error('DO_NOT_EXPOSE'); } }]) assertUnavailable(await c.status(value));
  await c.stop();
});

test('unknown store, wrong current owner/store and ambiguous result are unavailable, never a scoped all-clear', async () => {
  for (const values of [[], [result([], { ...row, owner_id: id(7) })], [result([], { ...row, id: id(8) })], [result(), result()]]) {
    const f = fixture({ attention: () => values }), c = module({ pool: f.pool });
    assertUnavailable(await c.status(row)); assert.deepEqual(f.calls.at(-1).values.slice(0, 2), [row.id, row.owner_id]);
  }
});

test('every required table and each migration 6/7/8 are explicitly checked; absent evidence skips operational reads', async () => {
  for (const key of Object.keys(schemas())) {
    const f = goodFixture({ tables: { ...schemas(), [key]: null } });
    assertUnavailable(await module({ pool: f.pool }).status(row)); assert.equal(f.calls.length, 1);
  }
  for (const versions of [[], [6], [6, 7], [6, 8], [7, 8], [6, 6, 8], [6, 7, 9], ['6', '7', '8']]) {
    const f = goodFixture({ versions }); assertUnavailable(await module({ pool: f.pool }).status(row)); assert.equal(f.calls.length, 2);
  }
});

test('missing pool, timeout or DB failure stays sanitized and status never logs raw errors', async () => {
  assertUnavailable(await module({}).status(row));
  for (const at of ['to_regclass', 'FROM mulch_schema_migrations', 'WITH owned']) {
    const logs = [], f = goodFixture({ handler: config => { if (config.text.includes(at)) throw new Error('DO_NOT_EXPOSE provider pay_Secret buyer@example.test'); } });
    assertUnavailable(await module({ pool: f.pool, logger: value => logs.push(value) }).status(row)); assert.deepEqual(logs, []);
  }
});

test('complete numeric counts are independent of the fifty-incident projection', async () => {
  const items = Array.from({ length: 61 }, (_, index) => incident(kinds[index % kinds.length], index + 10));
  const saved = result(items), f = fixture({ attention: () => [saved] }), found = await module({ pool: f.pool }).status(row);
  assert.equal(found.available, true); assert.deepEqual(found.counts, saved.counts); assert.equal(Object.values(found.counts).reduce((a, b) => a + b, 0), 61);
  assert.equal(found.incidents.length, 50); assert.equal(found.truncated, true);
  assert.match(f.calls.at(-1).text, /totals AS \([\s\S]*FROM attention[\s\S]*limited AS \([\s\S]*LIMIT 50/);
});

test('incidents return only UUID identities, kind-scoped allowlisted issues and safe nullable ISO times', async () => {
  const items = [incident('fee_review', 10, { issue: 'application_fee_collection_mismatch', email: 'DO_NOT_EXPOSE', payment_id: 'pay_DO_NOT_EXPOSE' }),
    incident('order_review', 11, { issue: 'DO_NOT_EXPOSE@example.test', observedAt: 'DO_NOT_EXPOSE' }),
    incident('completion_review', 12, { issue: 'retry_exhausted', observedAt: new Date(time) }),
    incident('stalled_job', 13, { issue: 'provider_identity_mismatch', observedAt: null }),
    incident('fee_review', 14, { checkoutId: null, attemptId: null })];
  const f = fixture({ attention: () => [result(items)] }), found = await module({ pool: f.pool }).status(row);
  assert.equal(found.available, true); assert.equal(JSON.stringify(found).includes('DO_NOT_EXPOSE'), false);
  for (const item of found.incidents) assert.deepEqual(Object.keys(item).sort(), ['id', 'checkoutId', 'attemptId', 'kind', 'issue', 'observedAt'].sort());
  assert.equal(found.incidents[0].issue, 'application_fee_collection_mismatch'); assert.equal(found.incidents[1].issue, 'operator_review');
  assert.equal(found.incidents[1].observedAt, null); assert.equal(found.incidents[2].observedAt, time);
  assert.equal(found.incidents[3].issue, 'operator_review'); assert.equal(found.incidents[3].observedAt, null);
  assert.equal(found.incidents[4].checkoutId, null); assert.equal(found.incidents[4].attemptId, null);
});

test('invalid/duplicate incident identities, invalid counts and incomplete limited evidence fail honestly', async () => {
  const valid = result([incident()]);
  const cases = [
    { ...valid, incidents: [incident('unexpected')] }, { ...valid, incidents: [incident('fee_review', 10, { id: 'DO_NOT_EXPOSE' })] },
    { ...valid, incidents: [incident('fee_review', 10, { checkoutId: 'DO_NOT_EXPOSE' })] },
    { ...valid, incidents: [incident('fee_review', 10, { attemptId: 'DO_NOT_EXPOSE' })] },
    { ...valid, incidents: [] }, { ...valid, incidents: null },
    { ...valid, counts: { ...valid.counts, feeReview: 2 }, incidents: [incident(), incident()] },
    ...[-1, 0.5, null, undefined, NaN, Infinity, '01', '1.2', '9007199254740992'].map(value => ({ ...valid, counts: { ...valid.counts, feeReview: value } })),
    { ...valid, counts: { ...valid.counts, feeReview: 0, stalledJobs: 1 } }
  ];
  for (const saved of cases) assertUnavailable(await module({ pool: fixture({ attention: () => [saved] }).pool }).status(row));
  const saved = { ...valid, counts: { ...valid.counts, feeReview: '1' } };
  assert.equal((await module({ pool: fixture({ attention: () => [saved] }).pool }).status(row)).counts.feeReview, 1);
});

test('store and owner identity are snapshotted before asynchronous schema checks', async () => {
  const wait = deferred(); let first = true;
  const f = goodFixture({ handler: async config => { if (config.text.includes('to_regclass') && first) { first = false; await wait.promise; } } });
  const mutable = { ...row }, pending = module({ pool: f.pool }).status(mutable);
  mutable.id = id(8); mutable.owner_id = id(9); wait.resolve();
  assert.equal((await pending).storeId, row.id); assert.deepEqual(f.calls.at(-1).values, [row.id, row.owner_id, time]);
});

test('SQL roots every operational read/join in the exact current UUID store and owner; foreign attempt IDs are not projected', async () => {
  const f = goodFixture(); await module({ pool: f.pool }).status(row); const sql = f.calls.at(-1).text;
  for (const expression of ['s.id=$1::uuid AND s.owner_id=$2::uuid', 'f.id=$1::text AND f.merchant_id=$2::text',
    'f.id=s.id::text AND f.merchant_id=s.owner_id::text', 'c.store_id=$1::uuid AND c.owner_id=$2::uuid',
    'a.store_id=f.id AND f.merchant_id=$2::text', 'a.store_id=$1::text',
    'o.store_id=c.store_id AND o.owner_id=c.owner_id', 'o.store_id=$1::uuid AND o.owner_id=$2::uuid',
    'j.store_id=c.store_id AND c.owner_id=$2::uuid', 'j.store_id=$1::uuid',
    "a.command_key='mulch-checkout-' || c.id::text AND a.order_reference='mulch-checkout:' || c.id::text",
    'SELECT o.checkout_id,a.id AS attempt_id', 'SELECT j.id,j.checkout_id,a.id AS attempt_id']) assert.ok(sql.includes(expression), expression);
  assert.doesNotMatch(sql, /\b[a-z]\.(?:email|shop_domain|account_id|payment_id|customer|ciphertext|snapshot_ciphertext|token|payload|gross_minor|tax_minor)\b/i);
});

test('SQL uses actual captured/null fee evidence, recorded native order evidence and precise due/no-progress/terminal predicates', async () => {
  const f = goodFixture(); await module({ pool: f.pool }).status(row); const sql = f.calls.at(-1).text;
  for (const expression of ["a.counted_at<$3::timestamptz-interval '15 minutes' AND a.actual_fee_minor IS NULL",
    "a.checkout_id IS NOT NULL AND a.counted_at<$3::timestamptz-interval '15 minutes'", 'o.checkout_id=a.checkout_id AND o.attempt_id=a.id',
    "o.state='recorded' AND o.shopify_order_id IS NOT NULL AND o.recorded_at IS NOT NULL",
    "o.state IN ('review','unknown','blocked')", "j.state='review' AND j.finished_at IS NOT NULL",
    "j.updated_at<$3::timestamptz-interval '5 minutes'", "j.state='pending' AND j.next_attempt_at<$3::timestamptz-interval '5 minutes'",
    "j.state='running' AND j.lease_until<=$3::timestamptz", "a.status='review' OR (a.status<>'failed' AND a.issue IN",
    'f.fee_review_required AND NOT EXISTS (SELECT 1 FROM fee_reviews)']) assert.ok(sql.includes(expression), expression);
  assert.doesNotMatch(sql, /a\.status='fee_pending'|fee_collection_pending/);
  assert.match(sql, /CASE WHEN a\.issue IN \([\s\S]*THEN a\.issue ELSE 'operator_review' END/);
});

test('observer starts only on exact Render merchant dashboard ID/origin and ignores all payment activation gates', async () => {
  for (const overrides of [{ RENDER_SERVICE_ID: undefined }, { RENDER_SERVICE_ID: 'srv_other' }, { APP_ORIGIN: 'https://other.example.test' },
    { APP_ORIGIN: env.APP_ORIGIN + '/' }, { APP_ORIGIN: env.APP_ORIGIN + ':443' }]) {
    const c = module({ env: { ...env, ...overrides }, pool: { query: () => assert.fail('Wrong deployment queried DB') } });
    assert.equal(c.start(), false); await c.stop();
  }
  const f = goodFixture(), timers = fakeTimers(), c = module({ env, pool: f.pool, timers: timers.timers });
  assert.equal(c.start(), true); await flush(); assert.equal(timers.unrefs, 1); assert.equal(timers.intervals, 1);
  assert.ok(f.calls.some(call => call.text.startsWith('WITH owned'))); await c.stop(); assert.equal(timers.clears, 1);
});

test('observer logs only changed nonzero count signatures, suppresses repeated warnings, and alerts after zero recovery', async () => {
  let items = [incident()]; const logs = [], f = fixture({ attention: () => [result(items)] }), timers = fakeTimers();
  const c = module({ env, pool: f.pool, timers: timers.timers, logger: value => logs.push(value) });
  c.start(); await flush(); assert.equal(logs.length, 1);
  timers.tick(); await flush(); assert.equal(logs.length, 1);
  items = [incident('fee_review', 10, { observedAt: '2026-12-08T11:00:00Z' })]; timers.tick(); await flush(); assert.equal(logs.length, 1);
  items.push(incident('fee_pending', 11)); timers.tick(); await flush(); assert.equal(logs.length, 2);
  items = []; timers.tick(); await flush(); assert.equal(logs.length, 2);
  items = [incident()]; timers.tick(); await flush(); assert.equal(logs.length, 3);
  for (const value of logs) assert.deepEqual(Object.keys(value).sort(), ['event', 'storeId', 'counts', 'truncated'].sort());
  assert.equal(logs[0].event, 'mulch_shopper_attention'); assert.equal(JSON.stringify(logs).includes('DO_NOT_EXPOSE'), false);
  await c.stop();
});

test('missing schema monitor emits one safe unavailability warning per outage, skips scans and resets only after recovery', async () => {
  let missing = true; const logs = [], f = goodFixture({ handler: config => {
    if (config.text.includes('to_regclass') && missing) throw new Error('DO_NOT_EXPOSE provider response buyer@example.test');
  } }), timers = fakeTimers(), c = module({ env, pool: f.pool, timers: timers.timers, logger: value => logs.push(value) });
  c.start(); await flush(); timers.tick(); await flush(); timers.tick(); await flush();
  assert.deepEqual(logs, [{ event: 'mulch_shopper_monitor_unavailable' }]); assert.equal(f.calls.length, 3);
  missing = false; timers.tick(); await flush(); missing = true; timers.tick(); await flush();
  assert.deepEqual(logs, [{ event: 'mulch_shopper_monitor_unavailable' }, { event: 'mulch_shopper_monitor_unavailable' }]); await c.stop();
});

test('bounded observer lists at most 25 current stores and rotates five statuses per tick', async () => {
  const stores = Array.from({ length: 25 }, (_, i) => ({ id: id(i + 100), owner_id: id(i + 200) })), visited = [];
  const f = fixture({ stores, attention: values => { visited.push(values[0]); return [result([], { id: values[0], owner_id: values[1] })]; } });
  const timers = fakeTimers(), c = module({ env, pool: f.pool, timers: timers.timers });
  c.start(); await flush(); assert.equal(visited.length, 5);
  for (let i = 0; i < 4; i++) { timers.tick(); await flush(); }
  assert.equal(new Set(visited).size, 25); assert.equal(visited.length, 25);
  for (const call of f.calls.filter(value => value.text.startsWith('SELECT id,owner_id'))) assert.match(call.text, /ORDER BY id LIMIT 25$/);
  timers.tick(); await flush(); assert.deepEqual(visited.slice(25), visited.slice(0, 5)); await c.stop();
});

test('overlapping timer/start calls cannot overlap scans; stop clears timer and awaits the finite current read without further stores/logs', async () => {
  const entered = deferred(), release = deferred(); let mainCalls = 0;
  const f = goodFixture({ stores: [row, { id: id(100), owner_id: id(200) }], handler: async config => {
    if (config.text.startsWith('WITH owned')) { mainCalls++; entered.resolve(); await release.promise; return { rows: [result([incident()])] }; }
  } });
  const logs = [], timers = fakeTimers(), c = module({ env, pool: f.pool, timers: timers.timers, logger: value => logs.push(value) });
  c.start(); await entered.promise; for (let i = 0; i < 10; i++) { timers.tick(); c.start(); }
  assert.equal(mainCalls, 1); assert.equal(timers.intervals, 1);
  let finished = false; const stop = c.stop().then(() => { finished = true; }); await flush(); assert.equal(finished, false);
  assert.equal(timers.clears, 1); assert.equal(c.start(), false); timers.tick(); release.resolve(); await stop;
  assert.equal(mainCalls, 1); assert.deepEqual(logs, []); timers.tick(); await flush(); assert.equal(mainCalls, 1);
});

test('safe observer logger failures are contained and stop/start is idempotent', async () => {
  const f = fixture({ attention: () => [result([incident()])] }), timers = fakeTimers();
  const c = module({ env, pool: f.pool, timers: timers.timers, logger: () => { throw new Error('DO_NOT_EXPOSE'); } });
  c.start(); await flush(); await c.stop(); await c.stop(); assert.equal(timers.clears, 1);
  assert.equal(c.start(), true); await flush(); await c.stop(); assert.equal(timers.intervals, 2);
});

test('observer accepts https://app.mulchcheckout.com canonical origin and bounded store-limit overrides', async () => {
  const f = goodFixture(), timers = fakeTimers();
  const appOriginEnv = { ...env, APP_ORIGIN: 'https://app.mulchcheckout.com', MULCH_SHOPPER_OPERATIONS_STORE_LIMIT: '120' };
  const c = module({ env: appOriginEnv, pool: f.pool, timers: timers.timers });
  assert.equal(c.start(), true); await flush();
  assert.ok(f.calls.some(call => call.text.endsWith('ORDER BY id LIMIT 120')));
  await c.stop();
  for (const invalidLimit of ['10', '1001', 'abc', '-5', '25.5']) {
    const g = goodFixture(), t2 = fakeTimers();
    const m = module({ env: { ...env, MULCH_SHOPPER_OPERATIONS_STORE_LIMIT: invalidLimit }, pool: g.pool, timers: t2.timers });
    assert.equal(m.start(), true); await flush();
    assert.ok(g.calls.some(call => call.text.endsWith('ORDER BY id LIMIT 25')));
    await m.stop();
  }
});
