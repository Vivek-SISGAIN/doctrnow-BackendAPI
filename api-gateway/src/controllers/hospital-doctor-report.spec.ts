import { PATH_METADATA } from '@nestjs/common/constants';
import { HospitalAdminController } from './hospital-admin.controller';
import { ROLES_KEY, UserRole } from '../common/decorators/roles.decorator';

describe('HospitalAdminController doctor reporting reads', () => {
  it('registers the explicit hospital-admin routes before the generic GET handler', () => {
    const handler = HospitalAdminController.prototype.proxyDoctorReport;
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toEqual([
      'reports/doctors/roster', 'reports/doctors/activity', 'reports/doctors/rows', 'reports/doctors/options',
    ]);
    expect(Reflect.getMetadata(ROLES_KEY, handler)).toEqual([UserRole.HOSPITAL_ADMIN]);
  });

  it('forwards the normalized path, query and authenticated identity', async () => {
    const data = { success: true, data: { rows: [] } };
    const proxyRequest = jest.fn().mockResolvedValue({ status: 200, headers: {}, data });
    const controller = new HospitalAdminController({ proxyRequest } as any);
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await controller.proxyDoctorReport({
      method: 'GET',
      originalUrl: '/api/v1/hospital/reports/doctors/rows?page=2',
      headers: { authorization: 'Bearer fixture', 'x-user-id': 'spoof', 'x-user-role': 'DOCTOR' },
      query: { page: '2' },
      user: { userId: 'admin-a', role: UserRole.HOSPITAL_ADMIN },
    } as any, res as any);

    expect(proxyRequest).toHaveBeenCalledWith('HOSPITAL_ADMIN', expect.objectContaining({
      url: '/api/reports/doctors/rows',
      query: { page: '2' },
      userId: 'admin-a',
      role: UserRole.HOSPITAL_ADMIN,
      headers: { authorization: 'Bearer fixture' },
    }));
    expect(res.json).toHaveBeenCalledWith(data);
  });
});

describe('HospitalAdminController activity CSV export', () => {
  const params = { from: '2026-02-01', to: '2026-02-28', sortDir: 'desc' };
  const request = {
    method: 'POST', originalUrl: '/api/v1/hospital/reports/doctors/export',
    headers: { authorization: 'Bearer fixture' }, body: params,
    user: { userId: 'admin-a', role: UserRole.HOSPITAL_ADMIN },
  };

  const setup = (response: object) => {
    const proxyRequest = jest.fn().mockResolvedValue(response);
    const res = { status: jest.fn().mockReturnThis(), setHeader: jest.fn(), send: jest.fn(), json: jest.fn() };
    return { controller: new HospitalAdminController({ proxyRequest } as any), res, proxyRequest };
  };

  it('proxies the CSV attachment with authenticated identity, no-store, and one UTF-8 BOM', async () => {
    const handler = HospitalAdminController.prototype.proxyDoctorActivityExport;
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe('reports/doctors/export');
    expect(Reflect.getMetadata(ROLES_KEY, handler)).toEqual([UserRole.HOSPITAL_ADMIN]);
    const attachment = 'attachment; filename="doctor-activity-report.csv"';
    const { controller, res, proxyRequest } = setup({
      status: 200,
      headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': attachment },
      data: '\uFEFF"Doctor"\r\n',
    });
    await controller.proxyDoctorActivityExport(request as any, res as any);
    expect(proxyRequest).toHaveBeenCalledWith('HOSPITAL_ADMIN', expect.objectContaining({
      url: '/api/reports/doctors/export', body: params, userId: 'admin-a', role: UserRole.HOSPITAL_ADMIN,
    }));
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
    expect(res.setHeader).toHaveBeenCalledWith('Content-Disposition', attachment);
    expect(res.send).toHaveBeenCalledWith('\uFEFF"Doctor"\r\n');
  });

  it('preserves validation errors as JSON', async () => {
    const data = { success: false, message: 'Report start date must be on or before end date' };
    const { controller, res } = setup({ status: 400, headers: { 'content-type': 'application/json' }, data });
    await controller.proxyDoctorActivityExport(request as any, res as any);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(data);
    expect(res.send).not.toHaveBeenCalled();
  });
});

