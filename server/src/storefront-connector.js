import { readFile } from 'node:fs/promises';
import { fail } from './security.js';

const MAX_BYTES = 256 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SCRIPT = new URL('../../storefront/assets/mulch-shopper-checkout.js', import.meta.url);
const SNIPPET = new URL('../../storefront/snippets/mulch-shopper-checkout.liquid', import.meta.url);
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value >>> 0;
});

function configuration(input) {
  if (!input || Object.getPrototypeOf(input) !== Object.prototype ||
      Reflect.ownKeys(input).length !== 2 ||
      !Reflect.ownKeys(input).every(key => key === 'storeId' || key === 'appOrigin')) {
    fail('invalid_input', 'Connector configuration must contain only storeId and appOrigin.');
  }
  const descriptors = Object.getOwnPropertyDescriptors(input);
  const storeId = descriptors.storeId?.value;
  const appOrigin = descriptors.appOrigin?.value;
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
  return { storeId, appOrigin };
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

function instructions(storeId, appOrigin) {
  return `# Mulch storefront connector — manual preparation only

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

export async function createStorefrontConnectorPackage(input) {
  const { storeId, appOrigin } = configuration(input);
  let script, snippet;
  try { [script, snippet] = await Promise.all([readFile(SCRIPT), readFile(SNIPPET)]); }
  catch { fail('connector_unavailable', 'The storefront connector package is unavailable.', 503); }
  // Assign before the wrapper markup. Do not overwrite cart_form_id or recurse via render.
  // Fixed bindings cannot accidentally inherit another merchant's render arguments.
  const defaults = `{% assign mulch_app_origin = ${JSON.stringify(appOrigin)} %}\n{% assign mulch_store_id = ${JSON.stringify(storeId)} %}\n`;
  const body = zip([
    ['assets/mulch-shopper-checkout.js', script],
    ['snippets/mulch-shopper-checkout.liquid', Buffer.concat([Buffer.from(defaults), snippet])],
    ['INSTALL.md', Buffer.from(instructions(storeId, appOrigin))],
  ]);
  return { body, filename: `mulch-storefront-connector-${storeId}.zip`, contentType: 'application/zip' };
}
