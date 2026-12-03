import { Badge, Notice } from './UI';
import { merchantBillingDestination } from '../lib/merchant-billing';
import { sandboxBilling } from '../lib/billing-links';

export function MerchantBillingRecovery({ mode = 'recovery' }: { mode?: 'recovery' | 'manage' } = {}) {
  const destination = merchantBillingDestination(sandboxBilling ? 'sandbox' : 'production');
  return <section className="panel stack" aria-labelledby="merchant-billing-title">
    <div className="panel-head"><h2 id="merchant-billing-title">{mode === 'manage' ? 'Manage your existing Mulch subscription' : 'Update billing for your existing Mulch subscription'}</h2><Badge tone="blue">Merchant membership</Badge></div>
    <p>Your Standard or Premium subscription renews automatically through Whop using its saved, authorized payment method. You do not need to purchase another plan each month.</p>
    <Notice>If a renewal fails, paid dashboard access stays locked. Your store data and membership binding are retained. Updating a card alone does not unlock access: the existing subscription’s payment must succeed and be verified.</Notice>
    <ol>
      <li>Open {destination.environment === 'sandbox' ? 'Whop sandbox' : 'Whop billing'} and sign in with the same email as your Mulch account.</li>
      <li>{destination.environment === 'sandbox' ? 'Go to your profile and Orders, then select your existing Mulch Standard or Premium membership.' : 'Select your existing Mulch Standard or Premium membership.'} {mode === 'manage' ? 'Use its billing controls to update the saved method, view invoices or cancel.' : 'Choose Update payment method.'}</li>
      <li>{mode === 'manage' ? 'Review any billing or cancellation change in Whop before confirming it. Managing the existing membership does not require another purchase.' : 'Save the billing details securely with Whop and complete its payment recovery if prompted. Do not purchase a duplicate subscription just to repair billing.'}</li>
    </ol>
    <div className="row wrap"><a className="button primary" href={destination.url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{mode === 'manage' ? 'Manage billing or cancel in Whop' : destination.environment === 'sandbox' ? 'Open Whop sandbox billing' : 'Update payment method in Whop'} ↗</a></div>
    {mode === 'manage' && <p className="muted">View invoices or cancel future renewals from the same existing membership in Whop. If you have multiple Mulch subscriptions, select the correct membership for this store. Whop shows the effective cancellation date; Mulch follows verified membership status and paid-period evidence, without deleting your store data.</p>}
    <p className="muted">{mode === 'manage' ? 'This manages your existing membership, not a new purchase.' : 'This is billing recovery, not a new purchase.'} Mulch never collects or stores your card number or CVC. You can also cancel the existing membership in Whop; this Mulch screen does not offer a self-service refund.</p>
    <p className="muted">Keep this Mulch tab open. While visible, it rechecks paid access every 60 seconds and when you return. A verified successful payment restores the same paid store automatically; Refresh payment verification is also available below.</p>
    <p className="fine-print">Whop controls recovery attempts and may require bank authentication. If it has already canceled an unpaid subscription, follow its existing-membership recovery instructions rather than assuming a saved card restores access.</p>
  </section>;
}
