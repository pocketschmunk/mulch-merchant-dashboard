import * as React from 'react';
import type { Requester } from '../lib/api';
import { ApiError, describeError } from '../lib/api';
import { Badge, Empty, Field, Loading, Notice, Panel, money } from '../components/UI';
import {
  activeSubscriptionProducts, draftFromSubscriptionOffer, isCurrentSubscriberSetupOperation, loadSubscriberSetup,
  newSubscriptionDraft, saveSubscriberSetupGuarded, SubscriberSetupReloadRequiredError, subscriptionCadences, validateSubscriptionDraft,
} from '../lib/subscriberSetup';
import type {
  SavedSubscriptionSelection, SubscriberSetupDTO, SubscriberSetupScope, SubscriptionDraft, SubscriptionOffer, SubscriptionPreview,
} from '../lib/subscriberSetup';

function SubscriptionPriceReview({ preview }: { preview: SubscriptionPreview }) {
  return <>
    <div className="data-row"><span>Base product price · USD</span><strong>{money(preview.basePriceMinor)}</strong></div>
    <div className="data-row"><span>Subscription discount per charge</span><span>{money((BigInt(preview.basePriceMinor) - BigInt(preview.renewalPriceMinor)).toString())}</span></div>
    <div className="data-row"><span>First charge{preview.trialDays > 0 ? ` · after ${preview.trialDays}-day trial` : ' · no trial'}</span><strong>{money(preview.firstChargeMinor)}</strong></div>
    <div className="data-row"><span>Renewal · Every {preview.billingPeriodDays} days</span><strong>{money(preview.renewalPriceMinor)}</strong></div>
    <div className="data-row"><span>Additional initial charge</span><span>$0.00</span></div>
    <p className="fine-print">{preview.taxMode === 'exclusive'
      ? 'Tax-exclusive: tax is added at checkout. This preview is not the total including tax.'
      : 'Tax-inclusive: the displayed product charge includes tax. The applicable tax calculation is not verified here.'}
      {' '}Shipping is separate and unconfigured. The entered price is not verified Shopify pricing, inventory or fulfillment proof.</p>
  </>;
}

export function SubscriptionSetupPanel({ setup, draft, selected, busy = false, error = '', message = '', conflict = false,
  reloadRequired = false, onDraftChange, onEdit, onNew, onReload, onSave }: {
  setup: SubscriberSetupDTO | null; draft: SubscriptionDraft; selected: SavedSubscriptionSelection | null;
  busy?: boolean; error?: string; message?: string; conflict?: boolean; reloadRequired?: boolean;
  onDraftChange?: (draft: SubscriptionDraft) => void; onEdit?: (offer: SubscriptionOffer) => void;
  onNew?: () => void; onReload?: () => void; onSave?: (event: React.FormEvent<HTMLFormElement>) => void;
}) {
  const products = activeSubscriptionProducts(setup?.products ?? []);
  const validation = validateSubscriptionDraft(draft, setup?.products ?? []);
  const blocked = conflict || reloadRequired;
  const change = <K extends keyof SubscriptionDraft>(key: K, value: SubscriptionDraft[K]) => onDraftChange?.({ ...draft, [key]: value });
  return <div className="stack">
    <Panel title="Subscriber setup" action={<button type="button" className="button small" disabled={busy} onClick={onReload}>Refresh saved setup</button>}>
      <Notice>Subscriber setup saves draft offers only. Saving does not enroll subscribers, charge customers or create an automatic Whop membership. Live enrollment remains off in this draft view; publish an exact version through Customer operations.</Notice>
      <p className="muted">Refresh saved setup reads the database only and discards unsaved edits. It does not sync Shopify, check Whop or create provider resources.</p>
      {error && <Notice error>{error}</Notice>}
      {message && <Notice>{message}</Notice>}
      {conflict && <Notice error>This offer changed elsewhere. Save is blocked to avoid overwriting it. Reload saved setup to discard your edits and review the latest saved version.
        <button type="button" className="button small" disabled={busy} onClick={onReload}>Reload saved setup</button>
      </Notice>}
      {reloadRequired && <Notice error>The save outcome or local refresh could not be confirmed. Reload saved setup before further edits or saves to avoid a duplicate or stale write.
        <button type="button" className="button small" disabled={busy} onClick={onReload}>Reload saved setup</button>
      </Notice>}
      {setup === null ? error ? <p className="muted">Saved setup could not be confirmed. Refresh saved setup before editing.</p> : <Loading text="Loading saved subscriber setup…" /> : <>
        <h3>Account status</h3>
        <div className="data-row"><span>Shopify connection</span><Badge tone={setup.shopify.connected ? 'blue' : 'warn'}>{setup.shopify.connected ? 'Connected' : 'Not connected'}</Badge></div>
        {setup.shopify.shopDomain && <p className="muted">{setup.shopify.shopDomain}</p>}
        <p className="fine-print">Last saved product sync: {setup.shopify.lastSyncedAt ?? 'Not synced yet'}. Saved product snapshots are not current price, inventory or fulfillment verification.</p>
        {setup.shopify.truncated && <Notice>The saved Shopify product list is incomplete. Only the imported ACTIVE products below can be selected. Manage product syncing in Store &amp; Shopify.</Notice>}
        <div className="data-row"><span>Whop merchant account</span><Badge tone={setup.whop.accountCreated ? 'blue' : 'warn'}>{setup.whop.accountCreated ? 'Account created' : 'Not connected'}</Badge></div>
        <div className="data-row"><span>Saved Whop verification status</span><Badge>{setup.whop.verificationApproved ? 'Approval recorded' : 'Not approved'}</Badge></div>
        <p className="fine-print">Saved account state: {setup.whop.state}. These are database records, not a fresh provider check or approval to accept subscriptions.</p>
        <div className="data-row"><span>Collection architecture</span><Badge>Controlled per-cycle · no native membership</Badge></div>
        <div className="data-row"><span>Subscriber enrollment in this view</span><Badge tone="warn">Off · draft only</Badge></div>
        <div className="row wrap">
          <a className="button small" href="/dashboard/settings/shopify">Open Store &amp; Shopify</a>
          <a className="button small" href="/dashboard/settings/payments">Open Payments settings</a>
        </div>
        {setup.message && <p className="fine-print">{setup.message}</p>}
      </>}
    </Panel>
    {setup !== null && <>
      <Panel title="Saved subscription offers" action={<button type="button" className="button small" disabled={busy || blocked} onClick={onNew}>New offer</button>}>
        {setup.offers.length === 0 ? <Empty title="No saved subscription offers yet">Choose a product and price below to save your first draft offer. No subscriber or provider plan is created.</Empty> : <div className="resource-list">
          {setup.offers.map(offer => <div key={offer.item.id}>
            <div className="resource-row">
              <span className="resource-title">{offer.item.title}</span><Badge>Saved configuration · not live</Badge>
              <small className="muted">v{offer.item.version} · stored status: {offer.item.status}</small>
              <button type="button" className="button small" disabled={busy || blocked} onClick={() => onEdit?.(offer)}>Edit offer</button>
            </div>
            {offer.issues.length > 0 && <Notice error><strong>Saved offer needs edits</strong><ul>{offer.issues.map((issue, index) => <li key={index}>{issue}</li>)}</ul></Notice>}
            {offer.preview ? <SubscriptionPriceReview preview={offer.preview} /> : <p className="fine-print">No pricing preview is available. Complete the USD price, tax and bounded trial terms.</p>}
            <p className="fine-print">Published offers require exact reviewed Shopify pricing and genuine saved-card consent. Saving alone does not publish or charge.</p>
          </div>)}
        </div>}
      </Panel>
      <Panel title={selected ? 'Edit subscription offer' : 'Create subscription offer'}>
        <form onSubmit={onSave} className="form-stack">
          <fieldset disabled={busy || blocked} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
            <h3>1. Product</h3>
            <div className="form-grid">
              <Field label="Offer title" hint="Internal name for this saved draft."><input required maxLength={100} value={draft.title} onChange={event => change('title', event.target.value)} /></Field>
              <Field label="Subscription name" hint="The name customers see in published recurring terms."><input required maxLength={100} value={draft.name} onChange={event => change('name', event.target.value)} /></Field>
              <div className="span-all"><Field label="Shopify product" hint="Choose a real ACTIVE product imported for this store. Product IDs cannot be entered manually.">
                <select required value={products.some(product => product.id === draft.productId) ? draft.productId : ''} onChange={event => change('productId', event.target.value)}>
                  <option value="">Select an ACTIVE product</option>{products.map(product => <option key={product.id} value={product.id}>{product.title}</option>)}
                </select>
              </Field></div>
            </div>
            {products.length === 0 && <Notice>No ACTIVE products are available in the saved list. Connect Shopify and sync products in Store &amp; Shopify, then return and refresh saved setup.</Notice>}
            {draft.productId && !products.some(product => product.id === draft.productId) && <Notice error>The saved product is no longer an available ACTIVE product. Explicitly choose an imported ACTIVE product.</Notice>}
            <hr /><h3>2. Price</h3>
            <div className="form-grid">
              <Field label="Base product price (USD)" hint="Enter $1.00–$1,000,000.00, with up to two decimal places. Not an imported Shopify price."><input required type="text" inputMode="decimal" maxLength={12} placeholder="e.g. 25.00" value={draft.price} onChange={event => change('price', event.target.value)} /></Field>
              <Field label="Subscription discount (%)" hint="0–100, up to two decimal places. First and renewal charges must each remain at least $1.00."><input required type="text" inputMode="decimal" maxLength={6} value={draft.discountPercent} onChange={event => change('discountPercent', event.target.value)} /></Field>
              <Field label="Currency"><select value={draft.currency} onChange={event => change('currency', event.target.value)}>{draft.currency !== 'usd' && <option value={draft.currency}>Choose USD for this recipe</option>}<option value="usd">USD</option></select></Field>
              <Field label="Tax treatment"><select required value={draft.taxMode} onChange={event => change('taxMode', event.target.value)}>{!['exclusive', 'inclusive'].includes(draft.taxMode) && <option value={draft.taxMode}>Choose tax treatment</option>}<option value="exclusive">Tax-exclusive · tax added at checkout</option><option value="inclusive">Tax-inclusive · tax included in product price</option></select></Field>
            </div>
            <hr /><h3>3. Cadence</h3>
            <Field label="Time between charges" hint="Fixed-day billing periods, not calendar-month or calendar-quarter promises."><select required value={draft.cadence} onChange={event => change('cadence', event.target.value)}>{!subscriptionCadences.some(item => item.value === draft.cadence) && <option value={draft.cadence}>Choose a billing period</option>}{subscriptionCadences.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}</select></Field>
            <Field label="Free trial days" hint="Whole days from 0 to 90. A trial saves a consented card but creates no payment or paid order; first real collection uses fresh pricing after expiry."><input type="text" inputMode="numeric" maxLength={2} value={draft.trialDays ?? ''} onChange={event => change('trialDays', /^(0|[1-9][0-9]?)$/.test(event.target.value) ? Number(event.target.value) : null)} /></Field>
            <Field label="Requested dispatch lead days (optional)" hint="1–90 days after each scheduled renewal. Only newly accepted subscription terms create this future dispatch schedule. This is not a promised arrival date; leave blank to preserve an unscheduled policy."><input type="text" inputMode="numeric" maxLength={2} value={draft.deliveryLeadDays ?? ''} onChange={event => change('deliveryLeadDays', event.target.value)} /></Field>
          </fieldset>
          <div><h3>4. Review</h3>
            {validation.preview ? <SubscriptionPriceReview preview={validation.preview} /> : <Notice>{validation.error}</Notice>}
            {validation.config?.deliveryLeadDays !== undefined && <p>Requested dispatch: {validation.config.deliveryLeadDays} days after the scheduled renewal. Customers must accept this policy before a future delivery record is seeded. Address/date changes affect only unsubmitted future cycles, and changed totals require explicit acceptance.</p>}
            <p className="fine-print">Proposed cancellation terms: cancel future renewals at the end of the paid period. Contact the merchant about refunds; no self-service refunds or failed-payment retries. The separate customer portal can stop future renewals or pause eligible schedules. These are draft terms, not live payment approval.</p>
            <div className="data-row"><span>Whop native plan ID</span><span>Not linked yet</span></div>
          </div>
          <div className="row wrap form-footer"><button type="submit" className="button primary" disabled={busy || blocked || validation.error !== null}>{busy ? 'Saving offer…' : 'Save offer'}</button>
            <small className="muted">{selected ? `Saved version ${selected.version}` : 'New draft'} · Saves to Mulch only. No enrollment, customer charges or provider activation.</small>
          </div>
        </form>
      </Panel>
    </>}
  </div>;
}

export function SubscriptionSetup({ storeId, csrf, api, onChanged }: {
  storeId: string; csrf: string; api: Requester; onChanged: () => void | Promise<void>;
}) {
  const [loaded, setLoaded] = React.useState<{ scope: SubscriberSetupScope; data: SubscriberSetupDTO } | null>(null);
  const [draft, setDraft] = React.useState<SubscriptionDraft>(newSubscriptionDraft);
  const [selected, setSelected] = React.useState<SavedSubscriptionSelection | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const [message, setMessage] = React.useState('');
  const [conflict, setConflict] = React.useState(false);
  const [reloadRequired, setReloadRequired] = React.useState(false);
  const [revision, setRevision] = React.useState(0);
  const generation = React.useRef(0);
  const pendingSave = React.useRef<SubscriberSetupScope | null>(null);
  const binding = React.useRef({ storeId, csrf, api });
  const displayBinding = React.useRef({ storeId, csrf, api });
  const changed = React.useRef(onChanged);
  binding.current = { storeId, csrf, api }; changed.current = onChanged;
  const currentScope = () => ({ ...binding.current, generation: generation.current });
  const current = (scope: SubscriberSetupScope) => isCurrentSubscriberSetupOperation(scope, currentScope());
  // Immediately hide old-store/API/session data, even before effect cleanup runs.
  const stateBound = isCurrentSubscriberSetupOperation({ ...displayBinding.current, generation: 0 }, { ...binding.current, generation: 0 });
  const bound = loaded !== null && isCurrentSubscriberSetupOperation(loaded.scope, { ...binding.current, generation: loaded.scope.generation });
  const setup = bound ? loaded.data : null;

  React.useEffect(() => {
    const scope = { ...binding.current, generation: ++generation.current };
    pendingSave.current = null;
    displayBinding.current = { storeId: scope.storeId, csrf: scope.csrf, api: scope.api };
    setLoaded(null); setDraft(newSubscriptionDraft()); setSelected(null); setBusy(false); setError(''); setMessage(''); setConflict(false); setReloadRequired(false);
    void loadSubscriberSetup(scope.api, scope.storeId).then(data => {
      if (current(scope)) setLoaded({ scope, data });
    }).catch(err => { if (current(scope)) setError(describeError(err)); });
    return () => { generation.current++; };
  }, [storeId, csrf, api, revision]);

  function edit(offer: SubscriptionOffer | null) {
    if (busy || conflict || reloadRequired || !setup) return;
    // Prevent earlier operations from changing a newly opened editor.
    generation.current++;
    setSelected(offer ? { id: offer.item.id, version: offer.item.version } : null);
    setDraft(offer ? draftFromSubscriptionOffer(offer) : newSubscriptionDraft());
    setError(''); setMessage(''); setConflict(false);
  }
  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!setup || busy || conflict || reloadRequired || (pendingSave.current && current(pendingSave.current))) return;
    const validation = validateSubscriptionDraft(draft, setup.products);
    if (validation.error) { setError(validation.error); return; }
    const scope = { ...binding.current, generation: ++generation.current };
    pendingSave.current = scope;
    const editedId = selected?.id;
    const priorIds = new Set(setup.offers.map(offer => offer.item.id));
    setBusy(true); setError(''); setMessage('');
    try {
      const data = await saveSubscriberSetupGuarded({ scope, current: currentScope, draft, products: setup.products, selected,
        onChanged: async () => { if (current(scope)) await changed.current(); },
      });
      if (!data || !current(scope)) return;
      setLoaded({ scope, data });
      const saved = editedId ? data.offers.find(offer => offer.item.id === editedId)
        : data.offers.filter(offer => !priorIds.has(offer.item.id) && offer.item.title === draft.title.trim());
      // Only select an unambiguous authoritative saved resource. Never invent an ID.
      const offer = Array.isArray(saved) ? saved.length === 1 ? saved[0] : undefined : saved;
      if (offer) { setSelected({ id: offer.item.id, version: offer.item.version }); setDraft(draftFromSubscriptionOffer(offer)); }
      else { setSelected(null); setDraft(newSubscriptionDraft()); }
      setMessage('Offer saved as a draft. No subscribers enrolled, customer charges made or Whop plan created.');
    } catch (err) {
      if (!current(scope)) return;
      setError(describeError(err));
      setConflict(err instanceof ApiError && err.status === 409);
      setReloadRequired(err instanceof SubscriberSetupReloadRequiredError);
    } finally {
      if (current(scope)) { pendingSave.current = null; setBusy(false); }
    }
  }
  function reload() {
    if (busy) return;
    generation.current++;
    pendingSave.current = null;
    setLoaded(null); setError(''); setMessage(''); setConflict(false); setReloadRequired(false);
    setRevision(value => value + 1);
  }
  return <SubscriptionSetupPanel setup={setup} draft={bound ? draft : newSubscriptionDraft()} selected={bound ? selected : null}
    busy={bound && busy} error={stateBound ? error : ''} message={bound ? message : ''} conflict={bound && conflict} reloadRequired={bound && reloadRequired}
    onDraftChange={value => { if (setup && !busy && !conflict && !reloadRequired) { setDraft(value); setError(''); setMessage(''); } }}
    onEdit={offer => edit(offer)} onNew={() => edit(null)} onReload={reload}
    onSave={event => { void save(event); }} />;
}
