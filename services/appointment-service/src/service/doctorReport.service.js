const { Prisma } = require("@prisma/client");
const prisma = require("../prisma/prisma");
const { RESCHEDULED_NOTE } = require("./hospitalSummary.service");
const { DUBAI_OFFSET_MS } = require("../utils/summaryDateRanges");

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_RANGE_DAYS = 366;
const TIMEZONE = "Asia/Dubai";
const EMPTY_COUNTS = { scheduled: 0, completed: 0, upcoming: 0, cancelled: 0, noShow: 0 };

class DoctorReportRangeError extends Error {}

function parseDate(value) {
  if (typeof value !== "string" || !/^(?!0000)[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value)) {
    throw new DoctorReportRangeError("Report dates must be YYYY-MM-DD");
  }

  const date = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new DoctorReportRangeError("Report dates must be valid calendar dates");
  }
  return date;
}

function getReportWindow(from, to) {
  const firstDay = parseDate(from);
  const lastDay = parseDate(to);
  const days = (lastDay - firstDay) / DAY_MS + 1;
  if (days < 1) throw new DoctorReportRangeError("Report start date must be on or before end date");
  if (days > MAX_RANGE_DAYS) throw new DoctorReportRangeError(`Report range must be at most ${MAX_RANGE_DAYS} days`);

  return {
    firstDay,
    lastDay,
    granularity: days <= 31 ? "day" : days <= 92 ? "week" : "month",
    range: {
      from,
      to,
      startAt: new Date(firstDay.getTime() - DUBAI_OFFSET_MS).toISOString(),
      endBefore: new Date(lastDay.getTime() + DAY_MS - DUBAI_OFFSET_MS).toISOString(),
    },
  };
}

function getBucketDates({ firstDay, lastDay, granularity }) {
  const current = new Date(firstDay);
  if (granularity === "week") {
    current.setUTCDate(current.getUTCDate() - ((current.getUTCDay() + 6) % 7));
  }
  if (granularity === "month") current.setUTCDate(1);

  const dates = [];
  while (current <= lastDay) {
    dates.push(current.toISOString().slice(0, 10));
    if (granularity === "month") {
      current.setUTCMonth(current.getUTCMonth() + 1);
    } else {
      current.setUTCDate(current.getUTCDate() + (granularity === "week" ? 7 : 1));
    }
  }
  return dates;
}

function withRate(counts) {
  const terminalTotal = counts.completed + counts.cancelled + counts.noShow;
  return { ...counts, terminalTotal, completionRate: terminalTotal ? counts.completed / terminalTotal : null };
}

// Slot.startTime is stored as a UTC timestamp without a time zone.
const utc = (iso) => Prisma.sql`(${iso}::timestamptz AT TIME ZONE 'UTC')`;

async function getDoctorReportAppointments(hospitalId, { from, to, doctorIds, includeTrend = true }, now = new Date()) {
  if (typeof hospitalId !== "string" || !hospitalId.trim()) throw new Error("hospitalId is required");
  if (doctorIds !== undefined &&
      (!Array.isArray(doctorIds) || doctorIds.some((id) => typeof id !== "string" || !id.trim()))) {
    throw new Error("doctorIds must be an array of non-empty IDs");
  }

  const window = getReportWindow(from, to);
  const { granularity, range } = window;
  const asOf = now.toISOString();
  const bucketCounts = new Map();
  const byDoctor = [];
  const totals = { ...EMPTY_COUNTS };

  if (doctorIds?.length !== 0) {
    const doctorFilter = doctorIds === undefined
      ? Prisma.empty
      : Prisma.sql`AND a."doctorId" = ANY(${[...new Set(doctorIds)]}::text[])`;
    const bucket = includeTrend
      ? Prisma.sql`, date_trunc(${granularity}::text,
          (s."startTime" AT TIME ZONE 'UTC') AT TIME ZONE ${TIMEZONE}::text) AS "bucket"`
      : Prisma.empty;
    const bucketColumn = includeTrend
      ? Prisma.sql`, to_char("bucket", 'YYYY-MM-DD') AS "date"`
      : Prisma.empty;
    const grouping = includeTrend
      ? Prisma.sql`GROUP BY GROUPING SETS (("doctorId"), ("bucket"))`
      : Prisma.sql`GROUP BY "doctorId"`;

    const rows = await prisma.$queryRaw`
      WITH scoped AS (
        SELECT a."doctorId", a."status", s."startTime"${bucket}
        FROM "appointments" a
        JOIN "slots" s ON s."id" = a."slotId"
        WHERE a."hospitalId" = ${hospitalId}
          AND s."startTime" >= ${utc(range.startAt)}
          AND s."startTime" < ${utc(range.endBefore)}
          AND NOT (a."status" = 'CANCELLED' AND COALESCE(a."notes", '') LIKE ${`%${RESCHEDULED_NOTE}`})
          ${doctorFilter}
      )
      SELECT "doctorId"${bucketColumn},
        COUNT(*)::int AS "scheduled",
        COUNT(*) FILTER (WHERE "status" = 'COMPLETED')::int AS "completed",
        COUNT(*) FILTER (WHERE "status" IN ('PENDING', 'CONFIRMED') AND "startTime" >= ${utc(asOf)})::int AS "upcoming",
        COUNT(*) FILTER (WHERE "status" = 'CANCELLED')::int AS "cancelled",
        COUNT(*) FILTER (WHERE "status" = 'NO_SHOW')::int AS "noShow"
      FROM scoped
      ${grouping}
    `;

    for (const { doctorId, date, ...counts } of rows) {
      if (date) {
        bucketCounts.set(date, { date, scheduled: counts.scheduled, completed: counts.completed });
      } else {
        byDoctor.push({ doctorId, ...withRate(counts) });
        for (const field of Object.keys(totals)) totals[field] += counts[field];
      }
    }
  }

  const trend = includeTrend ? getBucketDates(window).map((date) =>
    bucketCounts.get(date) ?? { date, scheduled: 0, completed: 0 }
  ) : [];

  return { timezone: TIMEZONE, asOf, range, granularity, metrics: withRate(totals), trend, byDoctor };
}

module.exports = { getDoctorReportAppointments, DoctorReportRangeError };