import { stat, realpath, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fail } from './security.js';
import elementsDirectives from './shopper-elements-csp.json' with { type: 'json' };

const DEFAULT_DIST = fileURLToPath(new URL('../../client/dist/', import.meta.url));
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.avif': 'image/avif', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8' };
export function securityHeaders(res, env, shopper = false, trackingPage = false) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  const expressWallets = shopper && env.MULCH_EXPRESS_WALLETS_VERIFIED === 'yes';
  res.setHeader('Permissions-Policy', expressWallets
    ? 'camera=(), microphone=(), geolocation=(), payment=(self "https://cdn.whop.com")'
    : 'camera=(), microphone=(), geolocation=(), payment=()');
  // Generated from @whop/elements1.10.0 contentSecurityPolicy().directives.
  // Card-only configuration is enforced by the shopper SDK and server token check.
  const sources = directive => elementsDirectives[directive].join(' ');
  // First-party CMP code (not inline snippets) loads tags only after explicit
  // purpose/browser consent. These sources permit transport, not consent/proof.
  // https://developers.google.com/tag-platform/security/guides/csp
  const tracking = trackingPage && env.MULCH_CUSTOMER_TRACKING_ENABLED === 'yes'
    && env.MULCH_TRACKING_CAPI_ENABLED === 'yes' && env.MULCH_TRACKING_CAPI_APPROVED === 'yes';
  // Official @whop/elements 1.10.0 Apple Pay & Google Pay origins only (never PayPal or Shop Pay).
  const walletScripts = expressWallets ? ' https://pay.google.com https://applepay.cdn-apple.com' : '';
  const walletConnections = expressWallets ? ' https://pay.google.com https://google.com https://account.google.com https://www.google.com https://api.basistheory.com' : '';
  const scripts = tracking ? ' https://connect.facebook.net https://www.googletagmanager.com https://www.googleadservices.com https://www.google.com' : '';
  const connections = tracking ? ' https://www.facebook.com https://www.googletagmanager.com https://www.google-analytics.com https://region1.google-analytics.com https://www.google.com https://www.googleadservices.com https://googleads.g.doubleclick.net https://stats.g.doubleclick.net https://ad.doubleclick.net https://pagead2.googlesyndication.com' : '';
  const frames = tracking ? ' https://www.googletagmanager.com' : '';
  res.setHeader('Content-Security-Policy', shopper
    ? `default-src 'self'; script-src 'self' ${sources('script-src')}${walletScripts}${scripts}; style-src 'self' 'unsafe-inline'; img-src 'self' https:; font-src 'self'; connect-src 'self' ${sources('connect-src')}${walletConnections}${connections}; frame-src ${sources('frame-src')}${frames}; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`
    : "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https:; font-src 'self'; connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  if (env.APP_ORIGIN?.startsWith('https://')) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
}
export async function serveStatic(req, res, url, env) {
  if (!['GET', 'HEAD'].includes(req.method)) fail('not_found', 'Route not found.', 404);
  let pathname;
  try { pathname = decodeURIComponent(url.pathname); } catch { fail('not_found', 'Route not found.', 404); }
  if (pathname.includes('\\') || pathname.includes('\0') || pathname.split('/').some(part => part === '..' || part.startsWith('.'))) fail('not_found', 'Route not found.', 404);
  let root;
  try { root = await realpath(env.CLIENT_DIST || DEFAULT_DIST); } catch { fail('client_not_built', 'The standalone client build is not installed. Build client/dist before starting the release.', 503); }
  let target = path.resolve(root, `.${pathname}`);
  if (!target.startsWith(`${root}${path.sep}`) && target !== root) fail('not_found', 'Route not found.', 404);
  let info;
  try { info = await stat(target); } catch { /* Evaluate safe SPA fallback below. */ }
  if (!info?.isFile()) {
    if (path.extname(pathname) || pathname.startsWith('/assets/')) fail('not_found', 'Static asset not found.', 404);
    target = path.join(root, 'index.html');
  }
  let actual;
  try { actual = await realpath(target); } catch { fail('client_not_built', 'Client index.html is not installed.', 503); }
  if (!actual.startsWith(`${root}${path.sep}`)) fail('not_found', 'Static asset not found.', 404);
  const type = TYPES[path.extname(actual)];
  if (!type) fail('not_found', 'Static asset type is not served.', 404);
  const content = await readFile(actual);
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': content.length, 'Cache-Control': path.extname(actual) === '.html' ? 'private, no-store' : 'public, max-age=3600' });
  res.end(req.method === 'HEAD' ? undefined : content);
}
