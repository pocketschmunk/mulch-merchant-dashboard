import { readFile } from 'node:fs/promises';
import { fail } from './security.js';

const MAX_BYTES = 256 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PUBLIC_CLIENT_ID = /^[A-Za-z0-9_-]{16,128}$/;
const TOKEN_PREFIX = /^(?:shpat_|shpca_|shpss_|shppa_|sk_live_|sk_test_)/i;
const SHOP_DOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/;
const SCRIPT = new URL('../../storefront/assets/mulch-shopper-checkout.js', import.meta.url);
const SNIPPET = new URL('../../storefront/snippets/mulch-shopper-checkout.liquid', import.meta.url);
// Same generic extension source the Mulch operator helper prepares; merchants deploy it
// into their own Dev Dashboard app, so no operator CLI access is required.
const EMBED_DIRECTORY = new URL('../../shopify-custom-app/extensions/mulch-checkout/', import.meta.url);
const EMBED_FILES = ['shopify.extension.toml', 'blocks/mulch-checkout.liquid', 'assets/mulch-checkout-embed.js', 'assets/mulch-checkout-embed.css'];
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value >>> 0;
});

function configuration(input) {
  if (!input || Object.getPrototypeOf(input) !== Object.prototype ||
      ![2, 3].includes(Reflect.ownKeys(input).length) ||
      !Reflect.ownKeys(input).every(key => key === 'storeId' || key === 'appOrigin' || key === 'embed')) {
    fail('invalid_input', 'Connector configuration must contain only storeId, appOrigin and optional embed.');
  }
  const descriptors = Object.getOwnPropertyDescriptors(input);
  const storeId = descriptors.storeId?.value;
  const appOrigin = descriptors.appOrigin?.value;
  const embed = descriptors.embed?.value;
  if (typeof storeId !== 'string' || storeId.length !== 36 || !UUID.test(storeId)) {
    fail('invalid_input', 'Connector store ID must be a canonical lowercase UUID.');
  }
  if (typeof appOrigin !== 'string' || appOrigin.length > 2048 ||
      /[\s\u0000-\u001f\u007f\\<>"'`{}]/.test(appOrigin)) {
    fail('invalid_input', 'Connector application origin must be a bare HTTPS origin.');
  }
  let parsed;
  try { parsed = new URL(appOrigin); } catch {
    fail('invalid_input', 'Connector application origin must be a bare HTTPS origin.');
  }
  if (parsed.protocol !== 'https:' || parsed.origin !== appOrigin || parsed.username ||
      parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') {
    fail('invalid_input', 'Connector application origin must be a bare HTTPS origin.');
  }
  let binding = null;
  if (embed !== undefined && embed !== null) {
    if (Object.getPrototypeOf(embed) !== Object.prototype || Reflect.ownKeys(embed).length !== 2 ||
        !Reflect.ownKeys(embed).every(key => key === 'clientId' || key === 'shopDomain')) {
      fail('invalid_input', 'Connector embed binding must contain only clientId and shopDomain.');
    }
    const { clientId, shopDomain } = Object.getOwnPropertyDescriptors(embed);
    const publicId = clientId?.value, shop = shopDomain?.value;
    if (typeof publicId !== 'string' || !PUBLIC_CLIENT_ID.test(publicId) || TOKEN_PREFIX.test(publicId) || shop === publicId) {
      fail('invalid_input', 'Connector embed binding needs the app’s public Client ID, never a token or secret.');
    }
    if (typeof shop !== 'string' || shop.length > 128 || !SHOP_DOMAIN.test(shop)) {
      fail('invalid_input', 'Connector embed binding needs the exact canonical shop.myshopify.com domain.');
    }
    binding = { clientId: publicId, shopDomain: shop };
  }
  return { storeId, appOrigin, embed: binding };
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ byte) & 0xff];
  return (crc ^ 0xffffffff) >>> 0;
}

// ZIP method 0 (STORE), with no extras, comments, descriptors or variable timestamps.
function zip(entries) {
  const localParts = [], centralParts = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const filename = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x21, 12); // 1980-01-01; DOS time stays midnight.
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(filename.length, 26);
    localParts.push(local, filename, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(filename.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, filename);
    offset += local.length + filename.length + data.length;
  }
  const centralDirectory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  const size = offset + centralDirectory.length + end.length;
  if (size > MAX_BYTES) fail('connector_unavailable', 'The storefront connector package is unavailable.', 503);
  return Buffer.concat([...localParts, centralDirectory, end], size);
}

function embedInstructions(storeId, appOrigin, embed) {
  if (!embed) {
    return `## Option A — App embed (available after you connect Shopify)

Your store's Mulch Dashboard Sync app credentials are not saved in Mulch yet, so this ZIP does not include the embed folder. Finish the Connect Shopify page first, then download this ZIP again to get extensions/mulch-checkout. Meanwhile you can use the manual files below (Option B).
`;
  }
  return `## Option A — Add the Mulch checkout embed to your own app (recommended)

This ZIP includes extensions/mulch-checkout, prepared for Client ID ${embed.clientId} and store ${embed.shopDomain}. You deploy it yourself, signed in to your own Shopify account. Mulch never needs access to your app.

1. Install Node.js 18 or later and the Shopify CLI: \`npm install -g @shopify/cli@latest\`
2. In an empty folder, run \`shopify app config link --client-id ${embed.clientId}\` and choose your existing Mulch Dashboard Sync app. Do not create a new app.
3. Copy the extensions/mulch-checkout folder from this ZIP next to the linked shopify.app.toml file.
4. Run \`shopify app deploy\` and confirm the release when Shopify opens the confirmation page.
5. In Shopify Admin, open Online Store → Themes. Duplicate your live theme, then on the copy click ⋯ → Edit → Theme settings (paintbrush icon) → App embeds → turn on "Cart checkout guard" → Save.
6. Preview the copy, add a product to the cart and click the Mulch checkout button. Mulch checkout should open. Do not enter payment details.

The embed does nothing until it is turned on in a theme, and it renders only on ${embed.shopDomain}. Keep the copy unpublished until Mulch approves it.
`;
}

function instructions(storeId, appOrigin, embed) {
  return `# Mulch storefront connector

${embedInstructions(storeId, appOrigin, embed)}
## Option B — Manual connector files (if you do not use the app embed)

Store ID: ${storeId}
Application origin: ${appOrigin}
HTTPS checkout URL: ${appOrigin}/checkout/store/${storeId}

This is NOT a full Shopify theme. It is a store-bound source connector, not a Shopify payment provider or native payment integration. Each merchant must download their own ZIP; do not reuse this package for another store. The snippet contains this store's fixed origin and UUID; preserve those assignments.

## Install only on an unpublished duplicate theme

1. Duplicate the merchant's theme and keep that duplicate unpublished. Do not upload this ZIP as a complete theme.
2. In the duplicate theme's code editor, copy assets/mulch-shopper-checkout.js and snippets/mulch-shopper-checkout.liquid into the corresponding folders. The JavaScript is unchanged from the reviewed connector source.
3. Replace ordinary checkout controls in the cart page, cart drawer, and cart notification with the snippet. Pass the actual form ID for each surface. For a cart form whose ID really is cart:

   \`\`\`liquid
   {% render 'mulch-shopper-checkout', cart_form_id: 'cart' %}
   \`\`\`

   Use the drawer's or notification's actual form ID instead when different; do not blindly reuse cart. Preserve the cart_form_id argument. The snippet is not a global replacement for all checkout routes.
4. Review and remove accelerated/express checkout, dynamic checkout buttons, direct checkout links, and app-generated checkout routes from every applicable storefront surface before claiming exclusive Mulch checkout coverage. Hiding controls inside this snippet does not disable routes elsewhere. There must be no Shop Pay or native Shopify checkout fallback, including on errors or when JavaScript is missing.

## Test the handoff without payment

Preview only the unpublished duplicate. Test the cart page, drawer, and notification, including section refreshes, form submission, JavaScript disabled, unsupported carts, and a blocked/unavailable backend. Confirm the connector either hands off to the HTTPS checkout URL above or fails closed without an alternate checkout. Test the blocked-backend handoff without payment: do not enter payment details or attempt a charge. An unavailable backend must not trigger Shop Pay or native checkout. The checkout URL alone is not a payable checkout session.

The connector reads cart variant IDs and quantities; it does not trust browser prices. The server independently verifies pricing, products, quantities, store binding, and all checkout eligibility gates. Generating or installing this package does not bypass product review, activate payments, or prove any gate has passed.

This download performs no automatic publication or payment activation. It is preparation only, not a claim of live readiness or paid native acceptance. A successful handoff is not evidence of an accepted payment. Keep the theme unpublished until the merchant's separate review and authorization requirements are satisfied.
`;
}

async function preparedEmbed(storeId, appOrigin, embed) {
  const files = new Map();
  try {
    for (const file of EMBED_FILES) files.set(file, await readFile(new URL(file, EMBED_DIRECTORY), 'utf8'));
  } catch { fail('connector_unavailable', 'The storefront connector package is unavailable.', 503); }
  let liquid = files.get('blocks/mulch-checkout.liquid');
  const presets = { '__MULCH_CLIENT_ID__': embed.clientId, '__MULCH_STORE_ID__': storeId, '__MULCH_APP_ORIGIN__': appOrigin, '__MULCH_SHOP_DOMAIN__': embed.shopDomain };
  for (const [placeholder, value] of Object.entries(presets)) {
    if (liquid.split(placeholder).length !== 2) fail('connector_unavailable', 'The storefront connector package is unavailable.', 503);
    liquid = liquid.replace(placeholder, value);
  }
  if (!liquid.includes('{% assign mulch_preset_ready = false %}')) fail('connector_unavailable', 'The storefront connector package is unavailable.', 503);
  files.set('blocks/mulch-checkout.liquid', liquid.replace('{% assign mulch_preset_ready = false %}', '{% assign mulch_preset_ready = true %}'));
  return EMBED_FILES.map(file => [`extensions/mulch-checkout/${file}`, Buffer.from(files.get(file))]);
}

export async function createStorefrontConnectorPackage(input) {
  const { storeId, appOrigin, embed } = configuration(input);
  let script, snippet;
  try { [script, snippet] = await Promise.all([readFile(SCRIPT), readFile(SNIPPET)]); }
  catch { fail('connector_unavailable', 'The storefront connector package is unavailable.', 503); }
  const extension = embed ? await preparedEmbed(storeId, appOrigin, embed) : [];
  // Assign before the wrapper markup. Do not overwrite cart_form_id or recurse via render.
  // Fixed bindings cannot accidentally inherit another merchant's render arguments.
  const defaults = `{% assign mulch_app_origin = ${JSON.stringify(appOrigin)} %}\n{% assign mulch_store_id = ${JSON.stringify(storeId)} %}\n`;
  const body = zip([
    ...extension,
    ['assets/mulch-shopper-checkout.js', script],
    ['snippets/mulch-shopper-checkout.liquid', Buffer.concat([Buffer.from(defaults), snippet])],
    ['INSTALL.md', Buffer.from(instructions(storeId, appOrigin, embed))],
  ]);
  return { body, filename: `mulch-storefront-connector-${storeId}.zip`, contentType: 'application/zip' };
}
