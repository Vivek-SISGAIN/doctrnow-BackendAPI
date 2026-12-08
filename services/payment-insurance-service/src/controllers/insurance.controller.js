'use strict';

const insuranceVerificationService = require('../services/insuranceVerification.service');
const externalApiAdapter = require('../services/insuranceAdapters/externalApi.adapter');
const { requirePatient, requireHospitalAdmin, requireSuperAdmin, resolveReadScope } = require('../utils/roleGuards');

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
      const auth = requireHospitalAdmin(req, res);
      if (!auth) return;

      const { status, page, limit } = req.query;
      const data = await insuranceVerificationService.listForHospital(auth.hospitalId, {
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

      const { hospitalId, status, page, limit } = req.query;
      const data = await insuranceVerificationService.listForAdmin({
        hospitalId,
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
   * GET /api/insurance/verifications/:id
   * Patient, Hospital Admin (own hospital), or Super Admin reads verification status + audit logs.
   */
  getVerificationById = async (req, res, next) => {
    try {
      const role = req.headers['x-user-role'];
      const userId = req.headers['x-user-id'];
      let hospitalId = null;

      if (role === 'HOSPITAL_ADMIN' || role === 'SUPER_ADMIN') {
        const scope = resolveReadScope(req, res);
        if (!scope) return;
        hospitalId = scope.hospitalId;
      } else if (role !== 'PATIENT' || !userId) {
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
      const auth = requireHospitalAdmin(req, res);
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
      const role = req.headers['x-user-role'] || 'SYSTEM';
      const userId = req.headers['x-user-id'] || 'SYSTEM';
      const data = await insuranceVerificationService.requestRecheck(
        req.params.id,
        req.body?.reason,
        { userId, role }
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
