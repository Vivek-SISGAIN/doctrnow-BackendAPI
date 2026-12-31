const patientService = require('../service/patient.service');
const doctorService = require('../service/doctor.service');
const familyMemberService = require('../service/familyMember.service');
const ApiError = require('../utils/ApiError');
const asyncHandler = require('../utils/asyncHandler');
const { publishAuditEvent, extractActor } = require('../utils/auditPublisher');
const { collectPatientExportBundle, buildExportCsv } = require('../utils/gdprExport');
const { buildPatientsCsv } = require('../utils/patientCsv');
const axios = require('axios');

const getAllPatients = asyncHandler(async (req, res) => {
  const {
    search,
    gender,
    bloodGroup,
    maritalStatus,
    riskCategory,
    patientType,
    followUpStatus,
    status,
    nationality,
    startDate,
    endDate,
    page = 1,
    limit = 20,
    sortBy = 'recent',
    doctorId
  } = req.query;

  if (startDate && endDate && new Date(startDate) > new Date(endDate)) {
    throw ApiError.badRequest('Start date must be on or before end date.');
  }

  let effectiveDoctorId = doctorId;
  const userRole = req.headers['x-user-role'];
  const userId = req.headers['x-user-id'];

  if (userRole === 'DOCTOR' && userId) {
    const doctor = await doctorService.findByIdOrUserId(userId);
    if (doctor) {
      effectiveDoctorId = doctor.id;
    }
  }

  let ids = [];
  if (effectiveDoctorId) {
    try {
      const response = await axios.get(`${process.env.API_BASE_URL}/consultations/doctors/${effectiveDoctorId}/patients`, {
        headers: {
          'x-internal-secret': process.env.INTERNAL_SERVICE_SECRET
        }
      });
      ids = response.data?.data || [];
      if (ids.length === 0) {
        return res.status(200).json({
          success: true,
          data: [],
          pagination: { page: parseInt(page, 10), limit: parseInt(limit, 10), total: 0, totalPages: 0 }
        });
      }
    } catch (err) {
      console.error('Failed to fetch patient IDs from consultation service:', err.message);
    }
  }

  const result = await patientService.findAll(
    { search, gender, bloodGroup, maritalStatus, riskCategory, patientType, followUpStatus, status, nationality, ids, startDate, endDate },
    { page: parseInt(page, 10), limit: parseInt(limit, 10) },
    sortBy
  );


  // Merge status into each patient and resolve S3 URLs
  const patients = await Promise.all(result.patients.map(async (p) => {
    const patientObj = { ...p };
    if (patientObj.profileImage) {
      patientObj.profileImage = await getPresignedS3Url(patientObj.profileImage) || patientObj.profileImage;
    }
    return patientObj;
  }));

  res.status(200).json({
    success: true,
    data: patients,
    pagination: {
      page: result.pagination.page,
      limit: result.pagination.limit,
      total: result.pagination.total,
      totalPages: result.pagination.totalPages
    }
  });
});

const getPatientById = asyncHandler(async (req, res) => {
  const { id } = req.params;

  const patient = await patientService.findById(id);

  if (!patient) {
    throw ApiError.notFound('Patient not found');
  }

  if (patient.profileImage) {
    patient.profileImage = await getPresignedS3Url(patient.profileImage) || patient.profileImage;
  }

  res.status(200).json({
    success: true,
    data: patient
  });
});

/**
 * Get current patient profile by userId (from X-User-ID set by gateway)
 */
const getCurrentPatient = asyncHandler(async (req, res) => {
  const userId = req.headers['x-user-id'];
  if (!userId) {
    throw ApiError.unauthorized('User ID required');
  }

  const patient = await patientService.findByUserId(userId);
  if (!patient) {
    throw ApiError.notFound('Patient profile not found');
  }

  if (patient.profileImage) {
    patient.profileImage = await getPresignedS3Url(patient.profileImage) || patient.profileImage;
  }

  const authHeader = req.headers.authorization;
  let appointments = 0;
  let doctorsConsulted = 0;
  let documents = 0;

  if (authHeader) {
    try {
      const [appointmentsRes, doctorsRes, documentsRes] = await Promise.allSettled([
        axios.get(`${process.env.API_BASE_URL}/appointments?patientId=${patient.id}&limit=1`, {
          headers: { Authorization: authHeader }
        }),
        axios.get(`${process.env.API_BASE_URL}/appointments/${patient.id}/previously-consulted-doctors`, {
          headers: { Authorization: authHeader }
        }),
        axios.get(`${process.env.API_BASE_URL}/documents/patient/${patient.id}?limit=1`, {
          headers: { Authorization: authHeader }
        })
      ]);

      if (appointmentsRes.status === 'fulfilled') {
        appointments = appointmentsRes.value.data?.pagination?.total || 0;
      }
      if (doctorsRes.status === 'fulfilled') {
        doctorsConsulted = doctorsRes.value.data?.data?.length || 0;
      }
      if (documentsRes.status === 'fulfilled') {
        documents = documentsRes.value.data?.pagination?.total || 0;
      }
    } catch (error) {
      console.error('Error fetching profile counts:', error.message);
    }
  }

  res.status(200).json({
    success: true,
    data: {
      ...patient,
      profileCount: {
        appointments,
        doctorsConsulted,
        documents
      }
    }
  });
});

/**
 * Create patient profile for current user (POST /api/patients/me).
 * Used after registration when user completes profile-setup.
 * Requires X-User-ID from gateway.
 */
const createCurrentPatient = asyncHandler(async (req, res) => {
  const userId = req.headers['x-user-id'];
  if (!userId) {
    throw ApiError.unauthorized('User ID required');
  }

  const conflict = await patientService.findByUniqueFields({
    email: req.body.email,
    mobileNumber: req.body.mobileNumber,
    emiratesId: req.body.emiratesId
  });
  if (conflict) {
    if (conflict.email === req.body.email) {
      throw ApiError.conflict('Email already in use');
    }
    if (conflict.mobileNumber === req.body.mobileNumber) {
      throw ApiError.conflict('Mobile number already in use');
    }
    if (conflict.emiratesId === req.body.emiratesId) {
      throw ApiError.conflict('Emirates ID already in use');
    }
  }

  const familyConflict = await familyMemberService.findByEmiratesId(req.body.emiratesId);
  if (familyConflict) {
    throw ApiError.conflict('Emirates ID already in use');
  }

  const patient = await patientService.createForUser(userId, req.body);
  const actor = extractActor(req);
  const hospitalId = actor.hospitalId || req.headers['x-hospital-id'] || req.body.hospitalId || null;

  publishAuditEvent({
    hospitalId,
    entityType: 'PATIENT',
    actionPerformed: 'Patient Created',
    actionType: 'DATA_CHANGE',
    performedByUserId: actor.userId,
    performedByRole: actor.userRole,
    userId: actor.userId,
    userRole: actor.userRole,
    previousValue: null,
    newValue: patient,
    remarks: `Patient ${patient.firstName || ''} ${patient.lastName || ''}`.trim() + ' profile created',
    path: `/profiles/patients/${patient.id}`,
    method: 'POST',
    metadata: {
      patientId: patient.id,
      patientName: `${patient.firstName || ''} ${patient.lastName || ''}`.trim(),
      email: patient.email,
    },
  });

  res.status(201).json({
    success: true,
    message: 'Patient profile created successfully',
    data: patient
  });
});

const updatePatient = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { mobileNumber, email, emiratesId } = req.body;

  const patient = await patientService.findById(id);

  if (!patient) {
    throw ApiError.notFound('Patient not found');
  }

  // Check for conflicts if updating unique fields
  const conflicts = await patientService.findConflictingPatient(id, {
    mobileNumber,
    email,
    emiratesId
  });

  if (conflicts) {
    if (conflicts.mobileNumber === mobileNumber) {
      throw ApiError.conflict('Mobile number already in use');
    }
    if (conflicts.email === email) {
      throw ApiError.conflict('Email already in use');
    }
    if (conflicts.emiratesId === emiratesId) {
      throw ApiError.conflict('Emirates ID already in use');
    }
  }

  if (emiratesId) {
    const familyConflict = await familyMemberService.findByEmiratesId(emiratesId);
    if (familyConflict) {
      throw ApiError.conflict('Emirates ID already in use');
    }
  }

  const { remarks, ...cleanUpdateData } = req.body;
  const updatedPatient = await patientService.update(id, cleanUpdateData);
  const actor = extractActor(req);
  const hospitalId = actor.hospitalId || req.headers['x-hospital-id'] || req.body.hospitalId || null;

  publishAuditEvent({
    hospitalId,
    entityType: 'PATIENT',
    actionPerformed: 'Patient Profile Updated',
    actionType: 'DATA_CHANGE',
    performedByUserId: actor.userId,
    performedByRole: actor.userRole,
    userId: actor.userId,
    userRole: actor.userRole,
    previousValue: patient,
    newValue: updatedPatient,
    remarks: remarks || `Patient ${patient.firstName || ''} ${patient.lastName || ''}`.trim() + ' profile updated',
    path: `/profiles/patients/${id}`,
    method: 'PATCH',
    metadata: {
      patientId: id,
      patientName: `${patient.firstName || ''} ${patient.lastName || ''}`.trim(),
      email: patient.email,
    },
  });

  res.status(200).json({
    success: true,
    message: 'Patient updated successfully',
    data: updatedPatient
  });
});

const deletePatient = asyncHandler(async (req, res) => {
  const { id } = req.params;

  const patient = await patientService.findById(id);

  if (!patient) {
    throw ApiError.notFound('Patient not found');
  }

  // Delete user from auth service via API gateway
  if (patient.userId) {
    try {
      const gatewayUrl = (process.env.API_BASE_URL || 'http://localhost:8080/api/v1').replace(/\/$/, '');
      const authHeader = req.headers.authorization;
      const internalKey = process.env.INTERNAL_SERVICE_SECRET || 'super_secret_internal_key_123';

      await axios.delete(`${gatewayUrl}/auth/users/${patient.userId}`, {
        headers: {
          ...(authHeader ? { Authorization: authHeader } : {}),
          'x-internal-service-key': internalKey,
        },
        timeout: 5000,
      });
      console.log(`[deletePatient] Successfully deleted user ${patient.userId} from auth service via gateway`);
    } catch (authError) {
      console.error(
        `[deletePatient] Failed to delete user ${patient.userId} from auth service via gateway:`,
        authError?.response?.data || authError.message
      );
    }
  }

  await patientService.anonymize(patient.id);
  const actor = extractActor(req);
  const hospitalId = actor.hospitalId || req.headers['x-hospital-id'] || null;

  publishAuditEvent({
    hospitalId,
    entityType: 'PATIENT',
    actionPerformed: 'Patient Anonymized (GDPR)',
    actionType: 'WORKFLOW',
    performedByUserId: actor.userId,
    performedByRole: actor.userRole,
    userId: actor.userId,
    userRole: actor.userRole,
    previousValue: { id: patient.id, status: patient.status },
    newValue: { id: patient.id, status: 'ANONYMIZED' },
    statusChange: patient.status ? { from: patient.status, to: 'ANONYMIZED' } : null,
    remarks: req.body?.remarks || 'Patient PII anonymized',
    path: `/profiles/patients/${id}`,
    method: 'DELETE',
    metadata: {
      patientId: id,
    },
  });

  res.status(200).json({
    success: true,
    message: 'Patient PII anonymized and auth sessions revoked'
  });
});

/**
 * GET /api/patients/me/export?format=json|csv
 * GDPR Art. 20 Data Portability export for the authenticated patient.
 */
const exportCurrentPatientData = asyncHandler(async (req, res) => {
  const userId = req.headers['x-user-id'];
  if (!userId) {
    throw ApiError.unauthorized('User ID is required');
  }

  const patient = await patientService.findByUserId(userId);
  if (!patient) {
    throw ApiError.notFound('Patient profile not found');
  }

  const format = String(req.query.format || 'json').toLowerCase() === 'csv' ? 'csv' : 'json';
  const gatewayUrl = (process.env.API_BASE_URL || 'http://localhost:8080/api/v1').replace(/\/$/, '');
  const authHeader = req.headers.authorization;
  const internalKey = process.env.INTERNAL_SERVICE_SECRET || 'super_secret_internal_key_123';

  const bundle = await collectPatientExportBundle(patient, {
    gatewayUrl,
    authHeader,
    internalKey,
  });

  const actor = extractActor(req);
  publishAuditEvent({
    hospitalId: actor.hospitalId || null,
    entityType: 'PATIENT',
    actionPerformed: `GDPR Data Export (${format.toUpperCase()})`,
    actionType: 'ACCESS',
    performedByUserId: actor.userId,
    performedByRole: actor.userRole,
    userId: actor.userId,
    userRole: actor.userRole,
    path: '/profiles/patients/me/export',
    method: 'GET',
    metadata: { patientId: patient.id, format },
  });

  const dateTag = new Date().toISOString().slice(0, 10);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');

  if (format === 'csv') {
    const csv = buildExportCsv(bundle);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="doctornow-my-data-${dateTag}.csv"`);
    return res.status(200).send(csv);
  }

  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="doctornow-my-data-${dateTag}.json"`);
  return res.status(200).send(JSON.stringify(bundle, null, 2));
});

/**
 * POST /api/patients/me/anonymize
 * GDPR Art. 17 self-service account deletion via PII anonymization & session revocation.
 */
const anonymizeCurrentPatient = asyncHandler(async (req, res) => {
  const userId = req.headers['x-user-id'];
  if (!userId) {
    throw ApiError.unauthorized('User ID is required');
  }

  const confirmation = String(req.body?.confirmation || '').trim().toUpperCase();
  if (confirmation !== 'DELETE') {
    throw ApiError.badRequest('Please type DELETE to confirm account deletion.');
  }

  const patient = await patientService.findByUserId(userId);
  if (!patient) {
    throw ApiError.notFound('Patient profile not found');
  }

  const gatewayUrl = (process.env.API_BASE_URL || 'http://localhost:8080/api/v1').replace(/\/$/, '');
  const authHeader = req.headers.authorization;
  const internalKey = process.env.INTERNAL_SERVICE_SECRET || 'super_secret_internal_key_123';
  const serviceHeaders = {
    ...(authHeader ? { Authorization: authHeader } : {}),
    'x-internal-service-key': internalKey,
  };

  // Pre-flight check: prevent orphaned upcoming active appointments
  try {
    const apptRes = await axios.get(
      `${gatewayUrl}/appointments?patientId=${patient.id}&status=CONFIRMED,PENDING&limit=10`,
      { headers: serviceHeaders, timeout: 5000 }
    );
    const activeAppts = apptRes.data?.data ?? [];
    const nowMs = Date.now();
    const upcomingActive = Array.isArray(activeAppts)
      ? activeAppts.filter((a) => !a?.slot?.startTime || new Date(a.slot.startTime).getTime() > nowMs)
      : [];
    if (upcomingActive.length > 0) {
      throw ApiError.conflict(
        'You have upcoming active appointments. Please cancel or complete them before deleting your account.'
      );
    }
  } catch (err) {
    if (err instanceof ApiError) throw err;
    console.warn('[anonymizeCurrentPatient] Appointment pre-flight check skipped:', err.message);
  }

  // Revoke active sessions and remove auth credentials
  if (patient.userId) {
    try {
      await axios.delete(`${gatewayUrl}/auth/users/${patient.userId}`, {
        headers: serviceHeaders,
        timeout: 5000,
      });
    } catch (authError) {
      console.error(
        `[anonymizeCurrentPatient] Failed to revoke auth user ${patient.userId}:`,
        authError?.response?.data || authError.message
      );
    }
  }

  await patientService.anonymize(patient.id);

  const actor = extractActor(req);
  publishAuditEvent({
    hospitalId: actor.hospitalId || null,
    entityType: 'PATIENT',
    actionPerformed: 'GDPR Self-Service Account Anonymized',
    actionType: 'WORKFLOW',
    performedByUserId: actor.userId,
    performedByRole: actor.userRole,
    userId: actor.userId,
    userRole: actor.userRole,
    previousValue: { id: patient.id, status: patient.status },
    newValue: { id: patient.id, status: 'ANONYMIZED' },
    statusChange: { from: patient.status || 'ACTIVE', to: 'ANONYMIZED' },
    remarks: 'Patient requested GDPR erasure (PII anonymized; clinical/billing records retained per law)',
    path: '/profiles/patients/me/anonymize',
    method: 'POST',
    metadata: { patientId: patient.id },
  });

  res.status(200).json({
    success: true,
    message: 'Your personal data has been anonymized and all active sessions have been revoked.',
  });
});

const getPatientsByBulkIds = asyncHandler(async (req, res) => {
  const { ids } = req.body;

  if (!ids || !Array.isArray(ids) || ids.length === 0) {
    throw ApiError.badRequest('ids must be a non-empty array');
  }

  const uniqueIds = [...new Set(ids)];

  if (uniqueIds.length > 100) {
    throw ApiError.badRequest('Maximum 100 ids allowed per request');
  }

  const patients = await patientService.findByIdsOrUserIds(uniqueIds);

  const patientMap = {};
  for (const patient of patients) {
    const patientObj = { ...patient };
    if (patientObj.profileImage) {
      patientObj.profileImage = await getPresignedS3Url(patientObj.profileImage) || patientObj.profileImage;
    }
    patientMap[patientObj.id] = patientObj;
    if (patientObj.userId) {
      patientMap[patientObj.userId] = patientObj;
    }
  }

  res.status(200).json({
    success: true,
    data: patientMap,
    count: patients.length
  });
});

const updatePatientStatus = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { status } = req.body;

  const patient = await patientService.findById(id);

  if (!patient) {
    throw ApiError.notFound('Patient not found');
  }

  await axios.patch(`${process.env.API_BASE_URL}/auth/users/${patient.userId}/status`, {
    status
  }).catch((err) => {
    console.error('Failed to update user status in auth service:', err?.response?.data || err.message);
    throw ApiError.internal('Failed to update user status');
  });

  const updatedPatient = await patientService.update(id, { status });
  const actor = extractActor(req);
  const hospitalId = actor.hospitalId || req.headers['x-hospital-id'] || req.body.hospitalId || null;

  publishAuditEvent({
    hospitalId,
    entityType: 'PATIENT',
    actionPerformed: 'Patient Status Changed',
    actionType: 'WORKFLOW',
    performedByUserId: actor.userId,
    performedByRole: actor.userRole,
    userId: actor.userId,
    userRole: actor.userRole,
    previousValue: { status: patient.status },
    newValue: { status: updatedPatient.status },
    statusChange: { from: patient.status || null, to: status },
    remarks: `Patient status updated from ${patient.status || 'UNSET'} to ${status}`,
    path: `/profiles/patients/${id}/status`,
    method: 'PATCH',
    metadata: {
      patientId: id,
      patientName: `${patient.firstName || ''} ${patient.lastName || ''}`.trim(),
    },
  });

  res.status(200).json({
    success: true,
    message: 'Patient status updated successfully',
    data: updatedPatient
  });
});

const { getPresignedUploadUrl, getPresignedS3Url } = require('../utils/s3Handler');

const getAvatarUploadUrl = asyncHandler(async (req, res) => {
  const userId = req.headers['x-user-id'];
  if (!userId) {
    throw ApiError.unauthorized('User ID required');
  }

  const { mimeType } = req.query;
  if (!mimeType) {
    throw ApiError.badRequest('mimeType is required');
  }

  // Get patient to ensure they exist and use their ID
  const patient = await patientService.findByUserId(userId);
  if (!patient) {
    throw ApiError.notFound('Patient profile not found');
  }

  const fileExt = mimeType.split('/')[1] || 'jpg';
  const fileKey = `patient-profile/${patient.id}-${Date.now()}.${fileExt}`;

  const { uploadUrl, fileUrl } = await getPresignedUploadUrl(fileKey, mimeType);

  res.status(200).json({
    success: true,
    data: { uploadUrl, fileUrl }
  });
});

const exportPatients = asyncHandler(async (req, res) => {
  const userRole = req.headers['x-user-role'];
  if (userRole !== 'SUPER_ADMIN') {
    throw ApiError.forbidden('Only super admins can export patients');
  }

  const {
    search,
    gender,
    bloodGroup,
    maritalStatus,
    riskCategory,
    patientType,
    followUpStatus,
    status,
    nationality,
    startDate,
    endDate,
    sortBy = 'recent',
  } = { ...req.query, ...req.body };

  if (startDate && endDate && new Date(startDate) > new Date(endDate)) {
    throw ApiError.badRequest('Start date must be on or before end date.');
  }

  const patients = await patientService.findAllForExport(
    {
      search,
      gender,
      bloodGroup,
      maritalStatus,
      riskCategory,
      patientType,
      followUpStatus,
      status,
      nationality,
      startDate,
      endDate,
    },
    sortBy
  );

  const csv = buildPatientsCsv(patients);
  const filename = `patients-${new Date().toISOString().slice(0, 10)}.csv`;

  res
    .set('Cache-Control', 'no-store')
    .attachment(filename)
    .type('text/csv;charset=utf-8')
    .send(`\uFEFF${csv}`);
});

module.exports = {
  getAllPatients,
  exportPatients,
  getPatientById,
  getCurrentPatient,
  createCurrentPatient,
  updatePatient,
  deletePatient,
  exportCurrentPatientData,
  anonymizeCurrentPatient,
  updatePatientStatus,
  getPatientsByBulkIds,
  getAvatarUploadUrl
};
