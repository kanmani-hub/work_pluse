import { parsePayrollSnapshot } from './payrollRules';
import type { ExportColumn } from '../export/exportService';

/**
 * Full payroll Excel export: attendance, leave, WFH, permission, late, every deduction line,
 * earnings and net — everything the payroll details drawer shows, one row per employee.
 * Amounts come from the stored calculation (never recalculated here).
 */

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/** Deduction line → export column, by the line name's prefix (as written by the payroll calculation). */
const DEDUCTION_BUCKETS: { key: string; match: RegExp }[] = [
  { key: 'lopDeduction', match: /^LOP/i },
  { key: 'halfDayDeduction', match: /^Half-?Day/i },
  { key: 'lateDeduction', match: /^Late/i },
  { key: 'missingClockOutDeduction', match: /^Missing Clock-?Out/i },
  { key: 'permissionDeduction', match: /^Permission/i },
  { key: 'breakDeduction', match: /^Break/i },
  { key: 'wfhDeduction', match: /^WFH/i },
];

export function buildPayrollExportRow(emp: any, payroll: any): Record<string, any> {
  const snap = parsePayrollSnapshot(payroll?.remarks) || parsePayrollSnapshot(payroll?.notes) || {};
  const att = snap.attendance || {};
  const leave = snap.leave || {};
  const perm = snap.permission || {};
  const settings = snap.settings || {};
  const late = snap.lateCalculation || {};
  const lines: { name?: string; amount?: number }[] = Array.isArray(snap.deductionBreakdown) ? snap.deductionBreakdown : [];
  const earnings: { name?: string; amount?: number }[] = Array.isArray(snap.earningAdjustments) ? snap.earningAdjustments : [];

  const buckets: Record<string, number> = Object.fromEntries(DEDUCTION_BUCKETS.map(b => [b.key, 0]));
  const otherLines: string[] = [];
  let otherDeduction = 0;
  for (const l of lines) {
    const name = String(l?.name || '');
    const amount = num(l?.amount);
    const bucket = DEDUCTION_BUCKETS.find(b => b.match.test(name));
    if (bucket) buckets[bucket.key] += amount;
    else { otherDeduction += amount; otherLines.push(`${name}: ${amount}`); }
  }

  const resolved: any[] = Array.isArray(snap.reviewResolutions) ? snap.reviewResolutions : [];
  const openFlags: any[] = Array.isArray(att.reviewItems) ? att.reviewItems : [];

  return {
    name: `${emp?.first_name || ''} ${emp?.last_name || ''}`.trim(),
    code: emp?.employee_code || '-',
    department: emp?.department?.name || emp?.departments?.name || '-',
    status: payroll?.status || 'NOT_GENERATED',
    periodStart: payroll?.period_start ? String(payroll.period_start).slice(0, 10) : '',
    periodEnd: payroll?.period_end ? String(payroll.period_end).slice(0, 10) : '',

    workingDays: payroll ? num(att.workingDays ?? settings.workingDaysUsed) : '',
    presentDays: payroll ? num(att.presentDays) : '',
    absentDays: payroll ? num(att.absentDays) : '',
    lopDays: payroll ? num(att.lopDays) : '',
    halfDays: payroll ? num(att.halfDays) : '',
    paidLeaveDays: payroll ? num(att.paidLeaveDays) : '',
    approvedLeave: payroll ? num(leave.approvedLeave) : '',
    lopLeave: payroll ? num(leave.lopLeave) : '',
    wfhDays: payroll ? num(snap.wfh?.wfhDays) : '',
    weeklyOffDays: payroll ? num(att.weeklyOffDays) : '',
    holidayDays: payroll ? num(att.holidayDays) : '',
    lateLogins: payroll ? num(att.lateLogins) : '',
    lateMinutes: payroll ? num(att.totalLateMinutes) : '',
    earlyLogouts: payroll ? num(att.earlyLogouts) : '',
    earlyLogoutMinutes: payroll ? num(att.earlyLogoutMinutes) : '',
    permissionCount: payroll ? num(perm.permissionCount) : '',
    permissionMinutes: payroll ? num(perm.totalMinutes) : '',
    breakExcessMinutes: payroll ? num(att.totalBreakExcessMinutes) : '',
    missingClockOutDays: payroll ? num(att.missingClockOutDeductionDays) : '',
    overtimeMinutes: payroll ? num(att.totalOvertimeMinutes) : '',

    basic: payroll ? num(payroll.basic_salary) : '',
    allowances: payroll ? num(payroll.total_allowances) : '',
    gross: payroll ? num(payroll.gross_salary) : '',
    dailyRate: payroll ? num(settings.dailyRate) : '',
    lateFormula: late.formula || '',
    ...Object.fromEntries(Object.entries(buckets).map(([k, v]) => [k, payroll ? v : ''])),
    otherDeduction: payroll ? otherDeduction : '',
    otherDeductionDetails: otherLines.join('; '),
    totalDeductions: payroll ? num(payroll.total_deductions) : '',
    overtimePay: payroll ? num(payroll.overtime_amount) : '',
    otherEarnings: payroll ? earnings.reduce((s, e) => s + num(e?.amount), 0) : '',
    net: payroll ? num(payroll.net_salary) : '',

    deductionDetails: lines.map(l => `${l?.name}: ${num(l?.amount)}`).join('; '),
    reviewDecisions: resolved.map(r => `${r.date} ${r.type} ${r.decision}${r.note ? ` (${r.note})` : ''}`).join('; '),
    openReviewFlags: openFlags.length,
  };
}

export const PAYROLL_EXPORT_COLUMNS: ExportColumn[] = [
  { header: 'Employee Name', key: 'name', width: 24 },
  { header: 'Employee Code', key: 'code', width: 12 },
  { header: 'Department', key: 'department', width: 14 },
  { header: 'Status', key: 'status', width: 14 },
  { header: 'Period Start', key: 'periodStart', width: 12 },
  { header: 'Period End', key: 'periodEnd', width: 12 },
  { header: 'Working Days', key: 'workingDays', width: 10 },
  { header: 'Present Days', key: 'presentDays', width: 10 },
  { header: 'Absent Days', key: 'absentDays', width: 10 },
  { header: 'LOP Days', key: 'lopDays', width: 10 },
  { header: 'Half Days', key: 'halfDays', width: 10 },
  { header: 'Paid Leave Days', key: 'paidLeaveDays', width: 10 },
  { header: 'Approved Leave', key: 'approvedLeave', width: 10 },
  { header: 'LOP Leave', key: 'lopLeave', width: 10 },
  { header: 'WFH Days', key: 'wfhDays', width: 10 },
  { header: 'Weekly Off Days', key: 'weeklyOffDays', width: 10 },
  { header: 'Holidays', key: 'holidayDays', width: 10 },
  { header: 'Late Logins', key: 'lateLogins', width: 10 },
  { header: 'Late Minutes', key: 'lateMinutes', width: 10 },
  { header: 'Early Logouts', key: 'earlyLogouts', width: 10 },
  { header: 'Early Logout Minutes', key: 'earlyLogoutMinutes', width: 12 },
  { header: 'Permissions', key: 'permissionCount', width: 10 },
  { header: 'Permission Minutes', key: 'permissionMinutes', width: 12 },
  { header: 'Break Excess Minutes', key: 'breakExcessMinutes', width: 12 },
  { header: 'Missing Clock-Out Days', key: 'missingClockOutDays', width: 12 },
  { header: 'Overtime Minutes', key: 'overtimeMinutes', width: 12 },
  { header: 'Basic Salary', key: 'basic', width: 12 },
  { header: 'Allowances', key: 'allowances', width: 12 },
  { header: 'Gross Salary', key: 'gross', width: 12 },
  { header: 'Daily Rate', key: 'dailyRate', width: 10 },
  { header: 'LOP Deduction', key: 'lopDeduction', width: 12 },
  { header: 'Half-Day Deduction', key: 'halfDayDeduction', width: 12 },
  { header: 'Late Deduction', key: 'lateDeduction', width: 12 },
  { header: 'Late Formula', key: 'lateFormula', width: 26 },
  { header: 'Missing Clock-Out Deduction', key: 'missingClockOutDeduction', width: 14 },
  { header: 'Permission Deduction', key: 'permissionDeduction', width: 12 },
  { header: 'Break Deduction', key: 'breakDeduction', width: 12 },
  { header: 'WFH Deduction', key: 'wfhDeduction', width: 12 },
  { header: 'Other Deduction', key: 'otherDeduction', width: 12 },
  { header: 'Total Deductions', key: 'totalDeductions', width: 12 },
  { header: 'Overtime Pay', key: 'overtimePay', width: 12 },
  { header: 'Other Earnings', key: 'otherEarnings', width: 12 },
  { header: 'Net Salary', key: 'net', width: 12 },
  { header: 'Deduction Details', key: 'deductionDetails', width: 60 },
  { header: 'Review Decisions', key: 'reviewDecisions', width: 60 },
  { header: 'Open Review Flags', key: 'openReviewFlags', width: 10 },
];
