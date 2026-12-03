import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createSandboxSales } from '../src/sandbox-sales.js';

const SHOP = 'mulch-integration-test.myshopify.com';
const forbidden = new Proxy({}, { get() { throw new Error('No dependency access is permitted at this gate.'); } });

test('sales is strictly default-off and returns null without inspecting row, period, models or pool', async () => {
  for (const enabled of [undefined, false, null, 'true', 'yes', 1, {}]) {
    const service = createSandboxSales({ pool: forbidden, models: forbidden, enabled });
    assert.equal(service.enabled, false);
    assert.deepEqual(Object.keys(service).sort(), ['enabled', 'report']);
    assert.equal(await service.report(forbidden, forbidden), null);
  }
  assert.equal(await createSandboxSales().report(), null);
});

test('enabled report validates only the four exact primitive periods before touching dependencies', async () => {
  const service = createSandboxSales({ pool: forbidden, models: forbidden, enabled: true });
  assert.equal(service.enabled, true);
  for (const period of ['', '7D', ' 7d', '7d ', '1d', 'all', '__proto__', 'constructor', null, 7, {}, [], new String('7d')]) {
    await assert.rejects(service.report({ shop_domain: SHOP }, period), { code: 'invalid_input', status: 400 });
  }
  for (const period of ['7d', '30d', '90d', '365d']) assert.equal(await service.report({ shop_domain: 'foreign.myshopify.com' }, period), null);
});

test('foreign, missing and malformed targets never touch the database', async () => {
  const service = createSandboxSales({ pool: forbidden, models: forbidden, enabled: true });
  for (const row of [undefined, null, {}, { shop_domain: SHOP.toUpperCase() }, { shop_domain: `${SHOP}.foreign.test` }]) {
    assert.equal(await service.report(row), null);
  }
  await assert.rejects(service.report({ shop_domain: SHOP, id: 'bad', owner_id: randomUUID() }), { code: 'not_found' });
  await assert.rejects(service.report({ shop_domain: SHOP, id: randomUUID(), owner_id: 'bad' }), { code: 'not_found' });
  await assert.rejects(createSandboxSales({ enabled: true }).report({ shop_domain: SHOP, id: randomUUID(), owner_id: randomUUID() }), {
    code: 'sandbox_sales_unavailable', status: 503, message: 'The sandbox sales report is unavailable.',
  });
});
