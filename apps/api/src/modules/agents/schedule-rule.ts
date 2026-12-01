/**
 * Calendar schedule rules for recurring background tasks: a 5-field cron expression evaluated in an
 * IANA time zone. `dailyAt` and `weekdays` are shorthand that normalize to the same cron form.
 * Wall-clock times that do not exist (DST gap) are skipped for that day; a repeated wall-clock time
 * (DST overlap) fires once, at its first occurrence.
 */
export type CronRule = { cron: string; timezone: string };

type Field = { values: Set<number>; any: boolean };
type Parsed = { minute: Field; hour: Field; dom: Field; month: Field; dow: Field };

const RANGES: Array<[string, number, number]> = [['minute', 0, 59], ['hour', 0, 23], ['day-of-month', 1, 31], ['month', 1, 12], ['day-of-week', 0, 7]];

function parseField(text: string, name: string, min: number, max: number): Field {
  const values = new Set<number>();
  for (const part of text.split(',')) {
    const [range = '', stepText, extra] = part.split('/');
    if (extra !== undefined || (stepText !== undefined && !/^\d+$/.test(stepText)) || Number(stepText) === 0 && stepText !== undefined) throw new Error(`Invalid cron ${name} step.`);
    const step = stepText === undefined ? 1 : Number(stepText);
    let from: number; let to: number;
    if (range === '*') { from = min; to = max; }
    else {
      const match = /^(\d+)(?:-(\d+))?$/.exec(range);
      if (!match) throw new Error(`Invalid cron ${name} field "${text}".`);
      from = Number(match[1]);
      to = match[2] === undefined ? (stepText === undefined ? from : max) : Number(match[2]);
    }
    if (from < min || to > max || from > to) throw new Error(`Cron ${name} must be within ${min}-${max}.`);
    for (let value = from; value <= to; value += step) values.add(name === 'day-of-week' && value === 7 ? 0 : value);
  }
  return { values, any: text === '*' };
}

function parseCron(expression: string): Parsed {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error('Cron expression must have 5 fields: minute hour day-of-month month day-of-week.');
  const [minute, hour, dom, month, dow] = parts.map((part, index) => parseField(part, RANGES[index]![0], RANGES[index]![1], RANGES[index]![2]));
  return { minute: minute!, hour: hour!, dom: dom!, month: month!, dow: dow! };
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timezone: string): Intl.DateTimeFormat {
  let found = formatters.get(timezone);
  if (!found) {
    found = new Intl.DateTimeFormat('en-US', { timeZone: timezone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
    formatters.set(timezone, found);
  }
  return found;
}

/** Offset of the zone from UTC at an instant, in milliseconds. */
function offsetAt(timezone: string, instant: number): number {
  const parts = Object.fromEntries(formatter(timezone).formatToParts(new Date(instant)).map((part) => [part.type, Number(part.value)]));
  return Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!) - Math.floor(instant / 1000) * 1000;
}

/** UTC instant for a wall-clock time in the zone, or undefined when that time does not exist. */
function zonedInstant(timezone: string, year: number, month: number, day: number, hour: number, minute: number): number | undefined {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  // Try the offsets on either side of the wall time; the earlier valid instant wins in an overlap.
  const candidates = new Set([wall - offsetAt(timezone, wall - 86_400_000), wall - offsetAt(timezone, wall + 86_400_000)]);
  return [...candidates].filter((instant) => offsetAt(timezone, instant) === wall - instant).sort((a, b) => a - b)[0];
}

function assertTimezone(timezone: string): void {
  try { formatter(timezone); } catch { throw new Error(`Unknown time zone "${timezone}".`); }
}

/** First fire time strictly after `after`, or undefined when none exists within five years. */
export function nextCronRun(rule: CronRule, after: Date): Date | undefined {
  const cron = parseCron(rule.cron);
  assertTimezone(rule.timezone);
  const local = new Date(after.getTime() + offsetAt(rule.timezone, after.getTime()));
  const hours = [...cron.hour.values].sort((a, b) => a - b);
  const minutes = [...cron.minute.values].sort((a, b) => a - b);
  for (let offset = 0; offset <= 366 * 5; offset += 1) {
    const day = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + offset));
    const [year, month, date, weekday] = [day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), day.getUTCDay()];
    if (!cron.month.values.has(month)) continue;
    const domMatch = cron.dom.values.has(date); const dowMatch = cron.dow.values.has(weekday);
    // Like standard cron, restricting both day fields fires on either match.
    const dayMatch = !cron.dom.any && !cron.dow.any ? domMatch || dowMatch : domMatch && dowMatch;
    if (!dayMatch) continue;
    for (const hour of hours) for (const minute of minutes) {
      const instant = zonedInstant(rule.timezone, year, month, date, hour, minute);
      if (instant !== undefined && instant > after.getTime()) return new Date(instant);
    }
  }
  return undefined;
}

type ScheduleInput = { cron?: unknown; dailyAt?: unknown; weekdays?: unknown; timezone?: unknown };

/** Validates tool input and normalizes it to a cron rule. Returns undefined when no calendar rule is given. */
export function normalizeScheduleRule(input: ScheduleInput): CronRule | undefined {
  if (input.cron === undefined && input.dailyAt === undefined) {
    if (input.weekdays !== undefined || input.timezone !== undefined) throw new Error('weekdays and timezone need cron or dailyAt.');
    return undefined;
  }
  if (input.cron !== undefined && input.dailyAt !== undefined) throw new Error('Use either cron or dailyAt, not both.');
  const timezone = input.timezone === undefined ? Intl.DateTimeFormat().resolvedOptions().timeZone : input.timezone;
  if (typeof timezone !== 'string' || !timezone) throw new Error('timezone must be an IANA time zone name.');
  assertTimezone(timezone);
  let cron: string;
  if (input.cron !== undefined) {
    if (typeof input.cron !== 'string') throw new Error('cron must be a 5-field expression.');
    if (input.weekdays !== undefined) throw new Error('weekdays applies to dailyAt only.');
    cron = input.cron.trim().replace(/\s+/g, ' ');
  } else {
    const match = typeof input.dailyAt === 'string' ? /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(input.dailyAt.trim()) : null;
    if (!match) throw new Error('dailyAt must be a 24-hour HH:MM time such as "09:00".');
    let days = '*';
    if (input.weekdays !== undefined) {
      if (!Array.isArray(input.weekdays) || !input.weekdays.length || !input.weekdays.every((day) => Number.isInteger(day) && day >= 0 && day <= 6)) throw new Error('weekdays must list integers 0 (Sunday) to 6 (Saturday).');
      days = [...new Set(input.weekdays as number[])].sort((a, b) => a - b).join(',');
    }
    cron = `${Number(match[2])} ${Number(match[1])} * * ${days}`;
  }
  parseCron(cron);
  if (!nextCronRun({ cron, timezone }, new Date())) throw new Error('This schedule never fires.');
  return { cron, timezone };
}

/** Next run for a stored schedule: a calendar rule when present, otherwise a fixed interval. */
export function nextScheduledRun(schedule: { scheduleCron: string | null; scheduleTimezone: string | null; intervalSeconds: number }, from: Date): Date {
  if (schedule.scheduleCron) return nextCronRun({ cron: schedule.scheduleCron, timezone: schedule.scheduleTimezone ?? 'UTC' }, from) ?? new Date(from.getTime() + 86_400_000);
  return new Date(from.getTime() + schedule.intervalSeconds * 1000);
}
