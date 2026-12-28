import { BadRequestException, UnprocessableEntityException } from '@nestjs/common';
import { AuditLog } from '../models/AuditLog';
import { AUDIT_EXPORT_LIMIT } from '../services/auditExport';
import { AuditController } from './audit.controller';

describe('audit log export', () => {
  let controller: AuditController;
  let queries: any[];
  let rows: any[];
  const res = () => {
    const response: any = { headers: {}, body: undefined, statusCode: 0 };
    response.setHeader = (name: string, value: string) => { response.headers[name.toLowerCase()] = value; };
    response.status = (code: number) => { response.statusCode = code; return response; };
    response.send = (body: string) => { response.body = body; return response; };
    return response;
  };
  const adminReq = { user: { userId: 'u1', role: 'HOSPITAL_ADMIN', hospitalId: 'H1' }, headers: {} };
  const run = (body: any, req: any = adminReq) => {
    const response = res();
    return controller.exportAuditLogs(req, response, body).then(() => response);
  };

  beforeEach(() => {
    controller = new AuditController({} as any);
    queries = [];
    rows = [{ eventId: 'e1', timestamp: '2026-12-22T13:05:00.000Z', actionPerformed: 'Doctor Updated', remarks: null }];
    jest.spyOn(AuditLog, 'find').mockImplementation(((filter: any) => {
      queries.push(filter);
      const chain: any = {};
      for (const step of ['sort', 'limit', 'lean']) chain[step] = () => chain;
      chain.exec = async () => rows;
      return chain;
    }) as any);
  });
  afterEach(() => jest.restoreAllMocks());

  it('exports the loaded rows, still limited to the requester hospital', async () => {
    const response = await run({ scope: 'loaded', eventIds: ['e1'] });

    expect(queries[0]).toMatchObject({ hospitalId: 'H1', eventId: { $in: ['e1'] } });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(response.headers['content-disposition']).toMatch(/^attachment; filename="audit-logs-\d{4}-\d{2}-\d{2}\.csv"$/);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body.split('\n')[1]).toContain('"Doctor Updated"');
  });

  it('applies the list filters to "all" exports', async () => {
    await run({ scope: 'all', filters: { entityType: 'doctor', search: 'c++', startDate: '2026-12-01', endDate: '2026-12-31' } });

    expect(queries[0].hospitalId).toBe('H1');
    expect(queries[0].entityType).toBe('DOCTOR');
    expect(queries[0].timestamp.$gte).toBe(new Date('2026-12-01').toISOString());
    expect(queries[0].$or[0].actionPerformed.test('C++ update')).toBe(true);
  });

  it('never lets the body choose the hospital', async () => {
    await run({ scope: 'all', filters: { hospitalId: 'H9' } });

    expect(queries[0].hospitalId).toBe('H1');
  });

  it('rejects a bad scope, bad ids and unknown fields', async () => {
    await expect(run({ scope: 'everything' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(run({ scope: 'loaded', eventIds: [] })).rejects.toBeInstanceOf(BadRequestException);
    await expect(run({ scope: 'loaded', eventIds: Array.from({ length: 101 }, (_, i) => `e${i}`) })).rejects.toBeInstanceOf(BadRequestException);
    await expect(run({ scope: 'all', filters: {}, fields: ['requestBody'] })).rejects.toBeInstanceOf(BadRequestException);
    expect(queries).toHaveLength(0);
  });

  it('asks the user to narrow the filters past the row cap', async () => {
    rows = Array.from({ length: AUDIT_EXPORT_LIMIT + 1 }, (_, i) => ({ eventId: `e${i}`, timestamp: '2026-12-22T00:00:00.000Z' }));

    await expect(run({ scope: 'all', filters: {} })).rejects.toBeInstanceOf(UnprocessableEntityException);
  });

  it('a search of regex characters is matched literally', async () => {
    await run({ scope: 'all', filters: { search: '(' } });

    expect(() => queries[0].$or[0].actionPerformed.test('x')).not.toThrow();
    expect(queries[0].$or[0].actionPerformed.test('(')).toBe(true);
  });
});
