function escapeIcsText(value) {
  return String(value || "")
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r?\n/g, "\\n");
}

function formatIcsUtc(dateInput) {
  const date = new Date(dateInput);
  if (Number.isNaN(date.getTime())) return null;
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${date.getUTCFullYear()}` +
    `${pad(date.getUTCMonth() + 1)}` +
    `${pad(date.getUTCDate())}T` +
    `${pad(date.getUTCHours())}` +
    `${pad(date.getUTCMinutes())}` +
    `${pad(date.getUTCSeconds())}Z`
  );
}

function buildAppointmentIcs(appointment, doctor = null) {
  const startRaw = appointment?.slot?.startTime || appointment?.startTime;
  const endRaw = appointment?.slot?.endTime || appointment?.endTime;
  const dtStart = formatIcsUtc(startRaw);
  const dtEnd =
    formatIcsUtc(endRaw) ||
    (startRaw ? formatIcsUtc(new Date(new Date(startRaw).getTime() + 30 * 60000)) : null);
  const dtStamp = formatIcsUtc(new Date());

  if (!dtStart || !dtEnd) {
    throw new Error("Appointment does not have valid start/end times for calendar export");
  }

  const doctorName = doctor?.fullName
    ? `Dr. ${doctor.fullName.replace(/^Dr\.?\s*/i, "")}`
    : "DoctorNow Specialist";
  const specialty = doctor?.primarySpecialization ? ` (${doctor.primarySpecialization})` : "";
  const consultationType = appointment?.consultationType || "VIDEO";
  const summary = `DoctorNow Consultation - ${doctorName}${specialty}`;
  const descriptionLines = [
    `Appointment ID: ${appointment.id}`,
    `Doctor: ${doctorName}${specialty}`,
    `Type: ${consultationType} Consultation`,
    appointment?.reason ? `Reason: ${appointment.reason}` : null,
    "Please join via the DoctorNow Patient Portal 5 minutes before your scheduled time.",
  ].filter(Boolean);

  const statusMap = {
    CANCELLED: "CANCELLED",
    CONFIRMED: "CONFIRMED",
    COMPLETED: "CONFIRMED",
  };
  const icsStatus = statusMap[appointment?.status] || "TENTATIVE";

  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//DoctorNow//Teleconsultation//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    "BEGIN:VEVENT",
    `UID:appointment-${appointment.id}@doctrnow.com`,
    `DTSTAMP:${dtStamp}`,
    `DTSTART:${dtStart}`,
    `DTEND:${dtEnd}`,
    `SUMMARY:${escapeIcsText(summary)}`,
    `DESCRIPTION:${escapeIcsText(descriptionLines.join("\n"))}`,
    `LOCATION:${escapeIcsText("DoctorNow Virtual Clinic")}`,
    `STATUS:${icsStatus}`,
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
}

module.exports = { buildAppointmentIcs };
