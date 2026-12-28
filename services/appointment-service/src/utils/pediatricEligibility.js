/**
 * Pediatric (<18) vs Adult (>=18) booking eligibility helpers.
 * FSD rule: Patients under 18 can only book appointments with pediatric specialists.
 */

function calculateAgeYears(dateOfBirth, referenceDate = new Date()) {
  if (!dateOfBirth) return null;
  const dob = new Date(dateOfBirth);
  if (Number.isNaN(dob.getTime())) return null;

  let age = referenceDate.getFullYear() - dob.getFullYear();
  const monthDiff = referenceDate.getMonth() - dob.getMonth();
  if (monthDiff < 0 || (monthDiff === 0 && referenceDate.getDate() < dob.getDate())) {
    age -= 1;
  }
  return age;
}

function isPediatricSpecialty(doctor) {
  if (!doctor) return false;
  const fields = [
    doctor.primarySpecialization,
    doctor.department,
    ...(Array.isArray(doctor.specializations) ? doctor.specializations : [doctor.specializations]),
    ...(Array.isArray(doctor.subSpecializations) ? doctor.subSpecializations : [doctor.subSpecializations]),
  ];

  const combined = fields
    .filter((v) => typeof v === "string" && v.trim().length > 0)
    .join(" ")
    .toLowerCase();

  return /\b(pediatric|paediatric|pediatrics|paediatrics|neonatology|neonatal|child\s+health)\b/i.test(
    combined,
  );
}

module.exports = {
  calculateAgeYears,
  isPediatricSpecialty,
};
