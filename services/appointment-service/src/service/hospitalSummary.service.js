const { Prisma } = require("@prisma/client");
const prisma = require("../prisma/prisma");
const { getSummaryDateRanges, getRecentMonthRanges } = require("../utils/summaryDateRanges");

// reschedule() cancels the old row and appends this line to its notes.
const RESCHEDULED_NOTE = "Rescheduled to new slot";

// slots."startTime" is a UTC timestamp without time zone. Converting explicitly
// keeps the comparison independent of the database session time zone.
const utc = (date) => Prisma.sql`(${date.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;

const within = ({ from, before }) =>
  Prisma.sql`s."startTime" >= ${utc(from)} AND s."startTime" < ${utc(before)}`;

const countWhere = (condition, name) =>
  Prisma.sql`COUNT(*) FILTER (WHERE ${condition})::int AS ${Prisma.raw(`"${name}"`)}`;

// Shared by the summary and the monthly trends, so their figures agree.
const completed = Prisma.sql`a."status" = 'COMPLETED'`;
const notCancelled = Prisma.sql`a."status" <> 'CANCELLED'`;

/**
 * Consultation counts for one hospital, from a single query and a single
 * reference time.
 */
async function getHospitalSummary(hospitalId, now = new Date()) {
  // An empty filter must never widen the query to every hospital.
  if (!hospitalId) throw new Error("hospitalId is required");

  const ranges = getSummaryDateRanges(now);
  const all = Object.values(ranges);
  const window = {
    from: new Date(Math.min(...all.map((r) => r.from.getTime()))),
    before: new Date(Math.max(...all.map((r) => r.before.getTime()))),
  };

  const active = Prisma.sql`a."status" IN ('PENDING', 'CONFIRMED')`;
  const cancelled = Prisma.sql`a."status" = 'CANCELLED'
    AND COALESCE(a."notes", '') NOT LIKE ${`%${RESCHEDULED_NOTE}`}`;

  const counts = [
    countWhere(Prisma.sql`${active} AND ${within(ranges.today)}`, "activeToday"),
    countWhere(Prisma.sql`${active} AND ${within(ranges.next7Days)}`, "activeNext7Days"),
    countWhere(Prisma.sql`${active} AND ${within(ranges.next30Days)}`, "activeNext30Days"),
    countWhere(Prisma.sql`${completed} AND ${within(ranges.currentWeek)}`, "completedWeek"),
    countWhere(Prisma.sql`${completed} AND ${within(ranges.currentMonth)}`, "completedMonth"),
    countWhere(Prisma.sql`${completed} AND ${within(ranges.today)}`, "completedToday"),
    countWhere(Prisma.sql`${cancelled} AND ${within(ranges.today)}`, "cancelledToday"),
    countWhere(Prisma.sql`a."status" = 'NO_SHOW' AND ${within(ranges.today)}`, "noShowToday"),
    countWhere(Prisma.sql`${notCancelled} AND ${within(ranges.today)}`, "scheduledToday"),
    countWhere(Prisma.sql`${notCancelled} AND ${within(ranges.yesterday)}`, "scheduledYesterday"),
  ];

  const [row] = await prisma.$queryRaw`
    SELECT ${Prisma.join(counts)}
    FROM "appointments" a
    JOIN "slots" s ON s."id" = a."slotId"
    WHERE a."hospitalId" = ${hospitalId} AND ${within(window)}
  `;

  const percentageChange =
    row.scheduledYesterday === 0
      ? null
      : Math.round(
          ((row.scheduledToday - row.scheduledYesterday) / row.scheduledYesterday) * 100,
        );

  return {
    upcoming: {
      today: row.activeToday,
      next7Days: row.activeNext7Days,
      next30Days: row.activeNext30Days,
    },
    completed: {
      currentWeek: row.completedWeek,
      currentMonth: row.completedMonth,
    },
    todayBreakdown: {
      booked: row.activeToday,
      completed: row.completedToday,
      cancelled: row.cancelledToday,
      noShow: row.noShowToday,
    },
    comparison: {
      todayCount: row.scheduledToday,
      yesterdayCount: row.scheduledYesterday,
      percentageChange,
    },
  };
}

/**
 * Scheduled (not cancelled) and completed appointments per month of the slot
 * date. A rescheduled appointment counts once, in its new month.
 */
async function getHospitalTrends(hospitalId, now = new Date()) {
  if (!hospitalId) throw new Error("hospitalId is required");
  const months = getRecentMonthRanges(now);

  const counts = months.flatMap((range, i) => [
    countWhere(Prisma.sql`${notCancelled} AND ${within(range)}`, `scheduled${i}`),
    countWhere(Prisma.sql`${completed} AND ${within(range)}`, `completed${i}`),
  ]);

  const [row] = await prisma.$queryRaw`
    SELECT ${Prisma.join(counts)}
    FROM "appointments" a
    JOIN "slots" s ON s."id" = a."slotId"
    WHERE a."hospitalId" = ${hospitalId}
      AND ${within({ from: months[0].from, before: months[months.length - 1].before })}
  `;

  return {
    timezone: "Asia/Dubai",
    series: months.map(({ month }, i) => ({
      month,
      scheduled: row[`scheduled${i}`],
      completed: row[`completed${i}`],
    })),
  };
}

module.exports = { getHospitalSummary, getHospitalTrends, RESCHEDULED_NOTE };
