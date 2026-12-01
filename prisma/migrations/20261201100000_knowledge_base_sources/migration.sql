-- AlterTable
ALTER TABLE "VectorStore" ADD COLUMN     "storageLimitMb" INTEGER;

-- AlterTable
ALTER TABLE "VectorStoreFile" ADD COLUMN     "contentHash" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "createdBy" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "externalId" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "folderId" TEXT,
ADD COLUMN     "generation" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "origin" TEXT NOT NULL DEFAULT 'file',
ADD COLUMN     "remoteVersion" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "sourceId" TEXT,
ADD COLUMN     "title" TEXT NOT NULL DEFAULT '';

-- CreateTable
CREATE TABLE "KnowledgeFolder" (
    "id" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "parentId" TEXT,
    "name" TEXT NOT NULL,
    "createdBy" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "KnowledgeFolder_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "KnowledgeConnection" (
    "id" TEXT NOT NULL,
    "orgId" TEXT,
    "provider" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "authType" TEXT NOT NULL DEFAULT 'static',
    "config" JSONB NOT NULL DEFAULT '{}',
    "sealedSecret" TEXT NOT NULL DEFAULT '',
    "status" TEXT NOT NULL DEFAULT 'unverified',
    "lastError" TEXT NOT NULL DEFAULT '',
    "checkedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "createdBy" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "KnowledgeConnection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "KnowledgeSource" (
    "id" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "folderId" TEXT,
    "connectionId" TEXT,
    "kind" TEXT NOT NULL,
    "name" TEXT NOT NULL DEFAULT '',
    "config" JSONB NOT NULL DEFAULT '{}',
    "schedule" TEXT NOT NULL DEFAULT 'manual',
    "autoRemove" BOOLEAN NOT NULL DEFAULT false,
    "autoDiscover" BOOLEAN NOT NULL DEFAULT true,
    "status" TEXT NOT NULL DEFAULT 'idle',
    "cursor" JSONB NOT NULL DEFAULT '{}',
    "stats" JSONB NOT NULL DEFAULT '{}',
    "lastError" TEXT NOT NULL DEFAULT '',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "leaseUntil" TIMESTAMP(3),
    "lastRunAt" TIMESTAMP(3),
    "lastSuccessAt" TIMESTAMP(3),
    "nextRunAt" TIMESTAMP(3),
    "createdBy" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "KnowledgeSource_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "KnowledgePolicy" (
    "orgId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "storageLimitMb" INTEGER,
    "userLimitMb" INTEGER,
    "restrictUsers" BOOLEAN NOT NULL DEFAULT false,
    "userIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "KnowledgePolicy_pkey" PRIMARY KEY ("orgId")
);

-- CreateIndex
CREATE INDEX "KnowledgeFolder_storeId_parentId_idx" ON "KnowledgeFolder"("storeId", "parentId");

-- CreateIndex
CREATE INDEX "KnowledgeConnection_orgId_idx" ON "KnowledgeConnection"("orgId");

-- CreateIndex
CREATE INDEX "KnowledgeSource_storeId_idx" ON "KnowledgeSource"("storeId");

-- CreateIndex
CREATE INDEX "KnowledgeSource_connectionId_idx" ON "KnowledgeSource"("connectionId");

-- CreateIndex
CREATE INDEX "KnowledgeSource_status_nextRunAt_idx" ON "KnowledgeSource"("status", "nextRunAt");

-- CreateIndex
CREATE INDEX "VectorStoreFile_storeId_folderId_idx" ON "VectorStoreFile"("storeId", "folderId");

-- CreateIndex
CREATE INDEX "VectorStoreFile_sourceId_externalId_idx" ON "VectorStoreFile"("sourceId", "externalId");

-- AddForeignKey
ALTER TABLE "VectorStoreFile" ADD CONSTRAINT "VectorStoreFile_folderId_fkey" FOREIGN KEY ("folderId") REFERENCES "KnowledgeFolder"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VectorStoreFile" ADD CONSTRAINT "VectorStoreFile_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "KnowledgeSource"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeFolder" ADD CONSTRAINT "KnowledgeFolder_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "VectorStore"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeFolder" ADD CONSTRAINT "KnowledgeFolder_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "KnowledgeFolder"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeConnection" ADD CONSTRAINT "KnowledgeConnection_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeSource" ADD CONSTRAINT "KnowledgeSource_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "VectorStore"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeSource" ADD CONSTRAINT "KnowledgeSource_folderId_fkey" FOREIGN KEY ("folderId") REFERENCES "KnowledgeFolder"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeSource" ADD CONSTRAINT "KnowledgeSource_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "KnowledgeConnection"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgePolicy" ADD CONSTRAINT "KnowledgePolicy_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

