import { useState } from 'react';
import type { Access, Bootstrap, ResourceKind, Route, Store } from '../types';
import type { Requester } from '../lib/api';
import { isPremium } from '../lib/routes';
import { Badge, Empty, Notice, Panel } from '../components/UI';
import { ResourceManager } from '../components/ResourceManager';
import { HomeSetupBanner } from '../components/HomeSetupBanner';
import { DailyRevenueChart } from '../components/DailyRevenueChart';
import { Connections, Overview, Records, SetupCheck } from './Operations';
import { HelpPage, ToolsPage } from './Help';
import { ShopifyIntegration } from './Shopify';
import { StoreCreator } from './Purchase';
import { StoreOnboarding } from './StoreOnboarding';
import { MerchantBillingPage } from './MerchantBilling';
import { SubscriptionSetup } from './SubscriptionSetup';
import { ShopifySales } from './ShopifySales';
import { CustomerEngagement } from './CustomerEngagement';
import { CustomerPortalAccessLinks } from './CustomerPortal';
import { CustomerTracking } from './CustomerTracking';
import { CheckoutDomains } from './CheckoutDomains';
import { CustomerSubscriptionPublisher, CustomerSubscriptionRecords, CustomerUpsellPublisher, CustomerRefundReconciliation } from './CustomerRuntimeOperations';
import { ShopperReview } from './ShopperReview';
export const configKindsByRoute: Record<string, ResourceKind[]> = {
  'subscriptions/setup': ['subscription-rule'], 'subscriptions/portal': ['portal', 'cancel-flow'],
  'checkout/design': ['checkout-design'], 'checkout/thank-you': ['thank-you'],
  'checkout/upsells': ['offer', 'discount'], 'checkout/buy-links': ['buy-link'], 'checkout/surveys': ['survey'],
  'checkout/tests': ['experiment'], 'settings/general': ['general'], 'settings/shipping': ['shipping'], 'settings/integrations': ['integration'],
};
export const screenTypes: Record<string, string> = {
  '': 'overview', 'analytics/overview': 'overview', 'analytics/orders': 'orders', 'analytics/abandoned': 'abandoned',
  ...Object.fromEntries(Object.keys(configKindsByRoute).map(path => [path, 'configuration'])),
  'subscriptions/subscribers': 'subscribers', 'settings/shopify': 'shopify', 'settings/payments': 'connections',
  'settings/billing': 'billing', 'settings/stores': 'stores', 'settings/setup-check': 'setup-check', tools: 'tools', help: 'help',
};
export function DashboardPage({ route, bootstrap, access, stores, csrf, api, onChanged, onCreated, onCorrected, onStore, refreshAccess, lastUpdatedAt }: { route: Route; bootstrap: Bootstrap; access: Access; stores: Store[]; csrf: string; api: Requester; onChanged: () => Promise<void>; onCreated: (store: Store) => Promise<void>; onCorrected?: (store: Store) => Promise<void>; onStore: (id: string) => void; refreshAccess: () => Promise<void>; lastUpdatedAt?: number | null }) {
  const [creating, setCreating] = useState(false); const premium = isPremium(bootstrap.store); const storeId = bootstrap.store.id;
  if ((route.premium || route.path === 'subscriptions/setup') && !premium) return <section className="upgrade-panel"><Badge tone="blue">PREMIUM FEATURE</Badge><h2>Recurring subscriptions belong on Premium.</h2><p>Standard is an active paid plan with all shared one-time checkout features. Customer subscriptions, subscriber portal, cancellation settings and subscription-specific reporting require Premium at $250 monthly per store.</p><p className="muted">This screen is locked; no Premium resource data is requested or editable. The backend independently enforces the same restriction.</p><a className="button primary" href="https://pay.mulchcheckout.com/?plan=premium" target="_blank" rel="noopener noreferrer">View Premium purchase ↗</a><p className="fine-print">Purchasing does not grant access from a return URL. Refresh server verification and confirm the bound membership’s plan.</p></section>;
  if (route.path === 'subscriptions/setup') return <div className="stack"><SubscriptionSetup key={storeId} storeId={storeId} csrf={csrf} api={api} onChanged={onChanged} /><CustomerSubscriptionPublisher key={`publication-${storeId}`} storeId={storeId} csrf={csrf} api={api} resources={bootstrap.resources['subscription-rule'] ?? []} onChanged={onChanged} /><CustomerSubscriptionRecords key={`runtime-${storeId}`} storeId={storeId} api={api} /></div>;
  const resources = configKindsByRoute[route.path];
  if (resources) return <div className="stack">{resources.map(kind => <ResourceManager key={kind} kind={kind} storeId={storeId} csrf={csrf} api={api} premium={premium} designs={bootstrap.resources['checkout-design'] ?? []} onChanged={onChanged} />)}
    {['checkout/design','checkout/buy-links','checkout/surveys','checkout/tests'].includes(route.path) && <CustomerEngagement key={`engagement-${storeId}`} storeId={storeId} csrf={csrf} api={api} resources={Object.values(bootstrap.resources).flat()} />}
    {route.path === 'subscriptions/portal' && <CustomerPortalAccessLinks key={`portal-${storeId}`} storeId={storeId} csrf={csrf} api={api} />}
    {route.path === 'checkout/upsells' && <CustomerUpsellPublisher key={`upsells-${storeId}`} storeId={storeId} csrf={csrf} api={api} resources={bootstrap.resources.offer??[]} />}
    {route.path === 'settings/integrations' && <CustomerTracking key={`tracking-${storeId}`} storeId={storeId} csrf={csrf} requester={api} />}
    {route.path === 'settings/general' && <CheckoutDomains key={`domains-${storeId}`} storeId={storeId} csrfToken={csrf} api={api} />}
  </div>;
  // These are React elements only: the real controls mount on the active wizard page, not behind Home.
  const shopifySetupContent = {
    paymentsContent: <Connections key={storeId} bootstrap={bootstrap} csrf={csrf} api={api} type="payments" compact onChanged={onChanged} />,
    reviewContent: <div className="stack"><ResourceManager key={`shipping-${storeId}`} kind="shipping" storeId={storeId} csrf={csrf} api={api} premium={premium} designs={bootstrap.resources['checkout-design'] ?? []} onChanged={onChanged} /><ShopperReview key={`review-${storeId}`} storeId={storeId} shopDomain={bootstrap.store.shopDomain} csrf={csrf} api={api} showConnector={false} /></div>,
  };
  switch (route.path) {
    case '': case 'analytics/overview': return <div className="stack">{route.path === '' && <HomeSetupBanner store={bootstrap.store} csrf={csrf} api={api} onChanged={onChanged} {...shopifySetupContent} />}<DailyRevenueChart key={`rev-${storeId}`} storeId={storeId} analytics={bootstrap.analytics} api={api} onRefreshBootstrap={onChanged} lastUpdatedAt={lastUpdatedAt} /><Overview bootstrap={bootstrap} full={route.path !== ''} includeHeroMetrics={false} /><ShopifySales key={storeId} store={bootstrap.store} csrf={csrf} api={api} /></div>;
    case 'analytics/orders': return <div className="stack"><ShopifySales key={storeId} store={bootstrap.store} csrf={csrf} api={api} showOrders /><Notice>Shopify-reported orders above remain separate from Mulch-verified payment records below. Matching references are not added together or treated as proof of Mulch capture, fee collection or fulfillment. Refunds remain owner-issued after a customer contacts support.</Notice><Records storeId={storeId} api={api} endpoint="orders" title="Mulch-verified payments" description="Confirmed fee-ledger payment records will appear here when available." /></div>;
    case 'analytics/abandoned': return <Records storeId={storeId} api={api} endpoint="abandoned" title="Abandoned checkouts" description="Recorded checkout sessions without confirmed payment appear here." />;
    case 'subscriptions/subscribers': return <CustomerSubscriptionRecords key={storeId} storeId={storeId} api={api} />;
    case 'settings/shopify': return <ShopifyIntegration key={storeId} store={bootstrap.store} csrf={csrf} api={api} {...shopifySetupContent} />;
    case 'settings/payments': return <div className="stack"><Connections bootstrap={bootstrap} csrf={csrf} api={api} type="payments" onChanged={onChanged} /><CustomerRefundReconciliation key={`refunds-${storeId}`} storeId={storeId} csrf={csrf} api={api} /></div>;
    case 'settings/setup-check': return <SetupCheck storeId={storeId} api={api} />;
    case 'settings/billing': return <MerchantBillingPage key={storeId} store={stores.find(item => item.id === storeId) ?? bootstrap.store} api={api} refreshAccess={refreshAccess} />;
    case 'settings/stores': return <div className="stack"><Panel title="Your active paid stores" action={<button className="button primary small" onClick={() => setCreating(true)}>Add paid store</button>}>{stores.map(store => <div className="data-row" key={store.id}><div><strong>{store.name}</strong><p className="muted">{store.shopDomain} · {store.country}</p></div><div className="row"><Badge tone="blue">{store.plan}</Badge><button className="button small" onClick={() => onStore(store.id)}>{store.id === storeId ? 'Selected' : 'Select store'}</button></div></div>)}<p className="muted">Only stores with current active bound paid proof are returned. Inactive records remain durable but inaccessible.</p><button className="button small" onClick={refreshAccess}>Refresh purchased memberships</button></Panel><StoreOnboarding key={storeId} store={bootstrap.store} csrf={csrf} api={api} onCorrected={onCorrected ?? (() => onChanged())} />{creating && <StoreCreator access={access} csrf={csrf} api={api} onCreated={onCreated} onCancel={() => setCreating(false)} />}</div>;
    case 'tools': return <ToolsPage />;
    case 'help': return <HelpPage />;
    default: return <Notice error>This destination is not implemented. No placeholder data is supplied.</Notice>;
  }
}
