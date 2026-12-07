import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { createApp } from '../src/app.js';
import { AppError } from '../src/security.js';

async function fixture(t, webhook) {
  let starts = 0, stops = 0;
  const forbidden = () => assert.fail('No native provider, database, auth or entitlement operation is allowed');
  const server = createApp({ pool: { query: forbidden, connect: forbidden }, env: {},
    auth: { session: forbidden, handle: forbidden, verifyCsrf: forbidden }, entitlements: { access: forbidden, refresh: forbidden },
    shopify: {}, merchantOnboarding: {}, shopperReview: {}, shopperAuthority: {}, shopperProvider: {},
    shopperCheckout: { configured: false }, shopperOrders: {}, subscriberSetup: {},
    shopperCompletion: { webhook, start() { starts++; }, stop() { stops++; } } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const close = () => new Promise(resolve => server.close(resolve));
  t.after(async () => { if (server.listening) await close(); });
  const send = (path, method = 'POST', body = '{"synthetic":"raw bytes"}') => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers: { 'content-type': 'application/json' } }, res => {
      let data = ''; res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(data) }));
    });
    req.on('error', reject); req.end(body);
  });
  return { send, close, counts: () => ({ starts, stops }) };
}

test('dedicated shopper webhook receives untouched bytes without browser session or Origin and owns worker lifecycle', async t => {
  let calls = 0;
  const f = await fixture(t, async req => {
    calls++; let raw = ''; for await (const chunk of req) raw += chunk;
    assert.equal(raw, '{"synthetic":"raw bytes"}'); return { queued: true };
  });
  assert.deepEqual(await f.send('/api/webhooks/whop/shopper'), { status: 200, data: { queued: true } });
  assert.equal(calls, 1); assert.deepEqual(f.counts(), { starts: 1, stops: 0 });
  await f.close(); assert.deepEqual(f.counts(), { starts: 1, stops: 1 });
});

test('signature-handler rejection is sanitized; wrong method/query never reach intake', async t => {
  let calls = 0;
  const f = await fixture(t, async () => { calls++; throw new AppError('invalid_signature', 'Webhook verification failed.', 401); });
  assert.equal((await f.send('/api/webhooks/whop/shopper')).status, 401);
  assert.equal((await f.send('/api/webhooks/whop/shopper', 'GET')).status, 404);
  assert.equal((await f.send('/api/webhooks/whop/shopper?skip_signature=true')).status, 404);
  assert.equal(calls, 1);
  const health = await f.send('/healthz', 'GET'); assert.equal(health.status, 200); assert.equal(health.data.ok, true);
});
