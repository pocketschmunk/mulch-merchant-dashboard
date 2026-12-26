import { useCallback, useEffect, useReducer, useRef } from 'react';
import type { FormEvent } from 'react';
import type { Design, Resource, ResourceKind } from '../types';
import type { Requester } from '../lib/api';
import { ApiError, describeError, storePath } from '../lib/api';
import { designConfig, validateDesign } from '../lib/builder';
import { premiumKinds, schemas, validateConfig } from '../lib/resourceSchemas';
import { initialResourceEditorState, loadResourceItems, resourceEditorReducer, runResourceMutation } from '../lib/resource-editor-state';
import type { ResourceEditorState } from '../lib/resource-editor-state';
import { Badge, Empty, Field, Notice } from './UI';
import { CheckoutBuilder } from './CheckoutBuilder';
import { ResourceFields } from './ResourceFields';

type ResourceManagerProps = { storeId: string; csrf: string; api: Requester; kind: ResourceKind; premium: boolean; designs: Resource[]; onChanged: () => Promise<void> };
const setupGuidance: Record<ResourceKind, string> = {
  'checkout-design': 'Name your draft, customize the checkout blocks and review the sample preview. Preview payments are disabled.',
  'thank-you': 'Set the heading and customer message to use after a confirmed order.',
  offer: 'Choose a placement and Shopify product GID, then describe your offer. Publishing requires verified product evidence.',
  discount: 'Enter a discount code and amount. The enabled preference does not activate a live discount.',
  'buy-link': 'Choose a Shopify product GID, customer-facing title and quantity. Saving does not publish a checkout link.',
  survey: 'Write a question and add answer choices before saving your survey draft.',
  experiment: 'Save two checkout designs first, then choose them as variants. Saving does not allocate traffic or run a test.',
  general: 'Review the currency and timezone, then add support contact details. A custom domain still needs DNS and SSL verification.',
  shipping: 'Select countries and enter USD rates in 0.00 format. Saving only saves a draft; it does not activate shipping rates.',
  integration: 'Choose a provider and public tracking identifier. Do not enter secrets; saving does not connect a provider or deliver events.',
  'subscription-rule': 'Choose a Shopify product and billing cadence. Saving does not create a provider subscription or charge a customer.',
  portal: 'Review which customer actions you want to support. Saving preferences does not publish or connect a customer portal.',
  'cancel-flow': 'Set a cancellation question and retention preferences. Saving does not launch a live cancellation flow.',
};

export function ResourceManager(props: ResourceManagerProps) {
  // Remount all editor state on a store, resource, session/API or plan change.
  // Update the lease during render so old async callbacks are already invalid
  // before effect cleanup (including a quick A → B → A store switch).
  const scope = useRef({ storeId: props.storeId, kind: props.kind, csrf: props.csrf, api: props.api, premium: props.premium, generation: 0 });
  if (scope.current.storeId !== props.storeId || scope.current.kind !== props.kind || scope.current.csrf !== props.csrf
    || scope.current.api !== props.api || scope.current.premium !== props.premium) {
    scope.current = { storeId: props.storeId, kind: props.kind, csrf: props.csrf, api: props.api, premium: props.premium, generation: scope.current.generation + 1 };
  }
  const current = scope.current;
  const isCurrent = useCallback(() => scope.current === current, [current]);
  if (premiumKinds.includes(props.kind) && !props.premium) return <Notice>Premium is required for customer subscription configuration. Standard includes the shared one-time checkout features.</Notice>;
  return <ScopedResourceManager key={current.generation} {...props} isCurrent={isCurrent} />;
}

function ScopedResourceManager({ storeId, csrf, api, kind, premium, designs, onChanged, isCurrent }: ResourceManagerProps & { isCurrent: () => boolean }) {
  const [state, dispatch] = useReducer(resourceEditorReducer, undefined, initialResourceEditorState);
  const { selected, editing, title, config, conflict } = state;
  const lifecycle = useRef({ active: false, version: 0, busy: false });
  const path = storePath(storeId, `resources/${kind}`);
  const canStart = () => lifecycle.current.active && isCurrent() && !lifecycle.current.busy;
  function beginRequest() {
    const current = lifecycle.current; const version = ++current.version;
    return () => current.active && isCurrent() && current.version === version;
  }
  useEffect(() => {
    const current = lifecycle.current; current.active = true;
    const requestCurrent = beginRequest();
    loadResourceItems(api, path, kind, requestCurrent).then(loaded => {
      if (loaded !== null && requestCurrent()) dispatch({ type: 'loaded', items: loaded, kind, initial: true });
    }).catch(err => { if (requestCurrent()) dispatch({ type: 'error', error: describeError(err) }); });
    return () => { current.active = false; current.version++; };
  }, [path, api, kind, isCurrent]);

  function edit(item: Resource | null) {
    if (canStart()) dispatch({ type: 'open', kind, item });
  }
  async function reload(latest = false) {
    if (!canStart()) return;
    const requestCurrent = beginRequest(); lifecycle.current.busy = true;
    const revision = state.editorRevision; const selectedId = selected?.id;
    dispatch({ type: 'start' });
    try {
      const loaded = await loadResourceItems(api, path, kind, requestCurrent);
      if (loaded === null || !requestCurrent()) return;
      dispatch({ type: 'loaded', items: loaded, kind, initial: !latest });
      if (latest) {
        dispatch({ type: 'reloaded', items: loaded, kind, revision, id: selectedId });
      }
    } catch (err) { if (requestCurrent()) dispatch({ type: 'error', error: describeError(err) }); }
    finally { if (requestCurrent()) { lifecycle.current.busy = false; dispatch({ type: 'finish' }); } }
  }
  async function mutate<T>(requestPath: string, options: NonNullable<Parameters<Requester>[1]>, onResult: (response: T) => void, successMessage: string, saveConflict = false) {
    if (!canStart()) return;
    const requestCurrent = beginRequest(); lifecycle.current.busy = true;
    dispatch({ type: 'start' });
    try {
      await runResourceMutation<T>({ api, path, kind, requestPath, options, isCurrent: requestCurrent, onResult,
        onLoaded: loaded => dispatch({ type: 'loaded', items: loaded, kind }), onChanged });
      if (requestCurrent()) dispatch({ type: 'message', message: successMessage });
    } catch (err) {
      if (requestCurrent()) dispatch({ type: 'error', error: describeError(err), ...(saveConflict ? { conflict: err instanceof ApiError && err.status === 409 } : {}) });
    } finally { if (requestCurrent()) { lifecycle.current.busy = false; dispatch({ type: 'finish' }); } }
  }
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!canStart() || !editing || conflict) return;
    if (!title.trim() || title.length > 100) { dispatch({ type: 'error', error: 'A resource title of at most 100 characters is required.' }); return; }
    const validation = kind === 'checkout-design' ? validateDesign(config as unknown as Design, premium) : validateConfig(kind, config);
    if (validation) { dispatch({ type: 'error', error: validation }); return; }
    if (kind === 'experiment' && (!designs.some(design => design.id === config.variantA) || !designs.some(design => design.id === config.variantB))) { dispatch({ type: 'error', error: 'Both variants must be checkout designs owned by this store.' }); return; }
    const body = selected ? { title, config, version: selected.version } : { title, config };
    const revision = state.editorRevision;
    await mutate<{ item: Resource }>(selected ? `${path}/${encodeURIComponent(selected.id)}` : path, { method: selected ? 'PUT' : 'POST', csrf, body }, response => {
      if (!response?.item || response.item.kind !== kind) throw new Error('The server did not confirm the saved draft. Reload saved drafts before retrying.');
      dispatch({ type: 'saved', item: response.item, revision });
    }, 'Draft saved to the server. No live payment, email, pixel or experiment was activated.', true);
  }
  async function remove(item: Resource) {
    if (!canStart() || !window.confirm(`Delete draft “${item.title}”? This cannot be undone.`)) return;
    await mutate(`${path}/${encodeURIComponent(item.id)}`, { method: 'DELETE', csrf }, () => dispatch({ type: 'removed', id: item.id }), 'Resource deleted.');
  }
  async function activate(item: Resource) {
    if (!canStart()) return;
    await mutate(`${path}/${encodeURIComponent(item.id)}/activate`, { method: 'POST', csrf, body: {} }, () => {}, 'Server activation response received. Verify setup evidence before taking payments.');
  }
  return <ResourceManagerPanel state={state} kind={kind} premium={premium} designs={designs} onEdit={edit} onReload={latest => void reload(latest)}
    onSave={event => void save(event)} onRemove={item => void remove(item)} onActivate={item => void activate(item)}
    onClose={() => { if (isCurrent()) dispatch({ type: 'close' }); }}
    onTitle={value => dispatch({ type: 'title', title: value })} onConfig={value => dispatch({ type: 'config', config: value })} />;
}

export function ResourceManagerPanel({ state, kind, premium, designs, onEdit, onReload, onSave, onRemove, onActivate, onClose, onTitle, onConfig }: {
  state: ResourceEditorState; kind: ResourceKind; premium: boolean; designs: Resource[];
  onEdit: (item: Resource | null) => void; onReload: (latest?: boolean) => void; onSave: (event: FormEvent) => void;
  onRemove: (item: Resource) => void; onActivate: (item: Resource) => void; onClose: () => void;
  onTitle: (title: string) => void; onConfig: (config: Record<string, unknown>) => void;
}) {
  const { items, selected, editing, title, config, busy, error, message, conflict } = state;
  const label = kind === 'checkout-design' ? 'Checkout design' : schemas[kind].label;
  return <section className="panel resource-manager">
    <div className="panel-head"><div><h2>{label} drafts</h2><small className="muted">Saved configuration ≠ connected ≠ test-verified</small></div><button className="button primary small" disabled={busy} onClick={() => onEdit(null)}>New {label.toLowerCase()}</button></div>
    {error && <Notice error>{error}</Notice>}{message && <Notice>{message}</Notice>}
    {conflict && <button className="button small" disabled={busy} onClick={() => onReload(true)}>Reload latest saved version (discards edits)</button>}
    {items === null ? error ? <div><p className="muted">Saved drafts could not be loaded. Existing data is unknown.</p><button className="button small" disabled={busy} onClick={() => onReload()}>Reload saved drafts</button></div> : <p className="muted">Loading saved {label.toLowerCase()} drafts…</p>
      : items.length ? <div className="resource-list">{items.map(item => <div className="resource-row" key={item.id}>
        <button className="link resource-title" disabled={busy} onClick={() => onEdit(item)}>{item.title}</button><Badge tone={item.status === 'active' ? 'good' : 'neutral'}>{item.status}</Badge><small className="muted">v{item.version}</small>
        <button className="button small" disabled={busy} onClick={() => onEdit(item)}>Edit</button><button className="button small" disabled={busy} onClick={() => onActivate(item)}>Check activation</button><button className="button small danger" disabled={busy} onClick={() => onRemove(item)}>Delete</button>
      </div>)}</div> : !editing && !error && <Empty title={`No saved ${label.toLowerCase()} drafts yet`}>Choose New {label.toLowerCase()} to reopen setup. Nothing is saved or activated until you explicitly take that action.</Empty>}
    {editing && <form onSubmit={onSave} className="resource-form">
      <div className="row between"><h3>{selected ? 'Edit saved draft' : `Create ${label.toLowerCase()} draft`}</h3><button className="button small" type="button" onClick={onClose}>Close editor</button></div>
      {!selected && <><p className="muted">Unsaved draft · Nothing has been saved, connected or activated by opening this editor.</p><p className="muted">{setupGuidance[kind]}</p></>}
      <fieldset disabled={busy} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
        <Field label="Internal draft title" hint="A name for your records, not a customer-facing title."><input required maxLength={100} placeholder={`My ${label.toLowerCase()}`} value={title} onChange={event => onTitle(event.target.value)} /></Field>
        {kind === 'checkout-design' ? <CheckoutBuilder design={config as unknown as Design} onChange={design => onConfig(designConfig(design))} premium={premium} /> : <ResourceFields kind={kind} config={config} onChange={onConfig} designs={designs} />}
      </fieldset>
      <div className="row wrap form-footer"><button className="button primary" disabled={busy || conflict}>{busy ? 'Saving…' : 'Save draft'}</button><small className="muted">{selected ? `Optimistic version ${selected.version}` : 'Unsaved draft'} · Server validates ownership and paid features.</small></div>
    </form>}
  </section>;
}
