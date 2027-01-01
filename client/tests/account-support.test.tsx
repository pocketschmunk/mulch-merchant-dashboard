import * as React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { HelpPage, guides } from '../src/pages/Help';
import { PlanCards, purchasePlans } from '../src/pages/Purchase';

const supportLink = '<a href="mailto:support@mulchcheckout.com">support@mulchcheckout.com</a>';

test('dashboard Help provides a clickable Mulch account and billing support address', () => {
  const html = renderToStaticMarkup(<HelpPage />);
  assert.match(html, /Mulch account &amp; billing support/);
  assert.ok(html.includes(`For Mulch account or billing support, email ${supportLink}.`));
  assert.equal(html.split('href="mailto:support@mulchcheckout.com"').length - 1, 1);
  assert.ok(html.indexOf(supportLink) < html.indexOf('class="help-search"'));
  assert.match(html, /Search help &amp; guides/);
  for (const guide of guides) assert.ok(html.includes(guide.title), guide.title);
});

test('account support does not become merchant shopper support or self-service refund advice', () => {
  const html = renderToStaticMarkup(<HelpPage />);
  assert.match(html, /Refund requests are contact-only and refunds remain owner-issued/);
  assert.match(html, /Customer payments remain disabled pending real-store activation and acceptance testing/);
  assert.match(html, /Tokens are expiring and single-use, submitted through POST only/);
  assert.match(html, /Password reset revokes sessions and does not sign you in/);
  assert.ok(guides.every(guide => !guide.text.includes('support@mulchcheckout.com') && !guide.text.includes('main@mulchcheckout.com')));
  assert.doesNotMatch(html, /self-service refunds|customer self-refunds/);
});

test('plan cards advertise renewal reporting rather than excluded customer recovery', () => {
  const html = renderToStaticMarkup(<PlanCards />);
  assert.match(html, /Subscription-specific MRR and renewal reporting/);
  assert.doesNotMatch(html, /Recovery preferences|dunning|failed-payment retries/);
  assert.deepEqual(purchasePlans.map(plan => plan.price), ['$150', '$250']);
  assert.match(html, /month per store/);
  assert.match(html, /https:\/\/pay\.mulchcheckout\.com\/\?plan=premium/);
});

test('Help describes implemented future-only controls and fixed-day billing accurately', () => {
  const policy = guides.find(guide => guide.title === 'Customer subscription policy')!.text;
  assert.match(policy, /fixed 7, 30 or 90 days/);
  assert.match(policy, /already-paid orders cannot be changed/);
  assert.match(policy, /fresh quote and explicit consent/);
  assert.match(policy, /payment recovery and dunning are not offered/);
  assert.match(policy, /Mulch SaaS membership billing through Whop remains available separately/);
  assert.doesNotMatch(policy, /intended policy|does not activate a live customer portal/);
});
