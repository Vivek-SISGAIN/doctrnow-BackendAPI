import { AuditLog } from '../models/AuditLog';

// Recorded action -> activity type, grouped by the portal module that may see it.
const ACTIONS: Record<'consultations' | 'doctors', Record<string, string>> = {
  consultations: {
    'Appointment Created': 'APPOINTMENT_BOOKED',
    'Appointment Cancelled': 'APPOINTMENT_CANCELLED',
    'Appointment Rescheduled': 'APPOINTMENT_RESCHEDULED',
    'Appointment Completed': 'APPOINTMENT_COMPLETED',
    'Appointment Marked No-Show': 'APPOINTMENT_NO_SHOW',
  },
  doctors: {
    'Doctor Created': 'DOCTOR_ADDED',
    'Doctor Assigned': 'DOCTOR_ASSIGNED',
    'Doctor Status Changed': 'DOCTOR_STATUS_CHANGED',
  },
};

export type Module = keyof typeof ACTIONS;
export const MODULES = Object.keys(ACTIONS) as Module[];

export interface Activity {
  id: string;
  type: string;
  occurredAt: string;
  entityId: string | null;
  name: string | null;
}

// Builds each entry field by field: audit records hold whole patient and doctor profiles.
const toActivity = (log: any, types: Record<string, string>): Activity => {
  const doctor = log.actionPerformed.startsWith('Doctor');
  let type = types[log.actionPerformed];
  if (type === 'DOCTOR_STATUS_CHANGED') {
    if (log.statusChange?.to === 'ACTIVE') type = 'DOCTOR_ACTIVATED';
    if (log.statusChange?.to === 'INACTIVE') type = 'DOCTOR_DEACTIVATED';
  }
  return {
    id: `audit:${log.eventId}`,
    type,
    occurredAt: log.timestamp,
    entityId:
      (doctor ? log.metadata?.doctorId ?? log.newValue?.doctorId : log.metadata?.appointmentId) ?? null,
    name: doctor
      ? log.metadata?.doctorName ?? log.newValue?.fullName ?? log.newValue?.doctorName ?? null
      : null,
  };
};

/** Newest recorded appointment and doctor events of one hospital. */
export async function findRecentActivity(
  hospitalId: string,
  modules: Module[],
  limit: number,
): Promise<Activity[]> {
  // An empty filter must never widen the query to every hospital.
  if (!hospitalId) throw new Error('hospitalId is required');
  const types: Record<string, string> = Object.assign({}, ...modules.map((m) => ACTIONS[m]));
  if (Object.keys(types).length === 0) return [];

  const logs = await AuditLog.find({ hospitalId, actionPerformed: { $in: Object.keys(types) } })
    .select(
      'eventId timestamp actionPerformed statusChange.to metadata.doctorId metadata.doctorName ' +
        'metadata.appointmentId newValue.doctorId newValue.doctorName newValue.fullName',
    )
    .sort({ timestamp: -1, eventId: 1 })
    .limit(limit)
    .lean()
    .exec();

  return logs.map((log) => toActivity(log, types));
}
