/** Minutes east of UTC at this instant, including the zone's daylight saving rules. */
export function timezoneOffsetMinutes(timeZone: string, at = new Date()): number {
  const offset = new Intl.DateTimeFormat('en', { timeZone, timeZoneName: 'longOffset' })
    .formatToParts(at)
    .find((p) => p.type === 'timeZoneName')?.value;
  if (offset === 'GMT') return 0;
  const match = /^GMT([+-])(\d{2}):(\d{2})$/.exec(offset ?? '');
  if (!match) throw new Error(`Unsupported timezone offset: ${offset}`);
  return (match[1] === '-' ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3]));
}

export function localDate(timeZone: string, at: Date): string {
  const parts = new Intl.DateTimeFormat('en', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(at);
  const value = (type: string) => parts.find((p) => p.type === type)!.value;
  return `${value('year')}-${value('month')}-${value('day')}`;
}

export interface ClockChange {
  at: Date;
  before: number;
  after: number;
}

/** Find an offset change three local calendar days away (including 30-minute DST). */
export function clockChangeInThreeDays(timeZone: string, now = new Date()): ClockChange | null {
  const minute = 60_000;
  let low = Math.floor(now.getTime() / minute);
  let high = low + 4 * 24 * 60;
  const before = timezoneOffsetMinutes(timeZone, now);
  const after = timezoneOffsetMinutes(timeZone, new Date(high * minute));
  if (before === after) return null;
  // Current IANA zones have at most one offset transition in a four-day window.
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if (timezoneOffsetMinutes(timeZone, new Date(mid * minute)) === before) low = mid;
    else high = mid;
  }
  const at = new Date(high * minute);
  const days =
    (Date.parse(localDate(timeZone, at)) - Date.parse(localDate(timeZone, now))) / 86_400_000;
  return days === 3 ? { at, before, after } : null;
}
