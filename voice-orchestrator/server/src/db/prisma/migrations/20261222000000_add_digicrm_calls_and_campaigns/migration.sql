-- CreateEnum
CREATE TYPE "CampaignStatus" AS ENUM ('DRAFT', 'RUNNING', 'PAUSED', 'COMPLETED', 'CANCELLED');

-- AlterTable
ALTER TABLE "calls" ADD COLUMN     "attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "campaign_id" TEXT,
ADD COLUMN     "external_ref" TEXT,
ADD COLUMN     "failure_reason" TEXT,
ADD COLUMN     "from_number" TEXT,
ADD COLUMN     "outcome" TEXT,
ADD COLUMN     "provider_line_id" TEXT,
ADD COLUMN     "provider_log_id" TEXT,
ADD COLUMN     "source" TEXT;

-- CreateTable
CREATE TABLE "call_campaigns" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "owner_user_id" TEXT NOT NULL,
    "agent_id" TEXT NOT NULL,
    "provider" "VoiceProvider" NOT NULL,
    "source" TEXT NOT NULL,
    "external_ref" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "from_number_id" TEXT NOT NULL,
    "provider_campaign_id" TEXT,
    "status" "CampaignStatus" NOT NULL DEFAULT 'DRAFT',
    "calling_hours" JSONB NOT NULL,
    "concurrency" INTEGER NOT NULL DEFAULT 1,
    "error" TEXT,
    "started_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "last_synced_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "call_campaigns_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "call_campaigns_status_idx" ON "call_campaigns"("status");

-- CreateIndex
CREATE UNIQUE INDEX "call_campaigns_tenant_id_source_external_ref_key" ON "call_campaigns"("tenant_id", "source", "external_ref");

-- CreateIndex
CREATE INDEX "calls_campaign_id_status_idx" ON "calls"("campaign_id", "status");

-- CreateIndex
CREATE INDEX "calls_source_updatedAt_idx" ON "calls"("source", "updatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "calls_tenantId_source_external_ref_key" ON "calls"("tenantId", "source", "external_ref");

-- AddForeignKey
ALTER TABLE "calls" ADD CONSTRAINT "calls_campaign_id_fkey" FOREIGN KEY ("campaign_id") REFERENCES "call_campaigns"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "call_campaigns" ADD CONSTRAINT "call_campaigns_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

