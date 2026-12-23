/**
 * Patient counts for one hospital, from its completed visits.
 *
 * A patient is an appointment `patientId`, so family members count as their
 * account holder. A visit is a COMPLETED appointment, dated by the Dubai day of
 * its slot.
 */
const prisma = require("../prisma/prisma");

const DUBAI_OFFSET_MS = 4 * 60 * 60 * 1000;
const round1 = (value) => Math.round(value * 10) / 10;

async function getPatientSummary(hospitalId, now = new Date()) {
  // An empty filter must never widen the query to every hospital.
  if (!hospitalId) throw new Error("hospitalId is required");

  const today = new Date(now.getTime() + DUBAI_OFFSET_MS).toISOString().slice(0, 10);
  const monthStart = `${today.slice(0, 7)}-01`;

  // startTime holds UTC without a zone, so adding four hours gives Dubai time.
  const [row] = await prisma.$queryRaw`
    WITH dated AS (
      SELECT a."patientId" AS pid, (s."startTime" + interval '4 hours')::date AS day
        FROM appointments a
        JOIN slots s ON s.id = a."slotId"
       WHERE a."hospitalId" = ${hospitalId}
         AND a."status" = 'COMPLETED'
         AND (s."startTime" + interval '4 hours')::date <= ${today}::date
    ), people AS (
      SELECT pid,
             MIN(day) AS first_day,
             BOOL_OR(day >= ${monthStart}::date) AS this_month,
             BOOL_OR(day < ${monthStart}::date) AS earlier
        FROM dated
       GROUP BY pid
    )
    SELECT COUNT(*)::int AS served,
           COUNT(*) FILTER (WHERE first_day >= ${monthStart}::date)::int AS new_now,
           COUNT(*) FILTER (WHERE this_month AND earlier)::int AS returning,
           COUNT(*) FILTER (
             WHERE first_day >= ${monthStart}::date - interval '1 month'
               AND first_day <= ${today}::date - interval '1 month'
               AND first_day < ${monthStart}::date
           )::int AS new_before,
           (SELECT COUNT(DISTINCT (pid, day))::int FROM dated WHERE day >= ${monthStart}::date) AS patient_days
      FROM people`;

  return {
    totalServed: row.served,
    newThisMonth: row.new_now,
    returningThisMonth: row.returning,
    // Against the same days of last month; undefined when there were none.
    newGrowthPercent: row.new_before ? round1(((row.new_now - row.new_before) / row.new_before) * 100) : null,
    averagePerDay: round1(row.patient_days / Number(today.slice(8))),
  };
}

module.exports = { getPatientSummary };
