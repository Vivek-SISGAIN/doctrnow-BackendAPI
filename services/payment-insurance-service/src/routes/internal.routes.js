'use strict';

const express = require('express');
const { internalAuth } = require('../middleware/internalAuth');
const { reconcileStuckCheckouts, reconcileStuckRefunds } = require('../jobs/reconcileStuckCheckouts');
const { generateDueCommissionInvoices } = require('../jobs/generateCommissionInvoices');
const insuranceVerificationService = require('../services/insuranceVerification.service');
const { getFinancialReportSummary } = require('../services/financialReport.service');

const router = express.Router();

router.use(internalAuth);

/**
 * POST /internal/reconcile-stuck-checkouts
 * Protected by internalAuth (x-internal-sig header)
 */
router.post('/reconcile-stuck-checkouts', async (req, res, next) => {
  try {
    const result = await reconcileStuckCheckouts();
    res.status(200).json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /internal/reconcile-stuck-refunds
 * Protected by internalAuth (x-internal-sig header)
 */
router.post('/reconcile-stuck-refunds', async (req, res, next) => {
  try {
    const result = await reconcileStuckRefunds();
    res.status(200).json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /internal/generate-commission-invoices
 * Protected by internalAuth (x-internal-sig header)
 */
router.post('/generate-commission-invoices', async (req, res, next) => {
  try {
    const result = await generateDueCommissionInvoices();
    res.status(200).json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /internal/insurance/appointment/:appointmentId/recheck
 * Called by appointment-service when an appointment slot/provider/date changes.
 */
router.post('/insurance/appointment/:appointmentId/recheck', async (req, res, next) => {
  try {
    const result = await insuranceVerificationService.requestRecheckByAppointmentId(
      req.params.appointmentId,
      req.body?.reason || 'Appointment rescheduled or updated.',
      { userId: req.body?.actorId || 'APPOINTMENT_SERVICE', role: req.body?.actorRole || 'SYSTEM' }
    );
    res.status(200).json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /internal/financial-reports/summary
 * Protected by internalAuth (x-internal-sig header)
 */
router.post('/financial-reports/summary', async (req, res, next) => {
  try {
    const data = await getFinancialReportSummary(req.body || {});
    res.status(200).json({ success: true, data });
  } catch (err) {
    if (err.statusCode === 400) {
      return res.status(400).json({ success: false, code: err.code, message: err.message });
    }
    next(err);
  }
});

module.exports = router;
