import { HospitalAdminController } from './hospital-admin.controller';

describe('HospitalAdminController doctor CSV export', () => {
  const request = {
    method: 'POST', originalUrl: '/api/v1/hospital/doctors/export',
    headers: { authorization: 'Bearer test' }, body: { fields: ['name'] },
    user: { userId: 'admin-a', role: 'HOSPITAL_ADMIN' },
  };

  function controller(response: object) {
    const proxyRequest = jest.fn().mockResolvedValue(response);
    const res = { status: jest.fn().mockReturnThis(), setHeader: jest.fn(), send: jest.fn(), json: jest.fn() };
    return { handler: new HospitalAdminController({ proxyRequest } as any), res: res as any, proxyRequest };
  }

  it.each(['"Name"\r\n', '\uFEFF"Name"\r\n'])('forwards the file and preserves one UTF-8 BOM', async (data) => {
    const { handler, res, proxyRequest } = controller({
      status: 200,
      headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="doctor-report.csv"' },
      data,
    });

    await handler.proxyDoctorExport(request as any, res);

    expect(proxyRequest).toHaveBeenCalledWith('HOSPITAL_ADMIN', expect.objectContaining({
      url: '/api/doctors/export', body: request.body, userId: 'admin-a', role: 'HOSPITAL_ADMIN',
    }));
    expect(res.setHeader).toHaveBeenCalledWith('Access-Control-Expose-Headers', 'Content-Disposition');
    expect(res.setHeader).toHaveBeenCalledWith('Content-Disposition', 'attachment; filename="doctor-report.csv"');
    expect(res.send).toHaveBeenCalledWith('\uFEFF"Name"\r\n');
    expect(res.json).not.toHaveBeenCalled();
  });

  it('keeps failed exports as JSON', async () => {
    const data = { message: 'Not authorized to export doctor reports.' };
    const { handler, res } = controller({ status: 403, headers: { 'content-type': 'application/json' }, data });
    await handler.proxyDoctorExport(request as any, res);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(data);
    expect(res.send).not.toHaveBeenCalled();
  });
});
