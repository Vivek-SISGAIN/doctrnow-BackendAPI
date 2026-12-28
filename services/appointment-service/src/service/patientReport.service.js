const { Prisma } = require('@prisma/client');
const prisma = require('../prisma/prisma');
const { getDoctorReportAppointments, DoctorReportRangeError } = require('./doctorReport.service');
const { RESCHEDULED_NOTE } = require('./hospitalSummary.service');
const utc = (iso) => Prisma.sql`(${iso}::timestamptz AT TIME ZONE 'UTC')`;

async function getPatientReport(hospitalId, { from, to, consultationType }, now = new Date()) {
  if (!hospitalId || !hospitalId.trim()) throw new Error('hospitalId is required');
  if (consultationType !== undefined && !['VIDEO', 'AUDIO', 'CHAT'].includes(consultationType)) {
    throw new DoctorReportRangeError('Invalid consultation type');
  }
  // Empty doctor selection reuses the existing validated calendar without database access.
  const calendar = await getDoctorReportAppointments(hospitalId, { from, to, doctorIds: [] }, now);
  const { range, granularity, asOf, timezone } = calendar;
  const typeFilter = consultationType ? Prisma.sql`AND a."consultationType" = ${consultationType}::"ConsultationType"` : Prisma.empty;
  // One SQL statement gives population, activity, history classification and trend one MVCC snapshot.
  const [result] = await prisma.$queryRaw`
    WITH activity AS MATERIALIZED (
      SELECT a."patientId" AS pid, a.status, s."startTime" AS start
      FROM appointments a JOIN slots s ON s.id = a."slotId"
      WHERE a."hospitalId" = ${hospitalId}
        AND s."startTime" >= ${utc(range.startAt)} AND s."startTime" < ${utc(range.endBefore)}
        AND NOT (a.status = 'CANCELLED' AND COALESCE(a.notes, '') LIKE ${`%${RESCHEDULED_NOTE}`})
        ${typeFilter}
    ), people AS (
      SELECT pid, COUNT(*) FILTER (WHERE status = 'COMPLETED')::int AS completed,
        BOOL_OR(status IN ('PENDING','CONFIRMED') AND start >= ${utc(asOf)}) AS upcoming
      FROM activity GROUP BY pid
    ), completed_people AS MATERIALIZED (
      SELECT * FROM people WHERE completed > 0
    ), classified AS MATERIALIZED (
      SELECT p.pid, p.completed, EXISTS (
        SELECT 1 FROM appointments h JOIN slots hs ON hs.id = h."slotId"
        WHERE h."hospitalId" = ${hospitalId} AND h."patientId" = p.pid
          AND h.status = 'COMPLETED' AND hs."startTime" < ${utc(range.startAt)}
      ) AS prior
      FROM completed_people p
    ), buckets AS (
      SELECT to_char(date_trunc(${granularity}::text, start + interval '4 hours'), 'YYYY-MM-DD') AS date,
        COUNT(DISTINCT pid)::int AS "uniquePatients",
        COUNT(DISTINCT pid) FILTER (WHERE status = 'COMPLETED')::int AS "uniqueCompletedPatients"
      FROM activity GROUP BY 1
    )
    SELECT
      (SELECT COUNT(DISTINCT "patientId")::int FROM appointments WHERE "hospitalId" = ${hospitalId}) AS population,
      (SELECT COUNT(*)::int FROM people) AS patients,
      (SELECT COUNT(*)::int FROM people WHERE upcoming) AS upcoming,
      COUNT(*)::int AS completed,
      COUNT(*) FILTER (WHERE NOT prior)::int AS first,
      COUNT(*) FILTER (WHERE prior)::int AS prior,
      COUNT(*) FILTER (WHERE completed >= 2)::int AS repeat,
      COALESCE(SUM(completed),0)::int AS appointments,
      (SELECT COALESCE(jsonb_agg(buckets ORDER BY date),'[]'::jsonb) FROM buckets) AS trend
    FROM classified`;
  const buckets = new Map(result.trend.map(row => [row.date, row]));
  return { timezone, asOf, range, filters: { consultationType: consultationType || null },
    population: { hospitalAssociatedPatients: result.population },
    activity: { uniquePatients: result.patients, uniqueCompletedPatients: result.completed,
      upcomingPatients: result.upcoming, firstTimeCompletedPatients: result.first,
      returningCompletedPatients: result.prior, repeatCompletedPatients: result.repeat,
      completedAppointments: result.appointments, repeatRateDenominator: result.completed,
      repeatRate: result.completed ? result.repeat / result.completed : null,
      averageCompletedAppointmentsPerPatient: result.completed ? result.appointments / result.completed : null },
    granularity, trend: calendar.trend.map(({date}) => buckets.get(date) || { date, uniquePatients: 0, uniqueCompletedPatients: 0 }) };
}
module.exports = { getPatientReport };


