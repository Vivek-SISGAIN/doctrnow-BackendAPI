const { Router } = require('express');
const Joi = require('joi');
const { internalAuth } = require('../middleware/internalAuth');
const asyncHandler = require('../utils/asyncHandler');
const { getDoctorReportRoster, getDoctorReportProfiles, getDoctorReportOptions } = require('../service/doctorReport.service');

const router = Router();
const request = Joi.object({ hospitalId: Joi.string().trim().max(128).required() }).required();
const filters = {
  specialization: Joi.string().trim().max(160).allow(null),
  search: Joi.string().trim().max(128).empty(''),
};

router.use(internalAuth);

function reportRoute(schema, read) {
  return asyncHandler(async (req, res) => {
    const { value, error } = schema.validate(req.body);
    if (error) return res.status(400).json({ success: false, message: error.message });
    const { hospitalId, ...options } = value;
    const data = await read(hospitalId, options);
    return res.json({ success: true, data });
  });
}

router.post('/roster', reportRoute(request, (hospitalId) => getDoctorReportRoster(hospitalId)));
router.post('/profiles', reportRoute(request.keys({
  ...filters,
  doctorId: Joi.string().trim().max(128),
  status: Joi.string().valid('ACTIVE', 'INACTIVE', 'ON_LEAVE', 'PENDING'),
}), getDoctorReportProfiles));
router.post('/options', reportRoute(request.keys({
  ...filters,
  page: Joi.number().integer().min(1).max(1000000).default(1),
}), getDoctorReportOptions));

module.exports = router;
