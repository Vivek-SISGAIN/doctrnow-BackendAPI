import axios from 'axios';

type Metrics = {
  scheduled: number;
  completed: number;
  upcoming: number;
  cancelled: number;
  noShow: number;
  terminalTotal: number;
  completionRate: number | null;
};

type Profile = {
  doctorId: string;
  name: string;
  specialization: string | null;
  specializationKey: string | null;
  status: string;
};

type ActivityFilters = {
  from: string;
  to: string;
  doctorId?: string;
  specialization?: string;
};

export const doctorReportSortFields = [
  'name', 'specialization', 'status', 'scheduled', 'completed', 'upcoming', 'cancelled', 'noShow', 'completionRate',
] as const;

type RowFilters = ActivityFilters & {
  search?: string;
  status?: string;
  sortBy: typeof doctorReportSortFields[number];
  sortDir: 'asc' | 'desc';
};

type Pagination = { page: number; limit: number; total: number; totalPages: number };
type Activity = {
  timezone: string;
  asOf: string;
  range: { from: string; to: string; startAt: string; endBefore: string };
  granularity: 'day' | 'week' | 'month';
  metrics: Metrics;
  trend: { date: string; scheduled: number; completed: number }[];
  byDoctor: ({ doctorId: string } & Metrics)[];
};

const zeroMetrics: Metrics = {
  scheduled: 0, completed: 0, upcoming: 0, cancelled: 0, noShow: 0, terminalTotal: 0, completionRate: null,
};

async function internalPost<T>(service: 'PROFILE_SERVICE_URL' | 'APPOINTMENT_SERVICE_URL', path: string, body: object) {
  const url = process.env[service]?.replace(/\/$/, '');
  const secret = process.env.INTERNAL_SERVICE_SECRET;
  if (!url || !secret) throw new Error('Doctor report service configuration is missing');

  const { data } = await axios.post<{ data: T }>(`${url}/internal/doctor-reports${path}`, body, {
    headers: { 'x-internal-sig': secret },
    timeout: 5000,
  });
  return data.data;
}

function profiles(hospitalId: string, filters: Partial<Pick<RowFilters, 'doctorId' | 'specialization' | 'status' | 'search'>> = {}) {
  const { doctorId, specialization, status, search } = filters;
  return internalPost<Profile[]>('PROFILE_SERVICE_URL', '/profiles', { hospitalId, doctorId, specialization, status, search });
}

function appointments(hospitalId: string, { from, to }: ActivityFilters, includeTrend: boolean, doctorIds?: string[]) {
  return internalPost<Activity>('APPOINTMENT_SERVICE_URL', '/activity', { hospitalId, from, to, includeTrend, doctorIds });
}

export function getRoster(hospitalId: string) {
  return internalPost('PROFILE_SERVICE_URL', '/roster', { hospitalId });
}

export function getOptions(hospitalId: string, filters: { search?: string; specialization?: string; page: number }) {
  return internalPost<{ doctors: { id: string; label: string }[]; pagination: Pick<Pagination, 'page' | 'totalPages'> }>(
    'PROFILE_SERVICE_URL', '/options', { hospitalId, ...filters },
  );
}

export async function getActivity(hospitalId: string, filters: ActivityFilters) {
  const isFiltered = filters.doctorId !== undefined || filters.specialization !== undefined;
  const rosterRequest = profiles(hospitalId, filters);
  const activityRequest = isFiltered
    ? rosterRequest.then((roster) => appointments(hospitalId, filters, true, roster.map(({ doctorId }) => doctorId)))
    : appointments(hospitalId, filters, true);

  const [roster, { byDoctor, ...activity }] = await Promise.all([rosterRequest, activityRequest]);
  const currentProfiles = new Map(roster.map((profile) => [profile.doctorId, profile]));
  const specializations = new Map<string | null, { key: string | null; label: string | null; scheduled: number }>();
  for (const profile of roster) {
    if (!specializations.has(profile.specializationKey)) {
      specializations.set(profile.specializationKey, {
        key: profile.specializationKey,
        label: profile.specialization,
        scheduled: 0,
      });
    }
  }

  let outsideCurrentRosterScheduled = 0;
  for (const { doctorId, scheduled } of byDoctor) {
    const profile = currentProfiles.get(doctorId);
    if (profile) {
      specializations.get(profile.specializationKey)!.scheduled += scheduled;
    } else {
      outsideCurrentRosterScheduled += scheduled;
    }
  }

  return { ...activity, filters, specializations: [...specializations.values()], outsideCurrentRosterScheduled };
}

function compareValues(a: string | number, b: string | number) {
  return typeof a === 'number' && typeof b === 'number'
    ? a - b
    : String(a).localeCompare(String(b), undefined, { sensitivity: 'base' });
}

export async function getOrderedDoctorActivityRows(hospitalId: string, filters: RowFilters) {
  const roster = await profiles(hospitalId, filters);
  const { byDoctor, timezone, asOf, range } = await appointments(
    hospitalId, filters, false, roster.map(({ doctorId }) => doctorId),
  );
  const appointmentsByDoctor = new Map(byDoctor.map(({ doctorId, ...metrics }) => [doctorId, metrics]));
  const rows = roster.map(({ doctorId, name, specialization, status }) => ({
    doctorId, name, specialization, status, ...(appointmentsByDoctor.get(doctorId) ?? zeroMetrics),
  }));

  const { sortBy, sortDir } = filters;
  const direction = sortDir === 'asc' ? 1 : -1;
  rows.sort((left, right) => {
    const a = left[sortBy];
    const b = right[sortBy];
    if (a === null && b !== null) return 1;
    if (a !== null && b === null) return -1;
    const order = a !== null && b !== null ? direction * compareValues(a, b) : 0;
    return order || left.doctorId.localeCompare(right.doctorId);
  });

  return { timezone, asOf, range, filters, rows };
}

export async function getRows(hospitalId: string, { page, limit, ...filters }: RowFilters & Pick<Pagination, 'page' | 'limit'>) {
  const { rows, ...report } = await getOrderedDoctorActivityRows(hospitalId, filters);
  const start = (page - 1) * limit;
  return {
    ...report,
    rows: rows.slice(start, start + limit),
    pagination: { page, limit, total: rows.length, totalPages: Math.ceil(rows.length / limit) },
  };
}
