const ApiError = require("./ApiError");

const hours = Number(process.env.INSURANCE_MIN_ADVANCE_HOURS?.trim() || 6);
if (!Number.isFinite(hours) || hours < 0 || hours > Number.MAX_SAFE_INTEGER / 3600000) {
  throw new Error("Invalid INSURANCE_MIN_ADVANCE_HOURS");
}

function insuranceEligibility(startTime) {
  const cutoff = startTime ? new Date(startTime).getTime() - hours * 3600000 : NaN;
  return {
    minimumHours: hours,
    cutoff: Number.isFinite(cutoff) ? cutoff : null,
    eligible: Date.now() <= cutoff,
  };
}

function checkInsuranceSlot(slot, policy) {
  if (policy?.paymentMode === "INSURANCE" && !insuranceEligibility(slot.startTime).eligible) {
    throw ApiError.badRequest("Insurance bookings require at least " + hours + " hours before the appointment.");
  }
}

module.exports = { insuranceEligibility, checkInsuranceSlot };
