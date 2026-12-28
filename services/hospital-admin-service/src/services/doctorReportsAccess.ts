import axios from 'axios';
import { Request } from 'express';

export function getDoctorReportsCaller(req: Request) {
  const userId = req.get('x-user-id');
  const authorization = req.get('authorization');
  return userId && authorization && req.get('x-user-role') === 'HOSPITAL_ADMIN'
    ? { userId, authorization }
    : null;
}

export async function resolveDoctorReportsHospital(caller: NonNullable<ReturnType<typeof getDoctorReportsCaller>>) {
  const apiBase = process.env.API_BASE_URL?.replace(/\/$/, '');
  try {
    const { data: { data: admin } } = await axios.get(
      `${apiBase}/api/v1/profiles/hospital-admins/${encodeURIComponent(caller.userId)}`,
      { headers: { Authorization: caller.authorization }, timeout: 5000 },
    );
    if (admin?.userId !== caller.userId || typeof admin.hospitalId !== 'string' || !admin.hospitalId.trim()) {
      return null;
    }
    return admin.subRole === 'MASTER_ADMIN' || (Array.isArray(admin.permissions) && admin.permissions.includes('reports'))
      ? admin.hospitalId as string
      : null;
  } catch (error) {
    const status = axios.isAxiosError(error) ? error.response?.status : undefined;
    if (status === 401 || status === 403 || status === 404) return null;
    throw error;
  }
}
