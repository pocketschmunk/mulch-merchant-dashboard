import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Vault } from '../../fee-service/src/vault.js';
import { createCustomerPaymentMethods, customerPaymentMethodIdentityHash } from '../src/customer-payment-methods.js';

// No PostgreSQL client, server, credentials or network. Exercise the real method
// service and AES-GCM vault with SQL-shaped in-memory doubles and native fixtures.
const clone = value => structuredClone(value);
const terminal = state => ['succeeded', 'canceled', 'conflict'].includes(state);
const origin = 'https://method-action.example.test';
function fixture() {
  const subscription = { id: randomUUID(), store_id: randomUUID(), owner_id: randomUUID(), account_id: 'biz_ActionChild',
    parent_account_id: 'biz_9mMz04b8KEJcd7', shop_id: 'gid://shopify/Shop/73', shop_domain: 'action.myshopify.com',
    customer_subject: 'user_ActionBuyer', member_id: 'mber_ActionBuyer', setup_intent_id: 'sint_OriginalAction',
    payment_method_id: 'payt_OriginalAction', terms_hash: 'a'.repeat(64), provider: 'whop', environment: 'production',
    initial_checkout_id: randomUUID(), state: 'active', canceled_at: null, accepted_at: new Date().toISOString() };
  const original = clone(subscription), intents = new Map(), receipts = [], calls = [], vault = new Vault('73'.repeat(32));
  const f = { postStatus: 'processing', postSecret: null, getStatus: 'requires_action', getSecret: 'sint_ActionNative_secret_LATE',
    wrong: null, postFails: false, recheckFails: false, beforeGet: null };
  async function query(sql, p = []) {
    const q = sql.replace(/\s+/g, ' ').trim();
    let rows = [];
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(q) || q.startsWith('SET LOCAL')) return { rows };
    if (q.includes('AS ready')) rows = [{ ready: true }];
    else if (q.includes('pg_try_advisory_xact_lock')) rows = [{ locked: true }];
    else if (q.startsWith('SELECT * FROM mulch_customer_subscriptions')) rows = [subscription];
    else if (q.startsWith('SELECT * FROM mulch_customer_method_receipts')) rows = receipts.slice(-1);
    else if (q.startsWith('SELECT id FROM mulch_customer_method_intents')) rows = [...intents.values()].filter(row => row.subscription_id === p[0] && !terminal(row.state));
    else if (q.startsWith('SELECT * FROM mulch_customer_method_intents')) {
      if (q.includes('WHERE store_id=')) rows = [...intents.values()].filter(row => row.store_id === p[0] && row.customer_subject === p[1] && row.request_id === p[2]);
      else if (q.includes('WHERE subscription_id=')) rows = [...intents.values()].filter(row => row.subscription_id === p[0] && row.original_hash === p[1] && !['canceled', 'conflict'].includes(row.state)).slice(-1);
      else {
        const row = intents.get(p[0]);
        if (row && (p.length === 1 || [row.subscription_id, row.store_id, row.owner_id, row.account_id, row.customer_subject].every((v, i) => v === p[i + 1]))) rows = [row];
      }
    } else if (q.startsWith('INSERT INTO mulch_customer_method_intents')) {
      const keys = ['id','subscription_id','store_id','owner_id','account_id','customer_subject','request_id','request_hash','original_hash','base_version','private_ciphertext'];
      const row = { ...Object.fromEntries(keys.map((key, i) => [key, p[i]])), state: 'reserved', read_count: 0, submitted_at: null, native_id: null, result_ciphertext: null };
      intents.set(row.id, row); rows = [row];
    } else if (q.startsWith('INSERT INTO mulch_customer_method_receipts')) {
      const keys = ['id','intent_id','subscription_id','store_id','owner_id','account_id','customer_subject','original_hash','version','private_ciphertext'];
      const row = Object.fromEntries(keys.map((key, i) => [key, p[i]])); receipts.push(row); rows = [row];
    } else if (q.startsWith('UPDATE mulch_customer_method_intents')) {
      const row = intents.get(p[0]); assert.ok(row);
      if (q.includes('SET submitted_at=')) {
        if (row.state === 'reserved' && !row.submitted_at) { row.submitted_at = 'synthetic-original-submitted-marker'; row.state = 'submitting'; rows = [row]; }
      } else if (q.includes('SET native_id=')) {
        if (row.state === 'submitting') { Object.assign(row, { native_id: p[1], state: p[2], result_ciphertext: p[3] }); rows = [row]; }
      } else if (q.includes('SET read_count=')) {
        if (row.read_count < 24 && !terminal(row.state)) { row.read_count++; rows = [row]; }
      } else if (q.includes("SET state='unknown'")) {
        if (row.state === 'submitting') { row.state = 'unknown'; rows = [row]; }
      } else if (q.includes('SET state=$2')) {
        if (!terminal(row.state)) { row.state = p[1]; row.result_ciphertext = p[2]; rows = [row]; }
      } else if (q.includes("SET state='succeeded'") || q.includes("SET state='conflict'")) {
        assert.equal(terminal(row.state), false); row.state = q.includes("state='succeeded'") ? 'succeeded' : 'conflict'; row.result_ciphertext = null; rows = [row];
      } else assert.fail(`Unexpected offline update: ${q}`);
    } else assert.fail(`Unexpected offline SQL: ${q}`);
    return { rows: clone(rows) };
  }
  const pool = { query, async connect() { return { query, release() {} }; } };
  const fetcher = async (url, init) => {
    const path = new URL(url).pathname; calls.push({ path, method: init.method });
    assert.equal(init.headers.Authorization, 'Bearer SYNTHETIC_BUYER'); assert.equal(init.headers['Api-Version-Date'], '2026-12-18');
    assert.equal(init.redirect, 'error'); assert.ok(init.signal);
    const row = [...intents.values()].at(-1), data = vault.open(row.private_ciphertext, `mulch-customer-method-intent:${row.id}`);
    if (init.method === 'POST') {
      assert.equal(path, '/api/v1/setup_intents'); if (f.postFails) throw Error('Synthetic lost response');
      const body = JSON.parse(init.body); assert.equal(body.return_url, data.returnUrl); assert.equal(init.headers['Idempotency-Key'], row.id);
      assert.deepEqual(Object.keys(body).sort(), ['account_id','confirmation_token','currency','metadata','return_url']);
    } else { assert.equal(path, '/api/v1/setup_intents/sint_ActionNative'); await f.beforeGet?.(row); }
    const native = { id: 'sint_ActionNative', account_id: row.account_id, user: { id: row.customer_subject }, member_id: data.binding.memberId,
      metadata: { mulch_method_intent: row.id, mulch_method_binding: row.original_hash }, return_url: data.returnUrl,
      payment_method_type: 'card', payment_method_id: 'payt_ActionReplacement', status: init.method === 'POST' ? f.postStatus : f.getStatus,
      client_secret: init.method === 'POST' ? f.postSecret : f.getSecret };
    if (init.method === 'GET' && f.wrong) Object.assign(native, f.wrong);
    return Response.json(native);
  };
  const make = () => createCustomerPaymentMethods({ pool, vault, fetcher, origin });
  let methods = make();
  const binding = { originalHash: customerPaymentMethodIdentityHash(subscription), version: 0, memberId: subscription.member_id,
    oldSetupIntentId: subscription.setup_intent_id, oldPaymentMethodId: subscription.payment_method_id };
  const recheck = async () => { if (f.recheckFails) throw Error('Synthetic expired buyer session'); };
  const command = { subscription, binding, token: 'SYNTHETIC_BUYER', requestId: randomUUID(), confirmationToken: 'ctok_ActionFixture',
    expectedVersion: 0, policyVersion: 'synthetic-policy', recheck };
  return Object.assign(f, { subscription, original, intents, receipts, calls, vault, command,
    create: (input = command) => methods.create(input),
    complete: setupId => methods.complete({ subscription, setupId, token: 'SYNTHETIC_BUYER', recheck }),
    status: () => methods.status(subscription), restart() { methods = make(); },
    row: () => clone([...intents.values()].at(-1)),
    secret() { const row = this.row(); return row.result_ciphertext ? vault.open(row.result_ciphertext, `mulch-customer-method-result:${row.id}`).clientSecret : undefined; } });
}

function assertOriginal(f, before) {
  assert.deepEqual(f.subscription, f.original);
  const after = f.row();
  for (const key of ['private_ciphertext','native_id','original_hash','request_hash','request_id','base_version','submitted_at']) assert.deepEqual(after[key], before[key]);
  assert.equal(f.calls.filter(call => call.method === 'POST').length, 1);
}

test('missing initial secret becomes latest encrypted GET action, rotates across restart and same-intent replay', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('Ambient provider traffic forbidden'));
  const f = fixture(), created = await f.create(), before = f.row();
  assert.equal(created.state, 'processing'); assert.equal(created.clientSecret, undefined); assert.equal(before.result_ciphertext, null);
  const late = await f.complete(created.setupId);
  assert.equal(late.clientSecret, f.getSecret); assert.equal(late.version, 0); assert.equal(late.nativeVerified, false);
  assert.equal(f.secret(), f.getSecret); assert.doesNotMatch(f.row().result_ciphertext, /sint_|secret_|LATE/);
  f.restart(); f.getSecret = 'sint_ActionNative_secret_ROTATED';
  const rotated = await f.complete(created.setupId); assert.equal(rotated.clientSecret, f.getSecret); assert.notEqual(rotated.clientSecret, late.clientSecret);
  assert.equal((await f.status()).setup.clientSecret, f.getSecret); assert.equal((await f.create()).clientSecret, f.getSecret);
  f.getSecret = null; assert.equal((await f.complete(created.setupId)).clientSecret, undefined); assert.equal(f.row().result_ciphertext, null);
  assertOriginal(f, before); assert.equal(f.receipts.length, 0);
});

test('processing and succeeded discard action secrets even when native still supplies one', async () => {
  const f = fixture(); f.postStatus = 'requires_action'; f.postSecret = 'sint_ActionNative_secret_CREATION';
  const created = await f.create(), before = f.row(); assert.equal(created.clientSecret, f.postSecret);
  f.getStatus = 'processing'; const processing = await f.complete(created.setupId);
  assert.equal(processing.state, 'processing'); assert.equal(processing.clientSecret, undefined); assert.equal(f.row().result_ciphertext, null);
  assert.equal((await f.status()).setup.clientSecret, undefined); assert.equal((await f.create()).clientSecret, undefined);
  f.getStatus = 'requires_action'; await f.complete(created.setupId); assert.equal(f.secret(), f.getSecret);
  f.getStatus = 'succeeded'; const done = await f.complete(created.setupId);
  assert.equal(done.state, 'succeeded'); assert.equal(done.version, 1); assert.equal(done.nativeVerified, true);
  assert.equal(done.clientSecret, undefined); assert.equal(f.row().result_ciphertext, null); assert.equal(f.receipts.length, 1);
  assert.doesNotMatch(JSON.stringify(f.receipts), /payt_|sint_|secret_/);
  const count = f.calls.length; assert.deepEqual(await f.complete(created.setupId), done); assert.equal(f.calls.length, count);
  assertOriginal(f, before);
});

test('processing creation suppresses supplied secrets and terminal cancellation/conflict clear encrypted actions', async () => {
  for (const state of ['canceled', 'conflict']) {
    const f = fixture(); f.postSecret = 'sint_ActionNative_secret_NOTACTION';
    const created = await f.create(), before = f.row(); assert.equal(created.clientSecret, undefined); assert.equal(before.result_ciphertext, null);
    await f.complete(created.setupId); assert.equal(f.secret(), f.getSecret);
    if (state === 'canceled') f.getStatus = 'canceled';
    else { f.getStatus = 'succeeded'; f.wrong = { payment_method_id: f.subscription.payment_method_id }; }
    const done = await f.complete(created.setupId); assert.equal(done.state, state); assert.equal(done.clientSecret, undefined);
    assert.equal(f.row().result_ciphertext, null); assert.equal(f.receipts.length, 0); assertOriginal(f, before);
  }
});

test('every wrong native identity and invalid secret fails before updating encrypted action evidence', async () => {
  const f = fixture(); f.postStatus = 'requires_action'; f.postSecret = 'sint_ActionNative_secret_ORIGINAL';
  const created = await f.create(), before = f.row();
  const mismatches = [{ id: 'sint_Foreign' }, { account_id: 'biz_Foreign' }, { user: { id: 'user_Foreign' } }, { member_id: 'mber_Foreign' },
    { return_url: 'https://foreign.example' }, { metadata: { mulch_method_intent: randomUUID(), mulch_method_binding: before.original_hash } },
    { metadata: { mulch_method_intent: before.id, mulch_method_binding: 'b'.repeat(64) } }, { payment_method_type: 'us_bank_account' },
    { status: 'pending' }, { client_secret: 'sint_Foreign_secret_ROTATED' }, { client_secret: 'sint_ActionNative_secret_BAD\n' }];
  for (const wrong of mismatches) {
    f.wrong = wrong; await assert.rejects(f.complete(created.setupId), error => error.code === 'portal_method_unavailable');
    assert.equal(f.row().result_ciphertext, before.result_ciphertext); assert.equal(f.row().state, before.state);
    assert.equal(f.secret(), f.postSecret); assert.equal(f.receipts.length, 0);
  }
  f.wrong = null; f.beforeGet = async () => { f.recheckFails = true; };
  await assert.rejects(f.complete(created.setupId), /Synthetic expired buyer session/);
  assert.equal(f.row().result_ciphertext, before.result_ciphertext); assertOriginal(f, before);
});

test('unknown without native ID and read exhaustion never repost or fetch/substitute a new identity', async () => {
  const f = fixture(); f.postFails = true; const unknown = await f.create();
  assert.equal(unknown.state, 'unknown'); assert.equal(f.row().native_id, null);
  f.restart(); assert.deepEqual(await f.create(), unknown); assert.deepEqual(await f.complete(unknown.setupId), unknown);
  await assert.rejects(f.create({ ...f.command, requestId: randomUUID() }), error => error.code === 'portal_method_unresolved');
  assert.equal(f.calls.length, 1); assert.equal(f.receipts.length, 0);
  const g = fixture(), created = await g.create(); g.getStatus = 'processing';
  for (let i = 0; i < 26; i++) assert.equal((await g.complete(created.setupId)).clientSecret, undefined);
  assert.equal(g.row().read_count, 24); assert.equal(g.calls.filter(call => call.method === 'GET').length, 24);
  assert.equal(g.calls.filter(call => call.method === 'POST').length, 1);
});

test('concurrent terminal commit wins over a delayed action response without stale DTO secret leakage', async () => {
  const f = fixture(), created = await f.create();
  f.beforeGet = async row => { row.state = 'canceled'; row.result_ciphertext = null; };
  const result = await f.complete(created.setupId);
  assert.equal(result.state, 'canceled'); assert.equal(result.clientSecret, undefined); assert.equal(f.row().result_ciphertext, null);
});

test('requires-action creation with an omitted secret exposes only the later verified GET secret', async () => {
  const f = fixture(); f.postStatus = 'requires_action'; f.postSecret = undefined;
  const created = await f.create(), before = f.row();
  assert.equal(created.state, 'requires_action'); assert.equal(created.clientSecret, undefined); assert.equal(before.result_ciphertext, null);
  const action = await f.complete(created.setupId);
  assert.equal(action.clientSecret, f.getSecret); assert.equal(f.secret(), f.getSecret); assertOriginal(f, before);
});
