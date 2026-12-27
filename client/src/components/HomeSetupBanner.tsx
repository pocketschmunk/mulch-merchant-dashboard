import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { Store } from '../types';
import type { Requester } from '../lib/api';
import { describeError } from '../lib/api';
import { SHOPIFY_WALKTHROUGH_HASH } from '../lib/shopify-walkthrough';
import { ShopifyIntegration } from '../pages/Shopify';
import { openShopifyWalkthrough } from './ShopifySetupWalkthrough';
import { Notice } from './UI';

/** Only authoritative bootstrap readiness can complete setup. Payments are a separate launch gate. */
export function homeSetupComplete(store: Store): boolean {
  return store.readiness.shopify === 'verified' && store.readiness.consent === true && store.readiness.storeReview === 'approved';
}

type Props = {
  store: Store;
  csrf: string;
  api: Requester;
  onChanged: () => Promise<void>;
  paymentsContent: ReactNode;
  reviewContent: ReactNode;
};

export function HomeSetupBanner(props: Props) {
  if (homeSetupComplete(props.store)) return null;
  // Store, corrected domain and authenticated session changes discard open/error state immediately.
  return <HomeSetupEntry key={JSON.stringify([props.store.id, props.store.shopDomain, props.csrf])} {...props} />;
}

function HomeSetupEntry({ store, csrf, api, onChanged, paymentsContent, reviewContent }: Props) {
  const [requested, setRequested] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const scope = useRef({ api, active: true, pending: false });
  if (scope.current.api !== api) {
    scope.current.active = false;
    scope.current = { api, active: true, pending: false };
  }
  useEffect(() => {
    const captured = scope.current;
    captured.active = true;
    return () => { captured.active = false; };
  }, [api]);

  async function refreshCompletion() {
    const captured = scope.current;
    if (!captured.active || captured.pending) return;
    captured.pending = true;
    setRefreshing(true); setError('');
    try {
      // The application callback already rejects stale selected-store/session responses.
      // Never infer completion from wizard steps, storage, connection status or this callback succeeding.
      await onChanged();
    } catch (err) {
      if (captured.active && scope.current === captured) setError(`Could not refresh setup status. ${describeError(err)} Your setup banner remains until server verification is available.`);
    } finally {
      captured.pending = false;
      if (captured.active && scope.current === captured) setRefreshing(false);
    }
  }

  function closeInstructions() {
    if (!scope.current.active) return;
    setRequested(false);
    if (window.location.hash === SHOPIFY_WALKTHROUGH_HASH) window.history.replaceState(null, '', window.location.pathname + window.location.search);
    void refreshCompletion();
  }
  useEffect(() => {
    if (!requested) return;
    const captured = scope.current;
    const listener = () => {
      if (captured.active && scope.current === captured && window.location.hash !== SHOPIFY_WALKTHROUGH_HASH && /^\/dashboard\/?$/.test(window.location.pathname)) closeInstructions();
    };
    window.addEventListener('hashchange', listener); window.addEventListener('popstate', listener);
    return () => { window.removeEventListener('hashchange', listener); window.removeEventListener('popstate', listener); };
  }, [requested, api, onChanged]);

  return <>
    <section className="home-setup-banner home-setup-banner-blue" aria-label="Store setup instructions">
      <div><h2>Finish setting up your store</h2><p>Open the five-page guide to connect Shopify and Whop, record fee-policy consent, and review shipping and your store with Mulch.</p><p className="home-setup-launch-note">Setup is separate from launch. Live customer payments and payment tests are separate launch checks; keep customer payments disabled and your duplicate theme unpublished until launch is explicitly approved.</p>
        {refreshing && <p role="status">Refreshing server-verified setup status…</p>}
      </div>
      <button type="button" className="button home-setup-banner-action" aria-haspopup="dialog" onClick={() => { setRequested(true); openShopifyWalkthrough(); }}>Open setup instructions</button>
    </section>
    {error && <Notice error>{error}<button type="button" className="button small" disabled={refreshing} onClick={() => void refreshCompletion()}>Retry setup verification</button></Notice>}
    {requested && <ShopifyIntegration key={store.id} store={store} csrf={csrf} api={api} walkthroughOnly onWalkthroughClose={closeInstructions} paymentsContent={paymentsContent} reviewContent={reviewContent} />}
  </>;
}
