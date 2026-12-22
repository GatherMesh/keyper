// ------------------------------------------------------------------
// Presentation helpers — colours, badges, capacity warnings.
// Mirrors the logic from the access-control design prototype.
// ------------------------------------------------------------------
import {
  LOCK_LIMIT,
  type BookingStatus,
  type Gateway,
  type LockStatus,
  type LogMethod,
  type LogResult,
  type UserType,
} from '@/data/access-control';

export interface Badge {
  color: string;
  bg: string;
  dot?: string;
  label?: string;
}

/** Capacity colour for a codes/cards count against the 200 limit. */
export function capacityColor(n: number, warn = true): string {
  if (!warn) return 'var(--kp-ink-2)';
  if (n >= LOCK_LIMIT) return 'var(--kp-red)';
  if (n >= 180) return 'var(--kp-amber)';
  return 'var(--kp-ink-2)';
}

/** Battery colour. */
export function batteryColor(n: number): string {
  if (n === 0) return 'var(--kp-red)';
  if (n <= 20) return 'var(--kp-amber)';
  return 'var(--kp-ink-2)';
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = (n: number) => String(n).padStart(2, '0');

/**
 * Compact display range for an access window, e.g. "24–27 Jun 2026" or
 * "29 Jun – 01 Jul 2026". Inputs are `datetime-local` strings; the time of
 * day is omitted from this short list-row label.
 */
export function formatDateRange(start: string, end: string): string {
  const s = new Date(start);
  const e = new Date(end);
  if (isNaN(s.getTime()) || isNaN(e.getTime())) return '';
  const sd = pad(s.getDate());
  const ed = pad(e.getDate());
  const sm = MONTHS[s.getMonth()];
  const em = MONTHS[e.getMonth()];
  const sy = s.getFullYear();
  const ey = e.getFullYear();
  if (sy === ey && s.getMonth() === e.getMonth()) return `${sd}–${ed} ${sm} ${sy}`;
  if (sy === ey) return `${sd} ${sm} – ${ed} ${em} ${sy}`;
  return `${sd} ${sm} ${sy} – ${ed} ${em} ${ey}`;
}

/** A Firestore-style timestamp exposing `toDate()` (firebase `Timestamp` or our `FsTimestamp`). */
type TimestampLike = { toDate(): Date };

/** A configured key alone doesn't mean the gateway has subscribed. */
export function gatewayConnection(g: Gateway): string {
  if (g.status === 'offline') return '—';
  if (g.meshVia) return 'ESP-NOW';
  return g.mqttConnected ? 'MQTT' : 'Polling';
}

/** Show seconds between heartbeats, including the minute between idle MQTT polls. */
export function relativeTime(ts?: TimestampLike | null, nowMs = Date.now()): string {
  if (!ts?.toDate) return 'never';
  const secs = Math.floor((nowMs - ts.toDate().getTime()) / 1000);
  if (secs < 1) return 'just now';
  if (secs < 60) return `${secs}s ago`;
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
  return `${Math.floor(secs / 86400)}d ago`;
}

export function initials(name: string): string {
  return name
    .split(' ')
    .map((w) => w[0])
    .slice(0, 2)
    .join('')
    .toUpperCase();
}

const AVATAR_SETS: [string, string][] = [
  ['#e6f0ee', '#0e6f60'],
  ['#f1eae0', '#8a7048'],
  ['#e9eef3', '#3a5a78'],
  ['#f3e9ec', '#8a4a5e'],
  ['#eceee3', '#5a6a3a'],
];

/** Deterministic avatar [bg, color] for a seed string. */
export function avatar(seed: string): [string, string] {
  let h = 0;
  for (const c of seed) h = (h * 31 + c.charCodeAt(0)) % AVATAR_SETS.length;
  return AVATAR_SETS[h] ?? AVATAR_SETS[0]!;
}

export function statusOf(s: LockStatus): Badge {
  if (s === 'online')
    return {
      color: 'var(--kp-green)',
      bg: 'var(--kp-green-soft)',
      dot: 'var(--kp-green)',
      label: 'Online',
    };
  if (s === 'low')
    return {
      color: 'var(--kp-amber)',
      bg: 'var(--kp-amber-soft)',
      dot: 'var(--kp-amber)',
      label: 'Battery low',
    };
  return {
    color: 'var(--kp-red)',
    bg: 'var(--kp-red-soft)',
    dot: 'var(--kp-red)',
    label: 'Offline',
  };
}

export function bookingStatus(s: BookingStatus): Badge {
  if (s === 'active')
    return { color: 'var(--kp-accent-deep)', bg: 'var(--kp-accent-soft)', label: 'Active' };
  if (s === 'upcoming')
    return { color: 'var(--kp-blue)', bg: 'var(--kp-blue-soft)', label: 'Upcoming' };
  return { color: 'var(--kp-tan)', bg: 'var(--kp-tan-soft)', label: 'Past' };
}

export function appBadge(app: string): Badge {
  if (app === 'Active') return { bg: 'var(--kp-green-soft)', color: 'var(--kp-green)' };
  if (app === 'Pending') return { bg: 'var(--kp-amber-soft)', color: 'var(--kp-amber)' };
  return { bg: 'var(--kp-tan-soft)', color: 'var(--kp-faint)' };
}

export function roleBadge(type: UserType): Badge {
  if (type === 'host') return { bg: 'var(--kp-blue-soft)', color: 'var(--kp-blue)', label: 'Host' };
  if (type === 'staff')
    return { bg: 'var(--kp-accent-soft)', color: 'var(--kp-accent-deep)', label: 'Staff' };
  return { bg: 'var(--kp-tan-soft)', color: 'var(--kp-tan)', label: 'Guest' };
}

export function methodBadge(m: LogMethod): Badge {
  if (m === 'code') return { bg: 'var(--kp-blue-soft)', color: 'var(--kp-blue)' };
  if (m === 'card') return { bg: '#f1eae0', color: '#8a7048' };
  if (m === 'app') return { bg: 'var(--kp-accent-soft)', color: 'var(--kp-accent-deep)' };
  return { bg: 'var(--kp-tan-soft)', color: 'var(--kp-tan)' };
}

export function resultColor(r: LogResult): string {
  if (r === 'granted') return 'var(--kp-green)';
  if (r === 'denied') return 'var(--kp-red)';
  return 'var(--kp-tan)';
}
