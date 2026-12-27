#!/usr/bin/env node
/** Local source preparation only. Never authenticates, invokes Shopify CLI or deploys. */
import { constants } from 'node:fs';
import { lstat, open, readFile, realpath, mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const APP_ORIGIN = 'https://mulch-merchant-dashboard.onrender.com';
export const CALLBACK_URL = `${APP_ORIGIN}/api/shopify/callback`;
export const API_VERSION = '2026-10';
const scopes = ['read_products', 'read_orders', 'write_orders'];
const canonicalUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const publicClientID = /^[A-Za-z0-9_-]{16,128}$/;
const tokenPrefix = /^(?:shpat_|shpca_|shpss_|shppa_|sk_live_|sk_test_)/i;
const templateDirectory = fileURLToPath(new URL('../shopify-custom-app/extensions/mulch-checkout/', import.meta.url));
const files = ['shopify.extension.toml', 'blocks/mulch-checkout.liquid', 'assets/mulch-checkout-embed.js', 'assets/mulch-checkout-embed.css'];
const fail = message => { throw new Error(message); };

/**
 * Deliberately narrow reader for the ordinary plain-key Shopify CLI TOML format.
 * It scans quoted strings/comments/balanced multiline arrays before considering
 * assignments, so comments, unknown values and nested tables cannot spoof a key.
 * Unsupported quoted/dotted keys, multiline strings or table aliases fail closed.
 * This is not a general TOML parser. The pulled configuration is never rewritten.
 */
export function verifyAppConfig(source, clientId) {
  if (typeof source !== 'string' || Buffer.byteLength(source, 'utf8') > 131072 || source.includes('\0')) fail('Invalid app configuration');
  const statements = [];
  let current = '', quote = null, escaped = false, comment = false;
  const brackets = [];
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if (comment) {
      if (char !== '\n') continue;
      comment = false;
    }
    if (quote) {
      if (char === '\n' || char === '\r') fail('Unsupported multiline TOML string');
      current += char;
      if (quote === '"' && escaped) { escaped = false; continue; }
      if (quote === '"' && char === '\\') { escaped = true; continue; }
      if (char === quote) quote = null;
      continue;
    }
    if (char === '#') { comment = true; continue; }
    if (char === '"' || char === "'") {
      if (source.slice(index, index + 3) === char.repeat(3)) fail('Unsupported multiline TOML string');
      quote = char; current += char; continue;
    }
    if (char === '[' || char === '{') brackets.push(char);
    if (char === ']' || char === '}') {
      if (brackets.pop() !== (char === ']' ? '[' : '{')) fail('Invalid TOML delimiters');
    }
    if (char === '\n' && brackets.length === 0) {
      if (current.trim()) statements.push(current.trim());
      current = '';
    } else current += char;
  }
  if (quote || escaped || brackets.length) fail('Incomplete TOML configuration');
  if (current.trim()) statements.push(current.trim());
  let table = '', arrayIndex = 0;
  const values = new Map();
  const tables = new Set();
  const plainPath = '[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)*';
  const tableExpression = new RegExp(`^\\[(${plainPath})\\]$`);
  const arrayExpression = new RegExp(`^\\[\\[(${plainPath})\\]\\]$`);
  const required = new Set(['client_id', 'application_url', 'embedded', 'access_scopes.scopes', 'access_scopes.optional_scopes', 'access_scopes.use_legacy_install_flow', 'auth.redirect_urls', 'webhooks.api_version']);
  for (const statement of statements) {
    const array = statement.match(arrayExpression);
    const header = statement.match(tableExpression);
    if (array) { table = `${array[1]}#${++arrayIndex}`; continue; }
    if (header) {
      if (tables.has(header[1])) fail('Duplicate TOML table');
      tables.add(header[1]); table = header[1]; continue;
    }
    const assignment = statement.match(/^([A-Za-z0-9_-]+)\s*=\s*([\s\S]+)$/);
    if (!assignment) fail('Unsupported TOML syntax; use the plain-key Shopify CLI configuration');
    const [, key, value] = assignment;
    if (/secret|token|password|credential/i.test(key)) fail('App configuration must not contain credentials');
    const fullKey = table ? `${table}.${key}` : key;
    if (values.has(fullKey)) fail('Duplicate TOML key');
    values.set(fullKey, value.trim());
  }
  const stringValue = raw => {
    if (typeof raw !== 'string') fail('Missing required app configuration value');
    if (/^'[^'\r\n]*'$/.test(raw)) return raw.slice(1, -1);
    if (/^"(?:[^"\\\r\n]|\\.)*"$/.test(raw)) {
      try { const value = JSON.parse(raw); if (typeof value === 'string') return value; } catch { /* Fail below. */ }
    }
    fail('Expected a simple TOML string');
  };
  const stringArray = raw => {
    if (typeof raw !== 'string' || !raw.startsWith('[') || !raw.endsWith(']')) fail('Expected a TOML string array');
    const body = raw.slice(1, -1).trim();
    if (!body) return [];
    const tokens = body.match(/'(?:[^']*)'|"(?:[^"\\]|\\.)*"|,|[^\s]+/g) || [];
    const result = [];
    let needsValue = true;
    for (const token of tokens) {
      if (needsValue) { result.push(stringValue(token)); needsValue = false; }
      else if (token === ',') needsValue = true;
      else fail('Invalid TOML array');
    }
    return result; // TOML permits a trailing comma.
  };
  for (const key of required) {
    if (!['access_scopes.optional_scopes', 'access_scopes.use_legacy_install_flow'].includes(key) && !values.has(key)) fail('Missing required linked-app configuration');
  }
  if (stringValue(values.get('client_id')) !== clientId) fail('Linked app client_id does not match the public client ID');
  if (stringValue(values.get('application_url')) !== APP_ORIGIN || values.get('embedded') !== 'false') fail('Linked app must use the exact nonembedded dashboard origin');
  const redirects = stringArray(values.get('auth.redirect_urls'));
  if (redirects.length !== 1 || redirects[0] !== CALLBACK_URL) fail('Linked app must allow only the exact dashboard callback');
  const actualScopes = stringValue(values.get('access_scopes.scopes')).split(',').map(value => value.trim());
  // Historical access extends, rather than replaces, the existing order scopes.
  // Keep already-linked three-scope merchant apps usable without rewriting them.
  const allowedScopes = [...scopes, 'read_all_orders'];
  if (new Set(actualScopes).size !== actualScopes.length ||
      !scopes.every(value => actualScopes.includes(value)) ||
      actualScopes.some(value => !allowedScopes.includes(value))) fail('Linked app must have only the current API scopes');
  if (values.has('access_scopes.optional_scopes') && stringArray(values.get('access_scopes.optional_scopes')).length !== 0) fail('Optional scopes are not supported');
  if (values.has('access_scopes.use_legacy_install_flow') && values.get('access_scopes.use_legacy_install_flow') !== 'false') fail('Legacy install flow is not supported');
  if (stringValue(values.get('webhooks.api_version')) !== API_VERSION) fail('Linked app must retain the current webhook API version');
}

function canonicalAbsolute(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || path.resolve(value) !== value || value.includes('\0')) fail('Paths must be exact absolute paths without traversal or trailing slashes');
  return value;
}
async function noSymlinks(existingPath) {
  const root = path.parse(existingPath).root;
  let cursor = root;
  for (const segment of existingPath.slice(root.length).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, segment);
    const metadata = await lstat(cursor);
    if (metadata.isSymbolicLink()) fail('Symlink paths are not supported');
  }
  if (await realpath(existingPath) !== existingPath) fail('Path is not canonical');
}

export async function prepareMerchantEmbed(options) {
  const allowed = ['appConfig', 'clientId', 'storeId', 'appOrigin', 'shop', 'output'];
  if (!options || Object.keys(options).some(key => !allowed.includes(key))) fail('Only public source-preparation options are accepted');
  const { clientId, storeId, appOrigin, shop } = options;
  if (!publicClientID.test(clientId || '') || tokenPrefix.test(clientId)) fail('Expected a public client ID of 16–128 ASCII letters, digits, underscores or hyphens, never a token');
  if (!canonicalUUID.test(storeId || '')) fail('Expected a lowercase canonical store UUID');
  if (appOrigin !== APP_ORIGIN) fail('Expected the exact canonical Render dashboard origin');
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/.test(shop || '')) fail('Expected one exact canonical shop.myshopify.com domain');
  const appConfig = canonicalAbsolute(options.appConfig);
  const output = canonicalAbsolute(options.output);
  if (!/^shopify\.app(?:\.[A-Za-z0-9_-]+)?\.toml$/.test(path.basename(appConfig))) fail('Use the Shopify CLI-linked shopify.app.toml or named app configuration');
  const expectedOutput = path.join(path.dirname(appConfig), 'extensions', 'mulch-checkout');
  if (output !== expectedOutput) fail('Output must be the new extensions/mulch-checkout directory beside the linked app configuration');
  await noSymlinks(appConfig);
  await noSymlinks(path.dirname(output));
  if (!(await lstat(appConfig)).isFile() || !(await lstat(path.dirname(output))).isDirectory()) fail('Expected an existing app configuration and extensions parent directory');
  try { await lstat(output); fail('Output already exists; refusing to overwrite'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const handle = await open(appConfig, constants.O_RDONLY | constants.O_NOFOLLOW);
  let configSource;
  try {
    if ((await handle.stat()).size > 131072) fail('App configuration is too large');
    configSource = await handle.readFile('utf8');
  } finally { await handle.close(); }
  verifyAppConfig(configSource, clientId);
  const prepared = new Map();
  for (const file of files) prepared.set(file, await readFile(path.join(templateDirectory, file), 'utf8'));
  let liquid = prepared.get('blocks/mulch-checkout.liquid');
  const presets = { '__MULCH_CLIENT_ID__': clientId, '__MULCH_STORE_ID__': storeId, '__MULCH_APP_ORIGIN__': appOrigin, '__MULCH_SHOP_DOMAIN__': shop };
  for (const [placeholder, value] of Object.entries(presets)) {
    if (liquid.split(placeholder).length !== 2) fail('Invalid extension template');
    liquid = liquid.replace(placeholder, value);
  }
  if (!liquid.includes('{% assign mulch_preset_ready = false %}')) fail('Invalid extension template');
  liquid = liquid.replace('{% assign mulch_preset_ready = false %}', '{% assign mulch_preset_ready = true %}');
  prepared.set('blocks/mulch-checkout.liquid', liquid);
  // mkdir is exclusive. A pre-existing directory/file/symlink is never overwritten.
  await mkdir(output);
  try {
    await mkdir(path.join(output, 'blocks'));
    await mkdir(path.join(output, 'assets'));
    for (const [file, content] of prepared) await writeFile(path.join(output, file), content, { flag: 'wx', mode: 0o644 });
  } catch (error) {
    await rm(output, { recursive: true, force: true }); // Remove only this invocation's newly created output.
    throw error;
  }
  return { output, files: [...files] };
}

export const usage = `Usage: node tools/prepare-merchant-embed.mjs \\
  --app-config /absolute/existing-app/shopify.app.toml \\
  --client-id PUBLIC_CLIENT_ID --store-id CANONICAL_STORE_UUID \\
  --app-origin ${APP_ORIGIN} --shop shop.myshopify.com \\
  --output /absolute/existing-app/extensions/mulch-checkout

Preserves the linked app configuration; generates ONLY a new extension directory.
No secrets, login, API calls, deployment, installation, theme or payment changes.`;
export function parseArguments(args) {
  const names = { '--app-config': 'appConfig', '--client-id': 'clientId', '--store-id': 'storeId', '--app-origin': 'appOrigin', '--shop': 'shop', '--output': 'output' };
  const options = {};
  for (let index = 0; index < args.length; index += 2) {
    const key = names[args[index]];
    const value = args[index + 1];
    if (!key || Object.hasOwn(options, key) || typeof value !== 'string' || value.startsWith('--')) fail('Invalid arguments; only the six public preparation options are accepted');
    options[key] = value;
  }
  if (Object.keys(options).length !== Object.keys(names).length) fail('All six public preparation options are required');
  return options;
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    if (process.argv.length === 3 && process.argv[2] === '--help') console.log(usage);
    else {
      const result = await prepareMerchantEmbed(parseArguments(process.argv.slice(2)));
      console.log(`Prepared local source only: ${result.output}\nLinked app configuration unchanged. No deployment or installation performed.`);
    }
  } catch {
    // Do not echo argument values, raw config, secret-looking inputs or filesystem errors.
    console.error('Merchant embed preparation refused. Verify public inputs, canonical paths, linked app settings, and a nonexistent output directory. No deployment was attempted.');
    process.exitCode = 1;
  }
}
