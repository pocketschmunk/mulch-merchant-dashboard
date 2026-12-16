import { useEffect, useMemo, useRef, useState } from 'react';
import type { ShopifyStatus } from '../types';
import { navigate } from '../lib/navigation';
import { CONNECTOR_RENDER_CODE } from '../lib/storefront-connector';
import { SHOPIFY_WALKTHROUGH_HASH, readWalkthroughProgress, shopifyWalkthroughSteps, walkthroughStorageKey, walkthroughVerified, writeWalkthroughProgress } from '../lib/shopify-walkthrough';
import type { ShopifyWalkthroughStep } from '../lib/shopify-walkthrough';
import { SHOPIFY_WALKTHROUGH_SCREENSHOTS } from '../lib/shopify-walkthrough-images';
import { Badge, Field, Notice } from './UI';

type App = NonNullable<ShopifyStatus['merchantApp']>;
function storage(): Storage | null { try { return window.sessionStorage; } catch { return null; } }
export function openShopifyWalkthrough() {
  if (typeof window === 'undefined') return;
  if (window.location.hash !== SHOPIFY_WALKTHROUGH_HASH) window.history.pushState(null, '', SHOPIFY_WALKTHROUGH_HASH);
  window.dispatchEvent(new Event('hashchange'));
}
function removeWalkthroughHash() {
  if (window.location.hash === SHOPIFY_WALKTHROUGH_HASH) window.history.replaceState(null, '', window.location.pathname + window.location.search);
}

function ScreenshotSlot({ step }: { step: ShopifyWalkthroughStep }) {
  const image = SHOPIFY_WALKTHROUGH_SCREENSHOTS[step.id];
  const [failed, setFailed] = useState(false), [expanded, setExpanded] = useState(false);
  const safe = image && /^\/onboarding\/shopify\/[a-z0-9-]+\.(png|jpe?g|webp)$/.test(image.src);
  if (!step.screenshot) return <aside className="walkthrough-reminder"><span className="eyebrow">YOUR SETUP, YOUR PACE</span><h3>One step at a time.</h3><p>You can close this guide and return to the same step in this browser tab.</p><p className="fine-print">Reading these instructions never changes connection status, publishes a theme or enables payments.</p></aside>;
  return <figure className={`walkthrough-screenshot${expanded ? ' expanded' : ''}`}>
    <span className="eyebrow">VISUAL GUIDE</span>
    {safe && !failed ? <><button type="button" className="walkthrough-image-button" aria-expanded={expanded} aria-label={expanded ? 'Reduce screenshot' : 'Enlarge screenshot'} onClick={() => setExpanded(value => !value)}><img src={image.src} alt={image.alt} onError={() => setFailed(true)} /></button><button type="button" className="link" onClick={() => setExpanded(value => !value)}>{expanded ? 'Reduce screenshot' : 'Enlarge screenshot'}</button></> : <div className="walkthrough-image-placeholder" role="img" aria-label={`Screenshot placeholder: ${step.screenshot.label}`}><span className="walkthrough-placeholder-mark" aria-hidden="true">IMAGE</span><strong>{step.screenshot.label}</strong><span>Screenshot coming soon</span></div>}
    <figcaption>{step.screenshot.caption}</figcaption>
  </figure>;
}

export function ShopifyWalkthroughDialog({ app, status, shopDomain, steps, index, onClose, onStep, onAction }: {
  app: App | null; status: ShopifyStatus | null; shopDomain: string; steps: ShopifyWalkthroughStep[]; index: number;
  onClose: () => void; onStep: (index: number) => void; onAction: (action: NonNullable<ShopifyWalkthroughStep['action']>) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null), heading = useRef<HTMLHeadingElement>(null), copyVersion = useRef(0);
  const [copied, setCopied] = useState(''), [copyError, setCopyError] = useState('');
  const step = steps[index] ?? steps[0];
  useEffect(() => {
    const node = dialog.current;
    if (!node) return;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    if (typeof node.showModal === 'function') node.showModal(); else node.setAttribute('open', '');
    return () => { copyVersion.current++; if (node.open && typeof node.close === 'function') node.close(); document.body.style.overflow = overflow; if (previousFocus?.isConnected) previousFocus.focus(); };
  }, []);
  useEffect(() => { copyVersion.current++; setCopied(''); setCopyError(''); heading.current?.focus(); }, [step.id]);
  async function copy(label: string, value: string) {
    const version = ++copyVersion.current;
    setCopied(''); setCopyError('');
    try { if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable'); await navigator.clipboard.writeText(value); if (version === copyVersion.current) setCopied(label); }
    catch { if (version === copyVersion.current) setCopyError('Automatic copying is unavailable. Select the displayed value and copy it manually.'); }
  }
  const labels = { applicationUrl: 'App URL', callbackUrl: 'Callback / redirect URL', scopes: 'Required access scopes', connectorCode: 'Liquid render code' };
  const values = { applicationUrl: app?.applicationUrl ?? '', callbackUrl: app?.callbackUrl ?? '', scopes: app?.scopes.join(', ') ?? '', connectorCode: CONNECTOR_RENDER_CODE };
  const actionLabels = { shopifyAdmin: 'Open this store’s Shopify Admin', connection: 'Open connection form', sync: 'Open sync controls', payments: 'Open Payments settings' };
  const stages = [...new Set(steps.map(item => item.stage))];
  const verification = step.verification && status?.shopDomain === shopDomain ? walkthroughVerified(step, status) : false;
  return <dialog ref={dialog} className="shopify-walkthrough" aria-modal="true" aria-labelledby="shopify-walkthrough-title" aria-describedby="shopify-walkthrough-description" onCancel={event => { event.preventDefault(); onClose(); }} onClick={event => {
    if (event.target !== event.currentTarget) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) onClose();
  }} onKeyDown={event => {
    if (event.key !== 'Tab') return;
    const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('a[href], button:not(:disabled), input:not(:disabled), [tabindex="0"]')).filter(node => node.getClientRects().length > 0);
    const first = controls[0], last = controls[controls.length - 1];
    if (!first) { event.preventDefault(); heading.current?.focus(); }
    else if (event.shiftKey && (document.activeElement === first || document.activeElement === heading.current)) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  }}>
    <header className="walkthrough-header"><div><span className="eyebrow">SHOPIFY SETUP WALKTHROUGH</span><p className="walkthrough-store">{shopDomain || 'Select your Shopify store'}</p></div><button type="button" className="button small" onClick={onClose} aria-label="Close setup walkthrough">Close</button></header>
    <div className="walkthrough-progress"><div className="row between"><span>Step {index + 1} of {steps.length}</span><span>{step.stage}</span></div><progress max={steps.length} value={index + 1} aria-label="Walkthrough reading progress" /><div className="walkthrough-stages" aria-label="Setup stages">{stages.map(stage => <span key={stage} className={stage === step.stage ? 'current' : ''} aria-current={stage === step.stage ? 'step' : undefined}>{stage}</span>)}</div></div>
    <div className="walkthrough-scroll"><div className="walkthrough-body">
      <section className="walkthrough-instructions"><h2 id="shopify-walkthrough-title" ref={heading} tabIndex={-1}>{step.title}</h2><p id="shopify-walkthrough-description" className="fine-print">Follow this step for the selected store. Back and Next only move through instructions.</p>{step.paragraphs.map((paragraph, position) => <p key={position}>{paragraph}</p>)}
        {step.fields?.map(field => <div key={field} className="walkthrough-copy"><Field label={labels[field]} hint={field === 'connectorCode' ? 'Replace the example cart form ID with the actual form ID for each cart surface. Follow the selected store ZIP’s INSTALL.md.' : 'Select and copy exactly. These values are not login credentials.'}>{field === 'connectorCode' ? <pre><code>{values[field]}</code></pre> : <input readOnly autoComplete="off" value={values[field]} placeholder={`${labels[field]} unavailable`} onFocus={event => event.currentTarget.select()} />}</Field><button type="button" className="button small" disabled={!values[field]} onClick={() => { void copy(labels[field], values[field]); }}>{copied === labels[field] ? 'Copied' : `Copy ${labels[field]}`}</button></div>)}
        {copied && <p className="fine-print" role="status">{copied} copied.</p>}{copyError && <Notice error>{copyError}</Notice>}
        {step.tip && <Notice>{step.tip}</Notice>}
        {step.verification && <div className="walkthrough-verification"><Badge tone={verification ? 'good' : 'warn'}>{verification ? (step.verification === 'connection' ? 'Server confirms Shopify connection' : 'Server confirms read-only sync') : 'Not verified by current server status'}</Badge><p className="fine-print">{verification ? 'This evidence is separate from store review and payment activation.' : 'Use the existing controls, then refresh status. Reading this step is not verification.'}</p></div>}
        {step.action && (step.action !== 'shopifyAdmin' || /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shopDomain)) && <button type="button" className="button primary" onClick={() => onAction(step.action!)}>{actionLabels[step.action]}</button>}
      </section><ScreenshotSlot key={step.id} step={step} />
    </div></div>
    <footer className="walkthrough-footer"><span className="fine-print">Instructions only. No automatic changes.</span><div className="row"><button type="button" className="button" disabled={index === 0} onClick={() => onStep(index - 1)}>Back</button>{index < steps.length - 1 ? <button type="button" className="button primary" onClick={() => onStep(index + 1)}>Next</button> : <button type="button" className="button primary" onClick={onClose}>Close walkthrough</button>}</div></footer>
  </dialog>;
}

export function ShopifySetupWalkthrough({ app, status = null, shopDomain = '', storeId = '' }: { app: App | null; status?: ShopifyStatus | null; shopDomain?: string; storeId?: string }) {
  const steps = useMemo(() => shopifyWalkthroughSteps(app), [app?.saved, app?.scopes.join(',')]);
  const key = walkthroughStorageKey(storeId || shopDomain, shopDomain);
  const [state, setState] = useState({ key, index: 0, open: false, loaded: false });
  const current = state.key === key ? state : { key, index: 0, open: false, loaded: false };
  useEffect(() => {
    const restore = readWalkthroughProgress(storage(), key, steps);
    const index = Math.max(0, steps.findIndex(step => step.id === restore?.stepId));
    setState({ key, index, open: window.location.hash === SHOPIFY_WALKTHROUGH_HASH || restore?.open === true, loaded: true });
    const listener = () => {
      if (window.location.hash !== SHOPIFY_WALKTHROUGH_HASH) { setState(previous => previous.key === key ? { ...previous, open: false } : previous); return; }
      setState(previous => ({ key, index: previous.key === key ? previous.index : index, open: true, loaded: true }));
    };
    window.addEventListener('hashchange', listener); window.addEventListener('popstate', listener);
    return () => { window.removeEventListener('hashchange', listener); window.removeEventListener('popstate', listener); };
  }, [key, steps]);
  useEffect(() => { if (current.loaded) writeWalkthroughProgress(storage(), key, steps[current.index]?.id ?? steps[0].id, current.open, steps); }, [key, steps, current.index, current.open, current.loaded]);
  function close() { setState(previous => ({ ...previous, open: false })); removeWalkthroughHash(); }
  function action(value: NonNullable<ShopifyWalkthroughStep['action']>) {
    if (value === 'shopifyAdmin') { if (/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shopDomain)) window.open(`https://${shopDomain}/admin`, '_blank', 'noopener,noreferrer'); return; }
    writeWalkthroughProgress(storage(), key, steps[current.index]?.id ?? steps[0].id, false, steps);
    close();
    if (value === 'payments') { navigate('/dashboard/settings/payments'); return; }
    requestAnimationFrame(() => { const form = document.getElementById('shopify-connection'); form?.scrollIntoView({ block: 'center', behavior: 'auto' }); const target = value === 'sync' ? form?.querySelector<HTMLButtonElement>('button[data-shopify-sync]') : form?.querySelector<HTMLElement>('button:not(:disabled), input:not([readonly]):not(:disabled)'); target?.focus(); });
  }
  return <section id="shopify-app-setup" className="walkthrough-entry" aria-label="Shopify setup instructions"><div><h3>Set up your store, one step at a time</h3><p className="fine-print">A guided walkthrough from Shopify connection to manual theme installation and review.</p></div><a className="button" href={SHOPIFY_WALKTHROUGH_HASH} aria-haspopup="dialog" onClick={event => { event.preventDefault(); openShopifyWalkthrough(); }}>{current.loaded && current.index > 0 ? 'Resume instructions' : 'Get instructions'}</a>{current.open && <ShopifyWalkthroughDialog key={key} app={app} status={status} shopDomain={shopDomain} steps={steps} index={current.index} onClose={close} onStep={index => setState(previous => ({ ...previous, index: Math.max(0, Math.min(index, steps.length - 1)) }))} onAction={action} />}</section>;
}
