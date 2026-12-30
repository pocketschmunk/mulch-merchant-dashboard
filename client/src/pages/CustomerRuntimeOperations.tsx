import { useCallback, useEffect, useRef, useState } from 'react';
import type { Requester } from '../lib/api';
import { describeError, storePath } from '../lib/api';
import { useBusinessDataRefresh } from '../lib/business-refresh';
import type { Resource } from '../types';
import { Badge, Field, Notice, Panel, money } from '../components/UI';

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
  const discount = String(offer.config.discountPercent);
  if (typeof offer.config.priceMinor !== 'string' || !/^[1-9]\d{2,8}$/.test(offer.config.priceMinor)
    || BigInt(offer.config.priceMinor) > 100000000n || typeof offer.config.discountPercent !== 'number'
    || !/^(?:0|[1-9]\d?|100)(?:\.\d{1,2})?$/.test(discount)
    || !Number.isSafeInteger(offer.config.trialDays) || Number(offer.config.trialDays) < 0 || Number(offer.config.trialDays) > 90) {
    return 'Publication requires validated USD catalog prices, a supported discount and zero to 90 trial days. Edit and save the offer before publishing; no terms are changed here.';
  }
  const [whole, fraction = ''] = discount.split('.');
  const points = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
  if (points > 10000n || (BigInt(offer.config.priceMinor) * (10000n - points) + 5000n) / 10000n < 100n)
    return 'The discounted subscription goods price must remain at least $1.00. Free trial enrollment does not create a zero-money payment.';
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
  const [status,setStatus]=useState<RuntimeStatus|null>(null),[error,setError]=useState(''),[refreshing,setRefreshing]=useState(false);
  const generation=useRef(0);
  const load=useCallback(async(background=false)=>{
    const version=++generation.current;
    if(!background){setStatus(null);setError('');}else{setRefreshing(true);}
    try{const value=await api<RuntimeStatus>(storePath(storeId,'customer-subscriptions'));if(version===generation.current){setStatus(value);setError('');}}
    catch(err){if(version===generation.current)setError(describeError(err));}
    finally{if(version===generation.current)setRefreshing(false);}
  },[storeId,api]);
  useEffect(()=>{void load(false);return()=>{generation.current++;};},[load]);
  useBusinessDataRefresh(()=>load(true),{enabled:!!storeId,runOnMount:false,scopeKey:`customer-subscriptions:${storeId}`});
  return <Panel title="Customer subscription runtime" action={<button type="button" className="button small" disabled={refreshing||(!status&&!error)} onClick={()=>void load(true)}>{refreshing?'Refreshing…':'Refresh'}</button>}>{error&&<Notice error>{error}</Notice>}{!status&&!error?<p>Loading actual enrolled subscriptions…</p>:status&&<><p>{status.message}</p>{!status.items?.length?<p>No customers have been enrolled. Draft offers are not subscriptions.</p>:<ul>{status.items.map(item=><li key={String(item.id)}>{String(item.title??item.id)} · {String(item.state??item.status??'Not reported')} · next collection {typeof item.nextRenewalAt==='string'?item.nextRenewalAt:'Not scheduled'}</li>)}</ul>}</>}</Panel>;
}
export function CustomerUpsellPublisher({storeId,csrf,api,resources}:{storeId:string;csrf:string;api:Requester;resources:Resource[]}){
  const [offerId,setOfferId]=useState(''),[variantId,setVariantId]=useState(''),[quantity,setQuantity]=useState(1),[confirmed,setConfirmed]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(''),[message,setMessage]=useState('');
  const scope=useRef(0);useEffect(()=>{scope.current++;setOfferId('');setVariantId('');setConfirmed(false);setBusy(false);setError('');setMessage('');return()=>{scope.current++;};},[storeId,csrf,api]);
  const offers=resources.filter(item=>item.kind==='offer'||item.kind==='cancel-flow');const offer=offers.find(item=>item.id===offerId);
  async function publish(unpublish=false){if(!offer||!confirmed||busy||!csrf)return;const version=scope.current;setBusy(true);setError('');try{await api(storePath(storeId,`customer-upsells/offers/${offer.id}/${unpublish?'unpublish':'publish'}`),{method:'POST',csrf,body:unpublish||offer.kind==='cancel-flow'?{version:offer.version}:{version:offer.version,variantId,quantity}});if(version===scope.current){setMessage(unpublish?'Offer publication revoked.':offer.kind==='cancel-flow'?'Retention version published. The customer must accept a fresh exact-total quote; the discount replaces rather than stacks with the original discount for one next renewal only. Publication does not enable payments.':'Offer version published. Every additional purchase needs explicit buyer acceptance; a verified previously saved card is available only with current genuine customer consent. Publication does not enable payments.');setConfirmed(false);}}catch(err){if(version===scope.current)setError(describeError(err));}finally{if(version===scope.current)setBusy(false);}}
  return <Panel title="Post-purchase offer publication">{error&&<Notice error>{error}</Notice>}{message&&<Notice>{message}</Notice>}<p>Saving an offer does not publish it. Published merchandise discounts use server-owned pricing and fresh tax and shipping quotes. Retention offers apply to one explicitly accepted future renewal; separately accepted delivery changes cannot be combined without a fresh combined agreement. Live payment configuration and native acceptance remain separate.</p><Field label="Saved offer"><select value={offerId} disabled={busy} onChange={event=>{setOfferId(event.target.value);setConfirmed(false);}}><option value="">Choose an owned draft</option>{offers.map(item=><option key={item.id} value={item.id}>{item.title} · version {item.version}{item.kind==='cancel-flow'?' · retention':''}</option>)}</select></Field>{offer?.kind!=='cancel-flow'&&<><Field label="Shopify Variant GID"><input value={variantId} onChange={event=>setVariantId(event.target.value)} autoComplete="off" placeholder="gid://shopify/ProductVariant/…"/></Field><Field label="Quantity"><input type="number" min={1} max={20} step={1} value={quantity} onChange={event=>setQuantity(Number(event.target.value))}/></Field></>}<label><input type="checkbox" checked={confirmed} disabled={busy} onChange={event=>setConfirmed(event.target.checked)}/> I explicitly authorize publishing or revoking this saved offer.</label><div className="row wrap"><button className="button primary" disabled={!offer||!confirmed||busy||!csrf} onClick={()=>void publish()}>Publish offer</button><button className="button" disabled={!offer||!confirmed||busy||!csrf} onClick={()=>void publish(true)}>Unpublish offer</button></div></Panel>;
}
type RefundOrderSummary = {
  attemptId: string; shopifyOrderId: string; orderName: string; paymentId: string;
  grossMinor: string; taxMinor: string; refundedMinor: string; currency: string; recordedAt: string | null;
};
type DiscoveredWhopRefund = {
  refundId: string; status: string; amountMinor: string; networkInitiated: boolean;
};
type RefundRecordSummary = {
  attemptId: string; refundId: string; amountMinor: string; state: string; issue?: string;
  shopifyOrderId: string; shopifyRefundId?: string; nativeFinancialPostingVerified?: boolean; recordedAt?: string | null;
};
type RefundListResponse = {
  orders?: RefundOrderSummary[];
  items?: RefundRecordSummary[];
  postingItems?: RefundRecordSummary[];
  postingConfigured?: boolean;
  reconciliationConfigured?: boolean;
};
type RefundActionResponse = {
  message?: string; state?: string; issue?: string; refundedMinor?: string;
  refunds?: DiscoveredWhopRefund[]; items?: RefundRecordSummary[];
  alreadyRecorded?: boolean; nativeFinancialPostingVerified?: boolean;
};
export function CustomerRefundReconciliation({storeId,csrf,api}:{storeId:string;csrf:string;api:Requester}){
  const [orders,setOrders]=useState<RefundOrderSummary[]>([]),[recorded,setRecorded]=useState<RefundRecordSummary[]>([]),[loadingList,setLoadingList]=useState(false);
  const [attemptId,setAttemptId]=useState(''),[discovered,setDiscovered]=useState<DiscoveredWhopRefund[]>([]),[refundId,setRefundId]=useState(''),[shopifyRefundId,setShopifyRefundId]=useState('');
  const [lineItemId,setLineItemId]=useState(''),[quantity,setQuantity]=useState(1),[amounts,setAmounts]=useState({goodsMinor:'0',taxMinor:'0',shippingMinor:'0',otherMinor:'0'});
  const [allocated,setAllocated]=useState(false),[confirmed,setConfirmed]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(''),[message,setMessage]=useState('');
  const scope=useRef(0);
  const loadList=useCallback(async()=>{
    const version=scope.current;setLoadingList(true);
    try{
      const data=await api<RefundListResponse>(storePath(storeId,'customer-refunds'));
      if(version!==scope.current)return;
      const nextOrders=Array.isArray(data.orders)?data.orders:[];
      const combined=[...(Array.isArray(data.postingItems)?data.postingItems:[]),...(Array.isArray(data.items)?data.items:[])];
      setOrders(nextOrders);setRecorded(combined);
      setAttemptId(prev=>prev&&nextOrders.some(o=>o.attemptId===prev)?prev:nextOrders[0]?.attemptId??'');
    }catch(err){if(version===scope.current)setError(describeError(err));}
    finally{if(version===scope.current)setLoadingList(false);}
  },[storeId,api]);
  useEffect(()=>{scope.current++;setOrders([]);setRecorded([]);setAttemptId('');setDiscovered([]);setRefundId('');setShopifyRefundId('');setLineItemId('');setAllocated(false);setConfirmed(false);setBusy(false);setError('');setMessage('');void loadList();return()=>{scope.current++;};},[storeId,csrf,api,loadList]);
  const selectedOrder=orders.find(o=>o.attemptId===attemptId)??null;
  const orderLabel=(order:RefundOrderSummary)=>{
    const posted=recorded.filter(r=>r.attemptId===order.attemptId&&r.state==='recorded');
    const postedMinor=posted.reduce((sum,r)=>sum+Number(r.amountMinor||0),0);
    const whopRefunded=Number(order.refundedMinor||0);
    const status=postedMinor>0&&postedMinor>=whopRefunded&&whopRefunded>0?'Synced to Shopify'
      :whopRefunded>0?`Whop refunded ${money(whopRefunded)} · Ready to sync`
      :'Paid';
    return `${order.orderName} · ${money(Number(order.grossMinor))} USD · ${status}`;
  };
  async function act(action:'sync'|'inspect'|'reconcile'|'post'='sync'){
    if(busy||!csrf||!attemptId)return;
    if(action==='sync'&&!confirmed)return;
    if((action==='post'||action==='reconcile')&&(!confirmed||!refundId))return;
    if(action==='reconcile'&&!shopifyRefundId)return;
    const version=scope.current;setBusy(true);setError('');
    const allocation={lines:lineItemId?[{lineItemId,quantity}]:[],...amounts};
    const body=action==='inspect'?{attemptId}
      :action==='sync'?{attemptId,confirmed:true,inventoryPolicy:'no_restock'}
      :{attemptId,refundId,confirmed:true,inventoryPolicy:'no_restock',...(action==='reconcile'?{shopifyRefundId,...allocation}:allocated?allocation:{})};
    try{
      const result=await api<RefundActionResponse>(storePath(storeId,`customer-refunds/${action}`),{method:'POST',csrf,body});
      if(version!==scope.current)return;
      if(Array.isArray(result.refunds)){
        setDiscovered(result.refunds);
        const firstSucceeded=result.refunds.find(r=>r.status==='succeeded'&&!r.networkInitiated);
        if(firstSucceeded)setRefundId(firstSucceeded.refundId);
      }
      if(action==='inspect'){
        const count=Array.isArray(result.refunds)?result.refunds.length:0;
        setMessage(count>0
          ?`Found ${count} Whop refund${count===1?'':'s'} (${money(Number(result.refundedMinor||0))} USD total refunded on Whop). Check the confirmation box and click Sync Whop refund to Shopify to record it automatically.`
          :'No Whop refunds found yet for this order. Issue the refund in Whop first, then check or sync again.');
      }else{
        setMessage(result.message??`Response: ${result.state??'received'}. ${result.nativeFinancialPostingVerified===true?'The native monetary Shopify record was independently verified.':'Review the refund status below.'} No Whop refund, transfer or restock is performed here.`);
        setConfirmed(false);
        await loadList();
      }
    }catch(err){if(version===scope.current)setError(describeError(err));}
    finally{if(version===scope.current)setBusy(false);}
  }
  return <Panel title="Owner-issued refund reconciliation" action={<button type="button" className="button small" disabled={busy||loadingList} onClick={()=>void loadList()}>{loadingList?'Refreshing…':'Refresh orders'}</button>}>
    {error&&<Notice error>{error}</Notice>}{message&&<Notice>{message}</Notice>}
    <p>After you issue a refund in Whop, choose the Shopify order below and click <strong>Sync Whop refund to Shopify</strong>. Mulch automatically discovers the Whop refund ID and records the exact manual-gateway refund in Shopify without restocking inventory. Earned Mulch fees and lifetime volume remain preserved.</p>
    <Field label="Shopify order">
      <select disabled={busy||loadingList||orders.length===0} value={attemptId} onChange={event=>{setAttemptId(event.target.value);setDiscovered([]);setRefundId('');setConfirmed(false);setError('');setMessage('');}}>
        {orders.length===0?<option value="">{loadingList?'Loading recorded orders…':'No Mulch-recorded Shopify orders yet'}</option>
          :orders.map(order=><option key={order.attemptId} value={order.attemptId}>{orderLabel(order)}</option>)}
      </select>
    </Field>
    {selectedOrder&&<p className="muted">Order {selectedOrder.orderName} · Total {money(Number(selectedOrder.grossMinor))} USD (tax {money(Number(selectedOrder.taxMinor))}) · Whop refunded {money(Number(selectedOrder.refundedMinor))} USD</p>}
    <label><input type="checkbox" disabled={busy||!attemptId} checked={confirmed} onChange={event=>setConfirmed(event.target.checked)}/> I issued the refund in Whop and authorize Mulch to automatically record the exact manual-gateway refund in Shopify without restocking inventory.</label>
    <div className="row wrap">
      <button type="button" className="button primary" disabled={busy||!confirmed||!attemptId||!csrf} onClick={()=>void act('sync')}>Sync Whop refund to Shopify</button>
      <button type="button" className="button" disabled={busy||!attemptId||!csrf} onClick={()=>void act('inspect')}>Check Whop refund status</button>
    </div>
    {discovered.length>0&&<div className="stack">
      <strong>Whop refunds discovered for {selectedOrder?.orderName??'selected order'}</strong>
      <ul>{discovered.map(r=><li key={r.refundId}><code>{r.refundId}</code> · {money(Number(r.amountMinor))} USD · <Badge tone={r.status==='succeeded'?'good':'blue'}>{r.status}</Badge>{r.networkInitiated?' · network-initiated':''}</li>)}</ul>
    </div>}
    {recorded.length>0&&<div className="stack">
      <strong>Recorded Shopify refunds</strong>
      <ul>{recorded.map(r=>{
        const order=orders.find(o=>o.attemptId===r.attemptId);
        return <li key={`${r.refundId}-${r.shopifyRefundId??r.state}`}>{order?.orderName??r.shopifyOrderId} · <code>{r.refundId}</code> · {money(Number(r.amountMinor))} USD · <Badge tone={r.state==='recorded'?'good':'blue'}>{r.state}</Badge>{r.shopifyRefundId?<> · <code>{r.shopifyRefundId}</code></>:''}{r.issue?` (${r.issue})`:''}</li>;
      })}</ul>
    </div>}
    <details>
      <summary className="muted">Advanced manual allocation or existing Shopify refund reconciliation</summary>
      <div className="stack" style={{marginTop:'0.75rem'}}>
        <Field label="Original Mulch payment attempt UUID"><input disabled={busy} value={attemptId} onChange={event=>{setAttemptId(event.target.value);setConfirmed(false);}} autoComplete="off"/></Field>
        <Field label="Whop refund ID (auto-filled after Check Whop refund status)"><input disabled={busy} value={refundId} onChange={event=>{setRefundId(event.target.value);setConfirmed(false);}} autoComplete="off" placeholder="rf_…"/></Field>
        <label><input type="checkbox" disabled={busy} checked={allocated} onChange={event=>{setAllocated(event.target.checked);setConfirmed(false);}}/> Supply explicit item, goods, tax and shipping allocations (otherwise record the exact refund amount without item allocation).</label>
        {allocated&&<><Field label="Original Shopify line item GID"><input disabled={busy} value={lineItemId} onChange={event=>setLineItemId(event.target.value)} autoComplete="off"/></Field><Field label="Refunded item quantity"><input disabled={busy} type="number" min={1} max={20} step={1} value={quantity} onChange={event=>setQuantity(Number(event.target.value))}/></Field>{Object.entries(amounts).map(([key,value])=><Field key={key} label={`${key.replace('Minor','')} in whole USD cents`}><input disabled={busy} inputMode="numeric" pattern="[0-9]+" value={value} onChange={event=>setAmounts({...amounts,[key]:event.target.value})}/></Field>)}</>}
        <div className="row wrap">
          <button type="button" className="button" disabled={busy||!confirmed||!attemptId||!refundId||!csrf} onClick={()=>void act('post')}>Post specific Whop refund ID</button>
        </div>
        <Field label="Existing monetary Shopify Refund GID (reconciliation only)"><input disabled={busy} value={shopifyRefundId} onChange={event=>setShopifyRefundId(event.target.value)} autoComplete="off" placeholder="gid://shopify/Refund/…"/></Field>
        <button type="button" className="button" disabled={busy||!confirmed||!attemptId||!refundId||!shopifyRefundId||!csrf} onClick={()=>void act('reconcile')}>Reconcile existing monetary refund</button>
      </div>
    </details>
  </Panel>;
}
