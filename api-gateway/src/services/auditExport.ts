import { BadRequestException } from '@nestjs/common';

/** Largest audit export. Above this the client is asked to narrow its filters. */
export const AUDIT_EXPORT_LIMIT = 5000;

type AuditRecord = Record<string, any>;

interface AuditExportColumn {
  key: string;
  header: string;
  value: (log: AuditRecord) => unknown;
}

const json = (value: unknown) => (value === null || value === undefined ? '' : JSON.stringify(value));

/**
 * Every audit detail the hospital portal can show. requestBody is left out on purpose:
 * it is the raw request payload and can carry credentials or patient data.
 */
export const AUDIT_EXPORT_COLUMNS: AuditExportColumn[] = [
  { key: 'eventId', header: 'Event ID', value: (l) => l.eventId },
  { key: 'timestamp', header: 'Timestamp', value: (l) => l.timestamp },
  { key: 'hospitalId', header: 'Hospital ID', value: (l) => l.hospitalId },
  { key: 'entityType', header: 'Entity Type', value: (l) => l.entityType },
  { key: 'actionType', header: 'Action Type', value: (l) => l.actionType },
  { key: 'actionPerformed', header: 'Action Performed', value: (l) => l.actionPerformed },
  { key: 'action', header: 'Action Code', value: (l) => l.action },
  { key: 'performedByUserId', header: 'Performed By User ID', value: (l) => l.performedByUserId },
  { key: 'performedByRole', header: 'Performed By Role', value: (l) => l.performedByRole },
  { key: 'userId', header: 'User ID', value: (l) => l.userId },
  { key: 'userRole', header: 'User Role', value: (l) => l.userRole },
  { key: 'service', header: 'Service', value: (l) => l.service },
  { key: 'method', header: 'HTTP Method', value: (l) => l.method },
  { key: 'path', header: 'Path', value: (l) => l.path },
  { key: 'fullUrl', header: 'Full URL', value: (l) => l.fullUrl },
  { key: 'statusCode', header: 'Status Code', value: (l) => l.statusCode },
  { key: 'responseTimeMs', header: 'Response Time (ms)', value: (l) => l.responseTimeMs },
  { key: 'correlationId', header: 'Correlation ID', value: (l) => l.correlationId },
  { key: 'ipAddress', header: 'IP Address', value: (l) => l.ipAddress },
  { key: 'userAgent', header: 'User Agent', value: (l) => l.userAgent },
  { key: 'statusFrom', header: 'Status From', value: (l) => l.statusChange?.from },
  { key: 'statusTo', header: 'Status To', value: (l) => l.statusChange?.to },
  { key: 'previousValue', header: 'Previous Value (JSON)', value: (l) => json(l.previousValue) },
  { key: 'newValue', header: 'New Value (JSON)', value: (l) => json(l.newValue) },
  { key: 'remarks', header: 'Remarks', value: (l) => l.remarks },
  { key: 'metadata', header: 'Metadata (JSON)', value: (l) => json(l.metadata) },
  { key: 'errorMessage', header: 'Error Message', value: (l) => l.errorMessage },
];

export const AUDIT_EXPORT_FIELD_KEYS = AUDIT_EXPORT_COLUMNS.map((column) => column.key);

/** Columns for the requested keys, in export order. Missing or empty means every column. */
export function resolveAuditExportColumns(fields: unknown): AuditExportColumn[] {
  if (fields === undefined) return AUDIT_EXPORT_COLUMNS;
  if (!Array.isArray(fields) || fields.length === 0 || !fields.every((field) => typeof field === 'string')) {
    throw new BadRequestException('fields must be a non-empty list of audit field names');
  }
  const unknown = fields.filter((field) => !AUDIT_EXPORT_FIELD_KEYS.includes(field));
  if (unknown.length > 0) {
    throw new BadRequestException(`Unknown audit field: ${unknown.join(', ')}`);
  }
  return AUDIT_EXPORT_COLUMNS.filter((column) => fields.includes(column.key));
}

/** Quotes a cell and stops spreadsheets from running text that starts like a formula. */
export function csvField(value: unknown): string {
  const text = value === null || value === undefined ? '' : String(value);
  const isFormula = /^[\t\r\n]|^\s*[=+@-]/.test(text) && !/^\+\d+$/.test(text);
  return `"${(isFormula ? `'${text}` : text).replace(/"/g, '""')}"`;
}

export function buildAuditCsv(logs: AuditRecord[], columns: AuditExportColumn[]): string {
  const lines = [columns.map((column) => csvField(column.header)).join(',')];
  for (const log of logs) {
    lines.push(columns.map((column) => csvField(column.value(log))).join(','));
  }
  return lines.join('\n');
}

export function auditExportFilename(now: Date = new Date()): string {
  return `audit-logs-${now.toISOString().slice(0, 10)}.csv`;
}
