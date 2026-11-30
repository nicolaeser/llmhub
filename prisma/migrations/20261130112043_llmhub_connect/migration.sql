-- CreateTable
CREATE TABLE "ConnectShare" (
    "id" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "keyId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "usageCeiling" INTEGER NOT NULL DEFAULT 100,
    "peerName" TEXT NOT NULL DEFAULT '',
    "peerVersion" TEXT NOT NULL DEFAULT '',
    "lastSeenAt" TIMESTAMP(3),
    "createdById" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ConnectShare_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ConnectShareAccount" (
    "shareId" TEXT NOT NULL,
    "providerId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ConnectShareAccount_pkey" PRIMARY KEY ("shareId","providerId")
);

-- CreateTable
CREATE TABLE "ConnectLink" (
    "id" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "baseUrl" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "internal" BOOLEAN NOT NULL DEFAULT false,
    "status" TEXT NOT NULL DEFAULT 'active',
    "error" TEXT NOT NULL DEFAULT '',
    "hostName" TEXT NOT NULL DEFAULT '',
    "hostVersion" TEXT NOT NULL DEFAULT '',
    "hostPaused" BOOLEAN NOT NULL DEFAULT false,
    "usageCeiling" INTEGER NOT NULL DEFAULT 100,
    "syncedAt" TIMESTAMP(3),
    "checkedAt" TIMESTAMP(3),
    "createdById" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ConnectLink_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ConnectAccount" (
    "providerId" TEXT NOT NULL,
    "linkId" TEXT NOT NULL,
    "remoteId" TEXT NOT NULL,
    "account" TEXT NOT NULL DEFAULT '',
    "plan" TEXT NOT NULL DEFAULT '',
    "status" TEXT NOT NULL DEFAULT 'active',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ConnectAccount_pkey" PRIMARY KEY ("providerId")
);

-- CreateIndex
CREATE UNIQUE INDEX "ConnectShare_tokenHash_key" ON "ConnectShare"("tokenHash");

-- CreateIndex
CREATE UNIQUE INDEX "ConnectShare_keyId_key" ON "ConnectShare"("keyId");

-- CreateIndex
CREATE INDEX "ConnectShare_createdAt_idx" ON "ConnectShare"("createdAt");

-- CreateIndex
CREATE INDEX "ConnectShareAccount_providerId_idx" ON "ConnectShareAccount"("providerId");

-- CreateIndex
CREATE INDEX "ConnectLink_createdAt_idx" ON "ConnectLink"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "ConnectAccount_linkId_remoteId_key" ON "ConnectAccount"("linkId", "remoteId");

-- AddForeignKey
ALTER TABLE "ConnectShare" ADD CONSTRAINT "ConnectShare_keyId_fkey" FOREIGN KEY ("keyId") REFERENCES "VirtualKey"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConnectShareAccount" ADD CONSTRAINT "ConnectShareAccount_shareId_fkey" FOREIGN KEY ("shareId") REFERENCES "ConnectShare"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConnectShareAccount" ADD CONSTRAINT "ConnectShareAccount_providerId_fkey" FOREIGN KEY ("providerId") REFERENCES "ProviderConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConnectAccount" ADD CONSTRAINT "ConnectAccount_providerId_fkey" FOREIGN KEY ("providerId") REFERENCES "ProviderConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConnectAccount" ADD CONSTRAINT "ConnectAccount_linkId_fkey" FOREIGN KEY ("linkId") REFERENCES "ConnectLink"("id") ON DELETE CASCADE ON UPDATE CASCADE;
