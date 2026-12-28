import axios from 'axios';
import { Request, Response, Router } from 'express';
import Joi from 'joi';
import { getDoctorReportsCaller, resolveDoctorReportsHospital } from '../services/doctorReportsAccess';
import { doctorReportSortFields, getActivity, getOptions, getRoster, getRows } from '../services/doctorReport.service';
import { asyncHandler } from '../utils/asyncHandler';
import { exportDoctorActivity } from '../services/doctorActivityExport.service';

const router = Router();
const date = Joi.string().pattern(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/);
const specialty = Joi.string().trim().lowercase().max(160);
const page = Joi.number().integer().min(1).max(1000000).default(1);
const search = Joi.string().trim().max(128).empty('');
const activity = Joi.object({
  from: date.required(),
  to: date.required(),
  doctorId: Joi.string().trim().max(128),
  specialization: specialty,
});
const orderedRows = activity.keys({
  search,
  status: Joi.string().valid('ACTIVE', 'INACTIVE', 'ON_LEAVE', 'PENDING'),
  sortBy: Joi.string().valid(...doctorReportSortFields).default('scheduled'),
  sortDir: Joi.string().valid('asc', 'desc').default('desc'),
});
const rows = orderedRows.keys({
  page,
  limit: Joi.number().integer().min(1).max(100).default(25),
});

function reportRoute<T, Result>(
  schema: Joi.ObjectSchema<T>,
  read: (hospitalId: string, input: T) => Promise<Result>,
  send: (res: Response, data: Result) => Response = (res, data) => res.json({ success: true, data }),
) {
  return asyncHandler(async (req: Request, res: Response) => {
    const forbidden = () => res.status(403).json({ success: false, message: 'Not authorized to view doctor reports.' });
    const caller = getDoctorReportsCaller(req);
    if (!caller) return forbidden();

    const { value, error } = schema.validate(req.method === 'POST' ? req.body : req.query);
    if (error) return res.status(400).json({ success: false, message: error.message });

    try {
      const hospitalId = await resolveDoctorReportsHospital(caller);
      if (!hospitalId) return forbidden();
      const data = await read(hospitalId, value);
      return send(res.set('Cache-Control', 'no-store'), data);
    } catch (error) {
      if (axios.isAxiosError(error) && error.response?.status === 400 &&
          error.response.data?.code === 'INVALID_DOCTOR_REPORT_RANGE') {
        return res.status(400).json({ success: false, message: error.response.data.message });
      }
      return res.status(502).json({ success: false, message: 'Could not load doctor reports. Try again.' });
    }
  });
}

router.get('/roster', reportRoute(Joi.object({}), getRoster));
router.get('/activity', reportRoute(activity, getActivity));
router.get('/rows', reportRoute(rows, getRows));
router.get('/options', reportRoute(Joi.object({ search, specialization: specialty, page }), getOptions));

router.post('/export', reportRoute(orderedRows.required(), exportDoctorActivity, (res, csv) =>
  res.attachment('doctor-activity-report.csv').type('text/csv').send(csv),
));

export default router;
