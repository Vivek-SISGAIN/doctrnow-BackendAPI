-- AlterTable
ALTER TABLE "insurance_provider"
  ADD COLUMN IF NOT EXISTS "hospital_id" TEXT,
  ADD COLUMN IF NOT EXISTS "is_active" BOOLEAN NOT NULL DEFAULT true,
  ALTER COLUMN "contactPhone" DROP NOT NULL,
  ALTER COLUMN "address" DROP NOT NULL;

-- CreateIndex
CREATE INDEX IF NOT EXISTS "insurance_provider_hospital_id_idx" ON "insurance_provider"("hospital_id");
