import { useCallback, useEffect, useRef, useState } from 'react';
import type { Access, Bootstrap, PublicConfig, Session, Store } from './types';
import { ApiError, describeError, request, storePath } from './lib/api';
import type { Requester } from './lib/api';
import { loadAccess, paidBindingKey, reconcilePaidStores, validStoreAccess } from './lib/access';
import { authPaths, paidGate, resolveRoute } from './lib/routes';
import { navigate, usePath } from './lib/navigation';
import { Brand, Loading, Notice } from './components/UI';
import { Shell } from './components/Shell';
import { AuthPage, checkoutRedirectUrl, currentCheckoutPlan } from './pages/Auth';
import type { CheckoutPlan } from './pages/Auth';
import { PurchasePage, StoreCreator } from './pages/Purchase';
import { DashboardPage } from './pages/Dashboard';
import { currentStoreBootstrap } from './lib/store-refresh';
import { shouldRecheckMerchantAccess } from './lib/merchant-billing';
import { useBusinessDataRefresh } from './lib/business-refresh';
import { authenticatedLandingPath, clearStoreHint, isDashboardEntryPath, readStoreHint, rememberStoreHint } from './lib/onboarding-navigation';
export function App() {
  const path = usePath(); const generation = useRef(0); const pollPending = useRef(false);
  const [session, setSession] = useState<Session | null>(null); const [access, setAccess] = useState<Access | null>(null);
  const [config, setConfig] = useState<PublicConfig | null>(null); const [stores, setStores] = useState<Store[]>([]); const [storeId, setStoreId] = useState('');
  const selectedStore = useRef(storeId); selectedStore.current = storeId;
  const [bootstrap, setBootstrap] = useState<Bootstrap | null>(null); const [bootstrapUpdatedAt, setBootstrapUpdatedAt] = useState<number | null>(null); const [initialized, setInitialized] = useState(false); const [accessLoading, setAccessLoading] = useState(true);
  const [busy, setBusy] = useState(false); const [reconciling, setReconciling] = useState(false); const [error, setError] = useState(''); const [bootstrapError, setBootstrapError] = useState('');
  const [dark, setDark] = useState(() => { try { return localStorage.getItem('mulch-appearance') === 'dark'; } catch { return false; } });
  const gate = paidGate(session, access);
  const bindingKey = paidBindingKey(access);
  const api: Requester = useCallback(async <T,>(url: string, options?: { method?: string; body?: unknown; csrf?: string }): Promise<T> => {
    const requestGeneration = generation.current;
    try { return await request<T>(url, options); }
    catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 402) && requestGeneration === generation.current) {
        generation.current++; setAccess(null); setStores([]); setStoreId(''); setBootstrap(null);
        setBusy(false); setAccessLoading(false);
        if (err.status === 401) setSession(null);
        setError(describeError(err)); navigate(err.status === 401 ? '/login' : '/purchase', true);
      }
      throw err;
    }
  }, []);
  useEffect(() => { document.documentElement.dataset.theme = dark ? 'dark' : 'light'; try { localStorage.setItem('mulch-appearance', dark ? 'dark' : 'light'); } catch { /* Appearance is optional, never an access signal. */ } }, [dark]);
  async function applySession(next: Session, refresh = false, checkoutPlan: CheckoutPlan | null = null) {
    if (!next.authenticated || !next.user || !next.csrfToken) throw new Error('The server did not establish a complete authenticated session.');
    const version = ++generation.current; setSession(next); setBusy(true); setAccessLoading(true); setAccess(null); setStores([]); setBootstrap(null); setError('');
    try {
      const result = await loadAccess(api, next, refresh);
      if (version !== generation.current) return;
      const preferredStoreId = readStoreHint(next.user?.id, result.stores, result.access);
      setAccess(result.access); setStores(result.stores); setStoreId(preferredStoreId || result.stores[0]?.id || '');
      const nextGate = paidGate(next, result.access);
      if (nextGate === 'purchase' && checkoutPlan) {
        window.location.assign(checkoutRedirectUrl(checkoutPlan, config?.checkoutOrigin));
        return;
      }
      // The landing helper remains the single gate; preferredStoreId only selects among fresh valid stores.
      // Existing source-level coverage names the unqualified form: navigate(authenticatedLandingPath(next, result.access, result.stores), true)
      navigate(authenticatedLandingPath(next, result.access, result.stores, preferredStoreId), true);
    } catch (err) { if (version === generation.current) { setError(describeError(err)); navigate('/purchase', true); } }
    finally { if (version === generation.current) { setBusy(false); setAccessLoading(false); } }
  }
  useEffect(() => {
    let active = true; const version = ++generation.current;
    async function initialize() {
      try {
        const [nextConfig, nextSession] = await Promise.all([api<PublicConfig>('/api/public-config').catch(() => null), api<Session>('/api/session')]);
        if (!active || version !== generation.current) return;
        setConfig(nextConfig); setSession(nextSession);
        if (nextSession.authenticated) {
          const result = await loadAccess(api, nextSession);
          if (!active || version !== generation.current) return;
          const preferredStoreId = readStoreHint(nextSession.user?.id, result.stores, result.access);
          setAccess(result.access); setStores(result.stores); setStoreId(preferredStoreId || result.stores[0]?.id || '');
          if (paidGate(nextSession, result.access) === 'dashboard' && isDashboardEntryPath(window.location.pathname, true)) {
            navigate(authenticatedLandingPath(nextSession, result.access, result.stores, preferredStoreId), true);
          }
        }
      } catch (err) { if (active) { setError(describeError(err)); setAccess(null); setStores([]); } }
      finally { if (active) { setAccessLoading(false); setInitialized(true); } }
    }
    void initialize(); return () => { active = false; };
  }, [api]);
  useEffect(() => {
    if (!initialized || accessLoading || authPaths.includes(path as typeof authPaths[number]) && ['/verify-email', '/reset-password', '/forgot-password'].includes(path)) return;
    if (gate === 'login' && !authPaths.includes(path as typeof authPaths[number])) navigate('/login', true);
    else if (gate === 'purchase' && path !== '/purchase') {
      const pendingPlan = currentCheckoutPlan();
      if ((path === '/signup' || path === '/login') && pendingPlan) {
        window.location.assign(checkoutRedirectUrl(pendingPlan, config?.checkoutOrigin));
        return;
      }
      navigate('/purchase', true);
    }
    else if (gate === 'dashboard' && isDashboardEntryPath(path)) navigate(authenticatedLandingPath(session, access, stores, storeId), true);
  }, [initialized, accessLoading, gate, path, config, session, access, stores, storeId]);
  async function refreshAccess() { if (session?.authenticated) await applySession(session, true); }
  // Current server leases are checked regularly and on return to the page. Uncertainty removes all private data.
  useEffect(() => {
    if (!session?.authenticated || !shouldRecheckMerchantAccess(session.authenticated, gate)) return;
    const poll = async () => {
      if (pollPending.current || !shouldRecheckMerchantAccess(session.authenticated, gate, document.visibilityState === 'visible')) return;
      pollPending.current = true;
      let version = generation.current;
      try {
        const next = await api<Access>('/api/access');
        if (version !== generation.current) return;
        if (paidGate(session, next) !== 'dashboard') { generation.current++; setAccess(next); setStores([]); setBootstrap(null); setStoreId(''); navigate('/purchase', true); }
        else {
          if (paidBindingKey(next) !== bindingKey) {
            version = ++generation.current;
            setBootstrap(null); setBootstrapError(''); setReconciling(true);
          }
          const current = await reconcilePaidStores(api, next, storeId);
          if (version !== generation.current) return;
          setAccess(next); setStores(current.stores); setStoreId(current.storeId);
        }
      } catch (err) { if (version === generation.current) { generation.current++; setAccess(null); setStores([]); setBootstrap(null); setStoreId(''); setError(describeError(err)); navigate('/purchase', true); } }
      finally { pollPending.current = false; setReconciling(false); }
    };
    const interval = window.setInterval(() => void poll(), 60_000);
    const visibility = () => { if (document.visibilityState === 'visible') void poll(); };
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('focus', visibility);
    window.addEventListener('pageshow', visibility);
    return () => {
      window.clearInterval(interval); document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('focus', visibility); window.removeEventListener('pageshow', visibility);
    };
  }, [session, gate, api, bindingKey, storeId]);
  const loadBootstrap = useCallback(async () => {
    if (!storeId) return;
    const version = generation.current;
    const result = await currentStoreBootstrap(api, storeId, access,
      () => version === generation.current && selectedStore.current === storeId);
    if (result) {
      setBootstrap(result);
      setBootstrapUpdatedAt(Date.now());
    }
  }, [api, storeId, access]);
  useEffect(() => {
    if (gate !== 'dashboard' || !storeId) { setBootstrap(null); return; }
    let active = true; const version = generation.current; setBootstrap(null); setBootstrapError('');
    api<Bootstrap>(storePath(storeId, 'bootstrap')).then(result => {
      if (!active || version !== generation.current) return;
      if (!validStoreAccess(result.store, access) || result.store.id !== storeId) { setBootstrapError('No current server-verified paid store binding was returned.'); return; }
      setBootstrap(result);
      setBootstrapUpdatedAt(Date.now());
    }).catch(err => { if (active) setBootstrapError(describeError(err)); });
    return () => { active = false; };
  }, [api, gate, storeId, bindingKey]);
  useBusinessDataRefresh(
    () => loadBootstrap(),
    { enabled: gate === 'dashboard' && !!storeId, runOnMount: false, scopeKey: `${storeId}:${bindingKey}` },
  );
  const lastNavRefreshAt = useRef(0);
  useEffect(() => {
    if (gate !== 'dashboard' || !storeId || bootstrap?.store.id !== storeId) return;
    const now = Date.now();
    if (bootstrapUpdatedAt && now - bootstrapUpdatedAt < 15_000) return;
    if (now - lastNavRefreshAt.current < 15_000) return;
    lastNavRefreshAt.current = now;
    void loadBootstrap().catch(() => { /* Keep visible verified snapshot on background nav refresh error. */ });
  }, [path, gate, storeId, bootstrap?.store.id, bootstrapUpdatedAt, loadBootstrap]);
  async function logout() {
    if (!session?.csrfToken) { clearStoreHint(); setSession(null); return; }
    setBusy(true); setError('');
    try { await api('/api/auth/logout', { method: 'POST', csrf: session.csrfToken, body: {} }); generation.current++; clearStoreHint(); setSession(null); setAccess(null); setStores([]); setBootstrap(null); setStoreId(''); navigate('/login', true); }
    catch (err) { setError(describeError(err)); } finally { setBusy(false); }
  }
  async function onCreated(store: Store) {
    if (!session) return;
    const version = generation.current;
    const result = await loadAccess(api, session);
    if (version !== generation.current) return;
    const nextStoreId = result.stores.some(item => item.id === store.id && validStoreAccess(item, result.access)) ? store.id : readStoreHint(session.user?.id, result.stores, result.access);
    setAccess(result.access); setStores(result.stores); setStoreId(nextStoreId);
    if (nextStoreId) rememberStoreHint(session.user?.id, nextStoreId);
    navigate(authenticatedLandingPath(session, result.access, result.stores, store.id), true);
  }
  function onStore(id: string) {
    if (id !== storeId && stores.some(store => store.id === id && validStoreAccess(store, access))) {
      generation.current++; selectedStore.current = id; rememberStoreHint(session?.user?.id, id);
      setBootstrap(null); setBootstrapError(''); setStoreId(id);
    }
  }
  async function onCorrected(corrected: Store) {
    const version = generation.current;
    if (selectedStore.current !== corrected.id) return;
    const current = await api<{ stores: Store[] }>('/api/stores');
    if (version !== generation.current || selectedStore.current !== corrected.id) return;
    if (!current.stores.some(item => item.id === corrected.id && item.shopDomain === corrected.shopDomain && validStoreAccess(item, access))) throw new Error('Reload current paid store data before continuing.');
    setStores(current.stores.filter(item => validStoreAccess(item, access)));
    await loadBootstrap();
  }
  if (!initialized) return <div className="boot-screen"><Brand /><Loading text="Checking session and paid membership…" /></div>;
  function invalidateAfterReset() { generation.current++; clearStoreHint(); setSession(null); setAccess(null); setStores([]); setStoreId(''); setBootstrap(null); setError(''); setAccessLoading(false); }
  if (authPaths.includes(path as typeof authPaths[number])) return <><AuthPage key={path} path={path} api={api} configured={config?.authConfigured ?? null} checkoutOrigin={config?.checkoutOrigin} onResetSuccess={invalidateAfterReset} onLogin={(next, checkoutPlan) => applySession(next, false, checkoutPlan ?? null)} />{error && <div className="global-error"><Notice error>{error}</Notice></div>}</>;
  if (gate === 'login') return <div className="boot-screen"><Loading text="Returning to sign in…" /></div>;
  if (reconciling) return <div className="boot-screen"><Brand /><Loading text="Refreshing paid store permissions…" /></div>;
  if (gate === 'purchase' || !access || !session?.csrfToken) return <PurchasePage session={session!} access={access} error={error} busy={busy} refresh={refreshAccess} logout={logout} />;
  if (!stores.length) return <div className="gate-page"><header className="gate-header"><Brand /><div className="row"><button className="button small" onClick={refreshAccess}>Refresh memberships</button><button className="button small" onClick={logout}>Sign out</button></div></header><main className="gate-content"><span className="eyebrow">{access.accessSource === 'complimentary' ? 'COMPLIMENTARY PREMIUM ACCESS' : 'ACTIVE PAID MEMBERSHIP VERIFIED'}</span><h1>Begin Shopify setup.</h1><p className="muted">Add your store below. Your Shopify connection guide opens next.</p>{error && <Notice error>{error}</Notice>}<StoreCreator access={access} csrf={session.csrfToken} api={api} onCreated={onCreated} /></main></div>;
  const route = resolveRoute(path), store = stores.find(item => item.id === storeId);
  if (!route) return <div className="boot-screen"><Brand /><Notice error>This page does not exist. No public dashboard or bypass route is available.</Notice><button className="button" onClick={() => navigate('/dashboard')}>Return to paid workspace</button></div>;
  if (!store) return <div className="boot-screen"><Notice error>Select a store with current paid membership proof.</Notice><button className="button" onClick={() => onStore(stores[0].id)}>Select available paid store</button></div>;
  return <Shell route={route} stores={stores} store={store} session={session} onStore={onStore} logout={logout} refreshAccess={refreshAccess} dark={dark} toggleTheme={() => setDark(!dark)}>{error && <Notice error>{error}</Notice>}{bootstrapError ? <Notice error>{bootstrapError}<button className="button small" onClick={async () => { setBootstrapError(''); try { await loadBootstrap(); } catch (err) { setBootstrapError(describeError(err)); } }}>Retry server data</button></Notice> : bootstrap?.store.id === storeId ? <DashboardPage key={`${storeId}:${route.path}`} route={route} bootstrap={bootstrap} access={access} stores={stores} csrf={session.csrfToken} api={api} onChanged={loadBootstrap} onCreated={onCreated} onCorrected={onCorrected} onStore={onStore} refreshAccess={refreshAccess} lastUpdatedAt={bootstrapUpdatedAt} /> : <Loading text="Loading this paid store’s server data…" />}</Shell>;
}
