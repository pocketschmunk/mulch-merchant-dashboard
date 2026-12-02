import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { createApp } from '../src/app.js';
import { fakeAuth, fakeEntitlements } from './api-fixtures.mjs';

const pool = { query: async () => assert.fail('No database work at initialization'), connect: async () => assert.fail('No provider/database work at initialization') };
const env = {
  APP_ORIGIN: 'https://mulch-merchant-dashboard-sandbox.onrender.com',
  PUBLIC_APP_ORIGIN: 'https://mulch-merchant-dashboard-sandbox.onrender.com',
  MULCH_SANDBOX: 'yes', MULCH_SANDBOX_CUSTOMER_CHECKOUT_ENABLED: 'yes',
  RENDER_SERVICE_NAME: 'mulch-merchant-dashboard-sandbox', RENDER_SERVICE_ID: 'srv-dc5ook17lnhs73cpc5t0',
  MULCH_BILLING_ENVIRONMENT: 'sandbox', WHOP_ENVIRONMENT: 'disabled',
  LIVE_PAYMENT_ACTIVATION_APPROVED: 'false', TAX_INCLUSIVE_SANDBOX_VERIFIED: 'false',
  ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE: 'false', BUYER_FEES_DISABLED_VERIFIED: 'false',
};

test('trusted hook captures only the enabled sandbox service without eager execution or public routes', async () => {
  let calls = 0, captured;
  const args = { pool, auth: fakeAuth(), entitlements: fakeEntitlements(), onSandboxReady: service => { calls++; captured = service; } };
  const ordinary = createApp({ ...args, env: { APP_ORIGIN: 'https://merchant.example.test' } });
  assert.equal(calls, 0); assert.equal(ordinary.listening, false);
  const sandbox = createApp({ ...args, env });
  assert.equal(calls, 1); assert.equal(sandbox.listening, false);
  assert.equal(typeof captured.runCorrectedVerification, 'function');
  assert.throws(() => createApp({ ...args, env, onSandboxReady: 'untrusted-input' }), /hook must be a function/);
  const source = await readFile(new URL('../src/app.js', import.meta.url), 'utf8');
  assert.equal(source.includes('runCorrectedVerification'), false, 'HTTP dispatch never invokes the maintenance action');
  assert.equal(source.includes('tag-correction'), false, 'No new public endpoint');
});

test('actual isolated startup listener queues the approved action once, after listen, with allowlisted outcome logging', async () => {
  const source = await readFile(new URL('../../tools/start-isolated-shopify-sandbox.mjs', import.meta.url), 'utf8');
  const start = source.indexOf("  server.listen(port, '0.0.0.0', () => {");
  const end = source.indexOf('  let closing = false;', start);
  assert.ok(start >= 0 && end > start);
  const listenerSource = source.slice(start, end);
  for (const rejected of [false, true]) {
    const scheduled = [], logs = [], callbacks = [];
    let executions = 0;
    runInNewContext(listenerSource, {
      port: 3000, TARGET_EMAIL: 'offline@example.invalid',
      server: { listen: (port, host, callback) => { assert.equal(port, 3000); assert.equal(host, '0.0.0.0'); callbacks.push(callback); } },
      setImmediate: callback => scheduled.push(callback),
      console: { log: message => logs.push(message) },
      resumeCart: undefined,
      approvedVerification: async () => {
        executions++;
        if (rejected) throw new Error('private-provider-token-do-not-log');
        return { id: 'fixed-attempt', state: 'order_created', tagCorrection: { outcome: 'order_verified' },
          order: { id: 'gid://shopify/Order/123456', test: true, total: '10.00', currencyCode: 'USD', token: 'private-provider-token-do-not-log' },
          token: 'private-provider-token-do-not-log' };
      },
    });
    assert.equal(executions, 0); assert.equal(scheduled.length, 0);
    assert.equal(callbacks.length, 1); callbacks[0]();
    assert.equal(executions, 0); assert.equal(scheduled.length, 1);
    scheduled[0]();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(executions, 1);
    const outcomes = logs.filter(message => message.startsWith('MULCH_APPROVED_TAG_CORRECTION_OUTCOME '));
    assert.equal(outcomes.length, 1);
    assert.equal(outcomes[0].includes('private-provider-token-do-not-log'), false);
    const result = JSON.parse(outcomes[0].slice('MULCH_APPROVED_TAG_CORRECTION_OUTCOME '.length));
    assert.equal(result.approval, 'owner-2026-12-01T23:11:28Z');
    assert.equal(result.realChargePerformed, false); assert.equal(result.priorApprovalsReset, false);
    assert.equal(result.state, rejected ? 'stopped_before_verified_outcome' : 'order_created');
    if (!rejected) assert.deepEqual(result.order, { id: 'gid://shopify/Order/123456', test: true, total: '10.00', currencyCode: 'USD' });
  }
});
