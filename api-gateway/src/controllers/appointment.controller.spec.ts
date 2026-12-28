import { AppointmentController } from './appointment.controller';

describe('AppointmentController CSV exports', () => {
  async function proxy(url: string, contentType: string, status = 200) {
    const response = {
      status,
      data: 'body',
      headers: { 'content-type': contentType, 'content-disposition': 'attachment; filename="x.csv"' },
    };
    const res: any = { setHeader: jest.fn(), send: jest.fn(), json: jest.fn() };
    res.status = jest.fn(() => res);
    const proxyRequest = jest.fn().mockResolvedValue(response);
    const controller = new AppointmentController({ proxyRequest } as any);
    await controller.proxyRequest({ method: 'POST', originalUrl: url, headers: {}, query: {} } as any, res);
    return { res, proxied: proxyRequest.mock.calls[0][1].url };
  }

  it.each(['/hospital/export', '/hospital/patients/export'])('sends %s as a CSV download', async (path) => {
    const { res, proxied } = await proxy(`/api/v1/appointments${path}`, 'text/csv; charset=utf-8');
    expect(proxied).toBe(`/api/appointments${path}`);
    expect(res.send).toHaveBeenCalledWith('body');
    expect(res.json).not.toHaveBeenCalled();
    expect(res.setHeader).toHaveBeenCalledWith('Content-Disposition', 'attachment; filename="x.csv"');
  });

  it('keeps every other appointment response as JSON', async () => {
    const { res } = await proxy('/api/v1/appointments/hospital/summary', 'text/csv');
    expect(res.json).toHaveBeenCalledWith('body');
    expect(res.send).not.toHaveBeenCalled();
    expect(res.setHeader).not.toHaveBeenCalled();
  });
});
