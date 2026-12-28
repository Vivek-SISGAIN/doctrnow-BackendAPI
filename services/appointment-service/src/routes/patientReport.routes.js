const { Router } = require('express');
const Joi = require('joi');
const { internalAuth } = require('../middleware/internalAuth');
const asyncHandler = require('../utils/asyncHandler');
const { getPatientReport } = require('../service/patientReport.service');
const { DoctorReportRangeError } = require('../service/doctorReport.service');
const router = Router();
const schema = Joi.object({ hospitalId: Joi.string().trim().max(128).required(),
  from: Joi.string().required(), to: Joi.string().required(), consultationType: Joi.string().valid('VIDEO','AUDIO','CHAT') }).required();
router.post('/summary', internalAuth, asyncHandler(async (req,res) => {
  const {value,error} = schema.validate(req.body);
  if (error) return res.status(400).json({success:false,message:error.message});
  try {
    const {hospitalId,...filters} = value;
    return res.set('Cache-Control','no-store').json({success:true,data:await getPatientReport(hospitalId,filters)});
  } catch (error) {
    if (!(error instanceof DoctorReportRangeError)) throw error;
    return res.status(400).json({success:false,code:'INVALID_PATIENT_REPORT_RANGE',message:error.message});
  }
}));
module.exports = router;
