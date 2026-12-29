const axios = require("axios");
const prisma = require("../prisma/prisma");

function neutralizeFormula(str) {
  if (/^[=+\-@\t\r]/.test(str)) {
    return `'${str}`;
  }
  return str;
}

function escapeCsvCell(value) {
  if (value === null || value === undefined) return "";
  let str = typeof value === "object" ? JSON.stringify(value) : String(value);
  str = neutralizeFormula(str);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function rowsToCsvSection(sectionTitle, columns, rows) {
  const lines = [`# ${sectionTitle}`];
  lines.push(columns.map(escapeCsvCell).join(","));
  for (const row of rows) {
    lines.push(columns.map((col) => escapeCsvCell(row?.[col])).join(","));
  }
  lines.push("");
  return lines.join("\r\n");
}

async function fetchJsonSafe(url, headers) {
  try {
    const res = await axios.get(url, { headers, timeout: 5000 });
    const payload = res.data?.data ?? res.data;
    if (Array.isArray(payload)) return payload;
    if (payload && Array.isArray(payload.items)) return payload.items;
    if (payload && Array.isArray(payload.transactions)) return payload.transactions;
    if (payload && Array.isArray(payload.consultations)) return payload.consultations;
    if (payload && Array.isArray(payload.appointments)) return payload.appointments;
    return payload ? [payload] : [];
  } catch (err) {
    console.warn(`[GDPR Export] Skipped ${url}:`, err.message);
    return [];
  }
}

async function collectPatientExportBundle(patient, { gatewayUrl, authHeader, internalKey }) {
  const headers = {
    ...(authHeader ? { Authorization: authHeader } : {}),
    ...(internalKey ? { "x-internal-service-key": internalKey, "x-internal-secret": internalKey } : {}),
  };

  const [familyMembers, appointments, consultations, prescriptions, documents, payments] =
    await Promise.all([
      prisma.familyMember.findMany({ where: { patientId: patient.id } }).catch(() => []),
      fetchJsonSafe(`${gatewayUrl}/appointments?patientId=${patient.id}&limit=500`, headers),
      fetchJsonSafe(`${gatewayUrl}/consultations/patient/${patient.id}?limit=500`, headers),
      fetchJsonSafe(`${gatewayUrl}/prescriptions/patient/${patient.id}?limit=500`, headers),
      fetchJsonSafe(`${gatewayUrl}/documents/patient/${patient.id}?limit=500`, headers),
      fetchJsonSafe(`${gatewayUrl}/payments/patient/${patient.id}?limit=500`, headers),
    ]);

  return {
    schemaVersion: "1.0",
    exportedAt: new Date().toISOString(),
    patient: {
      id: patient.id,
      mrn: patient.mrn,
      firstName: patient.firstName,
      lastName: patient.lastName,
      email: patient.email,
      mobileNumber: patient.mobileNumber,
      dateOfBirth: patient.dateOfBirth,
      gender: patient.gender,
      nationality: patient.nationality,
      emiratesId: patient.emiratesId,
      bloodGroup: patient.bloodGroup,
      maritalStatus: patient.maritalStatus,
      status: patient.status,
      createdAt: patient.createdAt,
    },
    familyMembers,
    appointments,
    consultations,
    prescriptions,
    documents,
    payments,
  };
}

function buildExportCsv(bundle) {
  const sections = [];
  sections.push(
    rowsToCsvSection(
      "PATIENT_PROFILE",
      [
        "id",
        "mrn",
        "firstName",
        "lastName",
        "email",
        "mobileNumber",
        "dateOfBirth",
        "gender",
        "nationality",
        "emiratesId",
        "bloodGroup",
        "status",
        "createdAt",
      ],
      [bundle.patient]
    )
  );
  sections.push(
    rowsToCsvSection(
      "FAMILY_MEMBERS",
      ["id", "firstName", "lastName", "relationshipType", "dateOfBirth", "gender", "nationality", "emiratesId"],
      bundle.familyMembers || []
    )
  );
  sections.push(
    rowsToCsvSection(
      "APPOINTMENTS",
      ["id", "doctorId", "hospitalId", "status", "paymentStatus", "consultationType", "reason", "createdAt"],
      bundle.appointments || []
    )
  );
  sections.push(
    rowsToCsvSection(
      "CONSULTATIONS",
      ["id", "appointmentId", "doctorId", "status", "type", "diagnosis", "followUp", "startedAt", "endedAt", "rating", "comment"],
      bundle.consultations || []
    )
  );
  sections.push(
    rowsToCsvSection(
      "PRESCRIPTIONS",
      ["id", "rxId", "appointmentId", "doctorId", "diagnosis", "lifecycle", "createdAt"],
      bundle.prescriptions || []
    )
  );
  sections.push(
    rowsToCsvSection(
      "DOCUMENTS",
      ["id", "name", "type", "description", "createdAt"],
      bundle.documents || []
    )
  );
  sections.push(
    rowsToCsvSection(
      "PAYMENTS",
      ["id", "appointmentId", "amount", "currency", "status", "createdAt"],
      bundle.payments || []
    )
  );

  return sections.join("\r\n");
}

module.exports = {
  collectPatientExportBundle,
  buildExportCsv,
  escapeCsvCell,
};
