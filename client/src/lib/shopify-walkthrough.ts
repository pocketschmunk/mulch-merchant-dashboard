import type { ShopifyStatus } from '../types';

export interface ShopifyWalkthroughStep {
  id: string;
  stage: string;
  title: string;
  paragraphs: string[];
  /** Optional numbered how-to list rendered under the paragraphs. */
  steps?: string[];
  tip?: string;
  fields?: ('applicationUrl' | 'callbackUrl' | 'scopes' | 'connectorCode')[];
  action?: 'shopifyAdmin' | 'connection' | 'sync' | 'payments';
  verification?: 'connection' | 'sync';
  screenshot?: { label: string; caption: string };
}

export const SHOPIFY_WALKTHROUGH_HASH = '#shopify-app-setup';
export type WalkthroughProgress = { version: 1; stepId: string; open: boolean };

/** Content only: fields and actions are resolved by the existing selected-store UI. */
export function shopifyWalkthroughSteps(app: NonNullable<ShopifyStatus['merchantApp']> | null): ShopifyWalkthroughStep[] {
  const steps: ShopifyWalkthroughStep[] = [{
    id: 'confirm-store', stage: 'Store', title: 'Confirm your selected store',
    paragraphs: [
      'Check the selected shop domain shown in Mulch and in the connection form. Use that same store in Shopify Admin throughout setup.',
      'Connection, verification, store review and payment activation are separate. Nothing goes live automatically, and reading or advancing this guide does not complete any of them.',
    ],
    tip: 'Stop if the selected store or organization is wrong. Do not use another store’s app or account.',
  }];

  if (app) {
    steps.push({
      id: 'dedicated-app', stage: 'App',
      title: app.saved ? 'Update this store’s saved Shopify app' : 'Create this store’s Shopify app',
      paragraphs: app.saved ? [
        'Open this store’s Shopify Admin and its Dev Dashboard. Open the saved, dedicated Mulch Dashboard Sync app in this store’s organization.',
        'Update that same app; do not create a replacement app or change another store’s apps. Leave existing checkout and sandbox apps unchanged.',
      ] : [
        'Open this store’s Shopify Admin and its Dev Dashboard. Select Create app → Start from Dev Dashboard.',
        'Name the dedicated app Mulch Dashboard Sync and confirm it belongs to this store’s organization. Do not reuse a checkout, sandbox or shared app, or credentials from another store. Leave existing checkout and sandbox apps unchanged.',
      ],
      action: 'shopifyAdmin',
      screenshot: { label: 'Dedicated app in Dev Dashboard', caption: 'The dedicated Mulch Dashboard Sync app must belong to the selected store’s organization.' },
    }, {
      id: 'app-version', stage: 'App', title: 'Create a version with Embedded app OFF',
      paragraphs: ['Inside that same dedicated app, select Create a version. Turn Embedded app OFF before configuring this version.'],
      screenshot: { label: 'App version configuration', caption: 'Create a version in the same app with Embedded app OFF.' },
    }, {
      id: 'app-urls', stage: 'App', title: 'Copy the App URL and callback URL',
      paragraphs: [
        'Copy the displayed server-provided App URL and callback / redirect URL exactly into the corresponding fields in the app version.',
        'The App URL is the Mulch application origin, not your shop domain. Do not invent, shorten or modify either URL. If a value is unavailable, stop and contact Mulch support.',
      ],
      fields: ['applicationUrl', 'callbackUrl'],
      screenshot: { label: 'App URL and redirect URL fields', caption: 'Use the exact values displayed for the selected store; no credentials are needed in this image.' },
    }, {
      id: 'release-app', stage: 'App', title: 'Release the version with the required permissions',
      paragraphs: [
        'Set the required access scopes to the displayed scopes only, with no optional scopes. Use Shopify API 2026-10, then select Release for this version.',
        ...(app.scopes.includes('write_orders') ? [
          'Shopify may report write_orders without read_orders because write_orders includes read_orders. The additional order permission allows the separate completion controller to record verified external paid checkouts using Shopify inventory policy and leaving fulfillment to Shopify. Granting it does not activate customer payments or prove an order has been recorded.',
        ] : [
          'This connector does not automatically install storefront scripts, write production orders or activate customer payments.',
        ]),
      ],
      fields: ['scopes'],
      tip: 'Do not add optional, older-order or unrelated write permissions. Releasing a version is not Shopify connection verification.',
    }, {
      id: 'customer-data-access', stage: 'App', title: 'Request Shopify order-data access',
      paragraphs: [
        'In this same app’s Dev Dashboard, open Settings → Customer data use. If your dashboard groups requests under Settings → Access requests, open Protected customer data access → Manage.',
        'Select Level 1: Customer data. Shopify treats order records as protected customer data even when Mulch imports only order references, sales totals and statuses, without customer names or contact details.',
        'For this product/order snapshot import, Level 2 fields are not needed: First and last name, Email, Phone number (default and billing), and Address (shipping and billing). Do not request those fields unless a separately reviewed feature explicitly requires them.',
        'Select Request access. Selected is not approval. Complete any required data-protection details truthfully, save or submit as Shopify directs, and wait until access is granted before syncing orders.',
        'Request access while configuring this app, then continue connection and storefront setup below while approval is pending. Keep this same dedicated app and its credentials. A released version and granted API scopes do not replace protected customer data approval.',
      ],
      tip: 'This is a separate Shopify data-access approval, not an additional API scope. This guide does not submit a request, confirm approval or activate payments.',
      screenshot: { label: 'Shopify customer-data access', caption: 'Keep Level 1: Customer data selected, use Request access, and confirm approval. Selected alone is not granted access; Level 2 fields are not required for this snapshot import.' },
    }, {
      id: 'app-credentials', stage: 'App',
      title: app.saved ? 'Reuse this app’s saved credentials' : 'Enter this app’s distinct credentials',
      paragraphs: app.saved ? [
        'Return to Mulch’s connection form and reconnect with the saved credentials by leaving BOTH the Client ID and Client Secret fields blank. Both fields are omitted to reuse the saved app; do not create a new app.',
        'The saved Client Secret is never returned or refilled. Only if an owner has approved replacing credentials, choose Replace app credentials and enter BOTH values from this same dedicated app’s Settings > Credentials.',
        'The actual Client Secret must be different from the Client ID. These are Shopify API credentials, not your Mulch sign-in email and password. Do not put credentials in this guide, screenshots or browser storage.',
      ] : [
        'In the dedicated Shopify app, open Settings > Credentials. Copy the actual Client ID and Client Secret; the Client Secret must be different from the Client ID.',
        'Return to Mulch and choose Enter app credentials in the connection form. Enter BOTH values from that same dedicated app. These are Shopify API credentials, not your Mulch sign-in email and password.',
        'Do not put credentials in this guide, screenshots or browser storage. Credential entry is available only when the server has confirmed configuration, credential infrastructure and database migration readiness; otherwise stop and contact Mulch support.',
      ],
      action: 'connection',
      tip: 'Use the existing credential form. Never paste the Client ID into the Client Secret field.',
    });
  }

  steps.push({
    id: 'connect-shopify', stage: 'Connection', title: 'Connect and approve Shopify in this tab',
    paragraphs: [
      app?.saved
        ? 'Select Connect Shopify or Reconnect Shopify as shown in the existing connection form, leaving both credential fields blank to reuse the saved app.'
        : app
          ? 'After entering both distinct app credentials in the existing connection form, select Connect Shopify.'
          : 'Use this store’s existing connection form and select Connect Shopify or Reconnect Shopify as shown. This connection mode does not require creating a merchant app or entering app credentials in this guide.',
      'Approve Shopify OAuth for this same store in this tab, then return to Mulch and refresh the server status. A return to Mulch or a URL message alone does not confirm connection.',
      'Check that the current server evidence reports a configured, connected authorization for this shop with exactly the required granted permissions. If access is pending, revoked, uninstalled, redacted or requires reauthorization, it is not verified.',
    ],
    action: 'connection', verification: 'connection',
    tip: 'This guide cannot enable a disabled connection button or bypass server checks. Shopify authorization does not activate payments or native Shopify checkout.',
  }, {
    id: 'sync-snapshots', stage: 'Connection', title: 'Import your store data',
    paragraphs: [
      'Select Sync now only after connection is verified. Check the server sync evidence and the imported product and recent-order snapshots below.',
      'A successful current import needs a complete server-reported sync, a last-synced timestamp and no truncated coverage. Partial, running or failed imports are not verified complete snapshots.',
      ...(app ? ['Order imports also require Shopify-approved Level 1: Customer data access for this same app, requested during initial configuration. Wait for that approval before selecting Sync now. If access is still pending, do not create a new app or replace working credentials.'] : []),
      'Products and orders publish together. A failed order import can leave both snapshot counts at zero on a first sync even when Shopify can return products.',
      'These snapshots do not contribute to Mulch-verified collected revenue, paid-order counts or fees. Shopify-reported sales appear separately on Home and Analytics. No order writes, payment activation or fulfillment verification are performed by this snapshot import.',
    ],
    action: 'sync', verification: 'sync',
    tip: 'Shopify snapshots are not verified Mulch payments, even if Shopify reports a sale. Advancing this page does not run a sync.',
  }, {
    id: 'fee-policy', stage: 'Payments', title: 'Accept the fee policy',
    paragraphs: ['Review the selected store’s Mulch per-sale policy below, accept it and select Record fee-policy consent.', 'Consent does not activate payments. Keep any disabled customer-payment controls disabled; this guide does not grant activation permission.'],
    action: 'payments',
    screenshot: { label: 'Fee-policy consent', caption: 'Record fee-policy consent for the selected store; this is not payment activation.' },
  }, {
    id: 'connect-payments', stage: 'Payments', title: 'Complete the hosted payment setup',
    paragraphs: [
      'Select the actual registered country of the person or company being verified below, then select Connect payments. Do not choose a different country to bypass verification.',
      'Continue to Whop in this same tab. Complete identity, business and bank details in Whop’s hosted setup for this store. Enter sensitive details only in the hosted verification flow, not in this guide.',
    ],
    action: 'payments',
    tip: 'Whop setup is separate from Shopify OAuth. Connecting an account is not store-review approval or payment activation.',
  }, {
    id: 'refresh-payments', stage: 'Payments', title: 'Refresh payment verification',
    paragraphs: [
      'After Whop returns to Mulch in this same tab, select Refresh verification below. Returning alone does not prove approval; check the server-reported verification result.',
      'If more information is needed, use Continue verification to resume the same store account, not create another one. Keep customer payments disabled until separately approved.',
    ],
    action: 'payments',
    screenshot: { label: 'Payment verification result', caption: 'Check Refresh verification and, if needed, Continue verification for the same account. Hide personal and banking details.' },
  }, {
    id: 'review-store', stage: 'Payments', title: 'Review products, tax and shipping with Mulch',
    paragraphs: [
      'Use the shipping settings and real store-review controls below. Ask Mulch to review this store’s supported products and variants, tax and shipping settings.',
      'A saved Shopify connection or completed Whop verification is not store-review approval or payment activation. Do not enable customer payments merely because these setup steps are done.',
    ],
    action: 'payments',
  }, {
    id: 'download-connector', stage: 'Storefront', title: 'Download this store’s connector ZIP',
    paragraphs: [
      app
        ? 'After this store’s app credentials are active, download its connector ZIP below during initial setup. Open INSTALL.md: Option A deploys extensions/mulch-checkout into your existing merchant-owned app; Option B installs the two manual connector files on an unpublished theme copy.'
        : 'Download this store’s connector ZIP below during initial setup. Follow the manual alternative in INSTALL.md to install the two connector files on an unpublished theme copy.',
      ...(app ? [
        'The merchant-bound embed is included only after the app credentials are active. Install Node.js 22+ and the current Shopify CLI, link the existing app with its public Client ID, then deploy the extension using your authorized Shopify account. Do not create another app or new keys.',
        'The Client Secret is not a deployment credential and is never included in this guide or ZIP. Shopify CLI deployment requires app and organization permissions for the signed-in Shopify account. Initial app release and extension deployment can require separate releases; Mulch does not deploy the extension automatically or install a central App Store app.',
      ] : []),
      'The ZIP is not a full theme and cannot be uploaded as one. Downloading it does not install files, publish a theme or activate payments.',
    ],
  }, {
    id: 'duplicate-theme', stage: 'Storefront', title: 'Duplicate your theme and keep it unpublished',
    paragraphs: ['In Shopify → Online Store → Themes, duplicate your current theme. Keep the duplicate unpublished and make all connector changes only on that duplicate.'],
    action: 'shopifyAdmin',
    tip: 'Do not edit the live theme or publish the duplicate during installation.',
    screenshot: { label: 'Unpublished duplicate theme', caption: 'Work on a duplicate, not the published theme.' },
  }, {
    id: 'copy-connector-files', stage: 'Storefront', title: 'Copy the two connector files unchanged',
    paragraphs: [
      'For the manual alternative only, open Edit code on the unpublished duplicate. Copy assets/mulch-shopper-checkout.js and snippets/mulch-shopper-checkout.liquid from the selected store’s ZIP into those exact paths.',
      'Copy both files unchanged, including their store-specific configuration. Follow INSTALL.md; do not substitute files from another store or add a global theme-script injection.',
    ],
    screenshot: { label: 'Connector files in Edit code', caption: 'The exact asset and snippet paths are assets/mulch-shopper-checkout.js and snippets/mulch-shopper-checkout.liquid.' },
  }, {
    id: 'replace-checkout-controls', stage: 'Storefront', title: 'Replace the theme’s checkout controls',
    paragraphs: [
      'For the manual alternative only, follow INSTALL.md to replace checkout controls in this duplicate’s cart page, cart drawer and cart notification wherever they are present, using the displayed connector render code.',
      'The example uses cart_form_id: \'cart\'. The form ID cart is only an example: use the actual cart form ID for each checkout location in your theme. Do not assume every theme uses cart or install this as a global layout injection.',
    ],
    fields: ['connectorCode'],
    tip: 'If your theme’s form or checkout controls are unclear, ask Mulch to review them before proceeding.',
    screenshot: { label: 'Checkout control replacement', caption: 'Replace controls at the actual cart page, drawer and notification locations using the appropriate form ID.' },
  }, {
    id: 'remove-alternate-checkouts', stage: 'Storefront', title: 'Remove accelerated and alternate checkout controls',
    paragraphs: [
      app
        ? 'For the app embed, enable Cart checkout guard in App embeds on the unpublished duplicate and select Save. For the manual alternative, remove accelerated and alternate checkout controls as instructed in INSTALL.md, including cart page, drawer and notification bypasses.'
        : 'On the unpublished duplicate, remove accelerated and alternate checkout controls as instructed in INSTALL.md, including any cart page, drawer or notification bypasses.',
      'There is no Shop Pay or native Shopify checkout fallback. Do not leave alternate checkout buttons that bypass this store’s Mulch connector.',
    ],
  }, {
    id: 'preview-handoff', stage: 'Storefront', title: 'Check the handoff without a payment',
    paragraphs: [
      'Preview the unpublished duplicate and confirm that a supported cart reaches this store’s Mulch checkout without submitting a payment.',
      'A successful handoff does not prove payment or order completion. Keep the duplicate unpublished and customer payments disabled; do not run a real payment as a preview check.',
    ],
  }, {
    id: 'authorized-payment-tests', stage: 'Review', title: 'Arrange separately authorized payment testing',
    paragraphs: [
      'Only after explicit authorization, arrange controlled payment testing with Mulch and reconcile the payment, fees and Shopify order records.',
      'Do not treat a redirect, Shopify-reported sale or walkthrough progress as a verified Mulch payment. Payment testing requires separate approval, not merely reaching this page.',
    ],
  }, {
    id: 'publish-after-approval', stage: 'Review', title: 'Publish only after approval',
    paragraphs: [
      'Keep the duplicate unpublished until store review and payment activation are explicitly approved and the controlled tests and reconciliation have been reviewed.',
      'Publish only after that explicit review and payment-activation approval. Setup, sync and connector download do not publish a theme or automatically activate customer payments. This guide does not activate payments or override disabled controls.',
    ],
    tip: 'There is no automatic launch or completion flag. Confirm approval with Mulch before making the duplicate live.',
  });
  return steps;
}

export interface ShopifyWizardPage extends ShopifyWalkthroughStep {
  /** Original instructions, not completed tasks or additional setup screens. */
  tasks: ShopifyWalkthroughStep[];
  /** Ordered instructions and inline controls within the same primary page. */
  sections?: {
    id: 'app-configuration' | 'shopify-connection' | 'storefront-connector';
    title: string;
    steps: string[];
    fields?: ShopifyWalkthroughStep['fields'];
  }[];
}

/** Five reading pages; keep every legacy task ID exactly once for strict v1 storage. */
export function shopifyWizardPages(app: NonNullable<ShopifyStatus['merchantApp']> | null): ShopifyWizardPage[] {
  const details = shopifyWalkthroughSteps(app);
  // Instructions only: imperative steps, no narration, acknowledgments or disclaimers.
  const sections: NonNullable<ShopifyWizardPage['sections']> = [];
  if (app) sections.push({
    id: 'app-configuration', title: 'Configure the app',
    steps: [
      'Check that the shop domain above is your store.',
      app.saved
        ? 'Open the same Mulch Dashboard Sync app in Dev Dashboard.'
        : 'In Dev Dashboard, select Create app → Start from Dev Dashboard. Name it Mulch Dashboard Sync.',
      'Select Create version and set Embedded app OFF.',
      'Paste the App URL, Callback / redirect URL and access scopes below.',
      'Set Shopify API 2026-10, then select Release.',
      'In this app, open Settings → Customer data use (or Access requests → Protected customer data access → Manage). Select Level 1: Customer data and Request access.',
      'Leave the Level 2 fields (name, email, phone, address) unticked. Continue setup below while Shopify reviews the request.',
    ],
    fields: ['applicationUrl', 'callbackUrl', 'scopes'],
  });
  sections.push({
    id: 'shopify-connection', title: 'Connect Shopify',
    steps: [
      ...(!app ? ['Check that the shop domain above is your store.'] : []),
      ...(app && !app.saved ? ['In the same app, open Settings → Credentials. Copy the distinct Client ID and Client Secret into the connection form below.'] : []),
      app?.saved
        ? 'Select Connect Shopify or Reconnect Shopify below. Leave both credential fields blank to reuse the saved app.'
        : 'Select Connect Shopify or Reconnect Shopify in the connection form below.',
      'Approve Shopify access for this store in this same tab, then return here and select Refresh status below.',
    ],
  }, {
    id: 'storefront-connector', title: app ? 'Add the storefront embed' : 'Add the storefront connector',
    steps: app ? [
      'After this store’s app credentials are active, download the connector ZIP below and open INSTALL.md.',
      'Install Node.js 22+ and run npm install -g @shopify/cli@latest.',
      'In an empty folder, run shopify app config link --client-id YOUR_CLIENT_ID using the same app’s public Client ID. Sign in with an authorized Shopify account and select the existing Mulch Dashboard Sync app.',
      'Copy extensions/mulch-checkout from the ZIP next to shopify.app.toml. Run shopify app deploy and confirm the extension release in Shopify.',
      'Open Online Store → Themes and duplicate your live theme. Keep the copy unpublished.',
      'On the unpublished copy, select ⋯ → Edit → Theme settings (paintbrush icon) → App embeds. Enable “Cart checkout guard” and select Save.',
      'Select Preview, add a supported product to the cart and click the Mulch checkout button. Do not enter payment details or submit a payment.',
      'If “Cart checkout guard” is missing, reload the editor and check the extension deployment and unpublished copy.',
    ] : [
      'Download this store’s connector ZIP below and open the manual alternative in INSTALL.md.',
      'Open Online Store → Themes and duplicate your live theme. Keep the copy unpublished.',
      'Follow INSTALL.md and the manual installation controls below to add the connector to that unpublished copy.',
      'Preview the copy and check that a supported cart reaches Mulch checkout. Do not enter payment details or submit a payment.',
    ],
  });
  const groups: (Omit<ShopifyWizardPage, 'tasks' | 'fields'> & { taskIds: string[] })[] = [{
    id: 'configure-app', stage: 'Configure app', title: app ? 'Configure your app and storefront' : 'Connect Shopify and your storefront',
    paragraphs: [], steps: [], sections,
    verification: 'connection',
    taskIds: ['confirm-store', 'dedicated-app', 'app-version', 'app-urls', 'release-app', 'customer-data-access',
      'app-credentials', 'connect-shopify', 'download-connector', 'duplicate-theme', 'copy-connector-files',
      'replace-checkout-controls', 'remove-alternate-checkouts', 'preview-handoff'],
  }, {
    id: 'sync-snapshots', stage: 'Sync snapshots', title: 'Import products and orders',
    paragraphs: [], steps: [
      ...(app ? ['Wait for Shopify to approve the Level 1: Customer data request made during initial setup.'] : []),
      'After Shopify connection is verified, select Sync now below.',
      'Check the sync status, last-synced timestamp and imported product and order snapshots below.',
    ],
    action: 'sync', verification: 'sync', taskIds: ['sync-snapshots'],
  }, {
    id: 'connect-payments', stage: 'Connect payments', title: 'Set up payments',
    paragraphs: [], steps: [
      'Accept the fee policy below and select Record fee-policy consent.',
      'Choose your actual registered country below and select Connect payments.',
      'Continue to Whop’s hosted setup in this same tab and complete your identity, business and bank details there.',
      'After Whop returns here, select Refresh verification below.',
      'If Whop asks for more, select Continue verification below for the same account.',
    ],
    taskIds: ['fee-policy', 'connect-payments', 'refresh-payments'],
  }, {
    id: 'review-store', stage: 'Review store', title: 'Review the store with Mulch',
    paragraphs: [], steps: [
      'Review the shipping settings and store-review controls below.',
      'Ask Mulch to review your products, variants, tax and shipping.',
      'Keep customer payments disabled until Mulch approves.',
    ],
    taskIds: ['review-store'],
  }, {
    id: 'publish-after-approval', stage: 'Publish after approval', title: 'Publish after approval',
    paragraphs: [], steps: [
      'Ask Mulch to authorize and run controlled payment testing, reconcile fees and Shopify orders, and approve launch.',
      'Keep the copy unpublished until Mulch confirms store-review and payment-activation approval.',
      'After Mulch approves, publish the copy: Online Store → Themes → ⋯ on the copy → Publish.',
    ],
    taskIds: ['authorized-payment-tests', 'publish-after-approval'],
  }];
  return groups.map(({ taskIds, ...page }) => {
    const tasks = taskIds.flatMap(id => details.filter(step => step.id === id));
    return { ...page, tasks };
  });
}

/** Map either a primary page ID or an old reading position, never a completion flag. */
export function shopifyWizardPageIndex(pages: ShopifyWizardPage[], stepId: string | null | undefined): number {
  if (typeof stepId !== 'string') return -1;
  // The removed primary install page was never accepted by strict legacy storage,
  // but callers can still map an in-memory old page position to the merged stage.
  if (stepId === 'install-storefront') return pages.findIndex(page => page.id === 'configure-app');
  return pages.findIndex(page => page.id === stepId || page.tasks.some(task => task.id === stepId));
}

/** Persist an exact restored task ID, or the primary page's legacy storage-compatible ID. */
export function shopifyWizardStepId(pages: ShopifyWizardPage[], index: number, preferredStepId?: string): string | null {
  if (!Number.isInteger(index) || index < 0 || index >= pages.length) return null;
  const page = pages[index];
  if (page.tasks.some(task => task.id === preferredStepId)) return preferredStepId!;
  return page.tasks.find(task => task.id === page.id)?.id ?? page.tasks[0]?.id ?? null;
}

/** Preserve exact reading position; connection/sync never prove merchant embed installation. */
export function shopifyWizardResumeIndex(pages: ShopifyWizardPage[], status: ShopifyStatus | null, shopDomain: string, progress: WalkthroughProgress | null = null): number {
  const restored = shopifyWizardPageIndex(pages, progress?.stepId);
  if (restored >= 0) return restored;
  if (pages.some(page => page.sections?.some(section => section.id === 'app-configuration'))) return 0;
  // The legacy null-app mode can still skip its known, verified connection/sync.
  const connection = pages.find(page => page.verification === 'connection');
  const sync = pages.find(page => page.verification === 'sync');
  const bound = status?.shopDomain === shopDomain ? status : null;
  const pending = connection && walkthroughVerified(connection, bound)
    ? sync && walkthroughVerified(sync, bound)
      ? shopifyWizardPageIndex(pages, 'connect-payments')
      : shopifyWizardPageIndex(pages, 'sync-snapshots')
    : 0;
  return Math.max(0, pending);
}

/** Initial opening only. A later status refresh must not repeat the auto-open request. */
export function shopifyWizardOpenRequested(progress: WalkthroughProgress | null, requestedByHash: boolean, autoOpen = false): boolean {
  return requestedByHash === true || progress?.open === true || autoOpen === true && progress === null;
}

const STORAGE_PREFIX = 'mulch:shopify-walkthrough:v1:';
const STORE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SHOP_DOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/;
const STEP_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_PROGRESS_LENGTH = 512;

/** Empty means invalid context: callers must not persist or restore it. No URLs or credentials belong here. */
export function walkthroughStorageKey(storeId: string, shopDomain: string): string {
  if (typeof storeId !== 'string' || typeof shopDomain !== 'string' || storeId !== storeId.trim() ||
      shopDomain !== shopDomain.trim() || !STORE_ID.test(storeId) || !SHOP_DOMAIN.test(shopDomain)) return '';
  return `${STORAGE_PREFIX}${storeId}:${shopDomain}`;
}

function validStorageKey(key: string): boolean {
  if (typeof key !== 'string' || key.length > 256 || !key.startsWith(STORAGE_PREFIX)) return false;
  const parts = key.slice(STORAGE_PREFIX.length).split(':');
  return parts.length === 2 && walkthroughStorageKey(parts[0], parts[1]) === key;
}

function knownStep(stepId: unknown, steps: ShopifyWalkthroughStep[]): stepId is string {
  return typeof stepId === 'string' && stepId.length <= 96 && stepId === stepId.trim() && STEP_ID.test(stepId) &&
    Array.isArray(steps) && steps.some(step => step?.id === stepId);
}

export function readWalkthroughProgress(storage: Pick<Storage, 'getItem'> | null, key: string, steps: ShopifyWalkthroughStep[]): WalkthroughProgress | null {
  try {
    if (!storage || !validStorageKey(key)) return null;
    const raw = storage.getItem(key);
    if (typeof raw !== 'string' || raw.length > MAX_PROGRESS_LENGTH) return null;
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    // Count raw JSON members too: JSON.parse alone silently accepts duplicate keys.
    const members = raw.match(/"(?:[^"\\]|\\.)*"\s*:/g);
    if (keys.length !== 3 || members?.length !== 3 || !keys.every(field => ['version', 'stepId', 'open'].includes(field)) ||
        record.version !== 1 || typeof record.open !== 'boolean' || !knownStep(record.stepId, steps)) return null;
    return { version: 1, stepId: record.stepId, open: record.open };
  } catch { return null; }
}

export function writeWalkthroughProgress(storage: Pick<Storage, 'setItem'> | null, key: string, stepId: string, open: boolean, steps: ShopifyWalkthroughStep[]): boolean {
  try {
    if (!storage || !validStorageKey(key) || !knownStep(stepId, steps) || typeof open !== 'boolean') return false;
    storage.setItem(key, JSON.stringify({ version: 1, stepId, open } satisfies WalkthroughProgress));
    return true;
  } catch { return false; }
}

function exactRequiredScopes(scopes: unknown): scopes is string[] {
  if (!Array.isArray(scopes) || !scopes.every(scope => typeof scope === 'string') || new Set(scopes).size !== scopes.length) return false;
  return scopes.includes('read_products') &&
    (scopes.length === 2 && scopes.includes('read_orders') ||
      scopes.includes('write_orders') && (scopes.length === 2 || scopes.length === 3 && scopes.includes('read_orders')));
}

function verifiedConnection(status: ShopifyStatus | null): status is ShopifyStatus {
  if (!status || status.configured !== true || status.connected !== true || status.status !== 'connected' ||
      typeof status.shopDomain !== 'string' || status.shopDomain !== status.shopDomain.trim() || !SHOP_DOMAIN.test(status.shopDomain) ||
      status.merchantApp?.enabled === true && status.merchantApp.ready !== true) return false;
  const required = status.merchantApp?.scopes ?? (status.orderWriteRequested === true
    ? ['read_products', 'read_orders', 'write_orders'] : ['read_products', 'read_orders']);
  if (!exactRequiredScopes(required) || !exactRequiredScopes(status.scopes) ||
      status.orderWriteRequested === true && !required.includes('write_orders')) return false;
  // write_orders implies read_orders; never accept duplicates or additional scopes.
  return required.includes('write_orders') === status.scopes.includes('write_orders');
}

/** Display evidence only, never access authority. The caller must bind status to its selected store/domain. */
export function walkthroughVerified(step: ShopifyWalkthroughStep, status: ShopifyStatus | null): boolean {
  if (step.verification !== 'connection' && step.verification !== 'sync') return false;
  if (!verifiedConnection(status)) return false;
  if (step.verification === 'connection') return true;
  const sync = status.sync;
  // The existing server uses completed; synced is also an explicit complete state.
  return !!sync && ['synced', 'completed'].includes(sync.state) &&
    typeof sync.lastSyncedAt === 'string' && sync.lastSyncedAt.length > 0 && sync.lastSyncedAt.length <= 64 &&
    Number.isFinite(Date.parse(sync.lastSyncedAt)) && (sync.truncated === undefined || sync.truncated === false);
}
