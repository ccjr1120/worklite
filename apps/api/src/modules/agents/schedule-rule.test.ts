import { describe, expect, it } from 'vitest';
import { nextCronRun, nextScheduledRun, normalizeScheduleRule } from './schedule-rule';

const iso = (date?: Date) => date?.toISOString();

describe('schedule rules', () => {
  it('fires daily at 09:00 in the zone and rolls over to the next day', () => {
    const rule = normalizeScheduleRule({ dailyAt: '09:00', timezone: 'Asia/Shanghai' })!;
    expect(rule.cron).toBe('0 9 * * *');
    expect(iso(nextCronRun(rule, new Date('2026-12-01T00:59:00Z')))).toBe('2026-12-01T01:00:00.000Z');
    expect(iso(nextCronRun(rule, new Date('2026-12-01T01:00:00Z')))).toBe('2026-12-02T01:00:00.000Z');
    expect(iso(nextCronRun(rule, new Date('2026-12-31T23:00:00Z')))).toBe('2027-01-01T01:00:00.000Z');
  });
  it('supports weekdays, steps, lists and either-day matching', () => {
    const weekdays = normalizeScheduleRule({ dailyAt: '9:30', weekdays: [1, 2, 3, 4, 5], timezone: 'UTC' })!;
    expect(iso(nextCronRun(weekdays, new Date('2026-12-04T10:00:00Z')))).toBe('2026-12-07T09:30:00.000Z');
    expect(iso(nextCronRun({ cron: '*/15 8-9 * * *', timezone: 'UTC' }, new Date('2026-12-01T08:50:00Z')))).toBe('2026-12-01T09:00:00.000Z');
    expect(iso(nextCronRun({ cron: '0 0 13 * 5', timezone: 'UTC' }, new Date('2026-12-01T00:00:00Z')))).toBe('2026-12-04T00:00:00.000Z');
    expect(iso(nextCronRun({ cron: '0 0 29 2 *', timezone: 'UTC' }, new Date('2026-12-01T00:00:00Z')))).toBe('2028-02-29T00:00:00.000Z');
  });
  it('follows daylight saving time', () => {
    const newYork = { cron: '0 9 * * *', timezone: 'America/New_York' };
    expect(iso(nextCronRun(newYork, new Date('2026-03-07T15:00:00Z')))).toBe('2026-03-08T13:00:00.000Z');
    expect(iso(nextCronRun(newYork, new Date('2026-03-08T13:00:00Z')))).toBe('2026-03-09T13:00:00.000Z');
    expect(iso(nextCronRun(newYork, new Date('2026-10-31T13:00:00Z')))).toBe('2026-11-01T14:00:00.000Z');
    // 02:30 does not exist on 2026-03-08, so that day is skipped; on 2026-11-01 01:30 fires once.
    expect(iso(nextCronRun({ cron: '30 2 * * *', timezone: 'America/New_York' }, new Date('2026-03-08T00:00:00Z')))).toBe('2026-03-09T06:30:00.000Z');
    expect(iso(nextCronRun({ cron: '30 1 * * *', timezone: 'America/New_York' }, new Date('2026-11-01T00:00:00Z')))).toBe('2026-11-01T05:30:00.000Z');
    expect(iso(nextCronRun({ cron: '30 1 * * *', timezone: 'America/New_York' }, new Date('2026-11-01T05:30:00Z')))).toBe('2026-11-02T06:30:00.000Z');
  });
  it('rejects invalid input', () => {
    expect(() => normalizeScheduleRule({ cron: '0 9 * *' })).toThrow('5 fields');
    expect(() => normalizeScheduleRule({ cron: '61 9 * * *', timezone: 'UTC' })).toThrow('minute');
    expect(() => normalizeScheduleRule({ dailyAt: '25:00' })).toThrow('HH:MM');
    expect(() => normalizeScheduleRule({ dailyAt: '09:00', timezone: 'Mars/Base' })).toThrow('time zone');
    expect(() => normalizeScheduleRule({ cron: '0 0 31 2 *', timezone: 'UTC' })).toThrow('never fires');
    expect(() => normalizeScheduleRule({ cron: '* * * * *', dailyAt: '09:00' })).toThrow('not both');
    expect(normalizeScheduleRule({})).toBeUndefined();
  });
  it('keeps fixed intervals when no calendar rule is stored', () => {
    const from = new Date('2026-12-01T00:00:00Z');
    expect(iso(nextScheduledRun({ scheduleCron: null, scheduleTimezone: null, intervalSeconds: 120 }, from))).toBe('2026-12-01T00:02:00.000Z');
    expect(iso(nextScheduledRun({ scheduleCron: '0 9 * * *', scheduleTimezone: 'UTC', intervalSeconds: 0 }, from))).toBe('2026-12-01T09:00:00.000Z');
  });
});
