import test from 'node:test';
import assert from 'node:assert/strict';
import { currentStoreBootstrap } from '../src/lib/store-refresh';
import type { Requester } from '../src/lib/api';
import type { Access, Bootstrap, Store } from '../src/types';
const store = (id: string): Store => ({ id, name: 'Fixture', shopDomain: `${id}.myshopify.com`, country: 'US', plan: 'standard', planStatus: 'active', readiness: { shopify: 'unconnected', payments: 'unconnected', storeReview: 'pending', consent: false }, lifetimeGrossMinor: '0', earnedBasisPoints: 280 });
const data = (id: string) => ({ store: store(id) }) as Bootstrap;
const access: Access = { hasAccess: true, entitlements: ['a','b'].map(id => ({ id: `membership-${id}`, status: 'active', storeId: id, plan: 'standard' })), plans: [], verification: { configured: true, message: 'Isolated fixture' } };

test('store B completes first and delayed store A refresh cannot overwrite it', async () => {
  let selected = 'a'; let displayed: Bootstrap | null = null;
  let finishA!: (value: Bootstrap) => void;
  const pendingA = new Promise<Bootstrap>(resolve => { finishA = resolve; });
  const api: Requester = async <T,>(path: string) => (path.includes('/a/') ? await pendingA : data('b')) as T;
  const a = currentStoreBootstrap(api, 'a', access, () => selected === 'a');
  selected = 'b';
  const b = await currentStoreBootstrap(api, 'b', access, () => selected === 'b');
  if (b) displayed = b;
  finishA(data('a'));
  const old = await a; if (old) displayed = old;
  assert.equal(old, null); assert.equal(displayed?.store.id, 'b');
});
test('correction callback that starts after selection changed cannot fetch the old bootstrap', async () => {
  const api: Requester = async () => assert.fail('Stale callback must not request bootstrap');
  assert.equal(await currentStoreBootstrap(api, 'a', access, () => false), null);
});
test('session generation changing during a request discards its private result', async () => {
  let generation = 1; const before = generation;
  const api: Requester = async <T,>() => { generation++; return data('a') as T; };
  assert.equal(await currentStoreBootstrap(api, 'a', access, () => generation === before), null);
});
test('current selected store returns its exact server-confirmed paid bootstrap', async () => {
  const api: Requester = async <T,>(path: string) => { assert.equal(path, '/api/stores/a/bootstrap'); return data('a') as T; };
  assert.equal((await currentStoreBootstrap(api, 'a', access, () => true))?.store.id, 'a');
});
test('foreign store or absent paid proof still rejects instead of publishing data', async () => {
  const foreign: Requester = async <T,>() => data('b') as T;
  await assert.rejects(currentStoreBootstrap(foreign, 'a', access, () => true), /current bound paid entitlement/);
  const owned: Requester = async <T,>() => data('a') as T;
  await assert.rejects(currentStoreBootstrap(owned, 'a', null, () => true), /current bound paid entitlement/);
});
