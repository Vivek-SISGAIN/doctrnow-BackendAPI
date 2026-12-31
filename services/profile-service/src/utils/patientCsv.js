const dateFormatter = new Intl.DateTimeFormat('en-GB', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  timeZone: 'Asia/Dubai',
});

function formatPatientDate(value) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : dateFormatter.format(date);
}

function calculateAge(dateOfBirth) {
  if (!dateOfBirth) return '';
  const today = new Date();
  const birthDate = new Date(dateOfBirth);
  if (Number.isNaN(birthDate.getTime())) return '';
  const monthDiff = today.getMonth() - birthDate.getMonth();
  const hadBirthday =
    monthDiff > 0 || (monthDiff === 0 && today.getDate() >= birthDate.getDate());
  return today.getFullYear() - birthDate.getFullYear() - (hadBirthday ? 0 : 1);
}

function csvField(value) {
  const text = String(value ?? '');
  // Neutralize spreadsheet formula injection while allowing plain phone numbers (+971...).
  const isFormula = /^[\t\r\n]|^\s*[=+@-]/.test(text) && !/^\+\d+$/.test(text);
  return `"${(isFormula ? `'${text}` : text).replace(/"/g, '""')}"`;
}

const csvColumns = [
  ['ID', (p) => p.id],
  ['First Name', (p) => p.firstName],
  ['Last Name', (p) => p.lastName],
  ['Email', (p) => p.email],
  ['Mobile Number', (p) => p.mobileNumber],
  ['Gender', (p) => p.gender],
  ['Date of Birth', (p) => formatPatientDate(p.dateOfBirth)],
  ['Age', (p) => calculateAge(p.dateOfBirth)],
  ['Emirates ID', (p) => p.emiratesId],
  ['Nationality', (p) => p.nationality],
  ['Blood Group', (p) => p.bloodGroup],
  ['Marital Status', (p) => p.maritalStatus],
  ['Status', (p) => p.status ?? 'ACTIVE'],
  ['Last Visit', (p) => formatPatientDate(p.lastVisit)],
  ['Created At', (p) => formatPatientDate(p.createdAt)],
  ['Updated At', (p) => formatPatientDate(p.updatedAt)],
];

function buildPatientsCsv(patients = []) {
  const rows = [
    csvColumns.map(([header]) => header),
    ...patients.map((patient) => csvColumns.map(([, read]) => read(patient))),
  ];
  return `${rows.map((row) => row.map(csvField).join(',')).join('\r\n')}\r\n`;
}

module.exports = {
  buildPatientsCsv,
};
