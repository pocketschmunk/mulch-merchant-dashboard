import * as React from 'react';
import { act } from 'react';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import type { Requester } from '../src/lib/api';
import { storePath } from '../src/lib/api';
import type { Resource } from '../src/types';

// Pinned jsdom pattern: exercise the real manager with synthetic drafts, no listener/network.
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'https://mulch-fixture.example/shipping', pretendToBeVisual: true,
});
const win = dom.window;
for (const key of ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLFormElement', 'Event', 'MouseEvent', 'MutationObserver']) {
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: key === 'window' ? win : key === 'document' ? win.document : (win as any)[key] });
}
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: win.navigator });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => assert.fail('Shipping UI tests must not use the network');
const { createRoot } = await import('react-dom/client');
const { ResourceManager } = await import('../src/components/ResourceManager');

type Zone = { country: string; rateMinor: string; freeOverMinor: string };
function saved(id = 'saved-a', zones: Zone[] = [{ country: 'US', rateMinor: '500', freeOverMinor: '0' }]): Resource {
  return { id, kind: 'shipping', title: id, status: 'draft', version: 7, config: { currency: 'usd', zones }, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z' };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}
async function settle() { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); }
async function mounted(items: Resource[] = [], pending?: ReturnType<typeof deferred<{ item: Resource }>>) {
  const calls: Array<{ path: string; options?: Parameters<Requester>[1] }> = [];
  const lists = new Map([[storePath('store-a', 'resources/shipping'), structuredClone(items)], [storePath('store-b', 'resources/shipping'), [] as Resource[]]]);
  let changed = 0;
  const api: Requester = async <T,>(path: string, options?: Parameters<Requester>[1]) => {
    calls.push({ path, options: options ? structuredClone(options) : undefined });
    if (!options) { assert.ok(lists.has(path), path); return { items: lists.get(path)! } as T; }
    assert.ok(['POST', 'PUT'].includes(options.method!), 'Only explicit fixture draft saves are allowed');
    const listPath = [...lists.keys()].find(base => path === base || path.startsWith(`${base}/`));
    assert.ok(listPath, path); assert.doesNotMatch(path, /activate/);
    const body = options.body as { title: string; config: Record<string, unknown>; version?: number };
    const item = { ...saved(options.method === 'POST' ? 'created' : path.split('/').at(-1)), title: body.title, config: structuredClone(body.config), version: (body.version ?? 0) + 1 };
    lists.set(listPath, [item]);
    return (pending ? await pending.promise : { item }) as T;
  };
  const root = createRoot(win.document.getElementById('root')!);
  async function render(storeId = 'store-a') {
    await act(async () => root.render(<ResourceManager storeId={storeId} csrf="fixture-csrf" api={api} kind="shipping" premium designs={[]} onChanged={async () => { changed++; }} />));
    await settle();
  }
  await render();
  return { calls, writes: () => calls.filter(call => call.options), changed: () => changed, render, close: async () => { await act(async () => root.unmount()); } };
}
function zone(index = 0) {
  const row = win.document.querySelectorAll<HTMLElement>('.shipping-zone')[index];
  assert.ok(row, `shipping zone ${index}`); return row;
}
function control<T extends HTMLInputElement | HTMLSelectElement>(label: string, scope: ParentNode = win.document): T {
  const field = [...scope.querySelectorAll('label.field')].find(node => node.querySelector('span')?.textContent === label);
  assert.ok(field, label); const node = field.querySelector('input, select'); assert.ok(node, label); return node as T;
}
function rate(index = 0) { return control<HTMLInputElement>('Rate (USD)', zone(index)); }
function freeOver(index = 0) { return control<HTMLInputElement>('Free over (USD)', zone(index)); }
function country(index = 0) { return control<HTMLSelectElement>('Country', zone(index)); }
async function input(node: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value')!.set!.call(node, value);
    node.dispatchEvent(new win.Event('input', { bubbles: true }));
  });
}
async function select(index: number, value: string) {
  await act(async () => { const node = country(index); node.value = value; node.dispatchEvent(new win.Event('change', { bubbles: true })); });
}
async function blur(node: HTMLInputElement) {
  await act(async () => node.dispatchEvent(new win.FocusEvent('focusout', { bubbles: true })));
}
async function click(name: string, scope: ParentNode = win.document) {
  const button = [...scope.querySelectorAll<HTMLButtonElement>('button')].find(node => node.textContent?.trim() === name);
  assert.ok(button, name); await act(async () => button.click()); await settle();
}
async function submit() {
  // Bypass browser constraint checks to also prove ResourceManager.validateConfig rejects it.
  const form = win.document.querySelector('form')!;
  await act(async () => form.dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true })));
  await settle();
}
async function startZone() {
  await input(control<HTMLInputElement>('Internal draft title'), 'Fixture shipping');
  await click('Add country zone'); await select(0, 'US');
}
const zeroZone = { country: 'US', rateMinor: '0', freeOverMinor: '0' };

test('add zone shows country dropdown and default 0.00; only explicit save posts unchanged zero minors', async () => {
  const app = await mounted();
  try {
    assert.match(win.document.body.textContent!, /USD rates in 0\.00 format/);
    assert.match(win.document.body.textContent!, /only saves a draft/);
    assert.doesNotMatch(win.document.body.textContent!, /cents|Country \(ISO\)/);
    await click('Add country zone');
    assert.equal(country().tagName, 'SELECT'); assert.equal(country().value, '');
    assert.equal(country().options[0].text, 'Select a country');
    assert.equal([...country().options].find(option => option.value === 'US')?.text, 'United States');
    assert.equal([...country().options].find(option => option.value === 'CA')?.text, 'Canada');
    assert.ok(country().options.length > 200);
    for (const node of [rate(), freeOver()]) {
      assert.equal(node.value, '0.00'); assert.equal(node.placeholder, '0.00');
      assert.equal(node.type, 'text'); assert.equal(node.inputMode, 'decimal'); assert.equal(node.checkValidity(), true);
    }
    assert.equal(app.writes().length, 0);
    await input(control<HTMLInputElement>('Internal draft title'), 'Fixture shipping'); await select(0, 'US');
    await click('Save draft');
    assert.deepEqual(app.writes(), [{ path: storePath('store-a', 'resources/shipping'), options: { method: 'POST', csrf: 'fixture-csrf', body: { title: 'Fixture shipping', config: { currency: 'usd', zones: [zeroZone] } } } }]);
    assert.equal(app.changed(), 1);
  } finally { await app.close(); }
});

test('ordinary decimal typing stays editable, blur normalizes, and real manager POST contains only canonical minors', async () => {
  const app = await mounted();
  try {
    await startZone();
    for (const text of ['5', '5.', '5.9', '5.99']) { await input(rate(), text); assert.equal(rate().value, text); }
    await blur(rate()); assert.equal(rate().value, '5.99');
    await input(freeOver(), '00050'); assert.equal(freeOver().value, '00050');
    await blur(freeOver()); assert.equal(freeOver().value, '50.00');
    await click('Add country zone'); await select(1, 'CA');
    await input(rate(1), '0.1'); assert.equal(rate(1).value, '0.1');
    await blur(rate(1)); assert.equal(rate(1).value, '0.10');
    assert.equal(app.writes().length, 0); await submit();
    assert.deepEqual(app.writes()[0].options?.body, { title: 'Fixture shipping', config: { currency: 'usd', zones: [
      { country: 'US', rateMinor: '599', freeOverMinor: '5000' }, { country: 'CA', rateMinor: '10', freeOverMinor: '0' },
    ] } });
    assert.equal(app.writes()[0].options?.method, 'POST');
  } finally { await app.close(); }
});

test('saved 500 renders unchanged 5.00; PUT preserves version and stored amounts, then converts explicit edits', async () => {
  const original = saved('saved-a', [{ country: 'US', rateMinor: '500', freeOverMinor: '10000' }]);
  const app = await mounted([original]);
  try {
    await click('saved-a'); assert.equal(rate().value, '5.00'); assert.equal(freeOver().value, '100.00'); assert.equal(country().value, 'US');
    assert.equal(app.writes().length, 0); await submit();
    assert.deepEqual(app.writes()[0], { path: storePath('store-a', 'resources/shipping/saved-a'), options: { method: 'PUT', csrf: 'fixture-csrf', body: { title: 'saved-a', config: original.config, version: 7 } } });
    await input(rate(), '5.99'); await input(freeOver(), '50.00'); await submit();
    assert.deepEqual(app.writes()[1].options?.body, { title: 'saved-a', version: 8, config: { currency: 'usd', zones: [{ country: 'US', rateMinor: '599', freeOverMinor: '5000' }] } });
    assert.deepEqual(original.config, { currency: 'usd', zones: [{ country: 'US', rateMinor: '500', freeOverMinor: '10000' }] });
  } finally { await app.close(); }
});

test('invalid and blank edits in either amount invalidate config and native/UI validity instead of saving the prior valid amount', async () => {
  const app = await mounted();
  try {
    await startZone();
    for (const get of [rate, freeOver]) for (const text of ['', '-1', '1.234', '1e2', 'abc', '$1.00', '1,00', '+1', 'NaN', 'Infinity']) {
      await input(get(), '5.99'); await input(get(), text);
      assert.equal(get().value, text); assert.equal(get().getAttribute('aria-invalid'), 'true');
      assert.equal(get().checkValidity(), false); assert.match(get().validationMessage, /non-negative USD amount/);
      assert.equal(win.document.querySelector('form')!.checkValidity(), false);
      await blur(get()); assert.equal(get().value, text);
      await click('Save draft'); assert.equal(app.writes().length, 0, `native validity: ${text}`);
      await submit(); assert.equal(app.writes().length, 0, `config validation: ${text}`);
      assert.match(win.document.querySelector('[role="alert"]')!.textContent!, /non-negative USD amounts.*0\.00/);
      assert.doesNotMatch(win.document.body.textContent!, /cents/);
      await input(get(), '5.99'); assert.equal(get().getAttribute('aria-invalid'), null); assert.equal(get().checkValidity(), true);
    }
    await submit(); assert.equal(app.writes().length, 1);
    assert.deepEqual(app.writes()[0].options?.body, { title: 'Fixture shipping', config: { currency: 'usd', zones: [{ country: 'US', rateMinor: '599', freeOverMinor: '599' }] } });
  } finally { await app.close(); }
});

test('malformed saved config remains visibly invalid, including dollar-looking text, until explicitly repaired', async () => {
  const amounts = ['', '-1', '5.00', 'abc', '1e2'];
  const app = await mounted([saved('invalid-saved', amounts.map((rateMinor, index) => ({ country: ['US', 'CA', 'GB', 'DE', 'FR'][index], rateMinor, freeOverMinor: '0' })))]);
  try {
    await click('invalid-saved');
    for (let index = 0; index < amounts.length; index++) {
      assert.equal(rate(index).value, amounts[index]); assert.equal(rate(index).checkValidity(), false);
      await blur(rate(index)); assert.equal(rate(index).value, amounts[index]);
    }
    await click('Save draft'); await submit(); assert.equal(app.writes().length, 0);
    for (let index = 0; index < amounts.length; index++) await input(rate(index), '0.10');
    await submit(); assert.equal(app.writes().length, 1);
    assert.ok((app.writes()[0].options?.body as { config: { zones: Zone[] } }).config.zones.every(row => row.rateMinor === '10'));
  } finally { await app.close(); }
});

test('remove/add rows never attach another row’s decimal or invalid text and reset reused native validity', async () => {
  const app = await mounted();
  try {
    await startZone(); await click('Add country zone'); await select(1, 'CA');
    await input(rate(), '11.'); await input(rate(1), '0.1');
    await click('Remove zone', zone(0)); assert.equal(country().value, 'CA'); assert.equal(rate().value, '0.1');
    await input(rate(), 'bad second'); await click('Add country zone');
    assert.equal(rate(1).value, '0.00'); assert.equal(rate().value, 'bad second');
    await click('Remove zone', zone(0)); assert.equal(rate().value, '0.00'); assert.equal(rate().checkValidity(), true);
    assert.equal(rate().getAttribute('aria-invalid'), null); assert.equal(country().value, '');
    await select(0, 'US'); await submit();
    assert.deepEqual(app.writes()[0].options?.body, { title: 'Fixture shipping', config: { currency: 'usd', zones: [zeroZone] } });
  } finally { await app.close(); }
});

test('draft switches, new drafts and store switches reset local dollar text even when stored minors match', async () => {
  const app = await mounted([saved('saved-a'), saved('saved-b')]);
  try {
    await click('saved-a'); await input(rate(), '5.'); await input(freeOver(), 'old invalid');
    await click('saved-b'); assert.equal(rate().value, '5.00'); assert.equal(freeOver().value, '0.00'); assert.equal(freeOver().checkValidity(), true);
    await click('saved-a'); assert.equal(rate().value, '5.00');
    await input(rate(), '99.9'); await click('New shipping');
    assert.equal(win.document.querySelectorAll('.shipping-zone').length, 0); await click('Add country zone'); assert.equal(rate().value, '0.00');
    await input(rate(), 'another invalid'); await app.render('store-b');
    assert.equal(win.document.querySelectorAll('.shipping-zone').length, 0); await click('Add country zone'); assert.equal(rate().value, '0.00'); assert.equal(rate().checkValidity(), true);
    await app.render('store-a'); await click('saved-a'); assert.equal(rate().value, '5.00'); assert.equal(freeOver().value, '0.00');
    assert.equal(app.writes().length, 0);
  } finally { await app.close(); }
});

test('duplicate countries are still rejected by the real manager before any draft write', async () => {
  const app = await mounted();
  try {
    await startZone(); await click('Add country zone'); await select(1, 'US');
    assert.equal(win.document.querySelector('form')!.checkValidity(), true);
    await click('Save draft'); assert.equal(app.writes().length, 0);
    assert.match(win.document.querySelector('[role="alert"]')!.textContent!, /one shipping zone per country/);
    await select(1, 'CA'); await submit(); assert.equal(app.writes().length, 1);
  } finally { await app.close(); }
});

test('existing busy fieldset continues disabling dollar inputs, country selects and add/remove without extra saves', async () => {
  const pending = deferred<{ item: Resource }>(); const app = await mounted([], pending);
  try {
    await startZone(); await click('Save draft'); assert.equal(app.writes().length, 1);
    assert.equal(win.document.querySelector('fieldset')!.disabled, true);
    for (const node of [rate(), freeOver(), country(), control<HTMLInputElement>('Internal draft title'), ...zone().querySelectorAll('button'), ...win.document.querySelectorAll('.array-editor > button')]) assert.equal(node.matches(':disabled'), true);
    assert.equal([...win.document.querySelectorAll<HTMLButtonElement>('button')].find(node => node.textContent === 'Saving…')!.disabled, true);
    await click('Add country zone'); assert.equal(win.document.querySelectorAll('.shipping-zone').length, 1);
    await click('Remove zone', zone()); assert.equal(win.document.querySelectorAll('.shipping-zone').length, 1);
    await submit(); assert.equal(app.writes().length, 1); assert.equal(rate().value, '0.00');
    await act(async () => pending.resolve({ item: { ...saved('created', [zeroZone]), title: 'Fixture shipping', version: 1 } }));
    await settle(); assert.equal(win.document.querySelector('fieldset')!.disabled, false); assert.equal(app.changed(), 1);
  } finally { await app.close(); }
});

after(() => { globalThis.fetch = originalFetch; dom.window.close(); });
