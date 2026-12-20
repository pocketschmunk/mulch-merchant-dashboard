import { useState } from 'react';
import { CUSTOMER_TRACKING_POLICY } from '../lib/customer-tracking';
import type { CustomerTrackingConsent } from '../lib/customer-tracking';
import { blankShopperTrackingConsent } from '../lib/shopper-tracking-consent';
import type { ShopperTrackingNotice } from '../lib/shopper-tracking-consent';

const labels = [
  ['analytics', 'Allow Mulch first-party checkout analytics'],
  ['googleAnalytics', 'Share consented analytics events with Google Analytics'],
  ['metaAds', 'Share consented advertising events with Meta'],
  ['adUserData', 'Allow advertising data use'],
  ['googleAds', 'Allow Google Ads website conversion measurement (requires advertising data use)'],
  ['adPersonalization', 'Allow advertising personalization (requires advertising data use)'],
  ['browserTags', 'Allow selected providers’ browser tags and cookies'],
] as const;
const notices: Record<ShopperTrackingNotice, string> = {
  off: 'Optional tracking is off. Every purpose starts unchecked.',
  loading: 'Applying your choices on this store’s current published checkout. Payment does not wait for tracking.',
  active: 'Your selected purposes are active for this page’s consent session. Provider acceptance and reporting are not verified.',
  unavailable: 'Optional tracking is unavailable or could not be confirmed. Your payment is unaffected; no payment will be retried.',
  expired: 'Optional tracking consent expired and collection is stopped. Save your selected purposes again only if you want to renew consent. Previously written provider cookies are not erased.',
  revoked: 'Optional tracking is stopped locally. Previously written provider cookies are not erased by removing a script; use your browser’s site-data controls to remove them.',
  'revocation-unconfirmed': 'Optional tracking is stopped locally, but server revocation could not be confirmed. Previously written provider cookies are not erased; use your browser’s site-data controls to remove them.',
};
export function ShopperTrackingConsent({ state, onConsent }: { state: ShopperTrackingNotice; onConsent: (value: CustomerTrackingConsent) => void }) {
  const [choices, setChoices] = useState(blankShopperTrackingConsent), [error, setError] = useState('');
  function save() {
    if ((choices.googleAds || choices.adPersonalization) && !choices.adUserData) {
      setError('Google Ads and advertising personalization require an explicit advertising data choice.'); return;
    }
    setError(''); onConsent({ ...choices });
  }
  function reject() { const denied = blankShopperTrackingConsent(); setChoices(denied); setError(''); onConsent(denied); }
  return <section className="panel" aria-label="Optional checkout privacy choices"><h2>Optional checkout privacy</h2>
    <p className="fine-print">Checkout and payment work without optional tracking. No provider tag loads unless you explicitly enable both its purpose and browser tags. Without browser tags, selected providers may receive consented server events. Mulch keeps this choice in memory only; it expires within 24 hours and is not restored after refresh.</p>
    <fieldset><legend>Select individual purposes</legend>{labels.map(([key, label]) => <label key={key} className="shopper-check"><input type="checkbox" checked={choices[key] === true}
      onChange={event => { setError(''); setChoices(previous => ({ ...previous, [key]: event.target.checked })); }} />{label}</label>)}</fieldset>
    <p className="fine-print">First-party analytics must be selected for any optional collection. Changing checkboxes does not apply choices until you save. Policy: {CUSTOMER_TRACKING_POLICY}.</p>
    <button type="button" className="button" onClick={save}>Save selected purposes</button>{' '}
    <button type="button" className="button" onClick={reject}>Reject / revoke optional tracking</button>
    <p role="status" className="fine-print">{notices[state]}</p>{error && <p role="alert">{error}</p>}
  </section>;
}
