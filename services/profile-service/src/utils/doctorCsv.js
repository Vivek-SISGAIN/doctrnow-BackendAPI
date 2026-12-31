const dateFormatter = new Intl.DateTimeFormat('en-GB', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  timeZone: 'Asia/Dubai',
});

function formatDoctorDate(value) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : dateFormatter.format(date);
}

function csvField(value) {
  const text = String(value ?? '');
  // Neutralize spreadsheet formula injection while allowing plain phone numbers (+971...).
  const isFormula = /^[\t\r\n]|^\s*[=+@-]/.test(text) && !/^\+\d+$/.test(text);
  return `"${(isFormula ? `'${text}` : text).replace(/"/g, '""')}"`;
}

const csvColumns = [
  ['ID', (d) => d.id],
  ['Full Name', (d) => d.fullName],
  ['Email', (d) => d.email],
  ['Mobile', (d) => d.mobile],
  ['Gender', (d) => d.gender],
  ['Nationality', (d) => d.nationality],
  ['Emirates ID', (d) => d.emiratesId],
  ['Primary Specialization', (d) => d.primarySpecialization],
  ['Sub Specialization', (d) => d.subSpecialization],
  ['License Number', (d) => d.licenseNumber],
  ['License Type', (d) => d.licenseType],
  ['License Expiry', (d) => formatDoctorDate(d.licenseExpiry)],
  ['Years of Experience', (d) => d.yearsOfExperience ?? ''],
  ['Availability Status', (d) => d.availabilityStatus],
  ['Status', (d) => d.status],
  ['Video Consultation Fee', (d) => d.videoConsultationFee ?? ''],
  ['Phone Consultation Fee', (d) => d.phoneConsultationFee ?? ''],
  ['Follow-up Fee', (d) => d.followUpFee ?? ''],
  ['Average Rating', (d) => Number(d.rating?.averageRating ?? 0).toFixed(1)],
  ['Total Reviews', (d) => Number(d.rating?.totalReviews ?? 0)],
  ['Services Count', (d) => (Array.isArray(d.servicesOffered) ? d.servicesOffered.length : 0)],
  ['Hospital ID', (d) => d.hospitalId],
  ['Created At', (d) => formatDoctorDate(d.createdAt)],
  ['Updated At', (d) => formatDoctorDate(d.updatedAt)],
];

function buildDoctorsCsv(doctors = []) {
  const rows = [
    csvColumns.map(([header]) => header),
    ...doctors.map((doctor) => csvColumns.map(([, read]) => read(doctor))),
  ];
  return `${rows.map((row) => row.map(csvField).join(',')).join('\r\n')}\r\n`;
}

module.exports = {
  buildDoctorsCsv,
};
