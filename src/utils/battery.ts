// ------------------------------------------------------------------
// Battery-life prediction.
//
// The backend appends every battery reading to a capped `batteryHistory` array
// on the lock doc (see functions/src/battery.ts). Here we turn that discharge
// series into an estimated remaining life: fit a straight line to the readings
// of the *current* battery cycle and project the date the level reaches 0%.
//
// Deliberately simple — a least-squares trend over the recent cycle is honest
// about what one daily sample/lock can support, and degrades gracefully (returns
// null) until there are enough spread-out readings to mean anything.
// ------------------------------------------------------------------
import type { BatteryReading } from '@/data/access-control';

const MS_PER_DAY = 86_400_000;
/** Need at least this many readings in the current cycle before predicting. */
const MIN_POINTS = 3;
/** …spread over at least this many days, so a slope isn't drawn from noise. */
const MIN_SPAN_DAYS = 2;
/** A rise larger than this between consecutive readings means the battery was swapped. */
const REPLACEMENT_JUMP = 12;
/** Below this discharge rate (%/day) the trend is flat — treat as "no estimate". */
const MIN_RATE_PER_DAY = 0.05;

export interface BatteryPoint {
  t: number; // epoch ms
  level: number; // 0–100
}

export interface BatteryEstimate {
  /** Whole days from now until the level is projected to hit 0%. */
  daysRemaining: number;
  /** Projected date the battery reaches 0%. */
  depletionDate: Date;
  /** Discharge rate, %/day (positive). */
  ratePerDay: number;
  /** How many readings the fit used. */
  basis: number;
}

/** Clean + sort a raw `batteryHistory` array into chronological points. */
export function batteryPoints(history?: BatteryReading[]): BatteryPoint[] {
  return (history ?? [])
    .filter((r) => r && typeof r.level === 'number' && typeof r.at?.toDate === 'function')
    .map((r) => ({ t: r.at.toDate().getTime(), level: r.level }))
    .sort((a, b) => a.t - b.t);
}

/**
 * Keep only the readings since the most recent battery replacement. A sharp rise
 * in level marks a swap; everything before it belongs to a spent battery and
 * would flatten the trend, so the prediction tracks the battery in use now.
 */
export function currentCyclePoints(points: BatteryPoint[]): BatteryPoint[] {
  let start = 0;
  for (let i = 1; i < points.length; i++) {
    if (points[i]!.level - points[i - 1]!.level > REPLACEMENT_JUMP) start = i;
  }
  return points.slice(start);
}

/**
 * Project an estimated remaining battery life from a lock's reading history.
 * Returns null when there isn't enough signal (too few/too-close readings, or a
 * flat/charging trend) — callers should show "collecting data" in that case.
 */
export function predictBatteryLife(history?: BatteryReading[]): BatteryEstimate | null {
  const pts = currentCyclePoints(batteryPoints(history));
  if (pts.length < MIN_POINTS) return null;

  const first = pts[0]!;
  const last = pts[pts.length - 1]!;
  const spanDays = (last.t - first.t) / MS_PER_DAY;
  if (spanDays < MIN_SPAN_DAYS) return null;

  // Least-squares fit of level against time (in days since the first reading).
  const xs = pts.map((p) => (p.t - first.t) / MS_PER_DAY);
  const ys = pts.map((p) => p.level);
  const n = pts.length;
  const meanX = xs.reduce((a, b) => a + b, 0) / n;
  const meanY = ys.reduce((a, b) => a + b, 0) / n;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i]! - meanX;
    sxx += dx * dx;
    sxy += dx * (ys[i]! - meanY);
  }
  if (sxx === 0) return null;
  const slope = sxy / sxx; // %/day, negative while discharging
  if (slope >= -MIN_RATE_PER_DAY) return null; // flat or charging — can't estimate

  const intercept = meanY - slope * meanX;
  const ratePerDay = -slope;
  // Day-offset (from the first reading) at which the fitted line crosses 0%.
  const xAtZero = -intercept / slope;
  const depletionMs = first.t + xAtZero * MS_PER_DAY;
  const daysRemaining = Math.max(0, Math.round((depletionMs - Date.now()) / MS_PER_DAY));

  return { daysRemaining, depletionDate: new Date(depletionMs), ratePerDay, basis: n };
}

/**
 * Build an SVG polyline `points` string for a battery sparkline, normalising the
 * series into a [0,w]×[0,h] box (y inverted so 100% is at the top). Returns ''
 * when there's nothing to draw.
 */
export function sparklinePoints(points: BatteryPoint[], w: number, h: number, pad = 1): string {
  if (points.length === 0) return '';
  const t0 = points[0]!.t;
  const t1 = points[points.length - 1]!.t;
  const span = t1 - t0 || 1;
  const innerW = w - pad * 2;
  const innerH = h - pad * 2;
  return points
    .map((p) => {
      const x = pad + ((p.t - t0) / span) * innerW;
      const y = pad + (1 - Math.max(0, Math.min(100, p.level)) / 100) * innerH;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
}
