import axios from 'axios';
import { getDoctorReportsCaller } from './doctorReportsAccess';
import { serializeCsv } from '../utils/csv';

export interface FinancialReportFilters {
  from: string;
  to: string;
  consultationType?: 'VIDEO' | 'AUDIO' | 'CHAT';
  payorType?: 'SELF_PAY' | 'INSURANCE_COPAY';
}

export async function resolveFinancialReportsHospital(
  caller: NonNullable<ReturnType<typeof getDoctorReportsCaller>>,
): Promise<string | null> {
  const apiBase = process.env.API_BASE_URL?.replace(/\/$/, '');
  try {
    const { data: { data: admin } } = await axios.get(
      `${apiBase}/api/v1/profiles/hospital-admins/${encodeURIComponent(caller.userId)}`,
      { headers: { Authorization: caller.authorization }, timeout: 5000 },
    );
    if (admin?.userId !== caller.userId || typeof admin.hospitalId !== 'string' || !admin.hospitalId.trim()) {
      return null;
    }
    if (admin.subRole === 'MASTER_ADMIN') return admin.hospitalId as string;
    const permissions = Array.isArray(admin.permissions) ? admin.permissions : [];
    return permissions.includes('reports') && permissions.includes('revenue')
      ? (admin.hospitalId as string)
      : null;
  } catch (error) {
    const status = axios.isAxiosError(error) ? error.response?.status : undefined;
    if (status === 401 || status === 403 || status === 404) return null;
    throw error;
  }
}

export async function getFinancialReport(hospitalId: string, filters: FinancialReportFilters) {
  const url = process.env.PAYMENT_SERVICE_URL?.replace(/\/+$/, '');
  const secret = process.env.INTERNAL_SERVICE_SECRET;
  if (!url || !secret) throw new Error('Financial report service configuration is missing');
  const { data } = await axios.post(
    `${url}/internal/financial-reports/summary`,
    { hospitalId, ...filters },
    { headers: { 'x-internal-sig': secret }, timeout: 15000 },
  );
  return data.data;
}

export function buildFinancialSummaryCsv(report: any): string {
  const rows: string[][] = [
    ['Section', 'Metric / Period', 'Value', 'Count / Notes'],
    ['Report Info', 'Hospital Period (Asia/Dubai)', `${report.range.from} to ${report.range.to}`, `${report.range.days} day(s)`],
    ['Report Info', 'Currency', String(report.currency), ''],
    ['Report Info', 'Consultation Type Filter', report.filters?.consultationType || 'ALL', ''],
    ['Report Info', 'Payor Type Filter', report.filters?.payorType || 'ALL', ''],
    ['Report Info', 'Generated At (UTC)', String(report.asOf), 'Payments by paid_at; refunds by processed_at; lost disputes by updated_at'],
    ['', '', '', ''],
    ['Period KPIs', 'Gross Collected', String(report.kpis.grossCollected), `${report.kpis.successfulPayments} successful payment(s)`],
    ['Period KPIs', 'Processed Refunds', String(report.kpis.processedRefunds), `${report.kpis.refundedCount} refund(s)`],
    ['Period KPIs', 'Lost Disputes', String(report.kpis.lostDisputes), `${report.kpis.lostDisputeCount} dispute(s)`],
    ['Period KPIs', 'Total Deductions', String(report.kpis.totalDeductions), 'Refunds + Lost Disputes'],
    ['Period KPIs', 'Net Collections', String(report.kpis.netCollections), 'Gross Collected - Refunds - Lost Disputes'],
    ['Period KPIs', 'Stripe Processing Fees', String(report.kpis.stripeFees), ''],
    ['Period KPIs', 'Hospital Net (after Stripe fees & refunds)', String(report.kpis.hospitalNet), 'Before separately invoiced platform commission'],
    ['Period KPIs', 'Gross Platform Commission', String(report.kpis.grossCommission), ''],
    ['Period KPIs', 'Refunded Commission', String(report.kpis.refundedCommission), ''],
    ['Period KPIs', 'Net Platform Commission', String(report.kpis.netCommission), ''],
    ['Period KPIs', 'Average Successful Payment', report.kpis.averageTransactionValue ?? '', ''],
    ['', '', '', ''],
    ['Current Standing (Unfiltered)', 'Commission Invoices Owed', String(report.currentStanding.commissionOwed), `${report.currentStanding.unpaidInvoiceCount} unpaid/overdue, ${report.currentStanding.paymentSubmittedCount} submitted`],
    ['Current Standing (Unfiltered)', 'Unbilled Accrued Commission', String(report.currentStanding.unbilledCommission), `${report.currentStanding.unbilledTransactionCount} transaction(s)`],
    ['Current Standing (Unfiltered)', 'Open Settlement Adjustments', String(report.currentStanding.openAdjustmentsAmount), `${report.currentStanding.openAdjustmentsCount} open adjustment(s)`],
    ['Current Standing (Unfiltered)', 'Pending Refunds', String(report.currentStanding.pendingRefundsAmount), `${report.currentStanding.pendingRefundsCount} pending refund(s)`],
    ['Current Standing (Unfiltered)', 'Open Disputes', String(report.currentStanding.openDisputesAmount), `${report.currentStanding.openDisputesCount} open dispute(s)`],
    ['', '', '', ''],
    [`Trend (${report.granularity})`, 'Period Start (Dubai)', 'Gross Collected', 'Net Collections'],
  ];

  for (const point of report.trend || []) {
    rows.push(['Trend', String(point.date), String(point.grossCollected), String(point.netCollections)]);
  }

  return serializeCsv(rows);
}
