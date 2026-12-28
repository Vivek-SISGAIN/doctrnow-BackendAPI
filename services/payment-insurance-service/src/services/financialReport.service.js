'use strict';

const { Prisma } = require('@prisma/client');
const prisma = require('../config/prismaClient');

const DUBAI_OFFSET_MS = 4 * 60 * 60 * 1000; // Asia/Dubai is UTC+4 with no DST
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_RANGE_DAYS = 366;

const VALID_CONSULTATION_TYPES = new Set(['VIDEO', 'AUDIO', 'CHAT']);
const VALID_PAYOR_TYPES = new Set(['SELF_PAY', 'INSURANCE_COPAY']);

function isRealCalendarDate(value) {
  if (typeof value !== 'string' || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function parseRange(from, to) {
  if (!isRealCalendarDate(from) || !isRealCalendarDate(to)) {
    const err = new Error('from and to must be valid YYYY-MM-DD dates.');
    err.statusCode = 400;
    err.code = 'INVALID_FINANCIAL_REPORT_RANGE';
    throw err;
  }
  if (from > to) {
    const err = new Error('from must be on or before to.');
    err.statusCode = 400;
    err.code = 'INVALID_FINANCIAL_REPORT_RANGE';
    throw err;
  }

  const fromUtcMidnight = Date.parse(`${from}T00:00:00.000Z`);
  const toUtcMidnight = Date.parse(`${to}T00:00:00.000Z`);
  const days = Math.round((toUtcMidnight - fromUtcMidnight) / DAY_MS) + 1;
  if (days > MAX_RANGE_DAYS) {
    const err = new Error(`Date range cannot exceed ${MAX_RANGE_DAYS} days.`);
    err.statusCode = 400;
    err.code = 'INVALID_FINANCIAL_REPORT_RANGE';
    throw err;
  }

  // Convert Dubai calendar dates to half-open UTC instants [startUtc, endUtc)
  const startUtc = new Date(fromUtcMidnight - DUBAI_OFFSET_MS).toISOString();
  const endUtc = new Date(toUtcMidnight + DAY_MS - DUBAI_OFFSET_MS).toISOString();
  const granularity = days <= 31 ? 'day' : days <= 92 ? 'week' : 'month';

  return { from, to, startUtc, endUtc, days, granularity };
}

function buildTrendBuckets(from, to, granularity) {
  const buckets = [];
  const start = new Date(`${from}T00:00:00.000Z`);
  const end = new Date(`${to}T00:00:00.000Z`);

  if (granularity === 'day') {
    for (let t = start.getTime(); t <= end.getTime(); t += DAY_MS) {
      buckets.push(new Date(t).toISOString().slice(0, 10));
    }
    return buckets;
  }

  if (granularity === 'week') {
    // Monday-based week start (UTC calendar matching Dubai date labels)
    const dayOfWeek = start.getUTCDay(); // 0=Sun..6=Sat
    const mondayOffset = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
    let cursor = start.getTime() + mondayOffset * DAY_MS;
    while (cursor <= end.getTime()) {
      const label = new Date(cursor).toISOString().slice(0, 10);
      buckets.push(label);
      cursor += 7 * DAY_MS;
    }
    return buckets;
  }

  // month
  let year = start.getUTCFullYear();
  let month = start.getUTCMonth();
  const endYear = end.getUTCFullYear();
  const endMonth = end.getUTCMonth();
  while (year < endYear || (year === endYear && month <= endMonth)) {
    buckets.push(`${year}-${String(month + 1).padStart(2, '0')}-01`);
    month += 1;
    if (month > 11) {
      month = 0;
      year += 1;
    }
  }
  return buckets;
}

function normalizeFilters(input = {}) {
  const consultationType = input.consultationType || null;
  if (consultationType && !VALID_CONSULTATION_TYPES.has(consultationType)) {
    const err = new Error('consultationType must be VIDEO, AUDIO, or CHAT.');
    err.statusCode = 400;
    err.code = 'INVALID_FINANCIAL_REPORT_FILTER';
    throw err;
  }
  const payorType = input.payorType || null;
  if (payorType && !VALID_PAYOR_TYPES.has(payorType)) {
    const err = new Error('payorType must be SELF_PAY or INSURANCE_COPAY.');
    err.statusCode = 400;
    err.code = 'INVALID_FINANCIAL_REPORT_FILTER';
    throw err;
  }
  return { consultationType, payorType };
}

function buildTxFilterSql(alias, filters) {
  const parts = [];
  if (filters.consultationType) {
    parts.push(Prisma.sql`AND ${Prisma.raw(alias)}.consultation_type = ${filters.consultationType}`);
  }
  if (filters.payorType === 'SELF_PAY') {
    parts.push(Prisma.sql`AND ${Prisma.raw(alias)}.insurance_verification_id IS NULL`);
  } else if (filters.payorType === 'INSURANCE_COPAY') {
    parts.push(Prisma.sql`AND ${Prisma.raw(alias)}.insurance_verification_id IS NOT NULL`);
  }
  return parts.length ? Prisma.join(parts, ' ') : Prisma.empty;
}

function bucketExpression(colSql, granularity) {
  const shifted = Prisma.sql`(${colSql} + interval '4 hours')`;
  if (granularity === 'day') {
    return Prisma.sql`to_char(date_trunc('day', ${shifted}), 'YYYY-MM-DD')`;
  }
  if (granularity === 'week') {
    return Prisma.sql`to_char(date_trunc('week', ${shifted}), 'YYYY-MM-DD')`;
  }
  return Prisma.sql`to_char(date_trunc('month', ${shifted}), 'YYYY-MM-DD')`;
}

async function getFinancialReportSummary({ hospitalId, from, to, consultationType, payorType }) {
  if (!hospitalId || typeof hospitalId !== 'string' || !hospitalId.trim()) {
    const err = new Error('hospitalId is required.');
    err.statusCode = 400;
    throw err;
  }

  const range = parseRange(from, to);
  const filters = normalizeFilters({ consultationType, payorType });
  const txFilter = buildTxFilterSql('t', filters);
  const asOf = new Date().toISOString();
  const { startUtc, endUtc, granularity } = range;

  const paymentBucket = bucketExpression(Prisma.sql`t.paid_at`, granularity);
  const refundBucket = bucketExpression(Prisma.sql`r.processed_at`, granularity);
  const disputeBucket = bucketExpression(Prisma.sql`d.updated_at`, granularity);

  const [
    [kpiRow],
    [standingRow],
    trendRows,
    specialtyRows,
    typeRows,
    payorRows,
  ] = await Promise.all([
    // 1. Date-filtered KPIs (decimal-safe PostgreSQL aggregation)
    prisma.$queryRaw`
      WITH pay AS (
        SELECT
          COUNT(*)::int AS successful_payments,
          COALESCE(SUM(t.gross_amount), 0) AS gross_collected,
          COALESCE(SUM(t.stripe_fee_amount), 0) AS stripe_fees,
          COALESCE(SUM(t.commission_amount), 0) AS gross_commission
        FROM transactions t
        WHERE t.hospital_id = ${hospitalId}
          AND t.paid_at >= ${startUtc}::timestamp
          AND t.paid_at < ${endUtc}::timestamp
          ${txFilter}
      ),
      ref AS (
        SELECT
          COUNT(*)::int AS refunded_count,
          COALESCE(SUM(r.amount), 0) AS processed_refunds,
          COALESCE(SUM(r.commission_amount_refunded), 0) AS refunded_commission
        FROM refunds r
        JOIN transactions t ON t.id = r.transaction_id
        WHERE t.hospital_id = ${hospitalId}
          AND t.paid_at IS NOT NULL
          AND r.status IN ('PROCESSED', 'COMPLETED')
          AND r.processed_at >= ${startUtc}::timestamp
          AND r.processed_at < ${endUtc}::timestamp
          ${txFilter}
      ),
      disp AS (
        SELECT
          COUNT(*)::int AS lost_dispute_count,
          COALESCE(SUM(d.amount), 0) AS lost_disputes
        FROM disputes d
        JOIN transactions t ON t.id = d.transaction_id
        WHERE t.hospital_id = ${hospitalId}
          AND t.paid_at IS NOT NULL
          AND d.status = 'LOST'::"DisputeStatus"
          AND d.updated_at >= ${startUtc}::timestamp
          AND d.updated_at < ${endUtc}::timestamp
          ${txFilter}
      )
      SELECT
        pay.successful_payments AS "successfulPayments",
        pay.gross_collected::numeric(14,2)::text AS "grossCollected",
        pay.stripe_fees::numeric(14,2)::text AS "stripeFees",
        pay.gross_commission::numeric(14,2)::text AS "grossCommission",
        ref.refunded_count AS "refundedCount",
        ref.processed_refunds::numeric(14,2)::text AS "processedRefunds",
        ref.refunded_commission::numeric(14,2)::text AS "refundedCommission",
        disp.lost_dispute_count AS "lostDisputeCount",
        disp.lost_disputes::numeric(14,2)::text AS "lostDisputes",
        (ref.processed_refunds + disp.lost_disputes)::numeric(14,2)::text AS "totalDeductions",
        (pay.gross_collected - ref.processed_refunds - disp.lost_disputes)::numeric(14,2)::text AS "netCollections",
        (pay.gross_collected - pay.stripe_fees - ref.processed_refunds - disp.lost_disputes)::numeric(14,2)::text AS "hospitalNet",
        (pay.gross_commission - ref.refunded_commission)::numeric(14,2)::text AS "netCommission",
        CASE
          WHEN pay.successful_payments > 0
          THEN ROUND(pay.gross_collected / pay.successful_payments, 2)::numeric(14,2)::text
          ELSE NULL
        END AS "averageTransactionValue"
      FROM pay, ref, disp
    `,

    // 2. Current Financial Standing Snapshot (independent of date filter)
    prisma.$queryRaw`
      WITH inv AS (
        SELECT
          COALESCE(SUM(total_due) FILTER (WHERE status IN ('UNPAID', 'OVERDUE', 'PAYMENT_SUBMITTED')), 0) AS commission_owed,
          COUNT(*) FILTER (WHERE status IN ('UNPAID', 'OVERDUE'))::int AS unpaid_invoice_count,
          COUNT(*) FILTER (WHERE status = 'OVERDUE')::int AS overdue_invoice_count,
          COALESCE(SUM(total_due) FILTER (WHERE status = 'PAYMENT_SUBMITTED'), 0) AS payment_submitted_amount,
          COUNT(*) FILTER (WHERE status = 'PAYMENT_SUBMITTED')::int AS payment_submitted_count
        FROM commission_invoices
        WHERE hospital_id = ${hospitalId}
      ),
      unbilled AS (
        SELECT
          COALESCE(SUM(commission_amount), 0) AS unbilled_commission,
          COUNT(*)::int AS unbilled_tx_count
        FROM transactions
        WHERE hospital_id = ${hospitalId}
          AND commission_invoice_id IS NULL
          AND status IN ('SUCCESS', 'PARTIALLY_REFUNDED', 'REFUNDED')
      ),
      adj AS (
        SELECT
          COALESCE(SUM(amount), 0) AS open_adj_amount,
          COUNT(*)::int AS open_adj_count
        FROM settlement_adjustments
        WHERE hospital_id = ${hospitalId}
          AND status = 'OPEN'
      ),
      pend_ref AS (
        SELECT
          COALESCE(SUM(r.amount), 0) AS pending_ref_amount,
          COUNT(*)::int AS pending_ref_count
        FROM refunds r
        JOIN transactions t ON t.id = r.transaction_id
        WHERE t.hospital_id = ${hospitalId}
          AND r.status IN ('REQUESTED', 'UNDER_REVIEW', 'APPROVED', 'SUBMITTED_TO_PSP', 'PROCESSING', 'PENDING')
      ),
      open_disp AS (
        SELECT
          COALESCE(SUM(d.amount), 0) AS open_disp_amount,
          COUNT(*)::int AS open_disp_count
        FROM disputes d
        JOIN transactions t ON t.id = d.transaction_id
        WHERE t.hospital_id = ${hospitalId}
          AND d.status IN ('NEEDS_RESPONSE', 'UNDER_REVIEW')
      )
      SELECT
        inv.commission_owed::numeric(14,2)::text AS "commissionOwed",
        inv.unpaid_invoice_count AS "unpaidInvoiceCount",
        inv.overdue_invoice_count AS "overdueInvoiceCount",
        inv.payment_submitted_amount::numeric(14,2)::text AS "paymentSubmittedAmount",
        inv.payment_submitted_count AS "paymentSubmittedCount",
        unbilled.unbilled_commission::numeric(14,2)::text AS "unbilledCommission",
        unbilled.unbilled_tx_count AS "unbilledTransactionCount",
        adj.open_adj_amount::numeric(14,2)::text AS "openAdjustmentsAmount",
        adj.open_adj_count AS "openAdjustmentsCount",
        pend_ref.pending_ref_amount::numeric(14,2)::text AS "pendingRefundsAmount",
        pend_ref.pending_ref_count AS "pendingRefundsCount",
        open_disp.open_disp_amount::numeric(14,2)::text AS "openDisputesAmount",
        open_disp.open_disp_count AS "openDisputesCount"
      FROM inv, unbilled, adj, pend_ref, open_disp
    `,

    // 3. Trend buckets (Gross vs Net Collections)
    prisma.$queryRaw`
      WITH movements AS (
        SELECT ${paymentBucket} AS bucket, t.gross_amount AS gross_amt, t.gross_amount AS net_amt
        FROM transactions t
        WHERE t.hospital_id = ${hospitalId}
          AND t.paid_at >= ${startUtc}::timestamp
          AND t.paid_at < ${endUtc}::timestamp
          ${txFilter}
        UNION ALL
        SELECT ${refundBucket} AS bucket, 0::numeric AS gross_amt, -r.amount AS net_amt
        FROM refunds r
        JOIN transactions t ON t.id = r.transaction_id
        WHERE t.hospital_id = ${hospitalId}
          AND t.paid_at IS NOT NULL
          AND r.status IN ('PROCESSED', 'COMPLETED')
          AND r.processed_at >= ${startUtc}::timestamp
          AND r.processed_at < ${endUtc}::timestamp
          ${txFilter}
        UNION ALL
        SELECT ${disputeBucket} AS bucket, 0::numeric AS gross_amt, -d.amount AS net_amt
        FROM disputes d
        JOIN transactions t ON t.id = d.transaction_id
        WHERE t.hospital_id = ${hospitalId}
          AND t.paid_at IS NOT NULL
          AND d.status = 'LOST'::"DisputeStatus"
          AND d.updated_at >= ${startUtc}::timestamp
          AND d.updated_at < ${endUtc}::timestamp
          ${txFilter}
      )
      SELECT
        bucket AS date,
        COALESCE(SUM(gross_amt), 0)::numeric(14,2)::text AS "grossCollected",
        COALESCE(SUM(net_amt), 0)::numeric(14,2)::text AS "netCollections"
      FROM movements
      GROUP BY bucket
      ORDER BY bucket ASC
    `,

    // 4. Breakdown by Specialty
    prisma.$queryRaw`
      SELECT
        COALESCE(NULLIF(TRIM(t.doctor_specialty), ''), 'Unspecified') AS label,
        COUNT(*)::int AS "paymentCount",
        COALESCE(SUM(t.gross_amount), 0)::numeric(14,2)::text AS "grossCollected"
      FROM transactions t
      WHERE t.hospital_id = ${hospitalId}
        AND t.paid_at >= ${startUtc}::timestamp
        AND t.paid_at < ${endUtc}::timestamp
        ${txFilter}
      GROUP BY 1
      ORDER BY SUM(t.gross_amount) DESC, label ASC
    `,

    // 5. Breakdown by Consultation Type
    prisma.$queryRaw`
      SELECT
        COALESCE(NULLIF(TRIM(t.consultation_type), ''), 'UNSPECIFIED') AS key,
        COUNT(*)::int AS "paymentCount",
        COALESCE(SUM(t.gross_amount), 0)::numeric(14,2)::text AS "grossCollected"
      FROM transactions t
      WHERE t.hospital_id = ${hospitalId}
        AND t.paid_at >= ${startUtc}::timestamp
        AND t.paid_at < ${endUtc}::timestamp
        ${txFilter}
      GROUP BY 1
      ORDER BY SUM(t.gross_amount) DESC, key ASC
    `,

    // 6. Breakdown by Payor Type (Self-pay vs Insurance Co-pay)
    prisma.$queryRaw`
      SELECT
        CASE
          WHEN t.insurance_verification_id IS NULL THEN 'SELF_PAY'
          ELSE 'INSURANCE_COPAY'
        END AS key,
        COUNT(*)::int AS "paymentCount",
        COALESCE(SUM(t.gross_amount), 0)::numeric(14,2)::text AS "grossCollected"
      FROM transactions t
      WHERE t.hospital_id = ${hospitalId}
        AND t.paid_at >= ${startUtc}::timestamp
        AND t.paid_at < ${endUtc}::timestamp
        ${txFilter}
      GROUP BY 1
      ORDER BY SUM(t.gross_amount) DESC, key ASC
    `,
  ]);

  const bucketMap = new Map(trendRows.map((r) => [r.date, r]));
  const trend = buildTrendBuckets(from, to, granularity).map((date) => {
    const row = bucketMap.get(date);
    return {
      date,
      grossCollected: row?.grossCollected ?? '0.00',
      netCollections: row?.netCollections ?? '0.00',
    };
  });

  return {
    timezone: 'Asia/Dubai',
    asOf,
    currency: 'AED',
    range,
    filters,
    currentStanding: standingRow,
    kpis: kpiRow,
    granularity,
    trend,
    breakdowns: {
      bySpecialty: specialtyRows.map((r) => ({
        key: r.label,
        label: r.label,
        paymentCount: r.paymentCount,
        grossCollected: r.grossCollected,
      })),
      byConsultationType: typeRows.map((r) => ({
        key: r.key,
        label: r.key,
        paymentCount: r.paymentCount,
        grossCollected: r.grossCollected,
      })),
      byPayorType: payorRows.map((r) => ({
        key: r.key,
        label: r.key,
        paymentCount: r.paymentCount,
        grossCollected: r.grossCollected,
      })),
    },
  };
}

module.exports = {
  getFinancialReportSummary,
  parseRange,
  normalizeFilters,
  buildTrendBuckets,
};
