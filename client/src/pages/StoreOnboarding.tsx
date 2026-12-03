import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Field, Loading, Notice, Panel } from '../components/UI';
import { describeError, storePath } from '../lib/api';
import type { Requester } from '../lib/api';
import type { Store } from '../types';

export type StoreOnboardingState = {
  canCorrectDomain: boolean; shopDomain: string; reason: string; message: string;
};
export async function loadStoreOnboarding(api: Requester, store: Store, isCurrent = () => true): Promise<StoreOnboardingState | null> {
  if (!isCurrent()) return null;
  const value = await api<StoreOnboardingState>(storePath(store.id, 'onboarding'));
  if (!isCurrent()) return null;
  if (!value || value.shopDomain !== store.shopDomain || typeof value.canCorrectDomain !== 'boolean'
    || typeof value.reason !== 'string' || typeof value.message !== 'string') {
    throw new Error('The server did not confirm eligibility for the selected store. Refresh correction eligibility.');
  }
  return value;
}
export async function submitDomainCorrection(api: Requester, store: Store, state: StoreOnboardingState, csrf: string, next: string, confirmed: boolean, isCurrent = () => true): Promise<Store | null> {
  if (!isCurrent()) return null;
  if (!state.canCorrectDomain || state.shopDomain !== store.shopDomain || !confirmed || !next.trim() || next.trim().toLowerCase() === state.shopDomain) {
    throw new Error('Reload the server eligibility and explicitly confirm a different corrected domain.');
  }
  const result = await api<{ store: Store }>(storePath(store.id, 'onboarding/correct-domain'), {
    method: 'POST', csrf, body: { expectedShopDomain: state.shopDomain, shopDomain: next.trim(), confirmed: true },
  });
  if (!isCurrent()) return null;
  // Never invent a local plan/binding, or accept a correction that changes either.
  if (!result?.store || result.store.id !== store.id || result.store.shopDomain !== next.trim().toLowerCase()
    || result.store.plan !== store.plan || result.store.country !== store.country || result.store.planStatus !== store.planStatus) {
    throw new Error('The server did not confirm the corrected store. Reload its current data.');
  }
  return result.store;
}

export function StoreOnboardingPanel({ state, next, confirmed, busy = false, error = '', message = '', onNext, onConfirmed, onSubmit, onRefresh }: {
  state: StoreOnboardingState | null; next: string; confirmed: boolean; busy?: boolean; error?: string; message?: string;
  onNext: (value: string) => void; onConfirmed: (value: boolean) => void;
  onSubmit: (event: FormEvent) => void; onRefresh: () => void;
}) {
  return <Panel title="Correct an initial store-domain typo">
    <p className="muted">Only an unused store that has never started Shopify authorization can be corrected. This does not transfer a connected store or verify ownership. Your store ID, paid membership, plan and country stay unchanged.</p>
    {error && <Notice error>{error}</Notice>}{message && <Notice>{message}</Notice>}
    {!state ? error ? <Notice>Eligibility is unknown. Refresh it before making any correction.</Notice> : <Loading text="Checking server eligibility…" /> : <>
      <div className="data-row"><span>Current declared domain</span><strong>{state.shopDomain}</strong></div>
      <Notice>{state.message}</Notice>
      {state.canCorrectDomain && <form className="form-stack" onSubmit={onSubmit}>
        <Field label="Corrected Shopify domain" hint="Enter the exact myshopify.com domain. No custom domains or URLs.">
          <input required autoComplete="off" spellCheck={false} maxLength={77} pattern="[a-zA-Z0-9-]+\.myshopify\.com" value={next} onChange={event => { onNext(event.target.value); onConfirmed(false); }} />
        </Field>
        <label className="row"><input type="checkbox" checked={confirmed} onChange={event => onConfirmed(event.target.checked)} />I confirm this is a typo correction for the same unused store, not a different merchant or connected shop.</label>
        <button className="button primary" disabled={busy || !confirmed || !next.trim() || next.trim().toLowerCase() === state.shopDomain}>{busy ? 'Saving correction…' : 'Save corrected domain'}</button>
      </form>}
    </>}
    <button className="button small" disabled={busy} onClick={onRefresh}>Refresh correction eligibility</button>
    <p className="fine-print">If another account has already reserved the correct domain, this action cannot release it. Contact Mulch support; do not buy another plan to work around a binding problem.</p>
  </Panel>;
}

export function StoreOnboarding({ store, csrf, api, onCorrected }: { store: Store; csrf: string; api: Requester; onCorrected: (store: Store) => Promise<void> }) {
  const key = JSON.stringify([store.id, store.shopDomain, csrf]);
  const scope = useRef({ key, version: 0, active: false });
  if (scope.current.key !== key) scope.current = { key, version: 0, active: false };
  const [eligibility, setEligibility] = useState<{ key: string; value: StoreOnboardingState } | null>(null);
  const [next, setNext] = useState(''); const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [message, setMessage] = useState('');
  const state = eligibility?.key === key ? eligibility.value : null;
  useEffect(() => {
    const current = scope.current; current.active = true; const version = ++current.version;
    const isCurrent = () => current.active && scope.current === current && current.version === version;
    setEligibility(null); setNext(''); setConfirmed(false); setBusy(false); setError(''); setMessage('');
    loadStoreOnboarding(api, store, isCurrent).then(value => { if (value && isCurrent()) setEligibility({ key, value }); })
      .catch(err => { if (isCurrent()) setError(describeError(err)); });
    return () => { current.active = false; current.version++; };
  }, [api, key]);
  async function refresh() {
    if (busy || !scope.current.active) return;
    const current = scope.current; const version = ++current.version;
    const isCurrent = () => current.active && scope.current === current && current.version === version;
    setBusy(true); setError(''); setEligibility(null); setConfirmed(false);
    try { const value = await loadStoreOnboarding(api, store, isCurrent); if (value && isCurrent()) setEligibility({ key, value }); }
    catch (err) { if (isCurrent()) setError(describeError(err)); }
    finally { if (isCurrent()) setBusy(false); }
  }
  async function submit(event: FormEvent) {
    event.preventDefault(); if (busy || !state || !scope.current.active) return;
    const current = scope.current; const version = ++current.version;
    const isCurrent = () => current.active && scope.current === current && current.version === version;
    setBusy(true); setError(''); setMessage('');
    try {
      const corrected = await submitDomainCorrection(api, store, state, csrf, next, confirmed, isCurrent);
      if (!corrected || !isCurrent()) return;
      setEligibility(null); setNext(''); setConfirmed(false);
      setMessage('The server saved your corrected domain. The same store and paid membership were retained.');
      await onCorrected(corrected);
    } catch (err) { if (isCurrent()) setError(describeError(err)); }
    finally { if (isCurrent()) setBusy(false); }
  }
  return <StoreOnboardingPanel state={state} next={next} confirmed={confirmed} busy={busy} error={error} message={message}
    onNext={setNext} onConfirmed={setConfirmed} onSubmit={event => void submit(event)} onRefresh={() => void refresh()} />;
}
