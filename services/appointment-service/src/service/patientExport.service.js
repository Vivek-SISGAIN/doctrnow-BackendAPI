const ApiError = require("../utils/ApiError");

const EXPORT_LIMIT = 5000;
const PROFILE_BATCH_SIZE = 100;
const PARALLEL_BATCHES = 5;

const dateFormatter = new Intl.DateTimeFormat("en-GB", {
  day: "2-digit", month: "2-digit", year: "numeric", timeZone: "Asia/Dubai",
});

function formatDate(value) {
  const date = new Date(value ?? "");
  return Number.isNaN(date.getTime()) ? "" : dateFormatter.format(date);
}

function calculateAge(dateOfBirth) {
  const birth = new Date(dateOfBirth ?? "");
  if (Number.isNaN(birth.getTime())) return "";
  const today = new Date();
  const months = today.getMonth() - birth.getMonth();
  const hadBirthday = months > 0 || (months === 0 && today.getDate() >= birth.getDate());
  return today.getFullYear() - birth.getFullYear() - (hadBirthday ? 0 : 1);
}

// Keep in step with csvColumns in the hospital portal's src/lib/patientList.ts.
const COLUMNS = [
  ["ID", (p) => p.id],
  ["First Name", (p) => p.firstName],
  ["Last Name", (p) => p.lastName],
  ["Email", (p) => p.email],
  ["Mobile Number", (p) => p.mobileNumber],
  ["Gender", (p) => p.gender],
  ["Date of Birth", (p) => p.dateOfBirth],
  ["Age", (p) => calculateAge(p.dateOfBirth)],
  ["Emirates ID", (p) => p.emiratesId],
  ["Nationality", (p) => p.nationality],
  ["Blood Group", (p) => p.bloodGroup],
  ["Marital Status", (p) => p.maritalStatus],
  ["Last Visit", (p) => formatDate(p.lastVisit)],
  ["Created At", (p) => formatDate(p.createdAt)],
  ["Updated At", (p) => formatDate(p.updatedAt)],
];

// Selected directory columns deliberately exclude the legacy Last Visit value.
const DIRECTORY_FIELDS = [
  "id", "firstName", "lastName", "email", "mobileNumber", "gender",
  "dateOfBirth", "age", "emiratesId", "nationality", "bloodGroup",
  "maritalStatus", "createdAt", "updatedAt",
];
const DIRECTORY_COLUMNS = Object.fromEntries(DIRECTORY_FIELDS.map((field, index) => [
  field, COLUMNS[index < 12 ? index : index + 1],
]));
DIRECTORY_COLUMNS.createdAt = ["Profile Created At", (p) => formatDate(p.createdAt)];
DIRECTORY_COLUMNS.updatedAt = ["Profile Updated At", (p) => formatDate(p.updatedAt)];

function selectedColumns(fields) {
  if (fields === undefined) return COLUMNS; // Existing Patients page contract.
  if (!Array.isArray(fields) || !fields.length || fields.length > DIRECTORY_FIELDS.length ||
      new Set(fields).size !== fields.length ||
      fields.some((field) => !DIRECTORY_FIELDS.includes(field))) {
    throw ApiError.badRequest("Select valid, unique patient export columns.");
  }
  return fields.map((field) => DIRECTORY_COLUMNS[field]);
}

function csvField(value) {
  const text = String(value ?? "");
  // Stop spreadsheets running text as a formula. Plain phone numbers are safe.
  const isFormula = /^[\t\r\n]|^\s*[=+@-]/.test(text) && !/^\+\d+$/.test(text);
  return `"${(isFormula ? `'${text}` : text).replace(/"/g, '""')}"`;
}

function matchesFilters(profile, { search, startDate, endDate }) {
  if (startDate || endDate) {
    const created = new Date(profile.createdAt ?? "").getTime();
    if (Number.isNaN(created)) return false;
    if (startDate && created < new Date(startDate).getTime()) return false;
    if (endDate && created > new Date(endDate).getTime()) return false;
  }

  const term = search?.trim().toLowerCase();
  return !term || [
    `${profile.firstName || ""} ${profile.lastName || ""}`,
    profile.email,
    profile.emiratesId,
    profile.mobileNumber,
  ].some((value) => String(value ?? "").toLowerCase().includes(term));
}

/**
 * CSV of a hospital's patients, in the order of the patient list.
 * `patients` is [{ id, lastVisit }]; `findProfiles` returns profiles keyed by those ids.
 */
async function buildPatientCsv({ patients, filters, findProfiles, fields }) {
  const columns = selectedColumns(fields);
  if (patients.length > EXPORT_LIMIT) {
    throw ApiError.unprocessableEntity(
      `This hospital has more than ${EXPORT_LIMIT.toLocaleString("en-US")} patients, which is too many to export at once.`,
    );
  }

  const batches = [];
  for (let offset = 0; offset < patients.length; offset += PROFILE_BATCH_SIZE) {
    batches.push(patients.slice(offset, offset + PROFILE_BATCH_SIZE).map(({ id }) => id));
  }
  const profiles = {};
  for (let i = 0; i < batches.length; i += PARALLEL_BATCHES) {
    const loaded = await Promise.all(batches.slice(i, i + PARALLEL_BATCHES).map(findProfiles));
    Object.assign(profiles, ...loaded);
  }

  // Like the list, leave out patients whose profile no longer exists.
  const rows = patients
    .filter(({ id }) => profiles[id] && matchesFilters(profiles[id], filters))
    .map(({ id, lastVisit }) => ({ ...profiles[id], lastVisit: lastVisit ?? profiles[id].lastVisit }));
  if (rows.length === 0) {
    throw ApiError.unprocessableEntity("No patients match the applied filters.");
  }

  const lines = [
    columns.map(([header]) => header),
    ...rows.map((row) => columns.map(([, read]) => read(row))),
  ].map((fields) => fields.map(csvField).join(","));
  return "\uFEFF" + lines.join("\r\n") + "\r\n";
}

module.exports = { buildPatientCsv, DIRECTORY_FIELDS };
