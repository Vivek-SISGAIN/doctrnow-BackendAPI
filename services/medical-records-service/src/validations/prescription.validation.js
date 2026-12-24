const Joi = require('joi');

const medicationSchema = Joi.object({
  medicationId: Joi.string().uuid().allow(null, '').optional(),
  name: Joi.string().required(),
  strength: Joi.string().required(),
  dosage: Joi.string().required(),
  frequency: Joi.string().required(),
  timing: Joi.string().max(100).allow(null, '').optional(),
  duration: Joi.string().required(),
  totalQuantity: Joi.number().integer().min(1).allow(null).optional(),
  sortOrder: Joi.number().integer().min(0).optional(),
  interactionOverrideNote: Joi.string().max(500).allow(null, '').optional(),
  isControlled: Joi.boolean().optional(),
  type: Joi.string().allow(null, '').optional(),
  route: Joi.string().max(100).allow(null, '').optional(),
  instructions: Joi.string().allow(null, '').optional(),
});

const medicalCertificateSchema = Joi.object({
  issued: Joi.boolean().default(true).optional(),
  restDays: Joi.number().integer().min(1).max(90).optional(),
  fitToResumeDate: Joi.string().allow(null, '').optional(),
  notes: Joi.string().max(1000).allow(null, '').optional(),
}).allow(null).optional();

const createPrescriptionSchema = Joi.object({
  appointmentId: Joi.string().uuid().optional(),
  consultationId: Joi.string().uuid().optional(),
  patientId: Joi.string().uuid().required(),
  doctorId: Joi.string().uuid().required(),
  diagnosis: Joi.string().max(500).optional(),
  icd10Code: Joi.string().max(40).allow(null, '').optional(),
  secondaryDiagnoses: Joi.array().items(Joi.string().max(250)).optional(),
  clinicalNotes: Joi.string().max(2000).allow(null, '').optional(),
  followUpDays: Joi.number().integer().min(1).max(365).allow(null).optional(),
  recommendedTests: Joi.array().items(Joi.string().max(200)).optional(),
  medicalCertificate: medicalCertificateSchema,
  medications: Joi.array().items(medicationSchema).min(1).required(),
  precautions: Joi.array().items(Joi.string()).optional(),
  dietRecommendations: Joi.array().items(Joi.string()).optional(),
});

const updatePrescriptionSchema = Joi.object({
  diagnosis: Joi.string().max(500).optional(),
  icd10Code: Joi.string().max(40).allow(null, '').optional(),
  secondaryDiagnoses: Joi.array().items(Joi.string().max(250)).optional(),
  clinicalNotes: Joi.string().max(2000).allow(null, '').optional(),
  followUpDays: Joi.number().integer().min(1).max(365).allow(null).optional(),
  recommendedTests: Joi.array().items(Joi.string().max(200)).optional(),
  medicalCertificate: medicalCertificateSchema,
  medications: Joi.array().items(medicationSchema).optional(),
  precautions: Joi.array().items(Joi.string()).optional(),
  dietRecommendations: Joi.array().items(Joi.string()).optional(),
  lifecycle: Joi.string().valid('DRAFT', 'SIGNED', 'SENT', 'VIEWED').optional(),
}).min(1);

const revisePrescriptionSchema = Joi.object({
  revisionReason: Joi.string().min(3).max(500).required(),
  diagnosis: Joi.string().max(500).optional(),
  icd10Code: Joi.string().max(40).allow(null, '').optional(),
  secondaryDiagnoses: Joi.array().items(Joi.string().max(250)).optional(),
  clinicalNotes: Joi.string().max(2000).allow(null, '').optional(),
  followUpDays: Joi.number().integer().min(1).max(365).allow(null).optional(),
  recommendedTests: Joi.array().items(Joi.string().max(200)).optional(),
  medicalCertificate: medicalCertificateSchema,
  medications: Joi.array().items(medicationSchema).min(1).required(),
  precautions: Joi.array().items(Joi.string()).optional(),
  dietRecommendations: Joi.array().items(Joi.string()).optional(),
});

const emailPharmacySchema = Joi.object({
  recipientEmail: Joi.string().email().required(),
  pharmacyName: Joi.string().max(200).allow(null, '').optional(),
});

module.exports = {
  createPrescriptionSchema,
  updatePrescriptionSchema,
  revisePrescriptionSchema,
  emailPharmacySchema,
};
