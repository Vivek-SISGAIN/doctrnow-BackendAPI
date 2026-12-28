import axios from 'axios';
import { Router } from 'express';
import Joi from 'joi';
import { getDoctorReportsCaller, resolveDoctorReportsHospital } from '../services/doctorReportsAccess';
import { getPatientReport } from '../services/patientReport.service';
import { asyncHandler } from '../utils/asyncHandler';
const router = Router();
const schema = Joi.object({ from: Joi.string().pattern(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/).required(),
  to: Joi.string().pattern(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/).required(),
  consultationType: Joi.string().valid('VIDEO','AUDIO','CHAT') });
router.get('/summary', asyncHandler(async (req,res) => {
  res.set('Cache-Control','no-store');
  const caller = getDoctorReportsCaller(req);
  if (!caller) return res.status(403).json({success:false,message:'Not authorized to view patient reports.'});
  const {value,error} = schema.validate(req.query);
  if (error) return res.status(400).json({success:false,message:error.message});
  try {
    const hospitalId = await resolveDoctorReportsHospital(caller);
    if (!hospitalId) return res.status(403).json({success:false,message:'Not authorized to view patient reports.'});
    return res.json({success:true,data:await getPatientReport(hospitalId,value)});
  } catch (error) {
    if (axios.isAxiosError(error) && error.response?.status === 400 && error.response.data?.code === 'INVALID_PATIENT_REPORT_RANGE') {
      return res.status(400).json({success:false,message:error.response.data.message});
    }
    return res.status(502).json({success:false,message:'Could not load patient reports. Try again.'});
  }
}));
export default router;
