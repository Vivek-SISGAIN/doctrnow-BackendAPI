import { BadRequestException } from '@nestjs/common';
import {
  AUDIT_EXPORT_COLUMNS,
  auditExportFilename,
  buildAuditCsv,
  csvField,
  resolveAuditExportColumns,
} from './auditExport';

describe('audit CSV export', () => {
  const log = {
    eventId: 'e1',
    timestamp: '2026-12-22T13:05:00.000Z',
    hospitalId: 'H1',
    entityType: 'APPOINTMENT',
    actionType: 'WORKFLOW',
    actionPerformed: 'Appointment Created',
    performedByUserId: 'u1',
    performedByRole: 'HOSPITAL_ADMIN',
    statusChange: { from: null, to: 'BOOKED' },
    previousValue: null,
    newValue: { fullName: 'Reze, "Dr"' },
    remarks: 'Created for =SUM(A1)',
    metadata: { doctorName: 'Reze' },
    requestBody: { password: 'secret' },
  };

  it('quotes cells and doubles embedded quotes', () => {
    expect(csvField('say "hi"')).toBe('"say ""hi"""');
  });

  it('neutralises spreadsheet formulas but keeps plain phone numbers', () => {
    expect(csvField('=1+1')).toBe(`"'=1+1"`);
    expect(csvField('+971501112233')).toBe('"+971501112233"');
    expect(csvField('-5')).toBe(`"'-5"`);
  });

  it('writes every audit detail by default, with JSON values', () => {
    const [header, row] = buildAuditCsv([log], AUDIT_EXPORT_COLUMNS).split('\n');
    expect(header).toContain('"Status From"');
    expect(header).toContain('"Metadata (JSON)"');
    expect(row).toContain('"BOOKED"');
    expect(row).toContain('"{""fullName"":""Reze, \\""Dr\\""""}"');
    expect(row).toContain('"{""doctorName"":""Reze""}"');
    expect(row).toContain('"Created for =SUM(A1)"');
  });

  it('never exports the raw request body', () => {
    const csv = buildAuditCsv([{ ...log }], AUDIT_EXPORT_COLUMNS);
    expect(csv).not.toContain('requestBody');
    expect(csv).not.toContain('secret');
  });

  it('exports only the requested fields, in export order', () => {
    const columns = resolveAuditExportColumns(['remarks', 'eventId']);
    const [header, row] = buildAuditCsv([log], columns).split('\n');
    expect(header).toBe('"Event ID","Remarks"');
    expect(row).toBe('"e1","Created for =SUM(A1)"');
  });

  it('guards formula-like remarks', () => {
    const [, row] = buildAuditCsv([{ ...log, remarks: '=HYPERLINK("x")' }], resolveAuditExportColumns(['remarks'])).split('\n');
    expect(row).toBe(`"'=HYPERLINK(""x"")"`);
  });

  it('rejects unknown or malformed field lists', () => {
    expect(() => resolveAuditExportColumns(['requestBody'])).toThrow(BadRequestException);
    expect(() => resolveAuditExportColumns([])).toThrow(BadRequestException);
    expect(() => resolveAuditExportColumns('eventId')).toThrow(BadRequestException);
  });

  it('names the file by export date', () => {
    expect(auditExportFilename(new Date('2026-12-28T10:00:00.000Z'))).toBe('audit-logs-2026-12-28.csv');
  });
});
