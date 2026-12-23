import * as React from 'react';
import { describeError } from '../lib/api';
import { CONNECTOR_RENDER_CODE, fetchStorefrontConnector } from '../lib/storefront-connector';
import { Notice } from '../components/UI';

export function StorefrontConnectorInstall({ storeId, mode = 'manual' }: { storeId: string; mode?: 'manual' | 'embed' }) {
  const [busy, setBusy] = React.useState(false), [error, setError] = React.useState(''), [message, setMessage] = React.useState('');
  const scope = React.useRef<AbortController | null>(null);
  React.useEffect(() => {
    const controller = new AbortController(); scope.current = controller;
    setBusy(false); setError(''); setMessage('');
    return () => { controller.abort(); if (scope.current === controller) scope.current = null; };
  }, [storeId]);
  async function download() {
    const controller = scope.current;
    if (!controller || controller.signal.aborted || busy) return;
    setBusy(true); setError(''); setMessage('');
    try {
      const file = await fetchStorefrontConnector(storeId, controller.signal);
      if (controller.signal.aborted || scope.current !== controller) return;
      const url = URL.createObjectURL(file.blob);
      const link = document.createElement('a'); link.href = url; link.download = file.filename;
      document.body.appendChild(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setMessage('Downloaded.');
    } catch (err) { if (!controller.signal.aborted) setError(describeError(err)); }
    finally { if (!controller.signal.aborted && scope.current === controller) setBusy(false); }
  }
  if (mode === 'embed') return <section aria-label="Download this store’s app embed">
    {error && <Notice error>{error}</Notice>}{message && <Notice>{message}</Notice>}
    <button type="button" className="button primary" disabled={busy} onClick={() => { void download(); }}>{busy ? 'Preparing connector…' : 'Download this store’s app embed (.zip)'}</button>
    <p className="fine-print">Unzip and use extensions/mulch-checkout with this same app. Deployment requires your authorized Shopify developer account. Keep the duplicate theme unpublished.</p>
  </section>;
  return <section aria-label="Install the Shopify storefront connector">
    <h3>Connector ZIP</h3>
    {error && <Notice error>{error}</Notice>}{message && <Notice>{message}</Notice>}
    <button className="button primary" disabled={busy} onClick={() => { void download(); }}>{busy ? 'Preparing connector…' : 'Download this store’s connector (.zip)'}</button>
    <ol>
      <li>In Shopify → Online Store → Themes, duplicate the merchant’s current theme and keep the duplicate unpublished.</li>
      <li>Unzip the connector. Copy its JavaScript asset and Liquid snippet into the duplicate theme’s matching folders. This ZIP is not a complete theme and cannot be uploaded as one.</li>
      <li>Replace ordinary checkout controls on the cart page, cart drawer and cart notification with the render code below. Use each cart’s actual form ID; <code>cart</code> is only an example.</li>
      <li>Remove accelerated checkout, dynamic “Buy it now” buttons and alternate checkout links. Review app-injected controls separately. There is no Shop Pay or native checkout fallback.</li>
      <li>Preview the unpublished theme and test a supported cart’s handoff to this store’s Mulch checkout. A redirect alone does not prove that payments or Shopify order synchronization are ready.</li>
    </ol>
    <pre className="fine-print" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}><code>{CONNECTOR_RENDER_CODE}</code></pre>
    <p className="fine-print">Initial support: USD one-time physical items, up to 10 distinct variants and 20 units per variant. Subscription, bundle, customized and discounted carts are blocked. The server verifies prices, shipping and tax.</p>
    <Notice>Manual theme installation only. This download does not publish a theme, install an app, approve a store review or enable live payments. Unsupported or unavailable checkout stays blocked without an alternate payment route.</Notice>
  </section>;
}
