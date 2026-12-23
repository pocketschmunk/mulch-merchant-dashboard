import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { createStorefrontConnectorPackage } from '../src/storefront-connector.js';

const storeId = '01234567-89ab-4cde-8fab-0123456789ab';
const appOrigin = 'https://mulch.example.com';
const configuration = { storeId, appOrigin };
const names = ['assets/mulch-shopper-checkout.js', 'snippets/mulch-shopper-checkout.liquid', 'INSTALL.md'];
const embedBinding = { clientId: 'abcdEFGH1234567890_wxyz', shopDomain: 'demo-shop.myshopify.com' };
const embedNames = ['extensions/mulch-checkout/shopify.extension.toml', 'extensions/mulch-checkout/blocks/mulch-checkout.liquid',
  'extensions/mulch-checkout/assets/mulch-checkout-embed.js', 'extensions/mulch-checkout/assets/mulch-checkout-embed.css'];
const withEmbed = { ...configuration, embed: embedBinding };

// Independent bit-at-a-time reference, rather than the generator's lookup table.
function referenceCrc(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function inspectZip(body, expected = names) {
  assert.ok(Buffer.isBuffer(body));
  assert.ok(body.length <= 256 * 1024);
  const end = body.length - 22;
  assert.equal(body.readUInt32LE(end), 0x06054b50);
  assert.equal(body.readUInt16LE(end + 4), 0);
  assert.equal(body.readUInt16LE(end + 6), 0);
  assert.equal(body.readUInt16LE(end + 8), expected.length);
  assert.equal(body.readUInt16LE(end + 10), expected.length);
  assert.equal(body.readUInt16LE(end + 20), 0);
  const centralSize = body.readUInt32LE(end + 12);
  const centralStart = body.readUInt32LE(end + 16);
  assert.equal(centralStart + centralSize, end);
  const entries = new Map();
  let central = centralStart, nextLocal = 0;
  for (const expectedName of expected) {
    assert.equal(body.readUInt32LE(central), 0x02014b50);
    assert.equal(body.readUInt16LE(central + 4), 20);
    assert.equal(body.readUInt16LE(central + 6), 20);
    assert.equal(body.readUInt16LE(central + 8), 0); // No encryption or data descriptor.
    assert.equal(body.readUInt16LE(central + 10), 0); // STORE only.
    assert.equal(body.readUInt16LE(central + 12), 0);
    assert.equal(body.readUInt16LE(central + 14), 0x21);
    const crc = body.readUInt32LE(central + 16);
    const size = body.readUInt32LE(central + 20);
    assert.equal(body.readUInt32LE(central + 24), size);
    const nameLength = body.readUInt16LE(central + 28);
    assert.equal(body.readUInt16LE(central + 30), 0);
    assert.equal(body.readUInt16LE(central + 32), 0);
    assert.equal(body.readUInt16LE(central + 34), 0);
    assert.equal(body.readUInt16LE(central + 36), 0);
    assert.equal(body.readUInt32LE(central + 38), 0);
    const local = body.readUInt32LE(central + 42);
    assert.equal(local, nextLocal);
    const name = body.subarray(central + 46, central + 46 + nameLength).toString('utf8');
    assert.equal(name, expectedName);
    assert.equal(body.readUInt32LE(local), 0x04034b50);
    assert.equal(body.readUInt16LE(local + 4), 20);
    assert.equal(body.readUInt16LE(local + 6), 0);
    assert.equal(body.readUInt16LE(local + 8), 0);
    assert.equal(body.readUInt16LE(local + 10), 0);
    assert.equal(body.readUInt16LE(local + 12), 0x21);
    assert.equal(body.readUInt32LE(local + 14), crc);
    assert.equal(body.readUInt32LE(local + 18), size);
    assert.equal(body.readUInt32LE(local + 22), size);
    assert.equal(body.readUInt16LE(local + 26), nameLength);
    assert.equal(body.readUInt16LE(local + 28), 0);
    assert.equal(body.subarray(local + 30, local + 30 + nameLength).toString('utf8'), name);
    const data = body.subarray(local + 30 + nameLength, local + 30 + nameLength + size);
    assert.equal(referenceCrc(data), crc);
    entries.set(name, data);
    nextLocal = local + 30 + nameLength + size;
    central += 46 + nameLength;
  }
  assert.equal(nextLocal, centralStart);
  assert.equal(central, end);
  return entries;
}

function safeInvalid(error) {
  assert.equal(error.code, 'invalid_input');
  assert.equal(error.status, 400);
  assert.ok(!error.message.includes('SYNTHETIC_PRIVATE'));
  assert.equal(error.details, undefined);
  return true;
}

test('returns a bounded, deterministic STORE-only ZIP with valid local/central records and CRC32', async () => {
  assert.equal(referenceCrc(Buffer.from('123456789')), 0xcbf43926);
  const first = await createStorefrontConnectorPackage(configuration);
  const second = await createStorefrontConnectorPackage(configuration);
  assert.deepEqual(Object.keys(first).sort(), ['body', 'contentType', 'filename']);
  assert.equal(first.contentType, 'application/zip');
  assert.equal(first.filename, `mulch-storefront-connector-${storeId}.zip`);
  assert.deepEqual(first, second);
  assert.deepEqual([...inspectZip(first.body).keys()], names);
});

test('Python zipfile independently opens all entries and verifies their CRCs, with and without the embed', async () => {
  for (const [input, expected] of [[configuration, names], [withEmbed, [...embedNames, ...names]]]) {
  const { body } = await createStorefrontConnectorPackage(input);
  const result = spawnSync('python3', ['-c', `
import io, json, sys, zipfile
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as archive:
    assert archive.testzip() is None
    for entry in archive.infolist():
        assert entry.compress_type == zipfile.ZIP_STORED
        assert entry.date_time == (1980, 1, 1, 0, 0, 0)
        assert entry.file_size == entry.compress_size
        assert not entry.flag_bits & 1
    print(json.dumps(archive.namelist()))
`], { input: body, maxBuffer: 65536, timeout: 10000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr.toString());
  assert.deepEqual(JSON.parse(result.stdout.toString()), expected);
  }
});

test('packages unchanged JavaScript and exactly JSON-quoted local bindings before the original snippet', async () => {
  const entries = inspectZip((await createStorefrontConnectorPackage(configuration)).body);
  const originalScript = await readFile(new URL('../../storefront/assets/mulch-shopper-checkout.js', import.meta.url));
  const originalSnippet = await readFile(new URL('../../storefront/snippets/mulch-shopper-checkout.liquid', import.meta.url));
  assert.deepEqual(entries.get(names[0]), originalScript);
  const prefix = `{% assign mulch_app_origin = ${JSON.stringify(appOrigin)} %}\n{% assign mulch_store_id = ${JSON.stringify(storeId)} %}\n`;
  assert.deepEqual(entries.get(names[1]), Buffer.concat([Buffer.from(prefix), originalSnippet]));
  const liquid = entries.get(names[1]).toString();
  assert.ok(liquid.indexOf('assign mulch_store_id') < liquid.indexOf('<div data-mulch-shopper-checkout'));
  assert.match(liquid, /data-mulch-cart-form-id="{{ cart_form_id \| escape }}"/);
  assert.match(liquid, /form="{{ cart_form_id \| escape }}"/);
  assert.doesNotMatch(liquid, /assign cart_form_id/);
  const executableLiquid = liquid.replace(/{% comment %}[\s\S]*?{% endcomment %}/g, '');
  assert.doesNotMatch(executableLiquid, /{%\s*render/);
});

test('each merchant receives its own bindings, installation URL, and filename without cross-store reuse', async () => {
  const other = { storeId: 'fedcba98-7654-8abc-b123-abcdef012345', appOrigin: 'https://other.example.com:8443' };
  const first = await createStorefrontConnectorPackage(configuration);
  const second = await createStorefrontConnectorPackage(other);
  assert.notDeepEqual(first.body, second.body);
  assert.equal(second.filename, `mulch-storefront-connector-${other.storeId}.zip`);
  const entries = inspectZip(second.body);
  for (const name of [names[1], names[2]]) {
    const text = entries.get(name).toString();
    assert.ok(text.includes(other.storeId));
    assert.ok(text.includes(other.appOrigin));
    assert.ok(!text.includes(storeId));
    assert.ok(!text.includes(appOrigin));
  }
  assert.ok(entries.get('INSTALL.md').toString().includes(`${other.appOrigin}/checkout/store/${other.storeId}`));
});

test('accepts the canonical UUID version 1–8 and RFC variant 8, 9, a, b forms', async () => {
  for (const version of '12345678') {
    for (const variant of '89ab') {
      const id = `01234567-89ab-${version}cde-${variant}fab-0123456789ab`;
      assert.equal((await createStorefrontConnectorPackage({ storeId: id, appOrigin })).filename,
        `mulch-storefront-connector-${id}.zip`);
    }
  }
});

test('rejects noncanonical, unsupported, and injectable UUIDs with safe errors', async () => {
  for (const invalid of [undefined, null, 4, {}, '', storeId.toUpperCase(), ` ${storeId}`, `${storeId}\n`,
    storeId.replace('-4cde-', '-0cde-'), storeId.replace('-4cde-', '-9cde-'),
    storeId.replace('-8fab-', '-7fab-'), storeId.replace('-8fab-', '-cfab-'),
    storeId.replaceAll('-', ''), `{${storeId}}`, `${storeId}/../SYNTHETIC_PRIVATE`,
    'SYNTHETIC_PRIVATE" %}{% assign cart_form_id = "evil', '00000000-0000-0000-0000-000000000000']) {
    await assert.rejects(createStorefrontConnectorPackage({ storeId: invalid, appOrigin }), safeInvalid);
  }
});

test('rejects noncanonical origins, paths, credentials, queries, fragments, and Liquid/URL injection', async () => {
  for (const invalid of [undefined, null, 1, {}, '', 'http://mulch.example.com', '//mulch.example.com',
    `${appOrigin}/`, `${appOrigin}/path`, `${appOrigin}/..`, `${appOrigin}?`, `${appOrigin}#`,
    `${appOrigin}?SYNTHETIC_PRIVATE=1`, `${appOrigin}#SYNTHETIC_PRIVATE`,
    'https://SYNTHETIC_PRIVATE@mulch.example.com', 'https://user:SYNTHETIC_PRIVATE@mulch.example.com',
    'https://@mulch.example.com', 'HTTPS://mulch.example.com', 'https://MULCH.example.com',
    `${appOrigin}:443`, ` ${appOrigin}`, `${appOrigin}\n`, 'https://mulch.\nexample.com',
    'https://mulch.example.com\\evil', 'https://mulch.example.com/%2fSYNTHETIC_PRIVATE',
    'https://mulch.example.com\" %}{% assign cart_form_id = \"evil',
    "https://a'b.example.com", 'https://{{SYNTHETIC_PRIVATE}}.example.com', 'https://x<script>.example.com',
    `https://${'a'.repeat(2050)}.example.com`]) {
    await assert.rejects(createStorefrontConnectorPackage({ storeId, appOrigin: invalid }), safeInvalid);
  }
});

test('requires exactly two or three own data keys and never evaluates supplied accessors', async () => {
  let accessed = false;
  const getter = { appOrigin };
  Object.defineProperty(getter, 'storeId', { enumerable: true, get() { accessed = true; return storeId; } });
  const inherited = Object.assign(Object.create({ inherited: true }), configuration);
  const symbol = { ...configuration, [Symbol('SYNTHETIC_PRIVATE')]: 'extra' };
  for (const invalid of [undefined, null, [], 'input', {}, { storeId }, { appOrigin },
    { ...configuration, themeId: 'SYNTHETIC_PRIVATE' }, { ...configuration, secret: 'SYNTHETIC_PRIVATE' },
    { ...withEmbed, extra: 'SYNTHETIC_PRIVATE' },
    Object.assign(Object.create(null), configuration), inherited, getter, symbol]) {
    await assert.rejects(createStorefrontConnectorPackage(invalid), safeInvalid);
  }
  assert.equal(accessed, false);
});

test('INSTALL is store-specific preparation, covers all surfaces, and makes no activation or native acceptance claim', async () => {
  const install = inspectZip((await createStorefrontConnectorPackage(configuration)).body).get('INSTALL.md').toString();
  for (const expected of ['NOT a full Shopify theme', 'unpublished duplicate', 'assets/mulch-shopper-checkout.js',
    'snippets/mulch-shopper-checkout.liquid', "{% render 'mulch-shopper-checkout', cart_form_id: 'cart' %}",
    'actual form ID', 'cart page', 'cart drawer', 'cart notification', 'accelerated/express checkout',
    'dynamic checkout buttons', 'direct checkout links', 'app-generated checkout routes',
    'before claiming exclusive', 'blocked-backend handoff without payment', 'no Shop Pay or native Shopify checkout fallback',
    'server independently verifies pricing', 'Each merchant must download their own ZIP',
    'does not bypass product review', 'no automatic publication or payment activation',
    'not a claim of live readiness or paid native acceptance']) assert.ok(install.includes(expected), expected);
  assert.ok(install.includes(`${appOrigin}/checkout/store/${storeId}`));
});

test('generation makes no network/provider calls, includes no secrets, and emits no native-checkout links', async () => {
  const originalFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = () => { fetches++; throw new Error('No network is permitted'); };
  try {
    const entries = inspectZip((await createStorefrontConnectorPackage(configuration)).body);
    for (const data of entries.values()) {
      const text = data.toString();
      assert.doesNotMatch(text, /SYNTHETIC_PRIVATE|sk_live_|whop_api_key|SHOPIFY_API_SECRET/);
      assert.doesNotMatch(text, /(?:href|action)\s*=\s*["']\/?(?:checkout|payments)(?:["'/?])/i);
      assert.doesNotMatch(text, /https:\/\/(?:shop\.app|checkout\.shopify\.com)(?:[/?"'\s]|$)/i);
      assert.doesNotMatch(text, /location\.(?:assign|replace)\(\s*["']\/?checkout/i);
    }
    assert.equal(fetches, 0);
    const source = await readFile(new URL('../src/storefront-connector.js', import.meta.url), 'utf8');
    assert.doesNotMatch(source, /process\.env|fetch\(|from ['"](?:https?|@whop|@shopify|\.\/models|\.\/entitlements)/);
  } finally { globalThis.fetch = originalFetch; }
});

test('embed folder is prepared for the saved app: placeholders replaced, preset ready, store-bound, no secrets', async () => {
  const entries = inspectZip((await createStorefrontConnectorPackage(withEmbed)).body, [...embedNames, ...names]);
  const liquid = entries.get(embedNames[1]).toString();
  for (const value of [embedBinding.clientId, storeId, appOrigin, embedBinding.shopDomain]) assert.ok(liquid.includes(value), value);
  assert.doesNotMatch(liquid, /__MULCH_/);
  assert.match(liquid, /\{% assign mulch_preset_ready = true %\}/);
  assert.match(liquid, /shop\.permanent_domain == mulch_shop_domain/);
  const template = await readFile(new URL('../../shopify-custom-app/extensions/mulch-checkout/blocks/mulch-checkout.liquid', import.meta.url), 'utf8');
  assert.equal(liquid, template.replace('{% assign mulch_preset_ready = false %}', '{% assign mulch_preset_ready = true %}')
    .replace('__MULCH_CLIENT_ID__', embedBinding.clientId).replace('__MULCH_STORE_ID__', storeId)
    .replace('__MULCH_APP_ORIGIN__', appOrigin).replace('__MULCH_SHOP_DOMAIN__', embedBinding.shopDomain));
  for (const [name, source] of [['shopify.extension.toml', 'shopify-custom-app/extensions/mulch-checkout/shopify.extension.toml'],
    ['assets/mulch-checkout-embed.js', 'shopify-custom-app/extensions/mulch-checkout/assets/mulch-checkout-embed.js'],
    ['assets/mulch-checkout-embed.css', 'shopify-custom-app/extensions/mulch-checkout/assets/mulch-checkout-embed.css']]) {
    assert.deepEqual(entries.get(`extensions/mulch-checkout/${name}`), await readFile(new URL(`../../${source}`, import.meta.url)));
  }
  const install = entries.get('INSTALL.md').toString();
  for (const expected of ['Option A', 'Option B', `shopify app config link --client-id ${embedBinding.clientId}`,
    'shopify app deploy', 'npm install -g @shopify/cli@latest', 'extensions/mulch-checkout', 'Cart checkout guard',
    'Mulch never needs access to your app', 'Online Store → Themes', 'Theme settings']) assert.ok(install.includes(expected), expected);
  assert.match(install, /extensions\/mulch-checkout.*prepared for Client ID abcdEFGH1234567890_wxyz and store demo-shop\.myshopify\.com/);
});

test('without a saved app the ZIP omits the embed folder and explains how to get it', async () => {
  const entries = inspectZip((await createStorefrontConnectorPackage(configuration)).body);
  assert.equal(entries.size, 3);
  const install = entries.get('INSTALL.md').toString();
  assert.match(install, /Option A — App embed \(available after you connect Shopify\)/);
  assert.match(install, /download this ZIP again/);
  assert.ok(install.includes("{% render 'mulch-shopper-checkout', cart_form_id: 'cart' %}"));
});

test('rejects token-like, malformed or injected embed bindings without echoing them', async () => {
  for (const embed of [{ clientId: 'shpat_SYNTHETIC_PRIVATE123456', shopDomain: embedBinding.shopDomain },
    { clientId: embedBinding.clientId, shopDomain: 'SYNTHETIC_PRIVATE.myshopify.com' },
    { clientId: embedBinding.clientId, shopDomain: 'Demo.myshopify.com' },
    { clientId: embedBinding.clientId, shopDomain: embedBinding.shopDomain, extra: 'x' },
    { clientId: 'short', shopDomain: embedBinding.shopDomain },
    { clientId: embedBinding.clientId }, 'string', [], Object.assign(Object.create(null), embedBinding),
    { clientId: embedBinding.clientId, shopDomain: embedBinding.clientId }]) {
    await assert.rejects(createStorefrontConnectorPackage({ ...configuration, embed }), safeInvalid);
  }
});
