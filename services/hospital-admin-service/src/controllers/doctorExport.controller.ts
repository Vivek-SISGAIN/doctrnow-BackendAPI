import axios from 'axios';
import { Request, Response } from 'express';
import Joi from 'joi';
import { serializeCsv } from '../utils/csv';
import { getDoctorReportsCaller, resolveDoctorReportsHospital } from '../services/doctorReportsAccess';

type Hours = { startTime?: string; endTime?: string };
type DaySchedule = Hours & { enabled?: boolean; from?: string; to?: string; slots?: Hours[] };
type Doctor = {
  id: string;
  fullName: string;
  primarySpecialization: string;
  availabilityStatus: 'ONLINE' | 'OFFLINE' | 'BUSY';
  schedule?: Record<string, DaySchedule | null>;
  email?: string;
  mobile?: string;
  gender?: string;
  nationality?: string;
  subSpecialization?: string | null;
  licenseNumber?: string;
  licenseType?: string;
  licenseExpiry?: string;
  yearsOfExperience?: number;
  medicalDegree?: string;
  university?: string;
  educationDetails?: unknown;
  experienceDetails?: unknown;
  languagesSpoken?: string[];
  servicesOffered?: string[];
  certifications?: string[];
  professionalMemberships?: string[];
  professionalBio?: string;
  videoConsultationFee?: string | number;
  phoneConsultationFee?: string | number;
  followUpFee?: string | number;
};

const statuses = { ONLINE: 'Online', OFFLINE: 'Offline', BUSY: 'Busy' };
const weekdays = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const dubaiDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Dubai', year: 'numeric', month: '2-digit', day: '2-digit',
});

function scheduledHours(schedule: Doctor['schedule']): string {
  const days = new Map(Object.entries(schedule ?? {}).map(([day, hours]) => [day.toLowerCase(), hours]));
  return weekdays.flatMap((weekday) => {
    const day = days.get(weekday.toLowerCase());
    if (!day || day.enabled === false) return [];
    const blocks = Array.isArray(day.slots) && day.slots.length ? day.slots : [{
      startTime: day.from ?? day.startTime,
      endTime: day.to ?? day.endTime,
    }];
    const hours = blocks.flatMap((block) =>
      typeof block?.startTime === 'string' && block.startTime &&
      typeof block.endTime === 'string' && block.endTime
        ? [`${block.startTime.slice(0, 5)}–${block.endTime.slice(0, 5)}`]
        : []);
    return hours.length ? [`${weekday} ${hours.join(', ')}`] : [];
  }).join('; ');
}

function singleColumn(header: string, value: (doctor: Doctor) => string | number | null | undefined) {
  return { headers: [header], values: (doctor: Doctor) => [String(value(doctor) ?? '')] };
}

function licenseDate(value?: string): string {
  if (!value) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : dubaiDate.format(date);
}

function savedEntries(value: unknown): unknown[] {
  let saved = value;
  if (typeof saved === 'string') {
    try {
      saved = JSON.parse(saved);
    } catch {
      // Older profiles can store free text.
    }
  }
  if (Array.isArray(saved)) return saved;
  return saved == null ? [] : [saved];
}

function fieldText(value: unknown): string {
  if (typeof value === 'number') return String(value);
  return typeof value === 'string' ? value.trim() : '';
}

function formatEntries(value: unknown, keys: string[]): string {
  return savedEntries(value).map((entry) => {
    if (!entry || typeof entry !== 'object') return fieldText(entry);
    const record = entry as Record<string, unknown>;
    return keys.map((key) => fieldText(record[key])).filter(Boolean).join(', ');
  }).filter(Boolean).join('; ');
}

function educationSummary(doctor: Doctor): string {
  const details = formatEntries(doctor.educationDetails, [
    'degreeType', 'specialization', 'universityName', 'universityCountry', 'completionYear',
  ]);
  if (details) return details;

  const degrees = savedEntries(doctor.medicalDegree);
  const universities = savedEntries(doctor.university);
  return Array.from({ length: Math.max(degrees.length, universities.length) }, (_, index) =>
    [fieldText(degrees[index]), fieldText(universities[index])].filter(Boolean).join(', '),
  ).filter(Boolean).join('; ');
}

function listSummary(values?: string[]): string {
  return values?.map(fieldText).filter(Boolean).join('; ') ?? '';
}

const columns = {
  name: singleColumn('Name', (doctor) => doctor.fullName),
  specialization: singleColumn('Specialization', (doctor) => doctor.primarySpecialization),
  availability: {
    headers: ['Current Status', 'Scheduled Hours (Dubai time)'],
    values: ({ availabilityStatus, schedule }: Doctor) => [statuses[availabilityStatus] ?? '', scheduledHours(schedule)],
  },
  email: singleColumn('Email', (doctor) => doctor.email),
  mobile: singleColumn('Mobile Number', (doctor) => doctor.mobile),
  gender: singleColumn('Gender', (doctor) => doctor.gender),
  nationality: singleColumn('Nationality', (doctor) => doctor.nationality),
  subSpecialization: singleColumn('Subspecialization', (doctor) => doctor.subSpecialization),
  licenseNumber: singleColumn('License Number', (doctor) => doctor.licenseNumber),
  licenseType: singleColumn('License Type', (doctor) => doctor.licenseType),
  licenseExpiry: singleColumn('License Expiry', (doctor) => licenseDate(doctor.licenseExpiry)),
  yearsOfExperience: singleColumn('Years of Experience', (doctor) => doctor.yearsOfExperience),
  education: singleColumn('Education', educationSummary),
  workHistory: singleColumn('Work History', (doctor) => formatEntries(doctor.experienceDetails, [
    'role', 'facilityName', 'facilityType', 'city', 'country',
  ])),
  languages: singleColumn('Languages', (doctor) => listSummary(doctor.languagesSpoken)),
  services: singleColumn('Services', (doctor) => listSummary(doctor.servicesOffered)),
  certifications: singleColumn('Certifications', (doctor) => listSummary(doctor.certifications)),
  memberships: singleColumn('Memberships', (doctor) => listSummary(doctor.professionalMemberships)),
  bio: singleColumn('Professional Bio', (doctor) => doctor.professionalBio),
  videoConsultationFee: singleColumn('Video Consultation Fee (AED)', (doctor) => doctor.videoConsultationFee),
  phoneConsultationFee: singleColumn('Phone Consultation Fee (AED)', (doctor) => doctor.phoneConsultationFee),
  followUpFee: singleColumn('Follow-up Consultation Fee (AED)', (doctor) => doctor.followUpFee),
};

type Field = keyof typeof columns;

const exportSchema = Joi.object({
  fields: Joi.array().items(Joi.string().valid(...Object.keys(columns))).min(1).unique().required(),
}).required();

export async function exportDoctors(req: Request, res: Response): Promise<void> {
  const caller = getDoctorReportsCaller(req);
  if (!caller) {
    res.status(403).json({ success: false, message: 'Not authorized to export doctor reports.' });
    return;
  }

  const { error, value } = exportSchema.validate(req.body);
  if (error) {
    res.status(400).json({ success: false, message: error.message });
    return;
  }

  const apiBase = process.env.API_BASE_URL?.replace(/\/$/, '');
  const profilesUrl = `${apiBase}/api/v1/profiles`;
  const options = { headers: { Authorization: caller.authorization }, timeout: 5000 };
  const selectedColumns = (value.fields as Field[]).map((field) => columns[field]);
  const rows = [selectedColumns.flatMap(({ headers }) => headers)];

  try {
    const hospitalId = await resolveDoctorReportsHospital(caller);
    if (!hospitalId) {
      res.status(403).json({ success: false, message: 'Not authorized to export doctor reports.' });
      return;
    }

    const doctorsUrl = `${profilesUrl}/doctors/hospital/${encodeURIComponent(hospitalId)}`;
    const exportedIds = new Set<string>();
    const limit = 100;
    let total = 0;
    for (let page = 1; page === 1 || exportedIds.size < total; page++) {
      const { data } = await axios.get<{ data: Doctor[]; pagination: { total: number } }>(
        doctorsUrl, { ...options, params: { page, limit, sortBy: 'name' } },
      );
      if (page === 1) total = data.pagination.total;
      const expected = Math.min(limit, total - exportedIds.size);
      if (total !== data.pagination.total || data.data.length !== expected) {
        throw new Error('Doctor list changed during export');
      }
      for (const doctor of data.data) {
        if (!doctor.id || exportedIds.has(doctor.id)) throw new Error('Doctor list changed during export');
        exportedIds.add(doctor.id);
        rows.push(selectedColumns.flatMap((column) => column.values(doctor)));
      }
    }
  } catch (error) {
    const upstreamStatus = axios.isAxiosError(error) ? error.response?.status : undefined;
    if (upstreamStatus === 401 || upstreamStatus === 403 || upstreamStatus === 404) {
      res.status(403).json({ success: false, message: 'Not authorized to export doctor reports.' });
      return;
    }
    res.status(502).json({ success: false, message: 'Could not export doctor reports. Try again.' });
    return;
  }

  res.set('Cache-Control', 'no-store').attachment('doctor-report.csv').type('text/csv').send(serializeCsv(rows));
}
