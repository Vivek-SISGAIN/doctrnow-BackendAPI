'use strict';

const { Prisma } = require('@prisma/client');
const prisma = require('../config/prismaClient');

const DUBAI_OFFSET = 4 * 60 * 60 * 1000; // Dubai has no daylight saving

function periodStarts(now = new Date()) {
  const local = new Date(now.getTime() + DUBAI_OFFSET);
  const at = (day) => new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), day) - DUBAI_OFFSET);
  return { today: at(local.getUTCDate()), month: at(1) };
}

/**
 * Every entry that makes up a hospital's collections since a point in time:
 * patient payments, less completed refunds and lost disputes, each dated when it
 * happened. The summary and the list both read from this, so they cannot differ.
 */
const movements = (hospitalId, since) => Prisma.sql`
  SELECT 'PAYMENT' AS type, paid_at AS at, gross_amount AS amount, id AS transaction_id, patient_name, doctor_name
    FROM transactions
   WHERE hospital_id = ${hospitalId} AND paid_at >= ${since}::timestamp
  UNION ALL
  SELECT 'REFUND', r.processed_at, -r.amount, t.id, t.patient_name, t.doctor_name
    FROM refunds r JOIN transactions t ON t.id = r.transaction_id
   WHERE t.hospital_id = ${hospitalId} AND t.paid_at IS NOT NULL
     AND r.status IN ('PROCESSED', 'COMPLETED') AND r.processed_at >= ${since}::timestamp
  UNION ALL
  SELECT 'DISPUTE', d.updated_at, -d.amount, t.id, t.patient_name, t.doctor_name
    FROM disputes d JOIN transactions t ON t.id = d.transaction_id
   WHERE t.hospital_id = ${hospitalId} AND t.paid_at IS NOT NULL
     AND d.status = 'LOST' AND d.updated_at >= ${since}::timestamp`;

// The columns hold UTC without a zone. Casting an ISO string to timestamp keeps
// comparisons in UTC whatever the database session's timezone is.
function periodBounds(hospitalId, now) {
  // An empty filter must never widen a query to every hospital.
  if (!hospitalId) throw new Error('Hospital ID is required');

  const starts = periodStarts(now);
  return { today: starts.today.toISOString(), month: starts.month.toISOString() };
}

async function getRevenueSummary(hospitalId, now) {
  const { today, month } = periodBounds(hospitalId, now);
  const [row] = await prisma.$queryRaw`
    SELECT COALESCE(SUM(amount) FILTER (WHERE at >= ${today}::timestamp), 0)::numeric(14,2)::text AS "today",
           COALESCE(SUM(amount), 0)::numeric(14,2)::text AS "currentMonth"
      FROM (${movements(hospitalId, month)}) m`;

  return { currency: 'AED', today: row.today, currentMonth: row.currentMonth };
}

/** One page of the entries behind a period's figure, with the whole period's total. */
async function getRevenueMovements(hospitalId, period, { skip, take }, now) {
  const source = movements(hospitalId, periodBounds(hospitalId, now)[period]);

  const [rows, [totals]] = await Promise.all([
    prisma.$queryRaw`
      SELECT type, at, amount::text AS amount, transaction_id AS "transactionId",
             patient_name AS "patientName", doctor_name AS "doctorName"
        FROM (${source}) m
       ORDER BY at DESC, transaction_id, type
       LIMIT ${take} OFFSET ${skip}`,
    prisma.$queryRaw`
      SELECT COUNT(*)::int AS count, COALESCE(SUM(amount), 0)::numeric(14,2)::text AS total
        FROM (${source}) m`,
  ]);

  return { currency: 'AED', rows, count: totals.count, total: totals.total };
}

const TREND_MONTHS = { '1m': 1, '6m': 6, '12m': 12 };

/** Collections per Dubai day (1m) or month (6m, 12m), with empty buckets as zero. */
async function getRevenueTrends(hospitalId, period, now = new Date()) {
  // An empty filter must never widen a query to every hospital.
  if (!hospitalId) throw new Error('Hospital ID is required');

  const local = new Date(now.getTime() + DUBAI_OFFSET);
  const [year, month] = [local.getUTCFullYear(), local.getUTCMonth()];
  const daily = period === '1m';
  const count = daily ? local.getUTCDate() : TREND_MONTHS[period];
  const bucket = (i) => new Date(daily
    ? Date.UTC(year, month, i + 1)
    : Date.UTC(year, month - count + 1 + i, 1));
  const since = new Date(bucket(0).getTime() - DUBAI_OFFSET).toISOString();

  // ROLLUP adds the period total, so no money is added up in JavaScript.
  const rows = await prisma.$queryRaw`
    SELECT date, COALESCE(SUM(amount), 0)::numeric(14,2)::text AS amount
      FROM (SELECT to_char(date_trunc(${daily ? 'day' : 'month'}, m.at + interval '4 hours'), 'YYYY-MM-DD') AS date,
                   m.amount
              FROM (${movements(hospitalId, since)}) m) b
     GROUP BY ROLLUP (date)`;
  const sums = new Map(rows.map((r) => [r.date, r.amount]));

  return {
    currency: 'AED',
    timezone: 'Asia/Dubai',
    period,
    granularity: daily ? 'day' : 'month',
    total: sums.get(null) ?? '0.00',
    series: Array.from({ length: count }, (_, i) => {
      const date = bucket(i).toISOString().slice(0, 10);
      return { date, collections: sums.get(date) ?? '0.00' };
    }),
  };
}

module.exports = { getRevenueSummary, getRevenueMovements, getRevenueTrends, periodStarts };
