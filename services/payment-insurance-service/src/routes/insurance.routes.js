'use strict';

const express = require('express');
const insuranceController = require('../controllers/insurance.controller');

const router = express.Router();

// Phase 1 Patient Insurance Booking & Resubmission
router.post('/verifications', insuranceController.initiateVerification);
router.patch('/verifications/:id/resubmit', insuranceController.resubmitDetails);

// Hospital Portal, Patient Portal & Super Admin Verification Queues
router.get('/verifications/hospital', insuranceController.listHospitalVerifications);
router.get('/verifications/hospital/summary', insuranceController.getHospitalVerificationSummary);
router.get('/verifications/hospital/queue', insuranceController.getHospitalVerificationQueue);
router.get('/verifications/patient',insuranceController.listPatientVerifications);
router.get('/verifications/admin', insuranceController.listAdminVerifications);
router.patch('/verifications/:id/hospital-decision', insuranceController.submitHospitalDecision);

// Shared Status Read, Recheck Trigger & Phase 1.5/2 External API Adapter Callback
router.get('/verifications/:id', insuranceController.getVerificationById);
router.post('/verifications/:id/recheck', insuranceController.requestRecheck);
router.post('/verifications/:id/external-callback', insuranceController.handleExternalCallback);

module.exports = router;
