/**
 * Minimal, dependency-free 5-field Vixie cron parser & IANA timezone next-fire
 * calculator for Space Routines (`minute hour dom month dow`).
 */

export interface CronSpec {
  minute: Set<number>;
  hour: Set<number>;
  dom: Set<number>;
  month: Set<number>;
  dow: Set<number>;
  domWild: boolean;
  dowWild: boolean;
}

function parsePositiveInt(raw: string, label: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid cron ${label}: "${raw}"`);
  }
  return Number(raw);
}

function parseCronField(expr: string, min: number, max: number, { wrapSunday = false } = {}): Set<number> {
  const allowed = new Set<number>();
  const rawExpr = String(expr || '').trim();
  if (!rawExpr) throw new Error('Empty cron field');
  const parts = rawExpr.split(',');
  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) throw new Error(`Invalid cron field: "${expr}"`);
    const slashParts = part.split('/');
    if (slashParts.length > 2) {
      throw new Error(`Invalid cron step syntax in "${expr}"`);
    }
    const [rangeStr, stepStr] = slashParts;
    if (!rangeStr) throw new Error(`Empty cron range in "${expr}"`);
    const step = stepStr === undefined ? 1 : parsePositiveInt(stepStr, 'step');
    if (step < 1) {
      throw new Error(`Cron step must be >= 1 in "${expr}"`);
    }

    let start = min;
    let end = max;
    if (rangeStr !== '*') {
      if (rangeStr.includes('-')) {
        const dashParts = rangeStr.split('-');
        if (dashParts.length !== 2 || !dashParts[0] || !dashParts[1]) {
          throw new Error(`Invalid cron range "${rangeStr}"`);
        }
        start = parsePositiveInt(dashParts[0], 'range start');
        end = parsePositiveInt(dashParts[1], 'range end');
      } else {
        const n = parsePositiveInt(rangeStr, 'value');
        start = n;
        end = stepStr === undefined ? n : max;
      }
    }

    const effectiveMax = wrapSunday ? 7 : max;
    if (start < min || end > effectiveMax || start > end) {
      throw new Error(`Cron value out of bounds in "${expr}" (${min}..${effectiveMax})`);
    }
    for (let v = start; v <= end; v += step) {
      allowed.add(wrapSunday && v === 7 ? 0 : v);
    }
  }
  return allowed;
}

export function parseCronExpression(cronExpr: string): CronSpec {
  const trimmed = String(cronExpr || '').trim();
  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`Cron expression must have exactly 5 fields: "${cronExpr}"`);
  }
  return {
    minute: parseCronField(fields[0], 0, 59),
    hour: parseCronField(fields[1], 0, 23),
    dom: parseCronField(fields[2], 1, 31),
    month: parseCronField(fields[3], 1, 12),
    dow: parseCronField(fields[4], 0, 6, { wrapSunday: true }),
    domWild: fields[2] === '*',
    dowWild: fields[4] === '*',
  };
}

const FMT_CACHE = new Map<string, Intl.DateTimeFormat>();
const DOW_MAP: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function getZonedParts(ms: number, timeZone: string): {
  month: number;
  dom: number;
  dow: number;
  hour: number;
  minute: number;
} {
  let fmt = FMT_CACHE.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      weekday: 'short',
      hour: 'numeric',
      minute: 'numeric',
      hourCycle: 'h23',
    });
    FMT_CACHE.set(timeZone, fmt);
  }
  const map: Record<string, string> = {};
  for (const part of fmt.formatToParts(new Date(ms))) {
    map[part.type] = part.value;
  }
  return {
    month: Number(map.month),
    dom: Number(map.day),
    dow: DOW_MAP[map.weekday] ?? 0,
    hour: Number(map.hour) % 24,
    minute: Number(map.minute),
  };
}

export function validateTimezone(tz?: string): string {
  const zone = String(tz || 'UTC').trim() || 'UTC';
  new Intl.DateTimeFormat('en-US', { timeZone: zone }).format(0);
  return zone;
}

/**
 * Compute next fire timestamp (ms, minute-aligned) strictly after `fromMs`.
 * Scans up to 4 years + 2 days so leap-day (Feb 29) schedules resolve cleanly.
 */
export function computeNextCronMs(cronExpr: string, timeZone = 'UTC', fromMs = Date.now()): number | null {
  const spec = parseCronExpression(cronExpr);
  const zone = validateTimezone(timeZone);
  let cursor = Math.floor(fromMs / 60000) * 60000 + 60000;
  const maxCursor = cursor + (4 * 365 + 2) * 24 * 60 * 60 * 1000;

  while (cursor <= maxCursor) {
    const p = getZonedParts(cursor, zone);
    const domMatch = spec.dom.has(p.dom);
    const dowMatch = spec.dow.has(p.dow);
    const dayMatch =
      spec.domWild && spec.dowWild
        ? true
        : spec.domWild
          ? dowMatch
          : spec.dowWild
            ? domMatch
            : domMatch || dowMatch;

    if (!spec.month.has(p.month) || !dayMatch || !spec.hour.has(p.hour)) {
      cursor += (60 - p.minute) * 60000;
      continue;
    }
    if (!spec.minute.has(p.minute)) {
      cursor += 60000;
      continue;
    }
    return cursor;
  }
  return null;
}
