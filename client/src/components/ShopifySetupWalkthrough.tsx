import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { ShopifyStatus } from '../types';
import { navigate } from '../lib/navigation';
import { canSyncShopify } from '../lib/shopify';
import { checkoutLoaderScriptTag } from '../lib/storefront-connector';
import { SHOPIFY_WALKTHROUGH_HASH, readWalkthroughProgress, shopifyWalkthroughSteps, shopifyWizardPages, shopifyWizardOpenRequested, shopifyWizardResumeIndex, shopifyWizardStepId, walkthroughStorageKey, walkthroughVerified, writeWalkthroughProgress } from '../lib/shopify-walkthrough';
import type { ShopifyWalkthroughStep, ShopifyWizardPage } from '../lib/shopify-walkthrough';
import { SHOPIFY_WALKTHROUGH_SCREENSHOTS } from '../lib/shopify-walkthrough-images';
import { Badge, Field, Notice } from './UI';
import { shopifyOrderAccessDescription } from '../lib/shopify-access';

type App = NonNullable<ShopifyStatus['merchantApp']>;
export interface ShopifyWizardControls {
  connectionContent?: ReactNode;
  paymentsContent?: ReactNode;
  reviewContent?: ReactNode;
  embedContent?: ReactNode;
  storefrontContent?: ReactNode;
  /** Initial store-scoped request only; valid saved progress, including closed, takes precedence. */
  autoOpen?: boolean;
  onRefresh?: () => void;
  onSync?: () => void;
  busy?: boolean;
  error?: string;
  message?: string;
  onOpenChange?: (open: boolean) => void;
  onStartConnection?: () => void;
  /** Hide only the settings entry, never the modal or its inline controls. */
  hiddenEntry?: boolean;
  /** A user close, not effect cleanup or reading progress. */
  onClosed?: () => void;
}
function storage(): Storage | null { try { return window.sessionStorage; } catch { return null; } }
export function openShopifyWalkthrough() {
  if (typeof window === 'undefined') return;
  if (window.location.hash !== SHOPIFY_WALKTHROUGH_HASH) window.history.pushState(null, '', SHOPIFY_WALKTHROUGH_HASH);
  window.dispatchEvent(new Event('hashchange'));
}
function removeWalkthroughHash() {
  if (window.location.hash === SHOPIFY_WALKTHROUGH_HASH) window.history.replaceState(null, '', window.location.pathname + window.location.search);
}
const SHOP_DOMAIN = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;
/** Link support emails inside plain-text instructions; everything else stays text. */
function withEmailLinks(text: string): ReactNode[] {
  return text.split(/([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,})/i).map((part, position) =>
    /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}$/i.test(part) ? <a key={position} href={`mailto:${part}`}>{part}</a> : part);
}

function ScreenshotSlot({ step }: { step: ShopifyWalkthroughStep }) {
  const image = SHOPIFY_WALKTHROUGH_SCREENSHOTS[step.id];
  const [failed, setFailed] = useState(false), [expanded, setExpanded] = useState(false);
  const safe = image && /^\/onboarding\/shopify\/[a-z0-9-]+\.(png|jpe?g|webp)$/.test(image.src);
  if (!step.screenshot) return <aside className="walkthrough-reminder"><span className="eyebrow">TIP</span><h3>Close this guide anytime.</h3><p>Mulch saves your place in this browser tab, so you can pick up where you left off.</p></aside>;
  return <figure className={`walkthrough-screenshot${expanded ? ' expanded' : ''}`}>
    <span className="eyebrow">VISUAL GUIDE</span>
    {safe && !failed ? <><button type="button" className="walkthrough-image-button" aria-expanded={expanded} aria-label={expanded ? 'Reduce screenshot' : 'Enlarge screenshot'} onClick={() => setExpanded(value => !value)}><img src={image.src} alt={image.alt} onError={() => setFailed(true)} /></button><button type="button" className="link" onClick={() => setExpanded(value => !value)}>{expanded ? 'Reduce screenshot' : 'Enlarge screenshot'}</button></> : <div className="walkthrough-image-placeholder" role="img" aria-label={`Screenshot placeholder: ${step.screenshot.label}`}><span className="walkthrough-placeholder-mark" aria-hidden="true">IMAGE</span><strong>{step.screenshot.label}</strong><span>Screenshot coming soon</span></div>}
    <figcaption>{step.screenshot.caption}</figcaption>
  </figure>;
}

/** Defaults to the original detail dialog for existing consumers and SSR tests. */
export function ShopifyWalkthroughDialog({ app, status, shopDomain, storeId = '', steps, pages, wizard = false, index, onClose, onStep, onAction, connectionContent, paymentsContent, reviewContent, onRefresh, onSync, busy = false, error = '', message = '', onStartConnection }: {
  app: App | null; status: ShopifyStatus | null; shopDomain: string; storeId?: string; steps: ShopifyWalkthroughStep[]; index: number;
  pages?: ShopifyWizardPage[]; wizard?: boolean;
  onClose: () => void; onStep: (index: number) => void; onAction: (action: NonNullable<ShopifyWalkthroughStep['action']>) => void;
} & ShopifyWizardControls) {
  const dialog = useRef<HTMLDialogElement>(null), heading = useRef<HTMLHeadingElement>(null), copyVersion = useRef(0);
  const [copied, setCopied] = useState(''), [copyError, setCopyError] = useState('');
  const isWizard = wizard || pages !== undefined, activeSteps = pages ?? (wizard ? shopifyWizardPages(app) : steps);
  const boundedIndex = Number.isInteger(index) ? Math.max(0, Math.min(index, activeSteps.length - 1)) : 0;
  const step = activeSteps[boundedIndex], page = isWizard ? step as ShopifyWizardPage | undefined : undefined;
  const storefrontScreenshot = page?.sections?.some(section => section.id === 'storefront-connector') ? page.tasks.find(task => task.id === 'replace-checkout-controls') : undefined;
  const scriptOrigin = app?.applicationUrl || (typeof window !== 'undefined' && window.location.protocol === 'https:' ? window.location.origin : '');
  const checkoutScript = checkoutLoaderScriptTag(scriptOrigin, storeId, shopDomain);
  const copyScope = `${storeId}:${shopDomain}:${step?.id}:${app?.applicationUrl}:${app?.callbackUrl}:${app?.scopes.join(',')}:${checkoutScript}`;
  const previousCopyScope = useRef(copyScope);
  // Invalidate during render, before a pending clipboard promise can race effect cleanup.
  if (previousCopyScope.current !== copyScope) { copyVersion.current++; previousCopyScope.current = copyScope; }
  useEffect(() => {
    const node = dialog.current;
    if (!node) return;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    if (typeof node.showModal === 'function') node.showModal(); else node.setAttribute('open', '');
    return () => { copyVersion.current++; if (node.open && typeof node.close === 'function') node.close(); document.body.style.overflow = overflow; if (previousFocus?.isConnected) previousFocus.focus(); };
  }, []);
  useEffect(() => { copyVersion.current++; setCopied(''); setCopyError(''); heading.current?.focus(); }, [copyScope]);
  async function copy(label: string, value: string) {
    const version = ++copyVersion.current;
    setCopied(''); setCopyError('');
    try { if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable'); await navigator.clipboard.writeText(value); if (version === copyVersion.current) setCopied(label); }
    catch { if (version === copyVersion.current) setCopyError('Automatic copying is unavailable. Select the displayed value and copy it manually.'); }
  }
  function move(next: number) { if (Number.isInteger(next) && next >= 0 && next < activeSteps.length) onStep(next); }
  const labels = { applicationUrl: 'App URL', callbackUrl: 'Callback / redirect URL', scopes: 'Required access scopes', checkoutScript: 'Checkout script' };
  const values = { applicationUrl: app?.applicationUrl ?? '', callbackUrl: app?.callbackUrl ?? '', scopes: app?.scopes.join(', ') ?? '', checkoutScript };
  const actionLabels = { shopifyAdmin: 'Open this store’s Shopify Admin', connection: 'Open connection form', sync: 'Open sync controls', payments: 'Open Payments settings' };
  function fields(items: ShopifyWalkthroughStep['fields']) {
    return items?.map(field => <div key={field} className="walkthrough-copy"><Field label={labels[field]}>{field === 'checkoutScript' ? <pre><code>{values[field] || `${labels[field]} unavailable`}</code></pre> : <input readOnly autoComplete="off" value={values[field]} placeholder={`${labels[field]} unavailable`} onFocus={event => event.currentTarget.select()} />}</Field><button type="button" className="button small" disabled={!values[field]} onClick={() => { void copy(labels[field], values[field]); }}>{copied === labels[field] ? 'Copied' : `Copy ${labels[field]}`}</button></div>);
  }
  if (!step) return null;
  const stages = [...new Set(activeSteps.map(item => item.stage))], boundStatus = status?.shopDomain === shopDomain ? status : null;
  const verification = step.verification ? walkthroughVerified(step, boundStatus) : false;
  const validConnection = walkthroughVerified({ ...step, verification: 'connection' }, boundStatus);
  const validShop = SHOP_DOMAIN.test(shopDomain);
  const hasConnection = connectionContent !== undefined && connectionContent !== null, hasPayments = paymentsContent !== undefined && paymentsContent !== null, hasReview = reviewContent !== undefined && reviewContent !== null;
  // Route-changing fallbacks belong to the legacy detail dialog, not the inline wizard.
  const showAction = step.action && !isWizard;
  function connectionControls() {
    return <>{hasConnection ? connectionContent : onStartConnection && <button type="button" className="button primary" disabled={busy} onClick={onStartConnection}>Connect Shopify</button>}{onRefresh && <button type="button" className="button" disabled={busy} onClick={onRefresh}>Refresh status</button>}</>;
  }
  function themeLinks() {
    return validShop && <div className="row wrap walkthrough-shopify-links"><a className="button primary" href={`https://${shopDomain}/admin/online_store/themes`} target="_blank" rel="noopener noreferrer">Open Online Store → Themes</a><button type="button" className="button" onClick={() => onAction('shopifyAdmin')}>Open Shopify Admin</button></div>;
  }
  return <dialog ref={dialog} className="shopify-walkthrough" aria-modal="true" aria-labelledby="shopify-walkthrough-title" aria-describedby={isWizard ? undefined : 'shopify-walkthrough-description'} onCancel={event => { event.preventDefault(); onClose(); }} onClick={event => {
    if (event.target !== event.currentTarget) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) onClose();
  }} onKeyDown={event => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); return; }
    if (event.key !== 'Tab') return;
    const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex="0"]')).filter(node => node.getClientRects().length > 0 && node.tabIndex >= 0 && !node.closest('[inert], [hidden]'));
    const first = controls[0], last = controls[controls.length - 1];
    if (!first) { event.preventDefault(); heading.current?.focus(); }
    else if (event.shiftKey && (document.activeElement === first || document.activeElement === heading.current)) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && (document.activeElement === last || !event.currentTarget.contains(document.activeElement))) { event.preventDefault(); first.focus(); }
  }}>
    <header className="walkthrough-header"><div><span className="eyebrow">{isWizard ? 'SHOPIFY SETUP' : 'SHOPIFY SETUP WALKTHROUGH'}</span><p className="walkthrough-store">{shopDomain || 'Select your Shopify store'}</p></div><button type="button" className="button small" onClick={onClose} aria-label="Close setup walkthrough">Close</button></header>
    <div className="walkthrough-progress"><div className="row between"><span>{isWizard ? 'Page' : 'Step'} {boundedIndex + 1} of {activeSteps.length}</span><span>{step.stage}</span></div><progress max={activeSteps.length} value={boundedIndex + 1} aria-label="Walkthrough reading progress" /><div className="walkthrough-stages" aria-label="Setup stages">{stages.map(stage => <span key={stage} className={stage === step.stage ? 'current' : ''} aria-current={stage === step.stage ? 'step' : undefined}>{stage}</span>)}</div></div>
    <div className="walkthrough-scroll"><div className="walkthrough-body" style={isWizard ? { gridTemplateColumns: 'minmax(0, 1fr)' } : undefined}>
      <section className="walkthrough-instructions"><h2 id="shopify-walkthrough-title" ref={heading} tabIndex={-1}>{step.title}</h2>{!isWizard && <p id="shopify-walkthrough-description" className="fine-print">Follow this step for the selected store. Back and Next only move through instructions.</p>}{step.paragraphs.map((paragraph, position) => <p key={position}>{paragraph}</p>)}
        {step.steps && <ol className="walkthrough-checklist">{step.steps.map((item, position) => <li key={position}>{withEmailLinks(item)}</li>)}</ol>}
        {error && <Notice error>{error}</Notice>}{message && <Notice>{message}</Notice>}
        {page?.sections?.map(section => <section key={section.id} data-wizard-section={section.id} aria-label={section.title}>
          <h3>{section.title}</h3>
          {section.steps.length > 0 && <ol className="walkthrough-checklist">{section.steps.map((item, position) => <li key={position}>{withEmailLinks(item)}</li>)}</ol>}
          {section.id === 'storefront-connector'
            ? <fieldset disabled={busy || !validConnection} style={{ border: 0, padding: 0, margin: '12px 0 0' }}><legend className="sr-only">Copy this store’s checkout script</legend>{fields(section.fields)}</fieldset>
            : fields(section.fields)}
          {section.id === 'app-configuration' && validShop && <button type="button" className="button" onClick={() => onAction('shopifyAdmin')}>Open this store’s Shopify Admin</button>}
          {section.id === 'shopify-connection' && <><Badge tone={validConnection ? 'good' : 'warn'}>{validConnection ? 'Connected' : 'Not connected'}</Badge>{connectionControls()}</>}
          {section.id === 'storefront-connector' && <>{!validConnection && <p className="fine-print">Connect Shopify above, then copy this store’s checkout script.</p>}{themeLinks()}{storefrontScreenshot && <ScreenshotSlot key={storefrontScreenshot.id} step={storefrontScreenshot} />}</>}
        </section>)}
        {fields(page?.sections || isWizard && step.id === 'install-storefront' ? undefined : step.fields)}
        {copied && <p className="fine-print" role="status">{copied} copied.</p>}{copyError && <Notice error>{copyError}</Notice>}
        {step.tip && <Notice>{step.tip}</Notice>}
        {step.verification && !page?.sections && <div className="walkthrough-verification"><Badge tone={verification ? 'good' : 'warn'}>{(isWizard
          ? verification ? (step.verification === 'connection' ? 'Connected' : 'Imported') : (step.verification === 'connection' ? 'Not connected' : 'Not imported')
          : verification ? (step.verification === 'connection' ? 'Server confirms Shopify connection' : 'Server confirms read-only sync') : 'Not verified by current server status')}</Badge>{!isWizard && <p className="fine-print">{verification ? 'This evidence is separate from store review and payment activation.' : 'Use the existing controls, then refresh status. Reading this step is not verification.'}</p>}</div>}
        {isWizard && step.id === 'connect-shopify' && connectionControls()}
        {isWizard && step.id === 'sync-snapshots' && <>
          <div className="row wrap"><button type="button" className="button" disabled={busy || !onRefresh} onClick={onRefresh}>Refresh status</button><button type="button" className="button primary" data-shopify-sync="true" disabled={!onSync || !validConnection || !canSyncShopify(boundStatus, busy)} onClick={onSync}>Sync now</button></div>
          <Notice>Order data access: {shopifyOrderAccessDescription(boundStatus)}</Notice>
          {boundStatus && <div className="readiness-list" aria-label="Current server sync evidence"><div className="data-row"><span>Sync state</span><span>{boundStatus.sync.state}</span></div><div className="data-row"><span>Last synced at</span><span>{boundStatus.sync.lastSyncedAt ?? 'Never synced'}</span></div><div className="data-row"><span>Product snapshots</span><span>{boundStatus.sync.products}</span></div><div className="data-row"><span>Order snapshots</span><span>{boundStatus.sync.orders}</span></div>{boundStatus.sync.truncated === true && <Notice>Coverage is partial; this is not a complete import.</Notice>}{boundStatus.sync.message && <Notice>{boundStatus.sync.message}</Notice>}</div>}
        </>}
        {isWizard && step.id === 'connect-payments' && hasPayments && paymentsContent}
        {isWizard && step.id === 'review-store' && hasReview && reviewContent}
        {isWizard && step.id === 'install-storefront' && themeLinks()}
        {showAction && (step.action !== 'shopifyAdmin' || validShop) && <button type="button" className="button primary" onClick={() => onAction(step.action!)}>{actionLabels[step.action!]}</button>}
        {page && <details key={page.id} className="walkthrough-task-references"><summary>Task references ({page.tasks.length})</summary>{page.tasks.map(task => <section key={task.id} data-walkthrough-task={task.id}><h3>{task.title}</h3>{task.paragraphs.map((paragraph, position) => <p key={position}>{paragraph}</p>)}{task.tip && <Notice>{task.tip}</Notice>}{task.fields?.includes('checkoutScript') && fields(task.fields)}{task.screenshot && task.id !== storefrontScreenshot?.id && <ScreenshotSlot key={task.id} step={task} />}</section>)}</details>}
      </section>{!isWizard && <ScreenshotSlot key={step.id} step={step} />}
    </div></div>
    <footer className="walkthrough-footer"><div className="row"><button type="button" className="button" disabled={boundedIndex === 0} onClick={() => move(boundedIndex - 1)}>Back</button>{boundedIndex < activeSteps.length - 1 ? <button type="button" className={isWizard ? 'button' : 'button primary'} onClick={() => move(boundedIndex + 1)}>Next</button> : <button type="button" className="button primary" onClick={onClose}>Close walkthrough</button>}</div></footer>
  </dialog>;
}

type WizardState = { key: string; index: number; stepId: string; open: boolean; loaded: boolean; explicit: boolean };
export function ShopifySetupWalkthrough({ app, status = null, shopDomain = '', storeId = '', onOpenChange, autoOpen = false, hiddenEntry = false, onClosed, ...controls }: { app: App | null; status?: ShopifyStatus | null; shopDomain?: string; storeId?: string } & ShopifyWizardControls) {
  const steps = useMemo(() => shopifyWalkthroughSteps(app), [app?.saved, app?.scopes.join(',')]);
  const pages = useMemo(() => shopifyWizardPages(app), [app?.saved, app?.scopes.join(',')]);
  const key = walkthroughStorageKey(storeId || shopDomain, shopDomain);
  // Invalid persistence contexts must not share live UI state either.
  const context = `${storeId}:${shopDomain}`;
  const initial: WizardState = { key: context, index: 0, stepId: 'confirm-store', open: false, loaded: false, explicit: false };
  const [state, setState] = useState<WizardState>(initial), current = state.key === context ? state : initial;
  const latest = useRef({ steps, pages, status, shopDomain, onOpenChange, autoOpen });
  latest.current = { steps, pages, status, shopDomain, onOpenChange, autoOpen };
  useEffect(() => {
    const now = latest.current, restore = readWalkthroughProgress(storage(), key, now.steps);
    const index = shopifyWizardResumeIndex(now.pages, now.status, now.shopDomain, restore);
    const stepId = shopifyWizardStepId(now.pages, index, restore?.stepId) ?? 'confirm-store';
    const open = shopifyWizardOpenRequested(restore, window.location.hash === SHOPIFY_WALKTHROUGH_HASH, now.autoOpen);
    now.onOpenChange?.(open);
    setState({ key: context, index, stepId, open, loaded: true, explicit: false });
    const listener = () => {
      const open = window.location.hash === SHOPIFY_WALKTHROUGH_HASH;
      latest.current.onOpenChange?.(open);
      setState(previous => previous.key === context ? { ...previous, open } : previous);
    };
    window.addEventListener('hashchange', listener); window.addEventListener('popstate', listener);
    return () => { window.removeEventListener('hashchange', listener); window.removeEventListener('popstate', listener); latest.current.onOpenChange?.(false); };
    // Reinitialize only for a different store, never for status/credential readiness changes.
  }, [context, key]);
  useEffect(() => {
    setState(previous => {
      if (previous.key !== context || !previous.loaded || previous.explicit) return previous;
      const index = shopifyWizardResumeIndex(pages, status, shopDomain, { version: 1, stepId: previous.stepId, open: previous.open });
      if (index <= previous.index) return previous;
      return { ...previous, index, stepId: shopifyWizardStepId(pages, index) ?? previous.stepId };
    });
  }, [context, pages, status, shopDomain]);
  useEffect(() => { if (current.loaded) writeWalkthroughProgress(storage(), key, shopifyWizardStepId(pages, current.index, current.stepId) ?? '', current.open, steps); }, [key, steps, pages, current.index, current.stepId, current.open, current.loaded]);
  function close() {
    writeWalkthroughProgress(storage(), key, shopifyWizardStepId(pages, current.index, current.stepId) ?? '', false, steps);
    onOpenChange?.(false); setState(previous => ({ ...previous, open: false })); removeWalkthroughHash();
    onClosed?.();
  }
  function move(index: number) {
    if (!Number.isInteger(index) || index < 0 || index >= pages.length) return;
    setState(previous => ({ ...previous, index, stepId: shopifyWizardStepId(pages, index) ?? previous.stepId, explicit: true }));
  }
  function action(value: NonNullable<ShopifyWalkthroughStep['action']>) {
    if (value === 'shopifyAdmin') { if (/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shopDomain)) window.open(`https://${shopDomain}/admin`, '_blank', 'noopener,noreferrer'); return; }
    writeWalkthroughProgress(storage(), key, shopifyWizardStepId(pages, current.index, current.stepId) ?? '', false, steps);
    close();
    if (value === 'payments') { navigate('/dashboard/settings/payments'); return; }
    requestAnimationFrame(() => { const form = document.getElementById('shopify-connection'); form?.scrollIntoView({ block: 'center', behavior: 'auto' }); const target = value === 'sync' ? form?.querySelector<HTMLButtonElement>('button[data-shopify-sync]') : form?.querySelector<HTMLElement>('button:not(:disabled), input:not([readonly]):not(:disabled)'); target?.focus(); });
  }
  const popup = current.open && <ShopifyWalkthroughDialog key={context} app={app} status={status} shopDomain={shopDomain} storeId={storeId} steps={steps} pages={pages} index={current.index} onClose={close} onStep={move} onAction={action} {...controls} />;
  if (hiddenEntry) return popup;
  return <section id="shopify-app-setup" className="walkthrough-entry" aria-label="Shopify setup instructions"><div><h3>Shopify setup</h3><p className="fine-print">{pages.length} pages</p></div><a className="button" href={SHOPIFY_WALKTHROUGH_HASH} aria-haspopup="dialog" onClick={event => { event.preventDefault(); openShopifyWalkthrough(); }}>{current.loaded && current.index > 0 ? 'Resume instructions' : 'Get instructions'}</a>{popup}</section>;
}
