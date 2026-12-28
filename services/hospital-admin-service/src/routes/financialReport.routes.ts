import axios from 'axios';
import { Router } from 'express';
import Joi from 'joi';
import { getDoctorReportsCaller } from '../services/doctorReportsAccess';
import {
  buildFinancialSummaryCsv,
  getFinancialReport,
  resolveFinancialReportsHospital,
} from '../services/financialReport.service';
import { asyncHandler } from '../utils/asyncHandler';

const router = Router();

const filterSchema = Joi.object({
  from: Joi.string().pattern(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/).required(),
  to: Joi.string().pattern(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/).required(),
  consultationType: Joi.string().valid('VIDEO', 'AUDIO', 'CHAT'),
  payorType: Joi.string().valid('SELF_PAY', 'INSURANCE_COPAY'),
});

router.get(
  '/summary',
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const caller = getDoctorReportsCaller(req);
    if (!caller) {
      return res.status(403).json({ success: false, message: 'Not authorized to view financial reports.' });
    }
    const { value, error } = filterSchema.validate(req.query);
    if (error) {
      return res.status(400).json({ success: false, message: error.message });
    }
    try {
      const hospitalId = await resolveFinancialReportsHospital(caller);
      if (!hospitalId) {
        return res.status(403).json({ success: false, message: 'Not authorized to view financial reports.' });
      }
      return res.json({ success: true, data: await getFinancialReport(hospitalId, value) });
    } catch (error) {
      if (axios.isAxiosError(error) && error.response?.status === 400) {
        return res.status(400).json({ success: false, message: error.response.data?.message || 'Invalid report filters.' });
      }
      return res.status(502).json({ success: false, message: 'Could not load financial reports. Try again.' });
    }
  }),
);

router.post(
  '/export',
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const caller = getDoctorReportsCaller(req);
    if (!caller) {
      return res.status(403).json({ success: false, message: 'Not authorized to export financial reports.' });
    }
    const { value, error } = filterSchema.validate(req.body || {});
    if (error) {
      return res.status(400).json({ success: false, message: error.message });
    }
    try {
      const hospitalId = await resolveFinancialReportsHospital(caller);
      if (!hospitalId) {
        return res.status(403).json({ success: false, message: 'Not authorized to export financial reports.' });
      }
      const report = await getFinancialReport(hospitalId, value);
      const csv = buildFinancialSummaryCsv(report);
      res.set('Content-Type', 'text/csv; charset=utf-8');
      res.set('Content-Disposition', `attachment; filename="financial-report-${value.from}-to-${value.to}.csv"`);
      return res.status(200).send(csv);
    } catch (error) {
      if (axios.isAxiosError(error) && error.response?.status === 400) {
        return res.status(400).json({ success: false, message: error.response.data?.message || 'Invalid report filters.' });
      }
      return res.status(502).json({ success: false, message: 'Could not export financial report. Try again.' });
    }
  }),
);

export default router;
