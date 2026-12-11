import { useEffect, useRef, useState } from 'react';
import type { Requester } from '../lib/api';
import { describeError, storePath } from '../lib/api';
import type { Resource } from '../types';
import { Field, Notice, Panel } from '../components/UI';

export type CustomerSubscriptionPublicationResult = {
  offerId: string; version: number; published: boolean; paymentsEnabled: boolean; nativeVerified: false;
};
export type CustomerSubscriptionPublicationScope = {
  storeId: string; csrf: string; api: Requester; generation: number;
  offerId: string; offerVersion: number; offerStatus: Resource['status'] | null;
};
export function isCurrentCustomerSubscriptionPublication(captured: CustomerSubscriptionPublicationScope, current: CustomerSubscriptionPublicationScope) {
  return captured.storeId === current.storeId && captured.csrf === current.csrf && captured.api === current.api
    && captured.generation === current.generation && captured.offerId === current.offerId
    && captured.offerVersion === current.offerVersion && captured.offerStatus === current.offerStatus;
}
export function customerSubscriptionPublicationIssue(offer: Resource): string | null {
  if (offer.kind !== 'subscription-rule' || !Number.isSafeInteger(offer.version) || offer.version < 1
    || !['draft', 'configured', 'active'].includes(offer.status)) return 'Choose a current saved subscription rule before publication.';
  if (typeof offer.config.priceMinor !== 'string' || !/^[1-9]\d*$/.test(offer.config.priceMinor)
    || offer.config.discountPercent !== 0 || offer.config.trialDays !== 0) {
    return 'Publication requires a priced catalog offer with 0 discount and 0 trial days. Edit and save the offer before publishing; no terms are changed here.';
  }
  return null;
}
export async function requestCustomerSubscriptionPublication({ scope, current, offer, confirmed, action }: {
  scope: CustomerSubscriptionPublicationScope; current: () => CustomerSubscriptionPublicationScope;
  offer: Resource; confirmed: boolean; action: 'publish' | 'unpublish';
}): Promise<CustomerSubscriptionPublicationResult | null> {
  if (!isCurrentCustomerSubscriptionPublication(scope, current())) return null;
  if (!scope.storeId || !scope.csrf || confirmed !== true || offer.kind !== 'subscription-rule'
    || scope.offerId !== offer.id || scope.offerVersion !== offer.version || scope.offerStatus !== offer.status
    || !Number.isSafeInteger(offer.version) || offer.version < 1 || !['draft', 'configured', 'active'].includes(offer.status)) {
    throw new Error('Confirm the current owned subscription rule version with a valid session before publication.');
  }
  if (action === 'publish') {
    const issue = customerSubscriptionPublicationIssue(offer);
    if (issue) throw new Error(issue);
  }
  const response = await scope.api<CustomerSubscriptionPublicationResult>(
    storePath(scope.storeId, `customer-subscriptions/offers/${encodeURIComponent(offer.id)}/${action}`),
    { method: 'POST', csrf: scope.csrf, body: { version: offer.version, confirmed: true } },
  );
  if (!isCurrentCustomerSubscriptionPublication(scope, current())) return null;
  if (!response || response.offerId !== offer.id || response.version !== offer.version
    || typeof response.published !== 'boolean' || typeof response.paymentsEnabled !== 'boolean' || response.nativeVerified !== false) {
    throw new Error('The API did not confirm publication for this exact offer version. Refresh owned offers before another action.');
  }
  return response;
}

export function CustomerSubscriptionPublisherPanel({ resources, offerId = '', confirmed = false, busy = false,
  blocked = false, sessionReady = true, error = '', result = null, onSelect, onConfirm, onPublish, onRefresh }: {
  resources: Resource[]; offerId?: string; confirmed?: boolean; busy?: boolean; blocked?: boolean; sessionReady?: boolean;
  error?: string; result?: CustomerSubscriptionPublicationResult | null;
  onSelect?: (id: string) => void; onConfirm?: (confirmed: boolean) => void;
  onPublish?: (action: 'publish' | 'unpublish') => void; onRefresh?: () => void;
}) {
  const offers = resources.filter(item => item.kind === 'subscription-rule');
  const offer = offers.find(item => item.id === offerId);
  const actualResult = offer && result?.offerId === offer.id && result.version === offer.version ? result : null;
  const published = actualResult ? actualResult.published : offer?.status === 'active';
  const issue = offer ? customerSubscriptionPublicationIssue(offer) : null;
  const disabled = !offer || !confirmed || busy || blocked || !sessionReady;
  const revocable = offer && Number.isSafeInteger(offer.version) && offer.version > 0 && offer.status === 'active';
  return <Panel title="Subscription offer publication" action={<button type="button" className="button small" disabled={busy || !sessionReady} onClick={onRefresh}>Refresh owned offers</button>}>
    <p>Saving an offer creates a draft, not a publication. Later saved edits increment its version and return it to draft; explicitly publish the reviewed version again.</p>
    <p>Publication alone does not activate money collection or verify native acceptance. Existing enrolled subscriptions are unchanged.</p>
    {error && <Notice error>{error}</Notice>}
    {!sessionReady && <Notice error>A current session with CSRF is required. Sign in again before changing publication.</Notice>}
    {offers.length === 0 && <p>No owned subscription rules are available. Save an offer in Subscriber setup, then refresh owned offers.</p>}
    <Field label="Saved subscription offer"><select value={offer?.id ?? ''} disabled={busy} onChange={event => onSelect?.(event.target.value)}>
      <option value="">Choose an owned subscription rule</option>
      {offers.map(item => <option key={item.id} value={item.id}>{item.title} · version {item.version} · {item.status === 'active' ? 'published (active)' : item.status}</option>)}
    </select></Field>
    {offer && <p>Current offer version: {offer.version} · Publication status: {published ? 'Published (active)' : `Not published (${actualResult ? 'configured' : offer.status})`}</p>}
    {issue && <Notice>{issue}</Notice>}
    {actualResult && <Notice>API reports version {actualResult.version} {actualResult.published ? 'published' : 'unpublished'}. API paymentsEnabled: {String(actualResult.paymentsEnabled)}. Native verification: not verified. This is publication evidence only, not proof of a charge or provider acceptance.</Notice>}
    <label className="check-field"><input type="checkbox" checked={confirmed} disabled={!offer || busy || blocked || !sessionReady} onChange={event => onConfirm?.(event.target.checked)} /> I explicitly authorize publishing or unpublishing this exact saved subscription rule version.</label>
    <div className="row wrap">
      <button type="button" className="button primary" disabled={disabled || published || !!issue} onClick={() => onPublish?.('publish')}>Publish subscription offer</button>
      <button type="button" className="button" disabled={disabled || !published || (!actualResult && !revocable)} onClick={() => onPublish?.('unpublish')}>Unpublish subscription offer</button>
    </div>
    {busy && <p role="status">Waiting for the current API operation…</p>}
  </Panel>;
}

type SubscriptionPublicationView = {
  scope: CustomerSubscriptionPublicationScope; confirmed: boolean; busy: boolean; blocked: boolean;
  error: string; result: CustomerSubscriptionPublicationResult | null;
};
const emptyPublicationView = (scope: CustomerSubscriptionPublicationScope): SubscriptionPublicationView => ({
  scope, confirmed: false, busy: false, blocked: false, error: '', result: null,
});
export function CustomerSubscriptionPublisher({ storeId, csrf, api, resources, onChanged }: {
  storeId: string; csrf: string; api: Requester; resources: Resource[]; onChanged: () => void | Promise<void>;
}) {
  const [selection, setSelection] = useState<{ storeId: string; csrf: string; api: Requester; id: string }>({ storeId, csrf, api, id: '' });
  const offerId = selection.storeId === storeId && selection.csrf === csrf && selection.api === api ? selection.id : '';
  const offer = resources.find(item => item.kind === 'subscription-rule' && item.id === offerId);
  const generation = useRef(0);
  const binding = useRef<CustomerSubscriptionPublicationScope>({ storeId, csrf, api, generation: 0, offerId: '', offerVersion: 0, offerStatus: null });
  binding.current = { storeId, csrf, api, generation: generation.current, offerId: offer?.id ?? '', offerVersion: offer?.version ?? 0, offerStatus: offer?.status ?? null };
  const changed = useRef(onChanged); changed.current = onChanged;
  const pending = useRef<CustomerSubscriptionPublicationScope | null>(null);
  const currentScope = () => ({ ...binding.current, generation: generation.current });
  const current = (scope: CustomerSubscriptionPublicationScope) => isCurrentCustomerSubscriptionPublication(scope, currentScope());
  const [view, setView] = useState<SubscriptionPublicationView>(() => emptyPublicationView(binding.current));
  // Hide previous store/session/API/selection/version state synchronously, before effect cleanup.
  const visible = current(view.scope) ? view : emptyPublicationView(currentScope());
  useEffect(() => {
    generation.current++;
    pending.current = null;
    setView(emptyPublicationView(currentScope()));
    return () => { generation.current++; };
  }, [storeId, csrf, api, offer?.id, offer?.version, offer?.status]);

  async function publish(action: 'publish' | 'unpublish') {
    if (!offer || !csrf || !visible.confirmed || visible.busy || visible.blocked || (pending.current && current(pending.current))) return;
    const scope = { ...currentScope(), generation: ++generation.current };
    pending.current = scope;
    setView({ ...visible, scope, confirmed: false, busy: true, error: '' });
    try {
      const response = await requestCustomerSubscriptionPublication({ scope, current: currentScope, offer, confirmed: true, action });
      if (!response || !current(scope)) return;
      setView({ ...emptyPublicationView(scope), busy: true, result: response });
      try { await changed.current(); }
      catch (err) {
        if (current(scope)) setView({ ...emptyPublicationView(scope), result: response, error: `Publication was confirmed by the API, but refreshing owned offers failed: ${describeError(err)}` });
      }
    } catch (err) {
      if (current(scope)) setView({ ...emptyPublicationView(scope), blocked: true, error: `${describeError(err)} Refresh owned offers before retrying; publication has not been confirmed by this response.` });
    } finally {
      if (current(scope)) { pending.current = null; setView(value => ({ ...value, busy: false })); }
    }
  }
  async function refresh() {
    if (!csrf || visible.busy || (pending.current && current(pending.current))) return;
    const scope = { ...currentScope(), generation: ++generation.current };
    pending.current = scope;
    setView({ ...emptyPublicationView(scope), busy: true });
    try { await changed.current(); }
    catch (err) { if (current(scope)) setView({ ...emptyPublicationView(scope), blocked: true, error: describeError(err) }); }
    finally { if (current(scope)) { pending.current = null; setView(value => ({ ...value, busy: false })); } }
  }
  return <CustomerSubscriptionPublisherPanel resources={resources} offerId={offerId} confirmed={visible.confirmed}
    busy={visible.busy} blocked={visible.blocked} sessionReady={!!storeId && !!csrf} error={visible.error} result={visible.result}
    onSelect={id => { if (visible.busy) return; generation.current++; pending.current = null; setSelection({ storeId, csrf, api, id }); }}
    onConfirm={confirmed => { if (!offer || !csrf || visible.busy || visible.blocked) return; setView({ ...visible, scope: currentScope(), confirmed }); }}
    onPublish={action => { void publish(action); }} onRefresh={() => { void refresh(); }} />;
}

type RuntimeStatus = { message?: string; configured?: boolean; schemaReady?: boolean; items?: Record<string, unknown>[] };
export function CustomerSubscriptionRecords({ storeId, api }: { storeId: string; api: Requester }) {
  const [status,setStatus]=useState<RuntimeStatus|null>(null),[error,setError]=useState('');
  useEffect(()=>{let active=true;setStatus(null);setError('');api<RuntimeStatus>(storePath(storeId,'customer-subscriptions')).then(value=>{if(active)setStatus(value);}).catch(err=>{if(active)setError(describeError(err));});return()=>{active=false;};},[storeId,api]);
  return <Panel title="Customer subscription runtime">{error&&<Notice error>{error}</Notice>}{!status&&!error?<p>Loading actual enrolled subscriptions…</p>:status&&<><p>{status.message}</p>{!status.items?.length?<p>No customers have been enrolled. Draft offers are not subscriptions.</p>:<ul>{status.items.map(item=><li key={String(item.id)}>{String(item.title??item.id)} · {String(item.state??item.status??'Not reported')} · next collection {typeof item.nextRenewalAt==='string'?item.nextRenewalAt:'Not scheduled'}</li>)}</ul>}</>}</Panel>;
}
export function CustomerUpsellPublisher({storeId,csrf,api,resources}:{storeId:string;csrf:string;api:Requester;resources:Resource[]}){
  const [offerId,setOfferId]=useState(''),[variantId,setVariantId]=useState(''),[quantity,setQuantity]=useState(1),[confirmed,setConfirmed]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(''),[message,setMessage]=useState('');
  const scope=useRef(0);useEffect(()=>{scope.current++;setOfferId('');setVariantId('');setConfirmed(false);setBusy(false);setError('');setMessage('');return()=>{scope.current++;};},[storeId,csrf,api]);
  const offers=resources.filter(item=>item.kind==='offer');const offer=offers.find(item=>item.id===offerId);
  async function publish(unpublish=false){if(!offer||!confirmed||busy)return;const version=scope.current;setBusy(true);setError('');try{await api(storePath(storeId,`customer-upsells/offers/${offer.id}/${unpublish?'unpublish':'publish'}`),{method:'POST',csrf,body:unpublish?{version:offer.version}:{version:offer.version,variantId,quantity}});if(version===scope.current){setMessage(unpublish?'Offer publication revoked.':'Offer version published. A buyer must explicitly accept the additional charge with a fresh card confirmation token.');setConfirmed(false);}}catch(err){if(version===scope.current)setError(describeError(err));}finally{if(version===scope.current)setBusy(false);}}
  return <Panel title="Post-purchase offer publication">{error&&<Notice error>{error}</Notice>}{message&&<Notice>{message}</Notice>}<p>Saving an offer does not publish it. The current execution supports additional catalog-price purchases, not discounted or saved-card one-click charges.</p><Field label="Saved offer"><select value={offerId} onChange={event=>{setOfferId(event.target.value);setConfirmed(false);}}><option value="">Choose an owned draft</option>{offers.map(item=><option key={item.id} value={item.id}>{item.title} · version {item.version}</option>)}</select></Field><Field label="Shopify Variant GID"><input value={variantId} onChange={event=>setVariantId(event.target.value)} autoComplete="off" placeholder="gid://shopify/ProductVariant/…"/></Field><Field label="Quantity"><input type="number" min={1} max={20} step={1} value={quantity} onChange={event=>setQuantity(Number(event.target.value))}/></Field><label><input type="checkbox" checked={confirmed} onChange={event=>setConfirmed(event.target.checked)}/> I explicitly authorize publishing or revoking this saved offer.</label><div className="row wrap"><button className="button primary" disabled={!offer||!confirmed||busy} onClick={()=>void publish()}>Publish offer</button><button className="button" disabled={!offer||!confirmed||busy} onClick={()=>void publish(true)}>Unpublish offer</button></div></Panel>;
}
export function CustomerRefundReconciliation({storeId,csrf,api}:{storeId:string;csrf:string;api:Requester}){
  const [attemptId,setAttemptId]=useState(''),[refundId,setRefundId]=useState(''),[lineItemId,setLineItemId]=useState(''),[quantity,setQuantity]=useState(1),[amounts,setAmounts]=useState({goodsMinor:'0',taxMinor:'0',shippingMinor:'0',otherMinor:'0'}),[confirmed,setConfirmed]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(''),[message,setMessage]=useState('');
  const scope=useRef(0);useEffect(()=>{scope.current++;setConfirmed(false);setBusy(false);setError('');setMessage('');return()=>{scope.current++;};},[storeId,csrf,api]);
  async function act(reconcile=false){if(busy||!attemptId||(reconcile&&!confirmed))return;const version=scope.current;setBusy(true);setError('');try{const result=await api<{message?:string;state?:string}>(storePath(storeId,`customer-refunds/${reconcile?'reconcile':'inspect'}`),{method:'POST',csrf,body:reconcile?{attemptId,refundId,confirmed:true,inventoryPolicy:'no_restock',lines:lineItemId?[{lineItemId,quantity}]:[],...amounts}:{attemptId}});if(version===scope.current){setMessage(result.message??`Reconciliation response: ${result.state??'received'}. No new Whop refund was issued.`);setConfirmed(false);}}catch(err){if(version===scope.current)setError(describeError(err));}finally{if(version===scope.current)setBusy(false);}}
  return <Panel title="Owner-issued refund reconciliation">{error&&<Notice error>{error}</Notice>}{message&&<Notice>{message}</Notice>}<p>This records an already-issued Whop refund. It cannot issue a refund or move money. Shopify accounting uses a zero-money record; native Shopify financial-refund totals are not synchronized by that record. Fees and earned volume remain preserved.</p><Field label="Original Mulch payment attempt UUID"><input value={attemptId} onChange={event=>setAttemptId(event.target.value)} autoComplete="off"/></Field><button className="button" disabled={busy||!attemptId} onClick={()=>void act()}>Inspect original refund evidence</button><Field label="Already-succeeded Whop refund ID"><input value={refundId} onChange={event=>setRefundId(event.target.value)} autoComplete="off"/></Field><Field label="Original Shopify line item GID"><input value={lineItemId} onChange={event=>setLineItemId(event.target.value)} autoComplete="off"/></Field><Field label="Refunded item quantity"><input type="number" min={1} max={20} step={1} value={quantity} onChange={event=>setQuantity(Number(event.target.value))}/></Field>{Object.entries(amounts).map(([key,value])=><Field key={key} label={`${key.replace('Minor','')} in whole USD cents`}><input inputMode="numeric" pattern="[0-9]+" value={value} onChange={event=>setAmounts({...amounts,[key]:event.target.value})}/></Field>)}<label><input type="checkbox" checked={confirmed} onChange={event=>setConfirmed(event.target.checked)}/> I confirm this refund was already issued, these allocations match it, and no inventory will be restocked.</label><button className="button primary" disabled={busy||!confirmed||!attemptId||!refundId} onClick={()=>void act(true)}>Reconcile already-issued refund</button></Panel>;
}
