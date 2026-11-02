import { describe, it, expect } from 'vitest';
import { systemCausedMissingClockOut, autoBreakClockOutUnavailableOn } from './missingClockOutRules';
import { classifyPayrollDays, summarizeDays } from '../payroll/attendanceClassification';

// System-caused missing clock-outs (2026-11-02): evidence per incident, never employee codes or dates.
// Same rule as the database function mco_system_cause(). Synthetic data only.
const open = { clock_in_at: '2026-10-08T04:33:00Z', clock_out_at: null };
const autoOpen = { break_type: 'AUTO_GPS', ended_at: null, ended_reason: null };

describe('systemCausedMissingClockOut', () => {
  it('a clock-out attempt inside the session without a saved clock-out → CLOCK_OUT_ATTEMPT_NOT_COMPLETED', () => {
    expect(systemCausedMissingClockOut({ attendance: open, clockOutAttempts: ['2026-10-08T14:00:00Z'] })).toBe('CLOCK_OUT_ATTEMPT_NOT_COMPLETED');
  });

  it('an attempt before the clock-in, after the next clock-in, or 24 h later is not evidence for this session', () => {
    const tries = ['2026-10-08T04:00:00Z', '2026-10-09T05:00:00Z', '2026-10-09T05:30:00Z'];
    expect(systemCausedMissingClockOut({ attendance: open, clockOutAttempts: tries, nextClockInAt: '2026-10-09T04:30:00Z' })).toBeNull();
    expect(systemCausedMissingClockOut({ attendance: open, clockOutAttempts: ['2026-10-09T04:40:00Z'] })).toBeNull(); // > 24 h
  });

  it('day ended inside an automatic break while that clock-out was unavailable → CLOCK_OUT_BLOCKED_DURING_AUTOMATIC_BREAK', () => {
    expect(systemCausedMissingClockOut({ attendance: open, breaks: [autoOpen], autoBreakClockOutUnavailable: true })).toBe('CLOCK_OUT_BLOCKED_DURING_AUTOMATIC_BREAK');
    // closed later by the server at the shift end still counts (the employee never got out of it)
    expect(systemCausedMissingClockOut({ attendance: open, breaks: [{ break_type: 'AUTO_TRACKING', ended_at: '2026-10-08T14:00:00Z', ended_reason: 'SHIFT_END' }], autoBreakClockOutUnavailable: true }))
      .toBe('CLOCK_OUT_BLOCKED_DURING_AUTOMATIC_BREAK');
  });

  it('chargeable (null): the same break when clock-out was available, a finished break, a manual break, or no evidence', () => {
    expect(systemCausedMissingClockOut({ attendance: open, breaks: [autoOpen], autoBreakClockOutUnavailable: false })).toBeNull();
    expect(systemCausedMissingClockOut({ attendance: open, breaks: [{ break_type: 'AUTO_GPS', ended_at: '2026-10-08T10:00:00Z', ended_reason: 'GEOFENCE_RETURN' }], autoBreakClockOutUnavailable: true })).toBeNull();
    expect(systemCausedMissingClockOut({ attendance: open, breaks: [{ break_type: 'REGULAR', ended_at: null }], autoBreakClockOutUnavailable: true })).toBeNull();
    expect(systemCausedMissingClockOut({ attendance: open })).toBeNull();
  });

  it('a day with a clock-out, or without a valid clock-in, is never a missing clock-out', () => {
    expect(systemCausedMissingClockOut({ attendance: { ...open, clock_out_at: '2026-10-08T14:00:00Z' }, clockOutAttempts: ['2026-10-08T14:00:00Z'] })).toBeNull();
    expect(systemCausedMissingClockOut({ attendance: { clock_in_at: null, clock_out_at: null }, clockOutAttempts: ['2026-10-08T14:00:00Z'] })).toBeNull();
  });

  it('incident windows: kind, start and (open) end decide the dates', () => {
    const inc = [{ kind: 'CLOCK_OUT_UNAVAILABLE_DURING_AUTOMATIC_BREAK', starts_on: '2026-10-06', ends_on: '2026-10-31' }];
    expect(autoBreakClockOutUnavailableOn('2026-10-08', inc)).toBe(true);
    expect(autoBreakClockOutUnavailableOn('2026-11-01', inc)).toBe(false);
    expect(autoBreakClockOutUnavailableOn('2026-11-05', [{ ...inc[0], ends_on: null }])).toBe(true);
    expect(autoBreakClockOutUnavailableOn('2026-10-08', [{ ...inc[0], kind: 'OTHER' }])).toBe(false);
    expect(autoBreakClockOutUnavailableOn('2026-10-08', null)).toBe(false);
  });
});

describe('payroll: a system-caused missing clock-out is never offered for the ₹ deduction', () => {
  const base = { periodStart: '2026-10-06', periodEnd: '2026-10-10', today: '2026-11-02', workingDays: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'], holidays: [] as string[], leaves: [] as any[] };
  const day = (d: string, o: any = {}) => ({ attendance_date: d, status: 'WORKING', clock_in_at: `${d}T04:30:00Z`, clock_out_at: null, ...o });

  it('genuine open day → MISSING_CLOCK_OUT flag; system-caused open day → worked day, no flag, listed as not chargeable', () => {
    const days = classifyPayrollDays({ ...base, missingClockOutReview: true, attendance: [
      day('2026-10-06'),
      day('2026-10-08', { status: 'ON_BREAK', mco_system_cause: 'CLOCK_OUT_BLOCKED_DURING_AUTOMATIC_BREAK' }),
      day('2026-10-10', { mco_system_cause: 'CLOCK_OUT_ATTEMPT_NOT_COMPLETED' }),
    ] });
    const s = summarizeDays(days);
    expect(s.reviewItems.map(r => `${r.date} ${r.type}`)).toEqual(['2026-10-06 MISSING_CLOCK_OUT']);
    expect(s.systemCausedMissingClockOuts).toEqual([
      { date: '2026-10-08', cause: 'CLOCK_OUT_BLOCKED_DURING_AUTOMATIC_BREAK' },
      { date: '2026-10-10', cause: 'CLOCK_OUT_ATTEMPT_NOT_COMPLETED' },
    ]);
    expect(days.find(d => d.date === '2026-10-08')).toMatchObject({ kind: 'PRESENT', lop: 0, review: null });
    expect(days.find(d => d.date === '2026-10-08')?.missingClockOutDeduction).toBeFalsy();
  });

  it('an old APPLY decision for a day that is now system-caused applies nothing', () => {
    const days = classifyPayrollDays({ ...base, missingClockOutReview: true, resolutions: { '2026-10-08|MISSING_CLOCK_OUT': 'APPLY' },
      attendance: [day('2026-10-08', { mco_system_cause: 'CLOCK_OUT_BLOCKED_DURING_AUTOMATIC_BREAK' })] });
    expect(summarizeDays(days).missingClockOutDeductionDays).toBe(0);
  });
});
