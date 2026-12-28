const { Router } = require("express");
const Joi = require("joi");
const { internalAuth } = require("../middleware/internalAuth");
const asyncHandler = require("../utils/asyncHandler");
const { getDoctorReportAppointments, DoctorReportRangeError } = require("../service/doctorReport.service");

const router = Router();
const date = Joi.string().pattern(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/).required();
const request = Joi.object({
  hospitalId: Joi.string().trim().max(128).required(),
  from: date,
  to: date,
  doctorIds: Joi.array().items(Joi.string().trim().max(128)),
  includeTrend: Joi.boolean().default(true),
}).required();

router.post("/activity", internalAuth, asyncHandler(async (req, res) => {
  const { value, error } = request.validate(req.body);
  if (error) return res.status(400).json({ success: false, message: error.message });

  try {
    const { hospitalId, ...options } = value;
    const data = await getDoctorReportAppointments(hospitalId, options);
    return res.json({ success: true, data });
  } catch (error) {
    if (!(error instanceof DoctorReportRangeError)) throw error;
    return res.status(400).json({
      success: false, code: "INVALID_DOCTOR_REPORT_RANGE", message: error.message,
    });
  }
}));

module.exports = router;
