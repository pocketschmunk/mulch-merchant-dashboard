import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { Analytics } from '../types';
import type { Requester } from '../lib/api';
import { describeError, storePath } from '../lib/api';
import { useBusinessDataRefresh } from '../lib/business-refresh';
import { buildRevenueChartModel, REVENUE_PERIODS } from '../lib/revenue-chart';
import type { RevenuePeriod } from '../lib/revenue-chart';
import { Badge, Notice, money, percent } from './UI';

export interface DailyRevenueChartProps {
  storeId: string;
  analytics: Analytics;
  api: Requester;
  onRefreshBootstrap?: () => Promise<void>;
  lastUpdatedAt?: number | null;
  todayUtc?: string;
}

function formatSyncTime(timestamp: number | null | undefined): string {
  if (!timestamp || !Number.isFinite(timestamp)) return 'Live server data';
  try {
    return `Updated ${new Date(timestamp).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
  } catch {
    return 'Live server data';
  }
}

export function DailyRevenueChart({
  storeId,
  analytics,
  api,
  onRefreshBootstrap,
  lastUpdatedAt,
  todayUtc,
}: DailyRevenueChartProps) {
  const gradientId = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const [period, setPeriod] = useState<RevenuePeriod>('30d');
  const [periodState, setPeriodState] = useState<{ storeId: string; period: RevenuePeriod; data: Analytics } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const [syncedAt, setSyncedAt] = useState<number | null>(lastUpdatedAt ?? null);
  const generation = useRef(0);

  useEffect(() => {
    generation.current++;
    setPeriod('30d');
    setPeriodState(null);
    setBusy(false);
    setError('');
    setActiveIndex(null);
  }, [storeId, api]);

  useEffect(() => {
    if (lastUpdatedAt) setSyncedAt(lastUpdatedAt);
  }, [lastUpdatedAt]);

  const activeAnalytics = period !== '30d' && periodState?.storeId === storeId && periodState.period === period
    ? periodState.data
    : analytics;
  const activePeriodMeta = REVENUE_PERIODS.find(item => item.id === period) ?? REVENUE_PERIODS[1];

  const loadPeriod = useCallback(async (nextPeriod: RevenuePeriod) => {
    const version = ++generation.current;
    setBusy(true);
    setError('');
    try {
      if (nextPeriod === '30d' && onRefreshBootstrap) {
        await onRefreshBootstrap();
        if (version !== generation.current) return;
        setPeriodState(null);
        setSyncedAt(Date.now());
      } else {
        const response = await api<{ analytics: Analytics }>(storePath(storeId, `analytics?period=${nextPeriod}`));
        if (version !== generation.current) return;
        if (!response?.analytics || !Array.isArray(response.analytics.series)) {
          throw new Error('The server returned an unexpected daily revenue payload.');
        }
        setPeriodState({ storeId, period: nextPeriod, data: response.analytics });
        setSyncedAt(Date.now());
      }
    } catch (err) {
      if (version === generation.current) setError(describeError(err));
    } finally {
      if (version === generation.current) setBusy(false);
    }
  }, [api, storeId, onRefreshBootstrap]);

  function selectPeriod(nextPeriod: RevenuePeriod) {
    setPeriod(nextPeriod);
    setActiveIndex(null);
    if (nextPeriod === '30d') {
      setPeriodState(null);
      setError('');
      return;
    }
    void loadPeriod(nextPeriod);
  }

  // Refresh non-default periods when returning after inactivity (30d is refreshed by App bootstrap).
  useBusinessDataRefresh(
    async () => {
      if (period !== '30d') await loadPeriod(period);
    },
    { enabled: period !== '30d', runOnMount: false, scopeKey: `${storeId}:${period}` },
  );

  const model = useMemo(
    () => buildRevenueChartModel(activeAnalytics.series, activePeriodMeta.days, { todayUtc }),
    [activeAnalytics.series, activePeriodMeta.days, todayUtc],
  );

  const hovered = activeIndex !== null && model.coords[activeIndex] ? model.coords[activeIndex] : null;
  const tooltipLeftPct = hovered ? Math.max(12, Math.min(88, (hovered.x / model.width) * 100)) : 50;
  const capturedDayCount = model.points.reduce((sum, point) => sum + (point.hasCapturedPayment ? 1 : 0), 0);
  const showStaticDots = model.coords.length <= 7 || capturedDayCount <= 3;

  function handlePointer(clientX: number, rect: DOMRect) {
    if (!rect.width || !model.coords.length) return;
    const svgX = ((clientX - rect.left) / rect.width) * model.width;
    let closest = 0;
    let bestDist = Infinity;
    for (let i = 0; i < model.coords.length; i++) {
      const dist = Math.abs(model.coords[i].x - svgX);
      if (dist < bestDist) {
        bestDist = dist;
        closest = i;
      }
    }
    setActiveIndex(closest);
  }

  return (
    <section className="panel revenue-hero" aria-label="Daily revenue chart">
      <div className="revenue-hero-head">
        <div>
          <div className="row wrap revenue-hero-title-row">
            <h2>Revenue by day</h2>
            <Badge tone="blue">Mulch-verified · UTC</Badge>
            <span className="revenue-sync-pill" aria-live="polite">
              <span className={`revenue-sync-dot${busy ? ' pulsing' : ''}`} aria-hidden="true" />
              {busy ? 'Refreshing…' : formatSyncTime(syncedAt)}
            </span>
          </div>
          <p className="muted revenue-hero-sub">
            {activePeriodMeta.heading} · Independently verified customer-payment gross, separate from read-only Shopify imports.
          </p>
        </div>
        <div className="row wrap revenue-hero-controls">
          <div className="segmented" role="group" aria-label="Revenue chart timeframe">
            {REVENUE_PERIODS.map(option => (
              <button
                key={option.id}
                type="button"
                className={period === option.id ? 'selected' : ''}
                aria-pressed={period === option.id}
                disabled={busy}
                onClick={() => selectPeriod(option.id)}
              >
                {option.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="button small"
            disabled={busy}
            onClick={() => void loadPeriod(period)}
          >
            {busy ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
      </div>

      {error && <Notice error>{error}</Notice>}

      <div className="revenue-kpi-strip" aria-label="Key store metrics">
        <div className="revenue-kpi active">
          <span>Collected revenue</span>
          <strong>{money(activeAnalytics.revenueMinor)}</strong>
          <small>{activePeriodMeta.heading} · verified gross</small>
        </div>
        <div className="revenue-kpi">
          <span>Paid orders</span>
          <strong>{activeAnalytics.orders.toLocaleString()}</strong>
          <small>No sample orders</small>
        </div>
        <div className="revenue-kpi">
          <span>Average order value</span>
          <strong>{money(activeAnalytics.averageOrderMinor)}</strong>
          <small>Confirmed payment average</small>
        </div>
        <div className="revenue-kpi">
          <span>Checkout conversion</span>
          <strong>{percent(activeAnalytics.checkoutConversion)}</strong>
          <small>— means insufficient evidence</small>
        </div>
      </div>

      <div
        className="revenue-chart-stage"
        onMouseLeave={() => setActiveIndex(null)}
        onPointerMove={event => handlePointer(event.clientX, event.currentTarget.getBoundingClientRect())}
        onClick={event => handlePointer(event.clientX, event.currentTarget.getBoundingClientRect())}
      >
        {hovered && (
          <div
            className="revenue-tooltip"
            style={{ left: `${tooltipLeftPct}%` }}
            role="status"
            aria-live="polite"
          >
            <span className="revenue-tooltip-date">{hovered.point.fullLabel} · UTC</span>
            <strong className="revenue-tooltip-value">{money(hovered.point.revenueMinor)}</strong>
          </div>
        )}

        <svg
          className="revenue-svg"
          viewBox={`0 0 ${model.width} ${model.height}`}
          role="img"
          aria-label={`Daily Mulch-verified revenue chart for ${activePeriodMeta.heading}. Total collected revenue ${money(activeAnalytics.revenueMinor)}.`}
        >
          <defs>
            <linearGradient id={`mulch-rev-fill-${gradientId}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--blue)" stopOpacity="0.22" />
              <stop offset="85%" stopColor="var(--blue)" stopOpacity="0.02" />
              <stop offset="100%" stopColor="var(--blue)" stopOpacity="0" />
            </linearGradient>
          </defs>

          {/* Horizontal gridlines & Y-axis currency ticks */}
          {model.yTicks.map(tick => (
            <g key={tick.value}>
              <line
                x1={model.plot.left}
                x2={model.plot.right}
                y1={tick.y}
                y2={tick.y}
                className={tick.value === 0 ? 'revenue-axis-base' : 'revenue-grid-line'}
              />
              <text
                x={model.plot.left - 10}
                y={tick.y + 4}
                textAnchor="end"
                className="revenue-axis-label"
              >
                {tick.label}
              </text>
            </g>
          ))}

          {/* X-axis UTC date ticks */}
          {model.xTicks.map((tick, idx) => (
            <text
              key={tick.index}
              x={tick.x}
              y={model.height - 9}
              textAnchor={idx === 0 ? 'start' : idx === model.xTicks.length - 1 ? 'end' : 'middle'}
              className="revenue-axis-label"
            >
              {tick.label}
            </text>
          ))}

          {/* Area fill & monotone daily revenue line */}
          {model.areaPath && (
            <path d={model.areaPath} fill={`url(#mulch-rev-fill-${gradientId})`} />
          )}
          {model.linePath && (
            <path
              d={model.linePath}
              fill="none"
              className={model.hasData ? 'revenue-line' : 'revenue-line empty-line'}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          )}

          {/* Static points on short ranges or days with captured revenue */}
          {model.hasData && showStaticDots && model.coords.map((item, idx) => {
            if (model.coords.length > 7 && !item.point.hasCapturedPayment) return null;
            if (activeIndex === idx) return null;
            return (
              <circle
                key={item.point.date}
                cx={item.x}
                cy={item.y}
                r={3.2}
                className="revenue-point"
              />
            );
          })}

          {/* Hover crosshair & active marker */}
          {hovered && (
            <g>
              <line
                x1={hovered.x}
                x2={hovered.x}
                y1={model.plot.top}
                y2={model.plot.bottom}
                className="revenue-crosshair"
              />
              <circle cx={hovered.x} cy={hovered.y} r="7" className="revenue-point-halo" />
              <circle cx={hovered.x} cy={hovered.y} r="4.2" className="revenue-point-active" />
            </g>
          )}
        </svg>

        {!model.hasData && (
          <div className="revenue-empty-overlay">
            <strong>No captured revenue in this period yet</strong>
            <span>Recorded Mulch customer payments will plot daily here as they clear. No sample data is shown.</span>
          </div>
        )}
      </div>

      <div className="revenue-hero-foot">
        <span className="fine-print">
          {model.peakPoint && model.hasData
            ? `Peak day: ${model.peakPoint.fullLabel} (${money(model.peakPoint.revenueMinor)}) · UTC daily totals.`
            : 'Daily UTC revenue series from the verified Mulch fee ledger. Refreshes on open and after returning from inactivity.'}
        </span>
        <span className="fine-print">Separate from Shopify read-only imports</span>
      </div>
    </section>
  );
}
