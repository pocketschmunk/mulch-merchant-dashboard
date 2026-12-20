import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { routes, routeHref, authPaths } from '../src/lib/routes';
test('static route manifest exactly matches paid and authentication routes', async () => {
  const manifest = JSON.parse(await readFile(new URL('../public/manus-routes.json', import.meta.url), 'utf8'));
  assert.deepEqual(manifest.routes.map((entry: { path: string }) => entry.path).sort(), ['/', ...authPaths, '/purchase', ...routes.map(route => routeHref(route.path))].sort());
  assert.ok(!manifest.routes.some((entry: { path: string; title: string }) => /subscriptions\/recovery|payment recovery|dunning/i.test(`${entry.path} ${entry.title}`)));
});
test('maintained client source and route metadata exclude retired feature advertising', async () => {
  const retired = /assistant|openai|\bmcp\b|merchant-ai|ai-mcp|MerchantAi|MERCHANT_AI/i;
  async function inspect(url: URL): Promise<void> {
    for (const entry of await readdir(url, { withFileTypes: true })) {
      const path = new URL(entry.name + (entry.isDirectory() ? '/' : ''), url);
      assert.doesNotMatch(entry.name, retired);
      if (entry.isDirectory()) await inspect(path);
      else assert.doesNotMatch(await readFile(path, 'utf8'), retired, path.pathname);
    }
  }
  await inspect(new URL('../src/', import.meta.url));
  for (const path of ['../public/manus-routes.json', '../README.md', '../TEST-EVIDENCE.md']) assert.doesNotMatch(await readFile(new URL(path, import.meta.url), 'utf8'), retired, path);
  assert.ok(!(await readdir(new URL('./', import.meta.url))).includes('check-output.txt'));
});
test('frontend routing and dashboard source no longer dispatch customer recovery resources or records', async () => {
  for (const path of ['../src/lib/routes.ts', '../src/pages/Dashboard.tsx']) {
    const text = await readFile(new URL(path, import.meta.url), 'utf8');
    assert.doesNotMatch(text, /subscriptions\/recovery|endpoint="recovery"|\['recovery'\]|Failed-renewal evidence|payment recovery|dunning/i, path);
  }
});
test('current product scope excludes dunning, not a future offering, and preserves distinct billing and shopper safety', async () => {
  const features = await readFile(new URL('../../docs/FEATURES.md', import.meta.url), 'utf8');
  const readiness = await readFile(new URL('../../docs/READINESS.md', import.meta.url), 'utf8');
  for (const text of [features, readiness]) {
    assert.match(text, /Customer failed-renewal payment recovery and dunning are not offered on either plan and are excluded from the development backlog/);
    assert.match(text, /existing saved data is retained/i);
    assert.match(text, /merchant Mulch SaaS membership billing repair/i);
    assert.match(text, /contact-only/); assert.match(text, /cancellation/);
    assert.match(text, /immutable payment queues/); assert.match(text, /crash recovery/);
    assert.doesNotMatch(text, /Premium adds[^\n]*(?:recovery|dunning)|^- [^\n]*(?:recovery|dunning)|\*\*Still unfinished:\*\*[^\n]*(?:recovery|dunning)/im);
  }
  assert.match(features, /Historical competitor evidence from the November 24 review:[^\n]*payment recovery/);
  assert.match(features, /Customer payment recovery and dunning are excluded from current Mulch scope regardless of that prior competitor evidence/);
  assert.match(features, /\*\*Subscriptions:\*\* Setup, Portal and Subscribers/);
  const runtimes = readiness.split('## Provider acceptance and unfinished runtimes')[1].split('## Owner-controlled live activation')[0];
  const subscriberSetup = readiness.split('## Premium subscriber setup')[1];
  assert.doesNotMatch(runtimes, /recovery|dunning/i); assert.doesNotMatch(subscriberSetup, /recovery|dunning/i);
  assert.match(readiness, /Failed, expired or unpaid proof locks the affected store without deleting its data/);
  assert.match(readiness, /preserves unknown outcomes without a replacement mutation/);
});
test('production source has no demo, fixture or developer entitlement bypass', async () => {
  async function files(url: URL): Promise<URL[]> {
    const entries = await readdir(url, { withFileTypes: true }); const out: URL[] = [];
    for (const entry of entries) { const path = new URL(entry.name + (entry.isDirectory() ? '/' : ''), url); if (entry.isDirectory()) out.push(...await files(path)); else if (/\.(tsx?|css)$/.test(entry.name)) out.push(path); }
    return out;
  }
  for (const file of await files(new URL('../src/', import.meta.url))) {
    const text = await readFile(file, 'utf8');
    assert.doesNotMatch(text, /\/demo\b|fixture-store|fixture@example|DEV_USER|AUTH_BYPASS|VITE_.*(?:TOKEN|SECRET)|localStorage\.(?:setItem|getItem)\([^)]*(?:plan|entitlement|session)/i, file.pathname);
  }
});
