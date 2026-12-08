-- CreateEnum
CREATE TYPE "InsuranceVerificationStatus" AS ENUM (
  'INSURANCE_DETAILS_RECEIVED',
  'VERIFICATION_PENDING',
  'ELIGIBLE_COVERAGE_PENDING',
  'COVERED_NO_AUTH_REQUIRED',
  'AUTHORIZATION_PENDING',
  'APPROVED',
  'NOT_ELIGIBLE',
  'OUT_OF_NETWORK_NOT_COVERED',
  'REJECTED',
  'RECHECK_REQUIRED'
);

-- CreateEnum
CREATE TYPE "InsuranceVerificationSource" AS ENUM (
  'MANUAL_CONFIRMATION',
  'PROVIDER_PORTAL',
  'PROVIDER_HIS',
  'ECLAIMLINK',
  'TPA_API',
  'PAYER_API'
);

-- CreateEnum
CREATE TYPE "InsuranceCheckOutcome" AS ENUM (
  'PENDING',
  'PASSED',
  'FAILED',
  'NOT_APPLICABLE'
);

-- AlterTable
ALTER TABLE "transactions" ADD COLUMN "insurance_verification_id" TEXT;

-- CreateTable
CREATE TABLE "insurance_verifications" (
  "id" TEXT NOT NULL,
  "appointment_id" TEXT NOT NULL,
  "patient_id" TEXT NOT NULL,
  "patient_name" TEXT,
  "emirates_id" TEXT,
  "alternate_id_reason" TEXT,
  "hospital_id" TEXT NOT NULL,
  "hospital_name" TEXT,
  "doctor_id" TEXT NOT NULL,
  "doctor_name" TEXT,
  "doctor_specialty" TEXT,
  "slot_id" TEXT NOT NULL,
  "consultation_type" TEXT NOT NULL,
  "requested_start_time" TIMESTAMP(3),
  "insurer_name" TEXT NOT NULL,
  "eclaimlink_payer_id" TEXT,
  "tpa_name" TEXT,
  "network_plan_name" TEXT,
  "member_card_id" TEXT NOT NULL,
  "policy_expiry_date" TIMESTAMP(3),
  "card_front_image_url" TEXT,
  "card_back_image_url" TEXT,
  "patient_consent_given" BOOLEAN NOT NULL DEFAULT false,
  "patient_consent_at" TIMESTAMP(3),
  "status" "InsuranceVerificationStatus" NOT NULL DEFAULT 'INSURANCE_DETAILS_RECEIVED',
  "verification_source" "InsuranceVerificationSource" NOT NULL DEFAULT 'MANUAL_CONFIRMATION',
  "eligibility_result" "InsuranceCheckOutcome" NOT NULL DEFAULT 'PENDING',
  "network_result" "InsuranceCheckOutcome" NOT NULL DEFAULT 'PENDING',
  "telehealth_coverage_result" "InsuranceCheckOutcome" NOT NULL DEFAULT 'PENDING',
  "pre_auth_required" BOOLEAN NOT NULL DEFAULT false,
  "pre_auth_status" TEXT,
  "authorization_ref_id" TEXT,
  "authorization_valid_until" TIMESTAMP(3),
  "patient_share_amount" DECIMAL(10,2),
  "covered_amount" DECIMAL(10,2),
  "currency" TEXT NOT NULL DEFAULT 'aed',
  "provider_remarks" TEXT,
  "denial_reason" TEXT,
  "next_action" TEXT,
  "verified_by" TEXT,
  "verified_at" TIMESTAMP(3),
  "recheck_after" TIMESTAMP(3),
  "sla_due_at" TIMESTAMP(3),
  "external_reference_id" TEXT,
  "raw_external_payload" JSONB,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "insurance_verifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "insurance_verification_audit_logs" (
  "id" TEXT NOT NULL,
  "verification_id" TEXT NOT NULL,
  "previous_status" "InsuranceVerificationStatus",
  "new_status" "InsuranceVerificationStatus" NOT NULL,
  "verification_source" "InsuranceVerificationSource" NOT NULL,
  "changed_by" TEXT NOT NULL,
  "changed_by_role" TEXT,
  "reason" TEXT,
  "snapshot" JSONB,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "insurance_verification_audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "insurance_verifications_appointment_id_key" ON "insurance_verifications"("appointment_id");

-- CreateIndex
CREATE INDEX "insurance_verifications_hospital_id_status_idx" ON "insurance_verifications"("hospital_id", "status");

-- CreateIndex
CREATE INDEX "insurance_verifications_patient_id_idx" ON "insurance_verifications"("patient_id");

-- CreateIndex
CREATE INDEX "insurance_verifications_status_idx" ON "insurance_verifications"("status");

-- CreateIndex
CREATE INDEX "insurance_verifications_sla_due_at_idx" ON "insurance_verifications"("sla_due_at");

-- CreateIndex
CREATE INDEX "insurance_verification_audit_logs_verification_id_idx" ON "insurance_verification_audit_logs"("verification_id");

-- CreateIndex
CREATE INDEX "insurance_verification_audit_logs_created_at_idx" ON "insurance_verification_audit_logs"("created_at");

-- AddForeignKey
ALTER TABLE "insurance_verification_audit_logs" ADD CONSTRAINT "insurance_verification_audit_logs_verification_id_fkey" FOREIGN KEY ("verification_id") REFERENCES "insurance_verifications"("id") ON DELETE CASCADE ON UPDATE CASCADE;
