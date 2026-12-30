import * as React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildDailyTimeline, buildRevenueChartModel, formatAxisDollars, niceCeiling } from '../src/lib/revenue-chart';
import {
  beginBusinessRefresh,
  BUSINESS_DATA_INACTIVITY_MS,
  createBusinessRefreshState,
  finishBusinessRefresh,
  markBusinessRefreshHidden,
  shouldRunBusinessRefresh,
} from '../src/lib/business-refresh';
import { DailyRevenueChart } from '../src/components/DailyRevenueChart';
import type { Analytics } from '../src/types';
import type { Requester } from '../src/lib/api';

const neverApi: Requester = async () => {
  throw new Error('SSR chart test must not invoke API');
};

test('daily revenue timeline zero-fills missing UTC days and aggregates exact minor units', () => {
  const points = buildDailyTimeline(
    [
      { date: '2026-12-27', revenueMinor: '12500' },
      { date: '2026-12-27', revenueMinor: '2500' },
      { date: '2026-12-29', revenueMinor: '162400' },
    ],
    7,
    '2026-12-29',
  );
  assert.equal(points.length, 7);
  assert.equal(points[0].date, '2026-12-23');
  assert.equal(points[6].date, '2026-12-29');
  assert.equal(points[4].date, '2026-12-27');
  assert.equal(points[4].revenueMinor, '15000');
  assert.equal(points[4].revenueDollars, 150);
  assert.equal(points[4].hasCapturedPayment, true);
  assert.equal(points[5].date, '2026-12-28');
  assert.equal(points[5].revenueMinor, '0');
  assert.equal(points[5].hasCapturedPayment, false);
  assert.equal(points[6].revenueMinor, '162400');
});

test('revenue chart model computes nice axis ceilings and non-overshooting SVG paths', () => {
  assert.equal(niceCeiling(1624), 2000);
  assert.equal(formatAxisDollars(0), '$0');
  assert.equal(formatAxisDollars(1500), '$1.5k');
  assert.equal(formatAxisDollars(2_000_000), '$2M');

  const model = buildRevenueChartModel(
    [
      { date: '2026-12-26', revenueMinor: '98400' },
      { date: '2026-12-27', revenueMinor: '0' },
      { date: '2026-12-28', revenueMinor: '138900' },
      { date: '2026-12-29', revenueMinor: '162400' },
    ],
    30,
    { todayUtc: '2026-12-29' },
  );
  assert.equal(model.hasData, true);
  assert.equal(model.points.length, 30);
  assert.equal(model.peakPoint?.date, '2026-12-29');
  assert.equal(model.yTicks.length, 5);
  assert.ok(model.linePath.startsWith('M '));
  assert.ok(model.areaPath.endsWith(' Z'));
  // Ensure every plotted coordinate stays strictly within the plot bounds.
  for (const c of model.coords) {
    assert.ok(c.y >= model.plot.top && c.y <= model.plot.bottom);
  }
});

test('DailyRevenueChart renders Shopify-style graph hero, KPI strip, period selector, and honest empty state', () => {
  const populated: Analytics = {
    revenueMinor: '6425000',
    orders: 1482,
    averageOrderMinor: '4335',
    sessions: 4920,
    carts: 2410,
    checkouts: 1790,
    paid: 1482,
    storeConversion: 0.301,
    checkoutConversion: 0.828,
    series: [
      { date: '2026-12-26', revenueMinor: '98400' },
      { date: '2026-12-29', revenueMinor: '162400' },
    ],
  };
  const html = renderToStaticMarkup(
    <DailyRevenueChart storeId="store-1" analytics={populated} api={neverApi} todayUtc="2026-12-29" />,
  );
  assert.match(html, /Revenue by day/);
  assert.match(html, /Mulch-verified · UTC/);
  assert.match(html, /\$64,250\.00/);
  assert.match(html, /Peak day:/);
  assert.match(html, /<svg/);
  assert.match(html, />7D</);
  assert.match(html, />30D</);
  assert.match(html, />90D</);
  assert.match(html, />1Y</);
  assert.doesNotMatch(html, /No captured revenue in this period yet/);

  const empty: Analytics = {
    revenueMinor: '0',
    orders: 0,
    averageOrderMinor: '0',
    sessions: 0,
    carts: 0,
    checkouts: 0,
    paid: 0,
    storeConversion: null,
    checkoutConversion: null,
    series: [],
  };
  const emptyHtml = renderToStaticMarkup(
    <DailyRevenueChart storeId="store-1" analytics={empty} api={neverApi} todayUtc="2026-12-29" />,
  );
  assert.match(emptyHtml, /<svg/);
  assert.match(emptyHtml, /No captured revenue in this period yet/);
  assert.match(emptyHtml, /No sample data is shown/);
});

test('business refresh controller refreshes on open, after inactivity return, on bfcache pageshow, and on foreground idle resume, never while hidden', () => {
  const t0 = 1_700_000_000_000;
  const state = createBusinessRefreshState(t0);

  // Hidden tab never fires.
  assert.equal(shouldRunBusinessRefresh(state, 'open', { visible: false, now: t0 }), false);
  assert.equal(shouldRunBusinessRefresh(state, 'visibility', { visible: false, now: t0 + 120_000 }), false);

  // App open fires immediately when visible.
  assert.equal(shouldRunBusinessRefresh(state, 'open', { visible: true, now: t0 }), true);
  beginBusinessRefresh(state, t0);
  // Concurrent request blocked while pending.
  assert.equal(shouldRunBusinessRefresh(state, 'focus', { visible: true, now: t0 + 120_000 }), false);
  finishBusinessRefresh(state, true, t0 + 100);

  // Quick tab switch (< inactivity window) does not spam refreshes.
  markBusinessRefreshHidden(state, t0 + 5_000);
  assert.equal(shouldRunBusinessRefresh(state, 'visibility', { visible: true, now: t0 + 20_000 }), false);

  // Returning after inactivity (>= 60s) triggers refresh, and rapid duplicate focus event is deduplicated by cooldown.
  const tReturn = t0 + BUSINESS_DATA_INACTIVITY_MS + 5_000;
  assert.equal(shouldRunBusinessRefresh(state, 'visibility', { visible: true, now: tReturn }), true);
  beginBusinessRefresh(state, tReturn);
  finishBusinessRefresh(state, true, tReturn + 150);
  assert.equal(shouldRunBusinessRefresh(state, 'focus', { visible: true, now: tReturn + 300 }), false);

  // Foreground tab left idle >= 60s refreshes immediately when user interacts again.
  const tIdle = tReturn + BUSINESS_DATA_INACTIVITY_MS + 10_000;
  assert.equal(shouldRunBusinessRefresh(state, 'activity', { visible: true, now: tIdle }), true);
  beginBusinessRefresh(state, tIdle);
  finishBusinessRefresh(state, true, tIdle + 50);

  // Browser bfcache restore (pageshow persisted=true) refreshes after cooldown.
  assert.equal(shouldRunBusinessRefresh(state, 'pageshow', { visible: true, now: tIdle + 5_000, persisted: true }), true);
});
