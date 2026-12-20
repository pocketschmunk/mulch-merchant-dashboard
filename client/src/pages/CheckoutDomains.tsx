import * as React from 'react';
import type { Requester } from '../lib/api';
import { describeError } from '../lib/api';
import { loadCheckoutDomains, mutateCheckoutDomains, checkoutDomainIsCurrent, checkoutDomainConfigurationActions } from '../lib/checkout-domains';
import type { CheckoutDomainsStatus } from '../lib/checkout-domains';
import { Badge, Field, Loading, Notice, Panel } from '../components/UI';

function CopyValue({ value, label }: { value: string; label: string }) {
  const [result, setResult] = React.useState<'idle' | 'copied' | 'failed'>('idle');
  const copy = async () => {
    if (!navigator.clipboard?.writeText) { setResult('failed'); return; }
    try { await navigator.clipboard.writeText(value); setResult('copied'); }
    catch { setResult('failed'); }
  };
  return <span className="copy-value"><code>{value}</code> <button type="button" className="button small" onClick={() => void copy()}>{result === 'copied' ? 'Copied' : `Copy ${label}`}</button>{result === 'failed' && <span role="status" className="fine-print">Could not copy. Select and copy the value manually.</span>}</span>;
}

function CapacityPanel({ capacity }: { capacity: CheckoutDomainsStatus['capacity'] }) {
  if (!capacity) return null;
  if (capacity.state === 'unavailable') return <Notice error>Workspace domain capacity is unavailable. No free count, zero balance, or overage estimate is shown. Ask the Mulch operator to check the workspace inventory.</Notice>;
  const status = capacity.state === 'warning' ? 'One included domain remains.' : capacity.state === 'full' ? 'Included capacity is full.' : 'Included capacity is available.';
  return <div className="capacity-panel" aria-label="Workspace custom domain capacity">
    <h3>Workspace domain capacity</h3>
    <p><strong>{capacity.used} registered / {capacity.includedLimit} conservative included allowance</strong>. {status} Render does not expose the workspace plan in this inventory. Confirm your actual allowance in Billing.</p>
    <meter min={0} max={capacity.includedLimit} value={Math.min(capacity.used ?? 0, capacity.includedLimit)} aria-label="Conservative included domain usage" />
    <p className="fine-print">Remaining: {capacity.remaining}. Checked: {capacity.checkedAt || 'Not recorded'}. Estimated additional-domain cost beyond this baseline: ${capacity.estimatedMonthlyOverageUsd}/month, at ${capacity.extraDomainMonthlyUsd} per domain. This is not an invoice. Already-paid compute is separate from the workspace allowance. There is no automatic upgrade.</p>
    <p>Refresh status to update the native count. When the allowance is full, Mulch can approve additional domains at $0.25/month each; a workspace upgrade is not required just to add domains. Merchant confirmation does not approve Mulch’s extra billing.</p>
    <p><a href="https://render.com/pricing" target="_blank" rel="noopener noreferrer">Official Render pricing</a> · <a href="https://dashboard.render.com" target="_blank" rel="noopener noreferrer">Open Render dashboard for billing</a></p>
  </div>;
}

export function CheckoutDomainsPanel({ status, busy = false, error = '', csrfAvailable = false, onRefresh, onClaim, onProvision, onVerify, onDisable }:
  { status: CheckoutDomainsStatus | null; busy?: boolean; error?: string; csrfAvailable?: boolean; onRefresh?: () => void;
    onClaim?: (hostname: string) => void; onProvision?: () => void; onVerify?: () => void; onDisable?: () => void }) {
  const [hostname, setHostname] = React.useState('');
  const [confirmed, setConfirmed] = React.useState(false);
  const [provisionConfirmed, setProvisionConfirmed] = React.useState(false);
  const [capacityAcknowledged, setCapacityAcknowledged] = React.useState(false);
  const [disableConfirmed, setDisableConfirmed] = React.useState(false);
  const [now, setNow] = React.useState(Date.now);
  React.useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 15000); return () => clearInterval(timer); }, []);
  const domain = status?.domain;
  const current = !error && checkoutDomainIsCurrent(status, now);
  const canMutate = !!status?.configured && status.schemaReady && csrfAvailable && !busy;
  return <Panel title="Custom checkout domain" action={<button className="button small" disabled={busy || !onRefresh} onClick={onRefresh}>Refresh status</button>}>
    <p className="muted">Claim and verify one dedicated checkout subdomain of this exact connected Shopify store’s primary domain. Your storefront domain stays on Shopify. This is a permanent store binding, not a saved design setting.</p>
    {error && <Notice error>{error} Any previous verification shown may be stale. No live domain is confirmed by this failed request.</Notice>}
    {!status ? !error && <Loading text="Reading checkout domain status…" /> : <>
      <Notice error={!current}>{current ? 'DNS ownership, exact Render routing and TLS certificate health are currently verified.' : status.message}</Notice>
      <ol aria-label="Custom domain setup steps"><li>Choose a dedicated hostname</li><li>Claim it for this store</li><li>Publish the exact DNS records</li><li>Register it on the existing Render service</li><li>Verify DNS, SSL, and readiness</li></ol>
      <CapacityPanel capacity={error || busy ? null : status.capacity} />
      {status.configuration.requirements.length > 0 && <details aria-label="Domain configuration requirements">
        <summary>Operator configuration required</summary>
        <ul>{status.configuration.requirements.map(code => <li key={code}>{checkoutDomainConfigurationActions[code]}</li>)}</ul>
        <p className="fine-print">Configuration alone never verifies a hostname. This page does not install credentials or change DNS. Only your separately confirmed provisioning action can add this exact hostname to the authorized service.</p>
      </details>}
      {!status.registrationApproved && <p className="fine-print">Render provisioning is not configured or approved. A domain already registered on the authorized service can still be checked. No domain purchase, paid overage, plan upgrade or DNS change is performed here.</p>}
      {!domain && <p>{status.configuration.hostnameRule} For example, enter <code>checkout.your-store-domain.com</code> only after replacing it with your store’s actual domain. This example is not a verified hostname.</p>}
      {!domain ? <form onSubmit={event => { event.preventDefault(); if (canMutate && confirmed && onClaim) onClaim(hostname.trim().toLowerCase()); }}>
        <Field label="Dedicated checkout hostname"><input value={hostname} onChange={event => setHostname(event.target.value)} placeholder="checkout.your-store-domain.com" maxLength={253} required autoComplete="off" spellCheck={false} disabled={!canMutate} /></Field>
        <label className="check"><input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} disabled={!canMutate} />I control this checkout subdomain and understand it will remain reserved to this store.</label>
        <button className="button" type="submit" disabled={!canMutate || !confirmed || !hostname || !onClaim}>Claim domain</button>
      </form> : <>
        <div className="data-row"><strong>{domain.hostname}</strong><Badge tone={current ? 'good' : 'warn'}>{current ? 'Verified' : domain.state === 'disabled' ? 'Disabled' : 'Not verified'}</Badge></div>
        {domain.issue && <Notice error>{domain.action}</Notice>}
        <h3>Step 3: DNS records</h3><p>{domain.instructions.message}</p>
        <div className="table-wrap"><table><thead><tr><th>Type</th><th>DNS name</th><th>Value</th></tr></thead><tbody>
          <tr><td>TXT ownership</td><td><CopyValue label="name" value={domain.instructions.ownership.name} /></td><td><CopyValue label="value" value={domain.instructions.ownership.value} /></td></tr>
          <tr><td>CNAME routing</td><td><CopyValue label="name" value={domain.instructions.routing.name} /></td><td><CopyValue label="value" value={domain.instructions.routing.value} /></td></tr>
        </tbody></table></div>
        <p className="fine-print">Remove AAAA records for this subdomain. Use DNS-only mode, not proxying. If CAA records restrict issuance, allow letsencrypt.org and pki.goog. Keep the TXT challenge in DNS so ownership can be rechecked.</p>
        <p className="fine-print">Last checked: {domain.lastCheckedAt || 'Never'}. Routing proof expires: {domain.verificationExpiresAt || 'Not verified'}. TLS certificate expires: {domain.ssl.expiresAt || 'Not verified'}.</p>
        {!current && domain.state !== 'disabled' && <div aria-label="Explicit domain provisioning">
          <h3>Step 4: Register on the existing Render service</h3>
          <p>This registers <strong>{domain.hostname}</strong> only on Mulch’s existing checkout service after ownership and DNS checks. Mulch never purchases a domain or changes your DNS, storefront or Render plan.</p>
          {!status.registrationApproved && (status.capacity ? <p>Mulch operator: review capacity and add this exact hostname in <a href="https://dashboard.render.com/web/srv-dc3mffl9el5s738v1960/settings" target="_blank" rel="noopener noreferrer">the pinned Render service settings</a>, then use Render’s Verify action and return here to verify DNS and SSL. Additional-domain billing requires separate Mulch approval.</p>
            : <p>Contact the Mulch operator to register this chosen hostname. You do not need a Render account or API key. After registration, return here to verify DNS and SSL.</p>)}
          <p className="fine-print">Native add/verify requires approved provisioning and included-capacity checks. Unknown prior outcomes are reconciled read-only, never blindly retried. Accepted registration is not proof of TLS readiness. Render automatically issues and renews TLS certificates after its DNS requirements are met.</p>
          <label className="check"><input type="checkbox" checked={provisionConfirmed} onChange={event => setProvisionConfirmed(event.target.checked)} disabled={!canMutate || !status.registrationApproved} />Add only this chosen hostname to the authorized checkout service.</label>
          <label className="check"><input type="checkbox" checked={capacityAcknowledged} onChange={event => setCapacityAcknowledged(event.target.checked)} disabled={!canMutate || !status.registrationApproved} />I acknowledge included/free capacity only; no paid overage is approved.</label>
          <button className="button" disabled={!canMutate || !status.registrationApproved || !status.provisioningSchemaReady || !provisionConfirmed || !capacityAcknowledged || !onProvision} onClick={() => { setProvisionConfirmed(false); setCapacityAcknowledged(false); onProvision?.(); }}>Provision domain</button>
        </div>}
        <h3>Step 5: Verify DNS, SSL, and readiness</h3>
        <button className="button" disabled={!canMutate || domain.state === 'disabled' || !onVerify} onClick={onVerify}>Verify DNS and SSL</button>
        <p className="fine-print">Verification is a read-only bounded check, not automatic polling or hostname registration. Wait at least 30 seconds between checks. DNS propagation and Render certificate issuance can take longer. Domain verification does not activate payments.</p>
        {current && domain.checkoutUrl && <a href={domain.checkoutUrl} target="_blank" rel="noopener noreferrer" className="button">Open verified checkout domain</a>}
        {domain.state !== 'disabled' && <details><summary>Disable this checkout domain</summary>
          <p>Disabling immediately removes this domain from checkout routing. The reservation is retained permanently; this does not remove the domain from Render or change DNS.</p>
          <label className="check"><input type="checkbox" checked={disableConfirmed} onChange={event => setDisableConfirmed(event.target.checked)} disabled={!canMutate} />I understand this domain will remain reserved and cannot be reassigned.</label>
          <button className="button" disabled={!canMutate || !disableConfirmed || !onDisable} onClick={onDisable}>Disable domain routing</button>
        </details>}
      </>}
    </>}
  </Panel>;
}
export function CheckoutDomains({ storeId, api, csrfToken }: { storeId: string; api: Requester; csrfToken: string }) {
  const [state, setState] = React.useState<{ storeId: string; api: Requester; status: CheckoutDomainsStatus | null; error: string; busy: boolean } | null>(null);
  const scope = React.useRef(0), pending = React.useRef(false);
  const refreshRef = React.useRef<(() => void) | null>(null);
  const actionRef = React.useRef<((action: 'claim' | 'provision' | 'verify' | 'disable', hostname?: string) => void) | null>(null);
  React.useEffect(() => {
    const generation = ++scope.current; let active = true; pending.current = false;
    setState({ storeId, api, status: null, error: '', busy: false });
    const run = async (action?: 'claim' | 'provision' | 'verify' | 'disable', hostname?: string) => {
      if (!active || pending.current) return; pending.current = true;
      setState(old => ({ storeId, api, status: old?.storeId === storeId && old.api === api ? old.status : null, error: '', busy: true }));
      try {
        const status = action ? await mutateCheckoutDomains(api, storeId, csrfToken, action, hostname) : await loadCheckoutDomains(api, storeId);
        if (active && scope.current === generation) setState({ storeId, api, status, error: '', busy: false });
      } catch (error) {
        if (active && scope.current === generation) setState(old => ({ storeId, api, status: old?.storeId === storeId && old.api === api ? old.status : null, error: describeError(error), busy: false }));
      } finally { if (scope.current === generation) pending.current = false; }
    };
    refreshRef.current = () => { void run(); }; actionRef.current = (action, hostname) => { void run(action, hostname); }; void run();
    return () => { active = false; refreshRef.current = null; actionRef.current = null; };
  }, [storeId, api, csrfToken]);
  const current = state?.storeId === storeId && state.api === api ? state : null;
  return <CheckoutDomainsPanel key={storeId} status={current?.status || null} busy={current?.busy ?? true} error={current?.error || ''}
    csrfAvailable={!!csrfToken} onRefresh={() => refreshRef.current?.()} onClaim={hostname => actionRef.current?.('claim', hostname)}
    onProvision={() => actionRef.current?.('provision')} onVerify={() => actionRef.current?.('verify')} onDisable={() => actionRef.current?.('disable')} />;
}
