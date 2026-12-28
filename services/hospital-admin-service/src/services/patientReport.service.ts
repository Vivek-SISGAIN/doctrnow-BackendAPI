import axios from 'axios';
export async function getPatientReport(hospitalId: string, filters: { from: string; to: string; consultationType?: string }) {
  const url = process.env.APPOINTMENT_SERVICE_URL?.replace(/\/+$/, '');
  const secret = process.env.INTERNAL_SERVICE_SECRET;
  if (!url || !secret) throw new Error('Patient report service configuration is missing');
  const { data } = await axios.post(`${url}/internal/patient-reports/summary`, { hospitalId, ...filters }, {
    headers: { 'x-internal-sig': secret }, timeout: 10000,
  });
  return data.data;
}
