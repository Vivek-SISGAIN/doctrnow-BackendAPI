'use strict';

const axios = require('axios');
const { requireHospitalAdmin } = require('./roleGuards');

/**
 * The HospitalAdmin record of this tenant's caller, as { hospitalId, has(moduleKey) }.
 * Sends the error response and returns null otherwise.
 */
async function requireHospitalAdminRecord(req, res) {
  const auth = requireHospitalAdmin(req, res);
  if (!auth) return null;

  const userId = req.headers['x-user-id'];
  const forbidden = () => {
    res.status(403).json({ success: false, message: 'Not authorized for this module.' });
    return null;
  };
  if (!userId) return forbidden();

  let admin;
  try {
    const response = await axios.get(
      `${process.env.PROFILE_SERVICE_URL}/api/hospital-admins/${encodeURIComponent(userId)}`,
      { headers: { 'x-user-id': userId, 'x-user-role': 'HOSPITAL_ADMIN' }, timeout: 5000 }
    );
    admin = response.data?.data;
  } catch (err) {
    if (err.response?.status === 404 || err.response?.status === 403) return forbidden();
    console.error('[permissions] Lookup failed:', err.message);
    res.status(502).json({ success: false, message: 'Could not verify permissions.' });
    return null;
  }

  // Same rule as the portal's usePermissions().
  if (admin?.userId !== userId || admin.hospitalId !== auth.hospitalId) return forbidden();
  return {
    hospitalId: auth.hospitalId,
    has: (moduleKey) => admin.subRole === 'MASTER_ADMIN' || Boolean(admin.permissions?.includes(moduleKey)),
  };
}

/** As above, and the caller must hold `moduleKey`. */
async function requireHospitalModule(req, res, moduleKey) {
  const admin = await requireHospitalAdminRecord(req, res);
  if (!admin) return null;
  if (!admin.has(moduleKey)) {
    res.status(403).json({ success: false, message: 'Not authorized for this module.' });
    return null;
  }
  return { hospitalId: admin.hospitalId };
}

module.exports = { requireHospitalAdminRecord, requireHospitalModule };
