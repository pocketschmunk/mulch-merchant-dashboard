import * as React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { ResourceManager, ResourceManagerPanel } from '../src/components/ResourceManager';
import { initialResourceEditorState, loadResourceItems, resourceEditorReducer as reduce, runResourceMutation } from '../src/lib/resource-editor-state';
import type { ResourceEditorState } from '../src/lib/resource-editor-state';
import { freshConfig, schemas } from '../src/lib/resourceSchemas';
import { fixedTypes, validateDesign } from '../src/lib/builder';
import { ApiError, storePath } from '../src/lib/api';
import type { Requester } from '../src/lib/api';
import type { Design, Resource, ResourceKind } from '../src/types';

const noop = () => {};
const forbidden = () => assert.fail('Rendering/opening an editor must not invoke an operation');
const neverApi: Requester = async () => assert.fail('Rendering must not request data or write to a provider');
const path = storePath('store-a', 'resources/thank-you');
const item: Resource = { id: 'saved-id', kind: 'thank-you', title: 'Saved thank-you', status: 'draft', version: 3, config: freshConfig('thank-you'), createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z' };
function empty(kind: ResourceKind = 'thank-you') {
  return reduce(initialResourceEditorState(), { type: 'loaded', items: [], kind, initial: true });
}
function panel(state: ResourceEditorState, kind: ResourceKind = 'thank-you') {
  return renderToStaticMarkup(<ResourceManagerPanel state={state} kind={kind} premium designs={[]} onEdit={forbidden} onReload={forbidden} onSave={forbidden} onRemove={forbidden} onActivate={forbidden} onClose={forbidden} onTitle={forbidden} onConfig={forbidden} />);
}
function deferred<T>() {
  let resolve!: (value: T) => void; let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

test('unknown/loading mount has no editor or fabricated empty state and never calls the API during rendering', () => {
  const html = renderToStaticMarkup(<ResourceManager storeId="store-a" csrf="csrf-a" api={neverApi} kind="thank-you" premium designs={[]} onChanged={async () => forbidden()} />);
  assert.match(html, /Loading saved thank-you page drafts/);
  assert.match(html, /New thank-you page/);
  assert.doesNotMatch(html, /resource-form|No saved|Save draft|Unsaved draft/);
});

test('Premium resource gating remains explicit and never presents an editor or requests resource data', () => {
  const html = renderToStaticMarkup(<ResourceManager storeId="store-a" csrf="csrf-a" api={neverApi} kind="portal" premium={false} designs={[]} onChanged={async () => forbidden()} />);
  assert.match(html, /Premium is required/); assert.doesNotMatch(html, /resource-form|Save draft|Loading saved/);
});

for (const kind of Object.keys(schemas) as (keyof typeof schemas)[]) test(`confirmed empty ${kind} opens a real unsaved editor with fresh defaults and useful setup`, () => {
  const state = empty(kind);
  assert.equal(state.editing, true); assert.equal(state.selected, null); assert.equal(state.title, '');
  assert.deepEqual(state.items, []); assert.deepEqual(state.config, freshConfig(kind));
  assert.equal(state.busy, false); assert.equal(state.conflict, false);
  const html = panel(state, kind);
  assert.match(html, /resource-form|Internal draft title/); assert.match(html, /Unsaved draft/);
  assert.match(html, /Nothing has been saved, connected or activated by opening this editor/);
  assert.match(html, /Save draft/); assert.match(html, /Close editor/);
  assert.doesNotMatch(html, /Optimistic version|resource-row|No saved|Saving…/);
});

test('confirmed empty checkout design mounts the actual builder with valid fixed blocks and disabled sample payments', () => {
  const state = empty('checkout-design');
  assert.equal(validateDesign(state.config as unknown as Design, false), null);
  assert.deepEqual((state.config as unknown as Design).blocks.map(block => block.type), [...fixedTypes]);
  assert.deepEqual(state.items, []); assert.equal(state.selected, null);
  const html = panel(state, 'checkout-design');
  assert.match(html, /class="builder"/); assert.match(html, /Checkout heading/); assert.match(html, /SAMPLE PREVIEW/);
  assert.match(html, /payment disabled/); assert.match(html, /Unsaved draft/);
  assert.doesNotMatch(html, /Optimistic version|resource-row/);
});

test('API errors keep saved data unknown and do not automatically open or imply an empty store', () => {
  const state = reduce(initialResourceEditorState(), { type: 'error', error: 'Authentication required' });
  assert.equal(state.editing, false); assert.equal(state.items, null); assert.equal(state.initialLoaded, false);
  const html = panel(state);
  assert.match(html, /Authentication required/); assert.match(html, /Existing data is unknown/); assert.match(html, /Reload saved drafts/);
  assert.doesNotMatch(html, /resource-form|No saved|Unsaved draft|Save draft/);
});

test('a failed refresh of a previously empty list does not claim the latest data is empty or reopen setup', () => {
  const closed = reduce(empty(), { type: 'close' });
  const failed = reduce(closed, { type: 'error', error: 'Refresh failed' });
  assert.equal(failed.editing, false); assert.match(panel(failed), /Refresh failed/);
  assert.doesNotMatch(panel(failed), /resource-form|No saved|Unsaved draft/);
});

test('a successful explicit retry after a failed read may initialize the first empty draft', () => {
  const failed = reduce(initialResourceEditorState(), { type: 'error', error: 'Temporarily unavailable' });
  const retry = reduce(failed, { type: 'start' });
  const state = reduce(retry, { type: 'loaded', items: [], kind: 'thank-you', initial: true });
  assert.equal(state.editing, true); assert.equal(state.selected, null); assert.equal(state.error, '');
});

test('saved resources retain list/edit/New flows, cloned configuration, and optimistic versions', () => {
  const state = reduce(initialResourceEditorState(), { type: 'loaded', items: [item], kind: 'thank-you', initial: true });
  assert.equal(state.editing, false); assert.deepEqual(state.items, [item]);
  const html = panel(state);
  assert.match(html, /Saved thank-you/); assert.match(html, /v3/); assert.match(html, /Check activation/); assert.match(html, /Delete/); assert.doesNotMatch(html, /resource-form/);
  const editing = reduce(state, { type: 'open', kind: 'thank-you', item });
  assert.equal(editing.selected?.version, 3); assert.notEqual(editing.config, item.config);
  assert.match(panel(editing), /Edit saved draft/); assert.match(panel(editing), /Optimistic version 3/);
  const fresh = reduce(editing, { type: 'open', kind: 'thank-you', item: null });
  assert.equal(fresh.selected, null); assert.equal(fresh.title, ''); assert.deepEqual(fresh.config, freshConfig('thank-you'));
});

test('manual close stays closed across rerenders and empty refreshes; New reopens clean defaults', () => {
  let state = reduce(empty(), { type: 'title', title: 'Discarded local title' });
  state = reduce(state, { type: 'close' });
  for (const initial of [true, false, true]) state = reduce(state, { type: 'loaded', items: [], kind: 'thank-you', initial });
  assert.equal(state.editing, false); assert.equal(state.selected, null); assert.equal(state.title, ''); assert.deepEqual(state.config, {});
  assert.match(panel(state), /No saved thank-you page drafts yet/); assert.match(panel(state), /Choose New/);
  assert.doesNotMatch(panel(state), /resource-form/);
  state = reduce(state, { type: 'open', kind: 'thank-you', item: null });
  assert.equal(state.editing, true); assert.deepEqual(state.config, freshConfig('thank-you'));
});

test('late initial reads never replace a manually opened editor, its title, or changed configuration', () => {
  for (const items of [[], [item]]) {
    let state = reduce(initialResourceEditorState(), { type: 'open', kind: 'thank-you', item: null });
    state = reduce(state, { type: 'title', title: 'My unsaved work' });
    state = reduce(state, { type: 'config', config: { ...state.config, heading: 'Keep this heading' } });
    state = reduce(state, { type: 'loaded', items, kind: 'thank-you', initial: true });
    assert.equal(state.editing, true); assert.equal(state.title, 'My unsaved work'); assert.equal(state.config.heading, 'Keep this heading'); assert.equal(state.selected, null);
  }
});

test('manual close before the initial read finishes suppresses automatic opening', () => {
  let state = reduce(initialResourceEditorState(), { type: 'open', kind: 'thank-you', item: null });
  state = reduce(state, { type: 'close' });
  state = reduce(state, { type: 'loaded', items: [], kind: 'thank-you', initial: true });
  assert.equal(state.editing, false);
});

test('empty refresh after deleting the last saved resource does not automatically create another editor', () => {
  let state = reduce(initialResourceEditorState(), { type: 'loaded', items: [item], kind: 'thank-you', initial: true });
  state = reduce(state, { type: 'open', kind: 'thank-you', item });
  state = reduce(state, { type: 'removed', id: item.id });
  state = reduce(state, { type: 'loaded', items: [], kind: 'thank-you' });
  assert.equal(state.editing, false); assert.equal(state.selected, null); assert.deepEqual(state.items, []);
});

test('fresh drafts do not share arrays and checkout block identifiers are freshly generated', () => {
  const first = empty('shipping'); (first.config.zones as object[]).push({ country: 'US' });
  assert.deepEqual(empty('shipping').config.zones, []);
  const a = (empty('checkout-design').config as unknown as Design).blocks;
  const b = (empty('checkout-design').config as unknown as Design).blocks;
  assert.ok(a.every(block => !b.some(other => other.id === block.id)));
});

test('a new scope starts unknown with no stale selection/title/config/conflict/messages or busy state', () => {
  let old = reduce(empty(), { type: 'open', kind: 'thank-you', item });
  old = reduce(old, { type: 'title', title: 'Old store title' }); old = reduce(old, { type: 'start' });
  old = reduce(old, { type: 'error', error: 'Version conflict', conflict: true }); old = reduce(old, { type: 'message', message: 'Old store result' });
  const next = initialResourceEditorState();
  assert.notDeepEqual(old, next);
  assert.deepEqual(next, { items: null, selected: null, editing: false, title: '', config: {}, busy: false, error: '', message: '', conflict: false, initialLoaded: false, editorTouched: false, editorRevision: 0 });
});

test('version conflict disables save and explicit latest reload uses the saved version without stale editor replacement', () => {
  let state = reduce(empty(), { type: 'open', kind: 'thank-you', item });
  state = reduce(state, { type: 'error', error: 'Conflict', conflict: true });
  assert.match(panel(state), /Reload latest saved version \(discards edits\)/);
  assert.match(panel(state), /<button[^>]*disabled[^>]*>Save draft<\/button>/);
  const latest = { ...item, version: 4, title: 'Latest' };
  const action = { type: 'reloaded' as const, items: [latest], kind: 'thank-you' as const, revision: state.editorRevision, id: item.id };
  const refreshed = reduce(state, action);
  assert.equal(refreshed.selected?.version, 4); assert.equal(refreshed.title, 'Latest'); assert.equal(refreshed.conflict, false);
  const closed = reduce(state, { type: 'close' }); assert.deepEqual(reduce(closed, action), closed);
});

test('late save result cannot replace a closed or newly opened editor', () => {
  let state = empty(); const revision = state.editorRevision;
  state = reduce(state, { type: 'close' }); state = reduce(state, { type: 'open', kind: 'thank-you', item: null });
  state = reduce(state, { type: 'title', title: 'New local draft' });
  assert.deepEqual(reduce(state, { type: 'saved', item, revision }), state);
});

test('successful empty read uses only the selected-store GET; opening defaults never posts or activates', async () => {
  const calls: unknown[] = [];
  const api: Requester = async <T,>(requestPath: string, options?: unknown) => { calls.push([requestPath, options]); return { items: [] } as T; };
  const items = await loadResourceItems(api, path, 'thank-you', () => true);
  assert.deepEqual(items, []);
  const state = reduce(initialResourceEditorState(), { type: 'loaded', items: items!, kind: 'thank-you', initial: true });
  panel(state); assert.deepEqual(calls, [[path, undefined]]);
});

test('malformed or wrong-kind responses are errors, never interpreted as confirmed empty resources', async () => {
  for (const response of [null, {}, { items: null }, { items: {} }, { items: [null] }, { items: [{ ...item, kind: 'offer' }] }]) {
    const api: Requester = async <T,>() => response as T;
    await assert.rejects(loadResourceItems(api, path, 'thank-you', () => true), /no empty state has been confirmed/);
  }
});

for (const change of ['store switch', 'session switch', 'API replacement', 'A → B → A switch', 'newer request']) test(`stale initial read after ${change} cannot open or replace the current store editor`, async () => {
  const result = deferred<{ items: Resource[] }>(); let current = 1;
  const api: Requester = async <T,>() => result.promise as Promise<T>;
  const oldRequest = loadResourceItems(api, path, 'thank-you', () => current === 1);
  current = 2;
  const newEditor = reduce(empty('shipping'), { type: 'title', title: 'Current store only' });
  result.resolve({ items: [] }); assert.equal(await oldRequest, null);
  assert.equal(newEditor.title, 'Current store only'); assert.equal(newEditor.editing, true); assert.deepEqual(newEditor.config, freshConfig('shipping'));
});

test('already stale read callbacks cannot issue even a GET', async () => {
  assert.equal(await loadResourceItems(neverApi, path, 'thank-you', () => false), null);
});

for (const method of ['POST', 'PUT', 'DELETE', 'ACTIVATE'] as const) test(`explicit ${method} retains owned endpoint, CSRF, versions and guarded refresh sequence`, async () => {
  const calls: unknown[] = []; const events: string[] = [];
  const isSave = method === 'POST' || method === 'PUT';
  const requestPath = method === 'POST' ? path : `${path}/${item.id}${method === 'ACTIVATE' ? '/activate' : ''}`;
  const options = { method: method === 'ACTIVATE' ? 'POST' : method, csrf: 'csrf-a', ...(isSave ? { body: { title: item.title, config: item.config, ...(method === 'PUT' ? { version: item.version } : {}) } } : method === 'ACTIVATE' ? { body: {} } : {}) };
  const api: Requester = async <T,>(url: string, opts?: unknown) => { calls.push([url, opts]); return (opts ? { item } : { items: [item] }) as T; };
  await runResourceMutation<{ item: Resource }>({ api, path, kind: 'thank-you', requestPath, options, isCurrent: () => true,
    onResult: () => events.push('result'), onLoaded: () => events.push('loaded'), onChanged: async () => { events.push('changed'); } });
  assert.deepEqual(calls, [[requestPath, options], [path, undefined]]); assert.deepEqual(events, ['result', 'loaded', 'changed']);
});

for (const method of ['POST', 'PUT', 'DELETE', 'ACTIVATE'] as const) test(`late ${method} completion after a switch never updates state, reads again or calls old onChanged`, async () => {
  const result = deferred<unknown>(); let current = true; let calls = 0;
  const api: Requester = async <T,>() => { calls++; return result.promise as Promise<T>; };
  const pending = runResourceMutation({ api, path, kind: 'thank-you', requestPath: path, options: { method: method === 'ACTIVATE' ? 'POST' : method, csrf: 'csrf-a' }, isCurrent: () => current,
    onResult: forbidden, onLoaded: forbidden, onChanged: async () => forbidden() });
  current = false; result.resolve({ item }); await pending; assert.equal(calls, 1);
});

test('stale mutation callbacks cannot issue any write or callback', async () => {
  await runResourceMutation({ api: neverApi, path, kind: 'thank-you', requestPath: path, options: { method: 'POST', csrf: 'csrf-a' }, isCurrent: () => false,
    onResult: forbidden, onLoaded: forbidden, onChanged: async () => forbidden() });
});

test('a switch during the mutation refresh discards saved-list results and never calls old onChanged', async () => {
  const read = deferred<{ items: Resource[] }>(); let current = true; const refreshing = deferred<void>(); let calls = 0;
  const api: Requester = async <T,>(_url: string, options?: unknown) => { calls++; if (options) return { item } as T; refreshing.resolve(); return read.promise as Promise<T>; };
  const pending = runResourceMutation({ api, path, kind: 'thank-you', requestPath: path, options: { method: 'POST', csrf: 'csrf-a' }, isCurrent: () => current,
    onResult: noop, onLoaded: forbidden, onChanged: async () => forbidden() });
  await refreshing.promise; current = false; read.resolve({ items: [item] }); await pending; assert.equal(calls, 2);
});

test('a scope change in result or loaded callbacks blocks the next follow-up stage', async () => {
  for (const stage of ['result', 'loaded']) {
    let current = true; let calls = 0;
    const api: Requester = async <T,>(_url: string, options?: unknown) => { calls++; return (options ? { item } : { items: [item] }) as T; };
    await runResourceMutation({ api, path, kind: 'thank-you', requestPath: path, options: { method: 'POST', csrf: 'csrf-a' }, isCurrent: () => current,
      onResult: () => { if (stage === 'result') current = false; }, onLoaded: () => { if (stage === 'loaded') current = false; }, onChanged: async () => forbidden() });
    assert.equal(calls, stage === 'result' ? 1 : 2);
  }
});

test('failed mutations preserve server errors and never call result, refresh or onChanged', async () => {
  const api: Requester = async () => { throw new ApiError(409, 'conflict', 'Reload latest version'); };
  await assert.rejects(runResourceMutation({ api, path, kind: 'thank-you', requestPath: `${path}/${item.id}`, options: { method: 'PUT', csrf: 'csrf-a', body: { title: item.title, config: item.config, version: 3 } }, isCurrent: () => true,
    onResult: forbidden, onLoaded: forbidden, onChanged: async () => forbidden() }), /Reload latest version/);
});
