import { getOrderedDoctorActivityRows } from './doctorReport.service';
import { serializeCsv } from '../utils/csv';

const columns = [
  'Doctor', 'Specialization', 'Current doctor status', 'Scheduled appointments',
  'Completed appointments', 'Upcoming appointments', 'Cancelled appointments (retained records)',
  'No-show appointments', 'Completion rate (%)', 'Terminal outcomes',
];

const statuses: Record<string, string> = {
  ACTIVE: 'Active',
  INACTIVE: 'Inactive',
  ON_LEAVE: 'On leave',
  PENDING: 'Pending',
};

export async function exportDoctorActivity(
  hospitalId: string,
  filters: Parameters<typeof getOrderedDoctorActivityRows>[1],
) {
  const { rows } = await getOrderedDoctorActivityRows(hospitalId, filters);
  return serializeCsv([columns, ...rows.map((row) => [
    row.name,
    row.specialization ?? 'Unspecified',
    statuses[row.status] ?? row.status,
    String(row.scheduled),
    String(row.completed),
    String(row.upcoming),
    String(row.cancelled),
    String(row.noShow),
    row.completionRate === null ? '' : (row.completionRate * 100).toFixed(1),
    String(row.terminalTotal),
  ])]);
}
