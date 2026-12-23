const axios = require("axios");
const ApiError = require("./ApiError");

/**
 * The hospital of a HOSPITAL_ADMIN who holds `moduleKey`, taken from their
 * HospitalAdmin record in profile-service. Never reads tenant headers.
 * Throws on refusal; answers 502 and returns null if the record can't be read.
 */
async function requireHospitalModule(req, res, moduleKey) {
  const userId = req.headers["x-user-id"];
  const forbidden = () => ApiError.forbidden("Not authorized for this module");
  if (req.headers["x-user-role"] !== "HOSPITAL_ADMIN" || !userId) throw forbidden();

  let admin;
  try {
    const response = await axios.get(
      `${process.env.PROFILE_SERVICE_URL}/api/hospital-admins/${encodeURIComponent(userId)}`,
      { headers: { "x-user-id": userId, "x-user-role": "HOSPITAL_ADMIN" }, timeout: 5000 },
    );
    admin = response.data?.data;
  } catch (err) {
    if (err.response?.status === 404 || err.response?.status === 403) throw forbidden();
    console.error("[hospital-access] Permission lookup failed:", err.message);
    res.status(502).json({ success: false, message: "Could not verify permissions." });
    return null;
  }

  // Same rule as the portal's usePermissions().
  const allowed = admin?.userId === userId && admin.hospitalId &&
    (admin.subRole === "MASTER_ADMIN" || admin.permissions?.includes(moduleKey));
  if (!allowed) throw forbidden();
  return admin.hospitalId;
}

module.exports = { requireHospitalModule };
