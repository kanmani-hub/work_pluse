/**
 * Attendance security, automatic logout, clock-out during an automatic break, system-caused missing
 * clock-outs, the correction workflow and Admin-only ₹ decisions (fixes 2026-11-02).
 * Disposable PGlite database built from ALL migrations, then docs/proposals PROPOSED_overtime_requests.sql,
 * PROPOSED_missing_clock_out_workflow.sql and PROPOSED_mco_protection_and_admin_decisions.sql.
 * Every check runs as a real database role (anon / authenticated with a JWT / service_role), i.e. as a
 * direct API call, not through the app.
 *   PGLITE_DIR=/path/to/node_modules node supabase/tests/hardening/run_attendance_security_mco_tests.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');
const MIG_DIR = path.join(ROOT, 'supabase/migrations');
const PROPOSALS = ['PROPOSED_overtime_requests.sql', 'PROPOSED_missing_clock_out_workflow.sql', 'PROPOSED_mco_protection_and_admin_decisions.sql']
  .map(f => path.join(ROOT, 'docs/proposals', f));

async function loadPglite() {
  const dir = process.env.PGLITE_DIR;
  if (dir) {
    const base = path.join(dir, '@electric-sql/pglite/dist');
    const { PGlite } = await import(pathToFileURL(path.join(base, 'index.js')).href);
    const { uuid_ossp } = await import(pathToFileURL(path.join(base, 'contrib/uuid_ossp.js')).href);
    return { PGlite, uuid_ossp };
  }
  const { PGlite } = await import('@electric-sql/pglite');
  const { uuid_ossp } = await import('@electric-sql/pglite/contrib/uuid_ossp');
  return { PGlite, uuid_ossp };
}
const { PGlite, uuid_ossp } = await loadPglite();
const read = (p) => fs.readFileSync(p, 'utf8');
const ALL = fs.readdirSync(MIG_DIR).filter((f) => f.endsWith('.sql')).sort();
const migrationSql = (f) => {
  let sql = read(path.join(MIG_DIR, f));
  if (f === '20261004120100_notification_push_trigger.sql') sql = sql.replace(/^CREATE EXTENSION IF NOT EXISTS pg_net.*$/m, '-- pg_net stubbed by test');
  return sql;
};

const U = { admin: '11111111-1111-1111-1111-111111111111', hr: '22222222-2222-2222-2222-222222222222', emp: '33333333-3333-3333-3333-333333333333', emp2: '55555555-5555-5555-5555-555555555555' };
const E = { admin: 'e1111111-1111-1111-1111-111111111111', hr: 'e2222222-2222-2222-2222-222222222222', emp: 'e3333333-3333-3333-3333-333333333333', emp2: 'e5555555-5555-5555-5555-555555555555' };
const S = { day: '5a000000-0000-0000-0000-0000000000a1', night: '5a000000-0000-0000-0000-0000000000a2' };
const KDATE = `((now() AT TIME ZONE 'Asia/Kolkata')::date)`;
const SETTINGS_ID = '00000000-0000-0000-0000-000000000001';

const sys = async (db, sql, params = []) => (await db.query(sql, params)).rows;
const one = async (db, sql, params = []) => (await sys(db, sql, params))[0];

async function newDb() {
  const db = new PGlite({ extensions: { uuid_ossp } });
  await db.exec(read(path.join(ROOT, 'supabase/tests/rls/00_supabase_shim.sql')));
  for (const f of ALL) { try { await db.exec(migrationSql(f)); } catch (e) { throw new Error(`migration ${f} failed: ${e.message}`); } }
  for (const p of PROPOSALS) { try { await db.exec(read(p)); } catch (e) { throw new Error(`${path.basename(p)} failed: ${e.message}`); } }
  await db.exec(`
    SET session_replication_role = replica;
    INSERT INTO auth.users (id, email) VALUES ('${U.admin}','h-admin@example.com'),('${U.hr}','h-hr@example.com'),('${U.emp}','h-emp@example.com'),('${U.emp2}','h-emp2@example.com');
    SET session_replication_role = origin;
    INSERT INTO employees (id, employee_code, first_name, last_name, email, joining_date, role_id, status) VALUES
      ('${E.admin}','H-A','Ada','Admin','h-admin@example.com','2026-01-01',(SELECT id FROM roles WHERE name='ADMIN'),'ACTIVE'),
      ('${E.hr}','H-H','Hana','HR','h-hr@example.com','2026-01-01',(SELECT id FROM roles WHERE name='HR'),'ACTIVE'),
      ('${E.emp}','H-1','Eli','Emp','h-emp@example.com','2026-01-01',(SELECT id FROM roles WHERE name='EMPLOYEE'),'ACTIVE'),
      ('${E.emp2}','H-2','Nia','Two','h-emp2@example.com','2026-01-01',(SELECT id FROM roles WHERE name='EMPLOYEE'),'ACTIVE');
    INSERT INTO profiles (auth_user_id, employee_id, role_id, is_active) VALUES
      ('${U.admin}','${E.admin}',(SELECT id FROM roles WHERE name='ADMIN'),true),
      ('${U.hr}','${E.hr}',(SELECT id FROM roles WHERE name='HR'),true),
      ('${U.emp}','${E.emp}',(SELECT id FROM roles WHERE name='EMPLOYEE'),true),
      ('${U.emp2}','${E.emp2}',(SELECT id FROM roles WHERE name='EMPLOYEE'),true);
    INSERT INTO shift_templates (id, name, code, shift_type, start_time, end_time, crosses_midnight, required_hours, break_duration_minutes) VALUES
      ('${S.day}','H Day','H-DAY','GENERAL','09:00','18:00',false,8,60),
      ('${S.night}','H Night','H-NGT','NIGHT','20:00','04:00',true,8,30);
    INSERT INTO app_settings (id, settings) VALUES ('${SETTINGS_ID}', '{"app":{},"payroll":{}}'::jsonb) ON CONFLICT (id) DO NOTHING;
  `);
  await sys(db, `UPDATE app_settings SET settings = jsonb_set(settings, '{payroll}', COALESCE(settings->'payroll','{}') || '{"enableMissingClockOutDeduction":true,"missingClockOutDeductionAmount":200}'::jsonb) WHERE id='${SETTINGS_ID}'`);
  return db;
}
async function as(db, who, sql) {
  await db.exec('BEGIN');
  try {
    if (who === 'service') { await db.query(`SELECT set_config('request.jwt.claims','{"role":"service_role"}',true)`); await db.exec('SET LOCAL ROLE service_role'); }
    else if (who === 'anon') { await db.query(`SELECT set_config('request.jwt.claims','{"role":"anon"}',true)`); await db.exec('SET LOCAL ROLE anon'); }
    else { await db.query(`SELECT set_config('request.jwt.claims',$1,true)`, [JSON.stringify({ sub: U[who], role: 'authenticated' })]); await db.exec('SET LOCAL ROLE authenticated'); }
    const r = await db.query(sql); await db.exec('COMMIT');
    return { rows: r.rows, n: r.affectedRows ?? r.rows.length, error: null };
  } catch (e) { await db.exec('ROLLBACK'); return { rows: [], n: 0, error: e.message }; }
}
const at = (daysAgo, hhmm) => `(((${KDATE} - ${daysAgo}) + time '${hhmm}') AT TIME ZONE 'Asia/Kolkata')`;
/** Attendance written as trusted SQL (setup only). inAt: SQL expression for the clock-in. */
async function att(db, { id, daysAgo, shift = S.day, out = false, emp = E.emp, inAt = null }) {
  const start = shift === S.night ? '20:00' : '09:00';
  await sys(db, `INSERT INTO attendance (id, employee_id, shift_template_id, attendance_date, clock_in_at, clock_out_at, required_hours, status, late_minutes)
                 VALUES ($1, $2, $3, ${KDATE} - ${daysAgo}, ${inAt || at(daysAgo, start)}, ${out ? at(daysAgo, '17:30') : 'NULL'}, 8, $4, 30)`,
    [id, emp, shift, out ? 'COMPLETED' : 'LATE']);
}
const autoBreak = (db, attId, emp, startExpr, endExpr = null, endedReason = null) => sys(db,
  `INSERT INTO attendance_breaks (attendance_id, employee_id, break_type, started_at, ended_at, source, reason, ended_reason)
   VALUES ($1, $2, 'AUTO_GPS', ${startExpr}, ${endExpr || 'NULL'}, 'SYSTEM', 'GEOFENCE_EXIT', $3)`, [attId, emp, endedReason]);
const clockOutAttempt = (db, emp, atExpr) => sys(db,
  `INSERT INTO location_verification_events (employee_id, verification_type, result, verified_at, source) VALUES ($1, 'CLOCK_OUT', 'OUTSIDE', ${atExpr}, 'WEB')`, [emp]);
const payroll = (db, { id, emp = E.emp, status = 'UNDER_REVIEW', remarks = '{}' }) => sys(db,
  `INSERT INTO payroll (id, employee_id, payroll_year, payroll_month, period_start, period_end, basic_salary, gross_salary, total_allowances, total_deductions, lop_deduction, overtime_amount, net_salary, status, remarks)
   VALUES ($1, $2, 2026, 10, '2026-10-01', '2026-10-31', 30000, 30000, 0, 1000, 0, 0, 29000, $3, $4)`, [id, emp, status, remarks]);
const remarksWith = (resolutions) => JSON.stringify({ attendance: {}, reviewResolutions: resolutions });
const dateAgo = async (db, n) => (await one(db, `SELECT (${KDATE} - ${n})::text AS d`)).d;

let pass = 0, fail = 0;
const check = (name, cond, detail = '') => { if (cond) { pass++; console.log(`PASS  ${name}`); } else { fail++; console.log(`FAIL  ${name}${detail ? `\n      ${detail}` : ''}`); } };
const t0 = Date.now();
const id = (n) => `bd000000-0000-0000-0000-${String(n).padStart(12, '0')}`;

// =============================================================================== 1. attendance security
console.log('\n== 1. employees cannot change protected attendance values through the API');
{
  const db = await newDb();
  await att(db, { id: id(1), daysAgo: 0, inAt: `now() - interval '2 hours'` });
  await att(db, { id: id(2), daysAgo: 1, out: true });
  await att(db, { id: id(3), daysAgo: 0, emp: E.emp2, inAt: `now() - interval '2 hours'` });
  const before = await one(db, `SELECT * FROM attendance WHERE id=$1`, [id(1)]);
  const r1 = await as(db, 'emp', `UPDATE attendance SET late_minutes=0, clock_in_at = clock_in_at - interval '3 hours', required_hours=1, overtime_minutes=500, worked_hours=12, absence_minutes=0, is_auto_logged_out=true WHERE id='${id(1)}'`);
  const a1 = await one(db, `SELECT * FROM attendance WHERE id=$1`, [id(1)]);
  check('SEC-1 late minutes, clock-in, required hours, overtime, worked hours and the auto-logout flag keep their stored values',
    a1.late_minutes === before.late_minutes && String(a1.clock_in_at) === String(before.clock_in_at) && Number(a1.required_hours) === Number(before.required_hours)
    && Number(a1.overtime_minutes || 0) === Number(before.overtime_minutes || 0) && a1.worked_hours === before.worked_hours && a1.is_auto_logged_out === before.is_auto_logged_out,
    JSON.stringify({ r1, a1: { late: a1.late_minutes, req: a1.required_hours, ot: a1.overtime_minutes, wh: a1.worked_hours } }));
  await as(db, 'emp', `UPDATE attendance SET status='COMPLETED' WHERE id='${id(1)}'`);
  check('SEC-2 status cannot be set while the day is open (stays LATE / WORKING)', ['LATE', 'WORKING'].includes((await one(db, `SELECT status FROM attendance WHERE id=$1`, [id(1)])).status));
  const r3 = await as(db, 'emp', `UPDATE attendance SET attendance_date = attendance_date - 5 WHERE id='${id(1)}'`);
  check('SEC-3 the attendance date cannot be moved (refused)', !!r3.error, JSON.stringify(r3));
  const r4 = await as(db, 'emp', `UPDATE attendance SET clock_out_at = clock_in_at + interval '1 minute' WHERE id='${id(1)}'`);
  const a4 = await one(db, `SELECT (now() - clock_out_at) < interval '1 minute' AS is_now FROM attendance WHERE id=$1`, [id(1)]);
  check('SEC-4 a clock-out time chosen by the employee is replaced by the database time', !r4.error && a4.is_now === true, JSON.stringify({ r4, a4 }));
  const r5 = await as(db, 'emp', `UPDATE attendance SET clock_out_at = clock_out_at - interval '5 hours', status='HALF_DAY' WHERE id='${id(2)}'`);
  const a5 = await one(db, `SELECT status, clock_out_at = ${at(1, '17:30')} AS same FROM attendance WHERE id=$1`, [id(2)]);
  check('SEC-5 a recorded clock-out and a completed day cannot be changed', a5.same && a5.status === 'COMPLETED', JSON.stringify({ r5, a5 }));
  const r6 = await as(db, 'emp', `INSERT INTO attendance (employee_id, shift_template_id, attendance_date, clock_in_at, status, late_minutes) VALUES ('${E.emp}','${S.day}', ${KDATE} - 10, ${at(10, '08:00')}, 'PRESENT', 0)`);
  const a6 = await one(db, `SELECT count(*)::int AS c FROM attendance WHERE employee_id=$1 AND attendance_date = ${KDATE} - 10`, [E.emp]);
  check('SEC-6 a back-dated clock-in cannot be inserted', a6.c === 0, JSON.stringify(r6));
  const r7 = await as(db, 'emp', `UPDATE attendance SET late_minutes = 0 WHERE id='${id(3)}'`);
  check("SEC-7 another employee's attendance cannot be updated", r7.n === 0, JSON.stringify(r7));
  const r8 = await as(db, 'emp', `DELETE FROM attendance WHERE id='${id(2)}'`);
  check('SEC-8 an employee cannot delete attendance', (await one(db, `SELECT count(*)::int AS c FROM attendance WHERE id=$1`, [id(2)])).c === 1, JSON.stringify(r8));
  await att(db, { id: id(4), daysAgo: 2 });
  const r9 = await as(db, 'emp', `UPDATE attendance SET status='MISSING_CLOCK_OUT' WHERE id='${id(4)}'`);
  check('SEC-9 an employee cannot set the missing clock-out flag', (await one(db, `SELECT status FROM attendance WHERE id=$1`, [id(4)])).status !== 'MISSING_CLOCK_OUT', JSON.stringify(r9));
  const r10 = await as(db, 'admin', `UPDATE attendance SET late_minutes = 5 WHERE id='${id(3)}'`);
  check('SEC-10 Admin corrections still work', !r10.error && (await one(db, `SELECT late_minutes FROM attendance WHERE id=$1`, [id(3)])).late_minutes === 5, JSON.stringify(r10));
  const r11 = await as(db, 'anon', `UPDATE attendance SET late_minutes = 0`);
  check('SEC-11 anonymous callers change nothing', r11.n === 0 || !!r11.error, JSON.stringify(r11));
  await db.close();
}

// =============================================================================== 2. automatic logout job
console.log('\n== 2. automatic logout (scheduled job)');
{
  const db = await newDb();
  await att(db, { id: id(10), daysAgo: 2 });                                            // forgot to clock out
  await att(db, { id: id(11), daysAgo: 2, out: true, emp: E.emp2 });                    // clocked out
  await att(db, { id: id(12), daysAgo: 0, shift: S.night, emp: E.emp2, inAt: `now() - interval '1 hour'` }); // running
  await autoBreak(db, id(10), E.emp, at(2, '17:00'));
  const anon = await as(db, 'anon', `SELECT public.process_auto_clock_out()`);
  const emp = await as(db, 'emp', `SELECT public.process_auto_clock_out()`);
  check('ALO-1 only the scheduler / service role can run the job (anon and employees refused)', !!anon.error && !!emp.error, JSON.stringify({ anon: anon.error, emp: emp.error }));
  const n1 = await as(db, 'service', `SELECT public.process_auto_clock_out() AS n`);
  const rows = Object.fromEntries((await sys(db, `SELECT id, status, clock_out_at FROM attendance`)).map(r => [r.id, r]));
  check('ALO-2 the job runs without error and flags the missing clock-out (no clock-out time invented)', !n1.error && rows[id(10)].status === 'MISSING_CLOCK_OUT' && rows[id(10)].clock_out_at === null, JSON.stringify({ n1, r: rows[id(10)] }));
  check('ALO-3 a day with a clock-out and a running night shift are not touched', rows[id(11)].status === 'COMPLETED' && rows[id(12)].status !== 'MISSING_CLOCK_OUT');
  const b = await one(db, `SELECT ended_at IS NOT NULL AS closed, ended_reason FROM attendance_breaks WHERE attendance_id=$1`, [id(10)]);
  check('ALO-4 the open automatic break is closed at the shift end (SHIFT_END), no break left open', b.closed && String(b.ended_reason).toUpperCase() === 'SHIFT_END', JSON.stringify(b));
  const n2 = await as(db, 'service', `SELECT public.process_auto_clock_out() AS n`);
  const counts = await one(db, `SELECT (SELECT count(*)::int FROM attendance_events WHERE event_type='MISSING_CLOCK_OUT') AS ev, (SELECT count(*)::int FROM attendance WHERE attendance_date = ${KDATE} - 2) AS att`);
  check('ALO-5 a second run changes nothing: one event, no duplicate attendance', n2.rows[0]?.n === 0 && counts.ev === 1 && counts.att === 2, JSON.stringify({ n2, counts }));
  const ins = await one(db, `SELECT count(*)::int AS c FROM pg_proc WHERE proname='process_auto_clock_out' AND prosrc LIKE '%MISSING_CLOCK_OUT%'`);
  check('ALO-6 the installed job is the flag-only version (0015 replaced)', ins.c === 1);
  await db.close();
}

// =============================================================================== 3. clock-out during an automatic break
console.log('\n== 3. clock-out during an automatic GPS break');
{
  const db = await newDb();
  await att(db, { id: id(20), daysAgo: 0, inAt: `now() - interval '3 hours'` });
  await autoBreak(db, id(20), E.emp, `now() - interval '30 minutes'`);
  const blocked = await as(db, 'emp', `UPDATE attendance SET clock_out_at = now() WHERE id='${id(20)}'`);
  check('GPS-1 a clock-out while the break is still open is refused (the open break is never lost)', !!blocked.error, JSON.stringify(blocked));
  const close = await as(db, 'emp', `SELECT public.close_auto_break_for_clock_out('${id(20)}') AS r`);
  const out = await as(db, 'emp', `UPDATE attendance SET clock_out_at = now() WHERE id='${id(20)}'`);
  const s = await one(db, `SELECT a.clock_out_at IS NOT NULL AS out, (SELECT count(*)::int FROM attendance_breaks WHERE attendance_id=a.id AND ended_at IS NULL) AS open, (SELECT ended_reason FROM attendance_breaks WHERE attendance_id=a.id) AS reason FROM attendance a WHERE id=$1`, [id(20)]);
  check('GPS-2 the app path works: the server closes the automatic break (CLOCK_OUT) and the employee clocks out', !close.error && !out.error && s.out && s.open === 0 && s.reason === 'CLOCK_OUT', JSON.stringify({ close, out, s }));
  await att(db, { id: id(21), daysAgo: 0, emp: E.emp2, inAt: `now() - interval '3 hours'` });
  await autoBreak(db, id(21), E.emp2, `now() - interval '20 minutes'`);
  const other = await as(db, 'emp', `SELECT public.close_auto_break_for_clock_out('${id(21)}')`);
  check("GPS-3 an employee cannot close another employee's break", !!other.error, JSON.stringify(other));
  await db.close();
}

// =============================================================================== 4. system-caused missing clock-outs
console.log('\n== 4. system-caused missing clock-outs are never chargeable');
{
  const db = await newDb();
  await att(db, { id: id(30), daysAgo: 3 });                 // clock-out attempt recorded, no clock-out
  await att(db, { id: id(31), daysAgo: 4 });                 // open automatic break inside an incident window
  await att(db, { id: id(32), daysAgo: 5 });                 // open automatic break, no incident window
  await att(db, { id: id(34), daysAgo: 7 });                 // nothing: genuine
  await att(db, { id: id(35), daysAgo: 8 });                 // automatic break that ended normally (came back)
  await att(db, { id: id(36), daysAgo: 9 });                 // attempt only after the NEXT clock-in (belongs to day 8)
  await clockOutAttempt(db, E.emp, at(3, '18:05'));
  await clockOutAttempt(db, E.emp, at(8, '09:30'));          // day 8's session, not day 9's
  await autoBreak(db, id(31), E.emp, at(4, '17:00'));
  await autoBreak(db, id(32), E.emp, at(5, '17:00'));
  await autoBreak(db, id(35), E.emp, at(8, '12:00'), at(8, '12:30'), 'GEOFENCE_RETURN');
  const hrInc = await as(db, 'hr', `INSERT INTO attendance_system_incidents (kind, starts_on, ends_on, description) VALUES ('CLOCK_OUT_UNAVAILABLE_DURING_AUTOMATIC_BREAK', ${KDATE} - 4, ${KDATE} - 4, 'x')`);
  const empInc = await as(db, 'emp', `SELECT count(*)::int AS c FROM attendance_system_incidents`);
  const adInc = await as(db, 'admin', `INSERT INTO attendance_system_incidents (kind, starts_on, ends_on, description, recorded_by) VALUES ('CLOCK_OUT_UNAVAILABLE_DURING_AUTOMATIC_BREAK', ${KDATE} - 4, ${KDATE} - 4, 'Clock-out during an automatic break failed: close_auto_break_for_clock_out missing', '${E.hr}') RETURNING recorded_by`);
  const audit = await one(db, `SELECT count(*)::int AS c FROM audit_logs WHERE action='SYSTEM_INCIDENT_RECORDED'`);
  check('SYS-1 only an Admin can record a system incident (HR refused, employees cannot see them); recorder = the Admin; audited',
    !!hrInc.error && empInc.rows[0]?.c === 0 && !adInc.error && adInc.rows[0]?.recorded_by === E.admin && audit.c === 1, JSON.stringify({ hrInc: hrInc.error, empInc, adInc, audit }));
  const cause = async (n) => (await as(db, 'admin', `SELECT public.mco_system_cause('${id(n)}') AS c`)).rows[0]?.c ?? null;
  check('SYS-2 a clock-out attempt in the session but no saved clock-out → CLOCK_OUT_ATTEMPT_NOT_COMPLETED', (await cause(30)) === 'CLOCK_OUT_ATTEMPT_NOT_COMPLETED');
  check('SYS-3 the day ended inside an automatic break during an incident window → CLOCK_OUT_BLOCKED_DURING_AUTOMATIC_BREAK', (await cause(31)) === 'CLOCK_OUT_BLOCKED_DURING_AUTOMATIC_BREAK');
  check('SYS-4 the same open automatic break outside any incident window is chargeable (no cause)', (await cause(32)) === null);
  check('SYS-5 no evidence → chargeable; a finished automatic break or an attempt in another session is not evidence',
    (await cause(34)) === null && (await cause(36)) === null);
  const ownEmp = await as(db, 'emp2', `SELECT public.mco_system_cause('${id(30)}') AS c`);
  check("SYS-6 employees cannot query another employee's day", ownEmp.rows[0]?.c === null, JSON.stringify(ownEmp));
  await as(db, 'service', `SELECT public.process_auto_clock_out()`);
  check('SYS-7 after the job closes the break at the shift end, the incident-window day stays system-caused', (await cause(31)) === 'CLOCK_OUT_BLOCKED_DURING_AUTOMATIC_BREAK');
  const ap1 = await as(db, 'admin', `SELECT public.apply_missing_clock_out_deduction('${id(30)}', 'no correction received') AS r`);
  const ap2 = await as(db, 'admin', `SELECT public.apply_missing_clock_out_deduction('${id(31)}', 'no correction received') AS r`);
  const ap3 = await as(db, 'admin', `SELECT public.apply_missing_clock_out_deduction('${id(32)}', 'no correction received') AS r`);
  const ded = await sys(db, `SELECT attendance_id, amount::numeric AS amount FROM payroll_adjustments WHERE kind='MISSING_CLOCK_OUT_DEDUCTION'`);
  check('SYS-8 ₹200 refused for both system-caused days, recorded once (₹200) for the genuine one',
    /Not chargeable/.test(ap1.error || '') && /Not chargeable/.test(ap2.error || '') && !ap3.error && ded.length === 1 && ded[0].attendance_id === id(32) && Number(ded[0].amount) === 200,
    JSON.stringify({ ap1: ap1.error, ap2: ap2.error, ap3, ded }));
  await db.close();
}

// =============================================================================== 5. correction workflow
console.log('\n== 5. employee correction + HR / Admin review');
{
  const db = await newDb();
  await att(db, { id: id(40), daysAgo: 2 });
  await att(db, { id: id(41), daysAgo: 3 });
  await att(db, { id: id(42), daysAgo: 4 });
  await as(db, 'service', `SELECT public.process_auto_clock_out()`);
  const submit = (attId, d) => as(db, 'emp', `SELECT public.submit_missing_clock_out_request('${attId}', ${at(d, '18:20')}, 0, 'Left in a hurry for a client call, forgot the app') AS id`);
  const s1 = await submit(id(40), 2), s2 = await submit(id(41), 3), s3 = await submit(id(42), 4);
  check('WF-1 the employee submits one correction per missing day (claimed time + reason)', !s1.error && !s2.error && !s3.error, JSON.stringify([s1.error, s2.error, s3.error]));
  const dup = await submit(id(40), 2);
  check('WF-2 a second correction for the same day is refused', !!dup.error, JSON.stringify(dup));
  const mine = await as(db, 'emp', `SELECT status FROM overtime_requests WHERE request_type='MISSING_CLOCK_OUT' ORDER BY work_date`);
  const other = await as(db, 'emp2', `SELECT count(*)::int AS c FROM overtime_requests WHERE request_type='MISSING_CLOCK_OUT'`);
  check('WF-3 the employee sees the status of own requests only', mine.rows.length === 3 && mine.rows.every(r => r.status === 'PENDING') && other.rows[0]?.c === 0, JSON.stringify({ mine, other }));
  const self = await as(db, 'emp', `SELECT public.review_missing_clock_out_request('${s1.rows[0]?.id}', 'APPROVED', ${at(2, '18:20')}, 0, 'self')`);
  check('WF-4 an employee cannot review a correction', !!self.error, JSON.stringify(self));
  const noReason = await as(db, 'hr', `SELECT public.review_missing_clock_out_request('${s2.rows[0]?.id}', 'REJECTED', NULL, NULL, '  ')`);
  check('WF-5 a rejection needs a reason', !!noReason.error, JSON.stringify(noReason));
  const hrRej = await as(db, 'hr', `SELECT public.review_missing_clock_out_request('${s2.rows[0]?.id}', 'REJECTED', NULL, NULL, 'No evidence of work after 18:00') AS r`);
  const hrDed = await one(db, `SELECT count(*)::int AS c FROM payroll_adjustments WHERE attendance_id=$1`, [id(41)]);
  const hrAudit = await one(db, `SELECT description FROM audit_logs WHERE action='MISSING_CLOCK_OUT_REJECTED' ORDER BY created_at DESC LIMIT 1`);
  check('WF-6 HR rejects: request REJECTED and audited, but NO deduction ("awaiting an Admin decision")',
    !hrRej.error && hrRej.rows[0]?.r?.status === 'REJECTED' && hrRej.rows[0]?.r?.deduction_not_recorded === 'awaiting an Admin decision' && hrDed.c === 0
    && /awaiting an Admin decision/.test(hrAudit?.description || ''), JSON.stringify({ hrRej, hrAudit }));
  const hrApply = await as(db, 'hr', `SELECT public.apply_missing_clock_out_deduction('${id(41)}', 'HR tries')`);
  const adApply = await as(db, 'admin', `SELECT public.apply_missing_clock_out_deduction('${id(41)}', 'Correction rejected by HR; deduction per policy') AS r`);
  const adAgain = await as(db, 'admin', `SELECT public.apply_missing_clock_out_deduction('${id(41)}', 'double click') AS r`);
  const d41 = await sys(db, `SELECT amount::numeric AS amount, created_by FROM payroll_adjustments WHERE attendance_id=$1`, [id(41)]);
  const au = await one(db, `SELECT actor_employee_id, new_values->>'amount' AS amount, description, created_at IS NOT NULL AS has_time FROM audit_logs WHERE action='MISSING_CLOCK_OUT_DEDUCTION_APPLIED'`);
  check('WF-7 HR cannot apply the ₹ deduction; the Admin can, once (a repeat adds nothing); actor, time, amount and reason audited',
    !!hrApply.error && !adApply.error && adApply.rows[0]?.r?.created === true && adAgain.rows[0]?.r?.created === false && d41.length === 1 && Number(d41[0].amount) === 200 && d41[0].created_by === E.admin
    && au?.actor_employee_id === E.admin && Number(au?.amount) === 200 && au?.has_time && /Correction rejected by HR/.test(au?.description || ''), JSON.stringify({ hrApply: hrApply.error, adApply, adAgain, d41, au }));
  const adRej = await as(db, 'admin', `SELECT public.review_missing_clock_out_request('${s3.rows[0]?.id}', 'REJECTED', NULL, NULL, 'Not plausible') AS r`);
  check('WF-8 an Admin rejection records the ₹200 deduction at once', !adRej.error && Number(adRej.rows[0]?.r?.deduction) === 200, JSON.stringify(adRej));
  const hrApp = await as(db, 'hr', `SELECT public.review_missing_clock_out_request('${s1.rows[0]?.id}', 'APPROVED', ${at(2, '18:20')}, 0, 'Verified with the door log') AS r`);
  const a40 = await one(db, `SELECT status, clock_out_at = ${at(2, '18:20')} AS verified FROM attendance WHERE id=$1`, [id(40)]);
  const ev = await sys(db, `SELECT event_type FROM attendance_events WHERE attendance_id=$1`, [id(40)]);
  const ded40 = await one(db, `SELECT count(*)::int AS c FROM payroll_adjustments WHERE attendance_id=$1`, [id(40)]);
  check('WF-9 HR approves: attendance closed at the verified time; the MISSING_CLOCK_OUT event is kept and CLOCK_OUT_CORRECTED added; no deduction',
    !hrApp.error && a40.verified && a40.status !== 'MISSING_CLOCK_OUT' && ev.some(e => e.event_type === 'MISSING_CLOCK_OUT') && ev.some(e => e.event_type === 'CLOCK_OUT_CORRECTED') && ded40.c === 0,
    JSON.stringify({ hrApp, a40, ev }));
  const again = await as(db, 'admin', `SELECT public.review_missing_clock_out_request('${s1.rows[0]?.id}', 'REJECTED', NULL, NULL, 'again')`);
  check('WF-10 a decided request cannot be decided again', !!again.error, JSON.stringify(again));
  await db.close();
}

// =============================================================================== 6. Apply / Waive in payroll
console.log('\n== 6. payroll Apply / Waive decisions are Admin-only (also through the API)');
{
  const db = await newDb();
  await att(db, { id: id(50), daysAgo: 2 });
  await att(db, { id: id(51), daysAgo: 3 });
  await clockOutAttempt(db, E.emp, at(3, '18:05'));           // day 3 is system-caused
  await att(db, { id: id(52), daysAgo: 4 });
  const d2 = await dateAgo(db, 2), d3 = await dateAgo(db, 3), d4 = await dateAgo(db, 4);
  await payroll(db, { id: id(60) });
  const dec = (date, decision, by = E.admin, note = 'checked with the employee', type = 'MISSING_CLOCK_OUT') => ({ date, type, decision, note, by, at: '2026-11-02T10:00:00Z' });
  const upd = (who, list) => as(db, who, `UPDATE payroll SET remarks = '${remarksWith(list)}' WHERE id='${id(60)}'`);
  const hr = await upd('hr', [dec(d2, 'WAIVE', E.hr)]);
  check('PAY-1 HR cannot record an Apply / Waive decision (direct API)', !!hr.error && /Only an Admin/.test(hr.error), JSON.stringify(hr));
  const emp = await upd('emp', [dec(d2, 'WAIVE', E.emp)]);
  check('PAY-2 an employee cannot change payroll at all', emp.n === 0 || !!emp.error, JSON.stringify(emp));
  const forged = await upd('admin', [dec(d2, 'APPLY', E.hr)]);
  check("PAY-3 an Admin cannot record a decision in someone else's name", !!forged.error, JSON.stringify(forged));
  const noNote = await upd('admin', [dec(d2, 'APPLY', E.admin, ' ')]);
  check('PAY-4 a note is required', !!noNote.error, JSON.stringify(noNote));
  const sysDay = await upd('admin', [dec(d3, 'APPLY')]);
  check('PAY-5 APPLY is refused for a system-caused missing clock-out', !!sysDay.error && /Not chargeable/.test(sysDay.error), JSON.stringify(sysDay));
  const notMissing = await upd('admin', [dec('2026-01-05', 'APPLY')]);
  check('PAY-6 APPLY is refused for a day that is not a missing clock-out', !!notMissing.error, JSON.stringify(notMissing));
  const ok = await upd('admin', [dec(d2, 'APPLY'), dec(d3, 'WAIVE')]);
  check('PAY-7 the Admin applies a genuine day and waives the system-caused one', !ok.error && ok.n === 1, JSON.stringify(ok));
  const keep = await as(db, 'hr', `UPDATE payroll SET total_deductions = 1200, net_salary = 28800, remarks = remarks WHERE id='${id(60)}'`);
  check("PAY-8 HR may still recalculate a payroll that carries the Admin's decisions unchanged", !keep.error && keep.n === 1, JSON.stringify(keep));
  const body = (remarks) => JSON.stringify({ employee_id: E.emp, payroll_year: 2026, payroll_month: 10, period_start: '2026-10-01', period_end: '2026-10-31', basic_salary: 30000, gross_salary: 30000, total_allowances: 0, total_deductions: 1200, net_salary: 28800, remarks });
  const rpcHr = await as(db, 'hr', `SELECT public.replace_payroll_calculation('${body(remarksWith([dec(d2, 'APPLY'), dec(d3, 'WAIVE'), dec(d4, 'WAIVE', E.hr)]))}'::jsonb, '[]'::jsonb)`);
  check('PAY-9 the same rule holds inside replace_payroll_calculation (HR adding a decision is refused)', !!rpcHr.error && /Only an Admin/.test(rpcHr.error), JSON.stringify(rpcHr));
  const rpcHrKeep = await as(db, 'hr', `SELECT public.replace_payroll_calculation('${body(remarksWith([dec(d2, 'APPLY'), dec(d3, 'WAIVE')]))}'::jsonb, '[]'::jsonb)`);
  check('PAY-10 HR recalculation through replace_payroll_calculation with the same decisions works', !rpcHrKeep.error, JSON.stringify(rpcHrKeep));
  const wf = await as(db, 'admin', `SELECT public.apply_missing_clock_out_deduction('${id(50)}', 'again via workflow')`);
  check('PAY-11 a day already decided in payroll cannot be charged again through the workflow', !!wf.error && /already decided in a payroll/.test(wf.error), JSON.stringify(wf));
  const viaWf = await as(db, 'admin', `SELECT public.apply_missing_clock_out_deduction('${id(52)}', 'no correction') AS r`);
  const dbl = await upd('admin', [dec(d2, 'APPLY'), dec(d3, 'WAIVE'), dec(d4, 'APPLY')]);
  check('PAY-12 a day already charged through the workflow cannot be applied again in payroll', !viaWf.error && !!dbl.error && /already charged/.test(dbl.error), JSON.stringify({ viaWf, dbl }));
  await payroll(db, { id: id(61), emp: E.emp2, status: 'APPROVED' });
  const lock = await as(db, 'admin', `UPDATE payroll SET total_deductions = 0 WHERE id='${id(61)}'`);
  const lockRpc = await as(db, 'hr', `SELECT public.replace_payroll_calculation('${JSON.stringify({ employee_id: E.emp2, payroll_year: 2026, payroll_month: 10, period_start: '2026-10-01', period_end: '2026-10-31', basic_salary: 1, gross_salary: 1, total_allowances: 0, total_deductions: 0, net_salary: 1, remarks: '{}' })}'::jsonb, '[]'::jsonb)`);
  check('PAY-13 an approved payroll cannot be changed or recalculated', !!lock.error && !!lockRpc.error, JSON.stringify({ lock: lock.error, lockRpc: lockRpc.error }));
  await db.close();
}

console.log(`\nRESULT: ${pass} passed, ${fail} failed (${Math.round((Date.now() - t0) / 1000)} s)`);
process.exit(fail ? 1 : 0);
