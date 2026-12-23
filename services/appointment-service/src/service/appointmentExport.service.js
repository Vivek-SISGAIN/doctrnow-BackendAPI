const ApiError = require("../utils/ApiError");

const EXPORT_LIMIT = 5000;
const PROFILE_BATCH_SIZE = 100;
const HEADERS = [
  "Appointment ID", "Start", "End", "Patient", "Patient ID", "Doctor",
  "Doctor ID", "Specialization", "Consultation Type", "Status",
  "Payment Status", "Reason", "Created At",
];

function csvField(value) {
  const text = value instanceof Date ? value.toISOString() : String(value ?? "");
  const safeText = /^[\t\r\n]|^\s*[=+@-]/.test(text) ? "'" + text : text;
  return '"' + safeText.replace(/"/g, '""') + '"';
}

async function buildAppointmentCsv({ findRows, findPatients, findDoctors, appointmentIds }) {
  const rows = await findRows(EXPORT_LIMIT + 1);
  if (rows.length > EXPORT_LIMIT) {
    throw ApiError.unprocessableEntity(
      `More than ${EXPORT_LIMIT.toLocaleString("en-US")} appointments match. Narrow your filters and try again.`,
    );
  }

  let appointments = rows;
  if (appointmentIds) {
    const byId = new Map(rows.map((appointment) => [appointment.id, appointment]));
    appointments = appointmentIds.map((id) => byId.get(id));
    if (appointments.some((appointment) => !appointment)) {
      throw ApiError.conflict("The loaded appointments changed. Refresh the list and try again.");
    }
  }

  const lines = [HEADERS.map(csvField).join(",")];
  for (let offset = 0; offset < appointments.length; offset += PROFILE_BATCH_SIZE) {
    const batch = appointments.slice(offset, offset + PROFILE_BATCH_SIZE);
    const [patients, doctors] = await Promise.all([
      findPatients([...new Set(batch.map((row) => row.patientId))]),
      findDoctors([...new Set(batch.map((row) => row.doctorId))]),
    ]);

    for (const row of batch) {
      const patient = patients[row.patientId];
      const doctor = doctors[row.doctorId];
      const patientName = [patient?.firstName, patient?.lastName].filter(Boolean).join(" ");
      lines.push([
        row.id, row.slot?.startTime, row.slot?.endTime, patientName, row.patientId,
        doctor?.fullName, row.doctorId, doctor?.primarySpecialization,
        row.consultationType, row.status, row.paymentStatus,
        row.cancellationReason || row.reason || row.notes, row.createdAt,
      ].map(csvField).join(","));
    }
  }

  return "\uFEFF" + lines.join("\r\n") + "\r\n";
}

module.exports = { buildAppointmentCsv };
