'use strict';

const insuranceVerificationService = require('../services/insuranceVerification.service');
const externalApiAdapter = require('../services/insuranceAdapters/externalApi.adapter');
const { normalizeVerificationDateRange, VerificationDateRangeError } = require('../utils/verificationDateRange');
const { requirePatient, requireSuperAdmin } = require('../utils/roleGuards');
const { requireHospitalModule } = require('../utils/requireHospitalModule');

class InsuranceController {
  /**
   * POST /api/insurance/verifications
   * Patient initiates an insurance-based booking (blocks slot for 4h SLA, creates PENDING appointment).
   */
  initiateVerification = async (req, res, next) => {
    try {
      const auth = requirePatient(req, res);
      if (!auth) return;

      const required = ['hospitalId', 'doctorId', 'slotId', 'consultationType', 'insurerName', 'memberCardId'];
      const missing = required.filter((field) => !req.body?.[field]);
      if (missing.length > 0) {
        return res.status(400).json({
          success: false,
          message: `Missing required fields: ${missing.join(', ')}`,
        });
      }

      const result = await insuranceVerificationService.initiateVerification(
        { ...req.body, patientId: req.body.patientId || auth.patientId },
        {
          userId: auth.patientId,
          userRole: 'PATIENT',
          authorization: req.headers.authorization || '',
        }
      );

      return res.status(201).json({
        success: true,
        message: 'Insurance verification initiated. Appointment slot is blocked pending hospital verification.',
        data: result,
      });
    } catch (error) {
      if (error.statusCode) {
        return res.status(error.statusCode).json({ success: false, message: error.message });
      }
      if (error?.response?.status === 409) {
        return res.status(409).json({
          success: false,
          message: error.response?.data?.message || 'This slot is currently unavailable.',
        });
      }
      return next(error);
    }
  };

  /**
   * GET /api/insurance/verifications/hospital
   * Hospital Admin lists pending/historical verifications scoped strictly to their hospital (least-privilege).
   */
  listHospitalVerifications = async (req, res, next) => {
    try {
      const auth = await requireHospitalModule(req, res, 'insurance_claims');
      if (!auth) return;

      const { status, page, limit } = req.query;
      const queryStart = req.originalUrl.indexOf('?');
      const query = new URLSearchParams(queryStart === -1 ? '' : req.originalUrl.slice(queryStart + 1));
      const keys = [...query.keys()];

      // Read dates before HPP normalization or the parsed query parameter limit can hide values.
      for (const key of ['startDate', 'endDate']) {
        if (query.getAll(key).length > 1 || keys.some((name) => name.startsWith(key + '['))) {
          throw new VerificationDateRangeError(key + ' must be supplied as a single date');
        }
      }

      const dateBounds = normalizeVerificationDateRange(
        query.get('startDate') ?? undefined,
        query.get('endDate') ?? undefined
      );
      const data = await insuranceVerificationService.listForHospital(auth.hospitalId, {
        status,
        page,
        limit,
        ...dateBounds,
      });

      return res.status(200).json({ success: true, data });
    } catch (error) {
      if (error instanceof VerificationDateRangeError) {
        return res.status(400).json({ success: false, message: error.message });
      }
      return next(error);
    }
  };

  /**
   * GET /api/insurance/verifications/hospital/summary
   * Hospital Admin dashboard counts. Returns no patient data.
   */
  getHospitalVerificationSummary = async (req, res, next) => {
    try {
      const auth = await requireHospitalModule(req, res, 'insurance_claims');
      if (!auth) return;

      const data = await insuranceVerificationService.getHospitalSummary(auth.hospitalId);
      return res.status(200).json({ success: true, data });
    } catch (error) {
      return next(error);
    }
  };

  /**
   * GET /api/insurance/verifications/hospital/queue
   * The few pending verifications shown on the dashboard.
   */
  getHospitalVerificationQueue = async (req, res, next) => {
    try {
      const auth = await requireHospitalModule(req, res, 'insurance_claims');
      if (!auth) return;

      const limit = Number(req.query.limit ?? 5);
      if (!Number.isInteger(limit) || limit < 1 || limit > 10) {
        return res.status(400).json({ success: false, message: 'limit must be a whole number from 1 to 10' });
      }
      const items = await insuranceVerificationService.getHospitalQueue(auth.hospitalId, limit);
      return res.status(200).json({ success: true, data: { items } });
    } catch (error) {
      return next(error);
    }
  };

  /**
   * GET /api/insurance/verifications/patient
   * Patient lists their own insurance verifications (for My Appointments / Status tracking).
   */
  listPatientVerifications = async (req, res, next) => {
    try {
      const auth = requirePatient(req, res);
      if (!auth) return;

      const patientId = await insuranceVerificationService.resolvePatientProfileId({
        userId: auth.patientId,
        userRole: 'PATIENT',
        authorization: req.headers.authorization || '',
      });

      const { status, page, limit } = req.query;
      const data = await insuranceVerificationService.listForPatient(patientId, {
        status,
        page,
        limit,
      });

      return res.status(200).json({ success: true, data });
    } catch (error) {
      return next(error);
    }
  };

  /**
   * GET /api/insurance/verifications/admin
   * Super Admin lists insurance verifications across all hospitals (with optional hospitalId/status filter).
   */
  listAdminVerifications = async (req, res, next) => {
    try {
      if (!requireSuperAdmin(req, res)) return;

      const { hospitalId, status, startDate, endDate, page, limit } = req.query;
      if (startDate && endDate && new Date(startDate) > new Date(endDate)) {
        return res.status(400).json({ success: false, message: 'Start date must be on or before end date.' });
      }
      const data = await insuranceVerificationService.listForAdmin({
        hospitalId,
        status,
        startDate,
        endDate,
        page,
        limit,
      });

      return res.status(200).json({ success: true, data });
    } catch (error) {
      return next(error);
    }
  };

  /**
   * GET /api/insurance/verifications/:id
   * Patient, Hospital Admin (own hospital), or Super Admin reads verification status + audit logs.
   */
  getVerificationById = async (req, res, next) => {
    try {
      const role = req.headers['x-user-role'];
      const userId = req.headers['x-user-id'];
      let hospitalId = null;

      if (role === 'HOSPITAL_ADMIN') {
        const auth = await requireHospitalModule(req, res, 'insurance_claims');
        if (!auth) return;
        hospitalId = auth.hospitalId;
      } else if (role !== 'SUPER_ADMIN' && (role !== 'PATIENT' || !userId)) {
        return res.status(403).json({
          success: false,
          message: 'Forbidden: valid PATIENT, HOSPITAL_ADMIN, or SUPER_ADMIN role required.',
        });
      }

      const effectiveUserId =
        role === 'PATIENT'
          ? await insuranceVerificationService.resolvePatientProfileId({
              userId,
              userRole: 'PATIENT',
              authorization: req.headers.authorization || '',
            })
          : userId;

      const data = await insuranceVerificationService.getById(req.params.id, {
        role,
        userId: effectiveUserId,
        hospitalId,
      });

      if (!data) {
        return res.status(404).json({ success: false, message: 'Insurance verification not found.' });
      }

      return res.status(200).json({ success: true, data });
    } catch (error) {
      if (error.statusCode) {
        return res.status(error.statusCode).json({ success: false, message: error.message });
      }
      return next(error);
    }
  };

  /**
   * PATCH /api/insurance/verifications/:id/hospital-decision
   * Phase 1 manual hospital verification endpoint.
   * Calls the same `applyVerificationResult` service used by Phase 1.5/2 API adapters.
   */
  submitHospitalDecision = async (req, res, next) => {
    try {
      const auth = await requireHospitalModule(req, res, 'insurance_claims');
      if (!auth) return;

      const existing = await insuranceVerificationService.getById(req.params.id, {
        role: 'HOSPITAL_ADMIN',
        userId: req.headers['x-user-id'] || auth.hospitalId,
        hospitalId: auth.hospitalId,
      });
      if (!existing) {
        return res.status(404).json({ success: false, message: 'Insurance verification not found.' });
      }

      const result = await insuranceVerificationService.applyVerificationResult(
        req.params.id,
        {
          ...req.body,
          verificationSource: req.body.verificationSource || 'PROVIDER_PORTAL',
        },
        {
          userId: req.headers['x-user-id'] || auth.hospitalId,
          role: 'HOSPITAL_ADMIN',
        }
      );

      return res.status(200).json({
        success: true,
        message: 'Hospital verification decision recorded.',
        data: result,
      });
    } catch (error) {
      if (error.statusCode) {
        return res.status(error.statusCode).json({ success: false, message: error.message });
      }
      return next(error);
    }
  };

  /**
   * PATCH /api/insurance/verifications/:id/resubmit
   * Patient corrects wrong card/member ID and resubmits without losing audit history.
   */
  resubmitDetails = async (req, res, next) => {
    try {
      const auth = requirePatient(req, res);
      if (!auth) return;

      const resolvedPatientId = await insuranceVerificationService.resolvePatientProfileId({
        userId: auth.patientId,
        userRole: 'PATIENT',
        authorization: req.headers.authorization || '',
      });

      const data = await insuranceVerificationService.resubmitDetails(
        req.params.id,
        req.body,
        resolvedPatientId
      );
      return res.status(200).json({
        success: true,
        message: 'Insurance details resubmitted for verification.',
        data,
      });
    } catch (error) {
      if (error.statusCode) {
        return res.status(error.statusCode).json({ success: false, message: error.message });
      }
      return next(error);
    }
  };

  /**
   * POST /api/insurance/verifications/:id/recheck
   * Marks verification as RECHECK_REQUIRED when appointment/provider/date/insurance changes.
   */
  requestRecheck = async (req, res, next) => {
    try {
      const auth = await requireHospitalModule(req, res, 'insurance_claims');
      if (!auth) return;
      const userId = req.headers['x-user-id'];

      const found = await insuranceVerificationService.getById(req.params.id, {
        role: 'HOSPITAL_ADMIN',
        userId,
        hospitalId: auth.hospitalId,
      });
      if (!found) {
        return res.status(404).json({ success: false, message: 'Insurance verification not found.' });
      }
      // Reopening a denial would allow a decision on an appointment already released.
      if (['NOT_ELIGIBLE', 'OUT_OF_NETWORK_NOT_COVERED', 'REJECTED'].includes(found.verification.status)) {
        return res.status(409).json({ success: false, message: 'A denied verification cannot be reopened.' });
      }

      const data = await insuranceVerificationService.requestRecheck(
        req.params.id,
        req.body?.reason,
        { userId, role: 'HOSPITAL_ADMIN' }
      );
      return res.status(200).json({
        success: true,
        message: 'Insurance verification marked as RECHECK_REQUIRED.',
        data,
      });
    } catch (error) {
      if (error.statusCode) {
        return res.status(error.statusCode).json({ success: false, message: error.message });
      }
      return next(error);
    }
  };

  /**
   * POST /api/insurance/verifications/:id/external-callback
   * Phase 1.5 / Phase 2 webhook/API callback endpoint for HIS/EHR/TPA/eClaimLink adapters.
   * Protected by internal service secret.
   */
  handleExternalCallback = async (req, res, next) => {
    try {
      const secret = req.headers['x-internal-sig'];
      if (process.env.INTERNAL_SERVICE_SECRET && secret !== process.env.INTERNAL_SERVICE_SECRET) {
        return res.status(403).json({ success: false, message: 'Forbidden: invalid internal signature.' });
      }

      const { providerType = 'HIS', payload = req.body } = req.body || {};
      const data = await externalApiAdapter.handleExternalVerificationCallback(
        req.params.id,
        providerType,
        payload
      );

      return res.status(200).json({
        success: true,
        message: 'External verification response processed.',
        data,
      });
    } catch (error) {
      if (error.statusCode) {
        return res.status(error.statusCode).json({ success: false, message: error.message });
      }
      return next(error);
    }
  };
}

module.exports = new InsuranceController();
