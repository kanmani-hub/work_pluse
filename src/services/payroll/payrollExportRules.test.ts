import { describe, it, expect } from 'vitest';
import { buildPayrollExportRow, PAYROLL_EXPORT_COLUMNS } from './payrollExportRules';

const payroll = {
  status: 'APPROVED', period_start: '2026-11-01T00:00:00Z', period_end: '2026-11-30T23:59:59Z',
  basic_salary: 70000, total_allowances: 0, gross_salary: 70000, overtime_amount: 0,
  total_deductions: 15254, net_salary: 54746,
  remarks: JSON.stringify({
    attendance: { workingDays: 26, presentDays: 23, absentDays: 3, lopDays: 3, halfDays: 1, lateLogins: 16, totalLateMinutes: 430, missingClockOutDeductionDays: 19, reviewItems: [] },
    leave: { approvedLeave: 0, lopLeave: 0 }, wfh: { wfhDays: 0 }, permission: { permissionCount: 0, totalMinutes: 0 },
    settings: { dailyRate: 2692 }, lateCalculation: { formula: '430 late mins × ₹4.72/min' },
    deductionBreakdown: [
      { name: 'LOP Deduction (3d unauthorized absence)', amount: 8077 },
      { name: 'Half-Day Deduction', amount: 1346 },
      { name: 'Late Deduction (430m @ ₹4.72/m)', amount: 2031 },
      { name: 'Missing Clock-Out Deduction (19 days × ₹200)', amount: 3800 },
    ],
    reviewResolutions: [{ date: '2026-11-07', type: 'SHORT_DAY', decision: 'APPLY', note: 'left early' }],
  }),
};

describe('payroll Excel export row', () => {
  it('carries attendance, every deduction line and net from the stored calculation', () => {
    const r = buildPayrollExportRow({ first_name: 'KARIKALAN', last_name: 'T', employee_code: 'EMP018', department: { name: 'VFX' } }, payroll);
    expect(r).toMatchObject({
      name: 'KARIKALAN T', code: 'EMP018', department: 'VFX', status: 'APPROVED', periodStart: '2026-11-01',
      workingDays: 26, presentDays: 23, lopDays: 3, halfDays: 1, lateLogins: 16, lateMinutes: 430, missingClockOutDays: 19,
      gross: 70000, dailyRate: 2692, lopDeduction: 8077, halfDayDeduction: 1346, lateDeduction: 2031,
      missingClockOutDeduction: 3800, otherDeduction: 0, totalDeductions: 15254, net: 54746, openReviewFlags: 0,
    });
    expect(r.reviewDecisions).toContain('2026-11-07 SHORT_DAY APPLY (left early)');
  });

  it('bucketed deductions add up to the deduction lines', () => {
    const r = buildPayrollExportRow({}, payroll);
    const sum = ['lopDeduction', 'halfDayDeduction', 'lateDeduction', 'missingClockOutDeduction', 'permissionDeduction', 'breakDeduction', 'wfhDeduction', 'otherDeduction'].reduce((s, k) => s + r[k], 0);
    expect(sum).toBe(15254);
  });

  it('an employee without payroll exports as NOT_GENERATED with blank figures', () => {
    const r = buildPayrollExportRow({ first_name: 'Prasath' }, null);
    expect(r.status).toBe('NOT_GENERATED');
    expect(r.net).toBe('');
  });

  it('every column has a value key on the row', () => {
    const r = buildPayrollExportRow({}, payroll);
    for (const c of PAYROLL_EXPORT_COLUMNS) expect(c.key in r).toBe(true);
  });
});
