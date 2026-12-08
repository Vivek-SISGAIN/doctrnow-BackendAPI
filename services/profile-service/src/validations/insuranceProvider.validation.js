const Joi = require('joi');

const ProviderType = ['INSURANCE_COMPANY', 'TPA'];
const NetworkType = ['IN_NETWORK', 'OUT_NETWORK', 'BOTH'];
const ClaimSubmissionMethod = ['ONLINE_PORTAL', 'EMAIL', 'MANUAL', 'API'];
const SupportedService = [
  'CONSULTATION',
  'LAB_TESTS',
  'PACKAGES',
  'DIAGNOSTICS',
  'HOME_CARE',
  'SURGERY',
  'EMERGENCY'
];

const createInsuranceProviderSchema = Joi.object({
  hospitalId: Joi.string().optional().allow(null, ''),

  providerName: Joi.string().trim().min(2).max(100).required(),

  providerType: Joi.string()
    .valid(...ProviderType)
    .required(),

  contactEmail: Joi.string().email().lowercase().required(),

  contactPhone: Joi.string().trim().min(6).max(20).optional().allow(null, ''),

  website: Joi.string().trim().max(255).optional().allow(null, ''),

  networkType: Joi.string()
    .valid(...NetworkType)
    .required(),

  claimSubmissionMethod: Joi.string()
    .valid(...ClaimSubmissionMethod)
    .required(),

  avgProcessingDays: Joi.number().integer().min(0).max(365).optional().allow(null),

  address: Joi.string().trim().max(255).optional().allow(null, ''),

  supportedServices: Joi.array()
    .items(Joi.string().valid(...SupportedService))
    .optional()
    .default(['CONSULTATION']),

  note: Joi.string().max(500).optional().allow(null, ''),

  isActive: Joi.boolean().optional()
});

const updateInsuranceProviderSchema = createInsuranceProviderSchema
  .fork(Object.keys(createInsuranceProviderSchema.describe().keys), (schema) => schema.optional())
  .min(1);

module.exports = {
  createInsuranceProviderSchema,
  updateInsuranceProviderSchema
};
