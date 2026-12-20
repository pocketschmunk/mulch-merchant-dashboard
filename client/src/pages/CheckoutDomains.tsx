import * as React from 'react';
import type { Requester } from '../lib/api';
import { describeError } from '../lib/api';
import { loadCheckoutDomains, mutateCheckoutDomains, checkoutDomainIsCurrent, checkoutDomainConfigurationActions } from '../lib/checkout-domains';
import type { CheckoutDomainsStatus } from '../lib/checkout-domains';
import { Badge, Field, Loading, Notice, Panel } from '../components/UI';

export function CheckoutDomainsPanel({ status, busy = false, error = '', csrfAvailable = false, onRefresh, onClaim, onVerify, onDisable }:
  { status: CheckoutDomainsStatus | null; busy?: boolean; error?: string; csrfAvailable?: boolean; onRefresh?: () => void;
    onClaim?: (hostname: string) => void; onVerify?: () => void; onDisable?: () => void }) {
  const [hostname, setHostname] = React.useState('');
  const [confirmed, setConfirmed] = React.useState(false);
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
      {status.configuration.requirements.length > 0 && <div aria-label="Domain configuration requirements">
        <h3>Operator configuration required</h3>
        <ul>{status.configuration.requirements.map(code => <li key={code}>{checkoutDomainConfigurationActions[code]}</li>)}</ul>
        <p className="fine-print">Configuration alone never verifies a hostname. This page does not install credentials, change DNS or perform provider mutations.</p>
      </div>}
      {!status.registrationApproved && <p className="fine-print">Automatic Render registration is not approved. A domain already registered on the authorized service can still be checked. No domain purchase, plan upgrade or DNS change is performed here.</p>}
      {!domain && <p>{status.configuration.hostnameRule} For example, enter <code>checkout.your-store-domain.com</code> only after replacing it with your store’s actual domain. This example is not a verified hostname.</p>}
      {!domain ? <form onSubmit={event => { event.preventDefault(); if (canMutate && confirmed && onClaim) onClaim(hostname.trim().toLowerCase()); }}>
        <Field label="Dedicated checkout hostname"><input value={hostname} onChange={event => setHostname(event.target.value)} placeholder="checkout.your-store-domain.com" maxLength={253} required autoComplete="off" spellCheck={false} disabled={!canMutate} /></Field>
        <label className="check"><input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} disabled={!canMutate} />I control this checkout subdomain and understand it will remain reserved to this store.</label>
        <button className="button" type="submit" disabled={!canMutate || !confirmed || !hostname || !onClaim}>Claim domain</button>
      </form> : <>
        <div className="data-row"><strong>{domain.hostname}</strong><Badge tone={current ? 'good' : 'warn'}>{current ? 'Verified' : domain.state === 'disabled' ? 'Disabled' : 'Not verified'}</Badge></div>
        {domain.issue && <Notice error>{domain.action}</Notice>}
        <h3>DNS instructions</h3><p>{domain.instructions.message}</p>
        <div className="table-wrap"><table><thead><tr><th>Type</th><th>DNS name</th><th>Value</th></tr></thead><tbody>
          <tr><td>TXT ownership</td><td><code>{domain.instructions.ownership.name}</code></td><td><code>{domain.instructions.ownership.value}</code></td></tr>
          <tr><td>CNAME routing</td><td><code>{domain.instructions.routing.name}</code></td><td><code>{domain.instructions.routing.value}</code></td></tr>
        </tbody></table></div>
        <p className="fine-print">Remove AAAA records for this subdomain. Use DNS-only mode, not proxying. If CAA records restrict issuance, allow letsencrypt.org and pki.goog. Keep the TXT challenge in DNS so ownership can be rechecked.</p>
        <p className="fine-print">Last checked: {domain.lastCheckedAt || 'Never'}. Routing proof expires: {domain.verificationExpiresAt || 'Not verified'}. TLS certificate expires: {domain.ssl.expiresAt || 'Not verified'}.</p>
        <button className="button" disabled={!canMutate || domain.state === 'disabled' || !onVerify} onClick={onVerify}>Verify DNS and SSL</button>
        <p className="fine-print">Verification is one bounded check, not automatic polling. Wait at least 30 seconds between checks. DNS propagation and Render certificate issuance can take longer. Domain verification does not activate payments.</p>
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
  const actionRef = React.useRef<((action: 'claim' | 'verify' | 'disable', hostname?: string) => void) | null>(null);
  React.useEffect(() => {
    const generation = ++scope.current; let active = true; pending.current = false;
    setState({ storeId, api, status: null, error: '', busy: false });
    const run = async (action?: 'claim' | 'verify' | 'disable', hostname?: string) => {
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
    onVerify={() => actionRef.current?.('verify')} onDisable={() => actionRef.current?.('disable')} />;
}
