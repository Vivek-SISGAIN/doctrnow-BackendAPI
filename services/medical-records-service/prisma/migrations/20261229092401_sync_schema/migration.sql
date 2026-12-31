-- AlterTable
ALTER TABLE "prescription_medications" ADD COLUMN     "interactionOverrideNote" TEXT,
ADD COLUMN     "medicationId" TEXT,
ADD COLUMN     "route" TEXT,
ADD COLUMN     "sortOrder" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "timing" TEXT,
ADD COLUMN     "totalQuantity" INTEGER;

-- AlterTable
ALTER TABLE "prescriptions" ADD COLUMN     "clinicalNotes" TEXT,
ADD COLUMN     "followUpDays" INTEGER,
ADD COLUMN     "icd10Code" TEXT,
ADD COLUMN     "isArchived" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "medicalCertificate" JSONB,
ADD COLUMN     "parentPrescriptionId" TEXT,
ADD COLUMN     "recommendedTests" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "revisionReason" TEXT,
ADD COLUMN     "secondaryDiagnoses" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "version" INTEGER NOT NULL DEFAULT 1;

-- CreateTable
CREATE TABLE "medications" (
    "id" TEXT NOT NULL,
    "genericName" TEXT NOT NULL,
    "brandNames" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "manufacturer" TEXT,
    "drugClass" TEXT NOT NULL,
    "indications" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "contraindications" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "sideEffects" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "standardDosages" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "formsAndStrengths" JSONB NOT NULL,
    "interactingClasses" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "isControlled" BOOLEAN NOT NULL DEFAULT false,
    "isDiscontinued" BOOLEAN NOT NULL DEFAULT false,
    "edeReference" TEXT,
    "ddcCode" TEXT,
    "ddscCode" TEXT,
    "routeOfAdministration" TEXT,
    "restrictionReason" TEXT,
    "sourceVersion" TEXT,
    "syncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "medications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "doctor_favorite_medications" (
    "id" TEXT NOT NULL,
    "doctorId" TEXT NOT NULL,
    "medicationId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "doctor_favorite_medications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "prescription_templates" (
    "id" TEXT NOT NULL,
    "doctorId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "diagnosis" TEXT,
    "icd10Code" TEXT,
    "medications" JSONB NOT NULL,
    "precautions" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "dietRecommendations" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "followUpDays" INTEGER,
    "recommendedTests" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "prescription_templates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "prescription_audit_logs" (
    "id" TEXT NOT NULL,
    "prescriptionId" TEXT NOT NULL,
    "rxId" TEXT NOT NULL,
    "actorId" TEXT,
    "actorRole" TEXT,
    "action" TEXT NOT NULL,
    "details" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "prescription_audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "medication_reminders" (
    "id" TEXT NOT NULL,
    "prescriptionId" TEXT NOT NULL,
    "prescriptionMedicationId" TEXT NOT NULL,
    "patientId" TEXT NOT NULL,
    "rxId" TEXT NOT NULL,
    "medicationName" TEXT NOT NULL,
    "strength" TEXT,
    "dosage" TEXT,
    "frequency" TEXT NOT NULL,
    "timing" TEXT,
    "duration" TEXT NOT NULL,
    "reminderTimes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "startDate" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endDate" TIMESTAMP(3) NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "takenCount" INTEGER NOT NULL DEFAULT 0,
    "totalExpectedDoses" INTEGER NOT NULL DEFAULT 1,
    "lastSentAt" TIMESTAMP(3),
    "lastTakenAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "medication_reminders_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "medications_genericName_idx" ON "medications"("genericName");

-- CreateIndex
CREATE INDEX "medications_drugClass_idx" ON "medications"("drugClass");

-- CreateIndex
CREATE INDEX "medications_isDiscontinued_idx" ON "medications"("isDiscontinued");

-- CreateIndex
CREATE UNIQUE INDEX "medications_genericName_drugClass_key" ON "medications"("genericName", "drugClass");

-- CreateIndex
CREATE INDEX "doctor_favorite_medications_doctorId_idx" ON "doctor_favorite_medications"("doctorId");

-- CreateIndex
CREATE UNIQUE INDEX "doctor_favorite_medications_doctorId_medicationId_key" ON "doctor_favorite_medications"("doctorId", "medicationId");

-- CreateIndex
CREATE INDEX "prescription_templates_doctorId_idx" ON "prescription_templates"("doctorId");

-- CreateIndex
CREATE INDEX "prescription_audit_logs_prescriptionId_idx" ON "prescription_audit_logs"("prescriptionId");

-- CreateIndex
CREATE INDEX "prescription_audit_logs_rxId_idx" ON "prescription_audit_logs"("rxId");

-- CreateIndex
CREATE INDEX "prescription_audit_logs_createdAt_idx" ON "prescription_audit_logs"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "medication_reminders_prescriptionMedicationId_key" ON "medication_reminders"("prescriptionMedicationId");

-- CreateIndex
CREATE INDEX "medication_reminders_patientId_idx" ON "medication_reminders"("patientId");

-- CreateIndex
CREATE INDEX "medication_reminders_prescriptionId_idx" ON "medication_reminders"("prescriptionId");

-- CreateIndex
CREATE INDEX "medication_reminders_isActive_endDate_idx" ON "medication_reminders"("isActive", "endDate");

-- CreateIndex
CREATE INDEX "prescriptions_parentPrescriptionId_idx" ON "prescriptions"("parentPrescriptionId");
