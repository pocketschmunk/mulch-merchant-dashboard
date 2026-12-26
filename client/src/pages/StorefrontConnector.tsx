import * as React from 'react';
import { checkoutLoaderScriptTag } from '../lib/storefront-connector';
import { Notice } from '../components/UI';

export function StorefrontConnectorInstall({ storeId, shopDomain = '', appOrigin = '' }: { storeId: string; shopDomain?: string; appOrigin?: string }) {
  const [copied, setCopied] = React.useState(false), [error, setError] = React.useState('');
  const copyVersion = React.useRef(0);
  const origin = appOrigin || (typeof window !== 'undefined' && window.location.protocol === 'https:' ? window.location.origin : '');
  const scriptTag = checkoutLoaderScriptTag(origin, storeId, shopDomain);

  React.useEffect(() => {
    copyVersion.current++;
    setCopied(false);
    setError('');
  }, [scriptTag]);

  async function copyScript() {
    if (!scriptTag) return;
    const version = ++copyVersion.current;
    setCopied(false);
    setError('');
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(scriptTag);
      if (version === copyVersion.current) setCopied(true);
    } catch {
      if (version === copyVersion.current) setError('Automatic copying is unavailable. Select the script line and copy it manually.');
    }
  }

  return <section aria-label="Install the Shopify checkout script">
    <h3>Checkout script</h3>
    {error && <Notice error>{error}</Notice>}
    <pre className="fine-print" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}><code>{scriptTag || 'Connect Shopify to generate this store’s checkout script.'}</code></pre>
    <button type="button" className="button primary" disabled={!scriptTag} onClick={() => { void copyScript(); }}>{copied ? 'Copied' : 'Copy checkout script'}</button>
    <ol>
      <li>Open Online Store → Themes and duplicate your live theme. Keep the copy unpublished.</li>
      <li>On the copy, select ⋯ → Edit code → Layout → <code>theme.liquid</code>.</li>
      <li>Find the closing <code>&lt;/head&gt;</code> tag, click at the end of the line directly above it and press Enter to create a new line. Paste the script on that new line, right before <code>&lt;/head&gt;</code>, and select Save. Keep the existing code unchanged.</li>
      <li>Select Preview, add a supported product to the cart and click Check out. Do not enter payment details.</li>
    </ol>
    <p className="fine-print">There is no Shop Pay or native checkout fallback. Adding this script does not publish a theme, approve a store review or enable live payments.</p>
  </section>;
}
