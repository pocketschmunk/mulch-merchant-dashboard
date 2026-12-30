export type RevenuePeriod = '7d' | '30d' | '90d' | '365d';

export const REVENUE_PERIODS: { id: RevenuePeriod; label: string; days: number; heading: string }[] = [
  { id: '7d', label: '7D', days: 7, heading: 'Last 7 days' },
  { id: '30d', label: '30D', days: 30, heading: 'Last 30 days' },
  { id: '90d', label: '90D', days: 90, heading: 'Last 90 days' },
  { id: '365d', label: '1Y', days: 365, heading: 'Last 365 days' },
];

export interface RawRevenuePoint {
  date: string;
  revenueMinor: string;
}

export interface DailyRevenuePoint {
  date: string;
  revenueMinor: string;
  revenueDollars: number;
  shortLabel: string;
  fullLabel: string;
  hasCapturedPayment: boolean;
}

export interface RevenueChartModel {
  points: DailyRevenuePoint[];
  hasData: boolean;
  maxDollars: number;
  yTicks: { value: number; label: string; y: number }[];
  xTicks: { index: number; label: string; x: number }[];
  coords: { x: number; y: number; point: DailyRevenuePoint }[];
  linePath: string;
  areaPath: string;
  peakPoint: DailyRevenuePoint | null;
  width: number;
  height: number;
  plot: { left: number; right: number; top: number; bottom: number; width: number; height: number };
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function parseMinorUnits(value: string): bigint {
  return /^-?\d+$/.test(value) ? BigInt(value) : 0n;
}

export function minorToDollarsNumber(value: string): number {
  const minor = parseMinorUnits(value);
  if (minor <= 0n) return 0;
  return Number(minor) / 100;
}

export function utcDateKey(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function parseUtcDate(key: string): Date {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

export function formatShortUtcDate(key: string): string {
  if (!ISO_DATE.test(key)) return key;
  const date = parseUtcDate(key);
  return `${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}`;
}

export function formatFullUtcDate(key: string): string {
  if (!ISO_DATE.test(key)) return key;
  const date = parseUtcDate(key);
  return `${DAYS[date.getUTCDay()]}, ${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}, ${date.getUTCFullYear()}`;
}

export function formatAxisDollars(value: number): string {
  if (value <= 0) return '$0';
  if (value >= 1_000_000) {
    const millions = value / 1_000_000;
    return `$${millions % 1 === 0 ? millions.toFixed(0) : millions.toFixed(1)}M`;
  }
  if (value >= 1_000) {
    const thousands = value / 1_000;
    return `$${thousands % 1 === 0 ? thousands.toFixed(0) : thousands.toFixed(1)}k`;
  }
  return `$${Math.round(value)}`;
}

export function niceCeiling(rawMax: number): number {
  if (!Number.isFinite(rawMax) || rawMax <= 0) return 100;
  const magnitude = Math.pow(10, Math.floor(Math.log10(rawMax)));
  const normalized = rawMax / magnitude;
  let step = 1;
  if (normalized <= 1.2) step = 1.2;
  else if (normalized <= 1.5) step = 1.5;
  else if (normalized <= 2) step = 2;
  else if (normalized <= 2.5) step = 2.5;
  else if (normalized <= 3) step = 3;
  else if (normalized <= 4) step = 4;
  else if (normalized <= 5) step = 5;
  else if (normalized <= 6) step = 6;
  else if (normalized <= 8) step = 8;
  else step = 10;
  return step * magnitude;
}

export function buildDailyTimeline(
  series: readonly RawRevenuePoint[],
  days: number,
  todayUtc?: string,
): DailyRevenuePoint[] {
  const byDate = new Map<string, bigint>();
  let latestSeriesDate = '';
  for (const entry of series) {
    if (!ISO_DATE.test(entry.date)) continue;
    const minor = parseMinorUnits(entry.revenueMinor);
    byDate.set(entry.date, (byDate.get(entry.date) ?? 0n) + (minor > 0n ? minor : 0n));
    if (entry.date > latestSeriesDate) latestSeriesDate = entry.date;
  }

  const fallbackToday = todayUtc && ISO_DATE.test(todayUtc) ? todayUtc : utcDateKey(new Date());
  const anchorKey = latestSeriesDate > fallbackToday ? latestSeriesDate : fallbackToday;
  const anchorDate = parseUtcDate(anchorKey);
  const count = Math.max(2, Math.min(366, Math.floor(days)));
  const points: DailyRevenuePoint[] = [];

  for (let offset = count - 1; offset >= 0; offset--) {
    const cursor = new Date(anchorDate.getTime() - offset * 86_400_000);
    const key = utcDateKey(cursor);
    const minor = byDate.get(key) ?? 0n;
    points.push({
      date: key,
      revenueMinor: minor.toString(),
      revenueDollars: Number(minor) / 100,
      shortLabel: formatShortUtcDate(key),
      fullLabel: formatFullUtcDate(key),
      hasCapturedPayment: minor > 0n,
    });
  }
  return points;
}

/**
 * Fritsch-Carlson monotone cubic interpolation guarantees smooth curves
 * that never overshoot below the $0 baseline or above local peaks.
 */
export function buildMonotonePath(coords: readonly { x: number; y: number }[], baselineY: number): string {
  if (!coords.length) return '';
  if (coords.length === 1) return `M ${coords[0].x.toFixed(2)} ${coords[0].y.toFixed(2)}`;
  if (coords.length === 2) {
    return `M ${coords[0].x.toFixed(2)} ${coords[0].y.toFixed(2)} L ${coords[1].x.toFixed(2)} ${coords[1].y.toFixed(2)}`;
  }

  const n = coords.length;
  const dx: number[] = [];
  const dy: number[] = [];
  const slopes: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    const deltaX = coords[i + 1].x - coords[i].x || 1;
    const deltaY = coords[i + 1].y - coords[i].y;
    dx.push(deltaX);
    dy.push(deltaY);
    slopes.push(deltaY / deltaX);
  }

  const tangents = new Array<number>(n).fill(0);
  tangents[0] = slopes[0];
  tangents[n - 1] = slopes[n - 2];
  for (let i = 1; i < n - 1; i++) {
    if (slopes[i - 1] * slopes[i] <= 0) {
      tangents[i] = 0;
    } else {
      tangents[i] = (slopes[i - 1] + slopes[i]) / 2;
    }
  }

  for (let i = 0; i < n - 1; i++) {
    if (Math.abs(slopes[i]) < 1e-9) {
      tangents[i] = 0;
      tangents[i + 1] = 0;
    } else {
      const a = tangents[i] / slopes[i];
      const b = tangents[i + 1] / slopes[i];
      const h = Math.hypot(a, b);
      if (h > 3) {
        const t = 3 / h;
        tangents[i] = t * a * slopes[i];
        tangents[i + 1] = t * b * slopes[i];
      }
    }
  }

  let d = `M ${coords[0].x.toFixed(2)} ${coords[0].y.toFixed(2)}`;
  for (let i = 0; i < n - 1; i++) {
    const step = dx[i] / 3;
    const cp1x = coords[i].x + step;
    const cp1y = Math.min(baselineY, coords[i].y + tangents[i] * step);
    const cp2x = coords[i + 1].x - step;
    const cp2y = Math.min(baselineY, coords[i + 1].y - tangents[i + 1] * step);
    d += ` C ${cp1x.toFixed(2)} ${cp1y.toFixed(2)}, ${cp2x.toFixed(2)} ${cp2y.toFixed(2)}, ${coords[i + 1].x.toFixed(2)} ${coords[i + 1].y.toFixed(2)}`;
  }
  return d;
}

export function buildRevenueChartModel(
  series: readonly RawRevenuePoint[],
  days: number,
  options: { width?: number; height?: number; todayUtc?: string } = {},
): RevenueChartModel {
  const width = options.width ?? 920;
  const height = options.height ?? 290;
  const plot = {
    left: 58,
    right: width - 18,
    top: 18,
    bottom: height - 34,
    width: width - 58 - 18,
    height: height - 18 - 34,
  };

  const points = buildDailyTimeline(series, days, options.todayUtc);
  let peakPoint: DailyRevenuePoint | null = null;
  let rawMax = 0;
  for (const point of points) {
    if (point.revenueDollars > rawMax) {
      rawMax = point.revenueDollars;
      peakPoint = point;
    }
  }
  const hasData = rawMax > 0;
  const maxDollars = hasData ? niceCeiling(rawMax * 1.12) : 100;

  const tickCount = 4;
  const yTicks = Array.from({ length: tickCount + 1 }, (_, i) => {
    const ratio = i / tickCount;
    const value = maxDollars * ratio;
    const y = plot.bottom - plot.height * ratio;
    return { value, label: formatAxisDollars(value), y };
  });

  const coords = points.map((point, index) => {
    const ratioX = points.length > 1 ? index / (points.length - 1) : 0.5;
    const ratioY = Math.max(0, Math.min(1, point.revenueDollars / maxDollars));
    return {
      x: plot.left + ratioX * plot.width,
      y: plot.bottom - ratioY * plot.height,
      point,
    };
  });

  const desiredXTicks = Math.min(points.length, days <= 7 ? 7 : 6);
  const xTickIndices = new Set<number>([0, points.length - 1]);
  if (desiredXTicks > 2) {
    for (let i = 1; i < desiredXTicks - 1; i++) {
      xTickIndices.add(Math.round((i * (points.length - 1)) / (desiredXTicks - 1)));
    }
  }
  const xTicks = Array.from(xTickIndices)
    .sort((a, b) => a - b)
    .map(index => ({
      index,
      label: points[index].shortLabel,
      x: coords[index].x,
    }));

  const linePath = buildMonotonePath(coords, plot.bottom);
  const first = coords[0];
  const last = coords[coords.length - 1];
  const areaPath = first && last
    ? `${linePath} L ${last.x.toFixed(2)} ${plot.bottom.toFixed(2)} L ${first.x.toFixed(2)} ${plot.bottom.toFixed(2)} Z`
    : '';

  return {
    points,
    hasData,
    maxDollars,
    yTicks,
    xTicks,
    coords,
    linePath,
    areaPath,
    peakPoint,
    width,
    height,
    plot,
  };
}
