-- AlterTable
ALTER TABLE "ConnectLink" ADD COLUMN     "inviteHash" TEXT NOT NULL DEFAULT '';

-- AlterTable
ALTER TABLE "ConnectShare" ADD COLUMN     "claimedAt" TIMESTAMP(3),
ADD COLUMN     "confirmedAt" TIMESTAMP(3),
ADD COLUMN     "refusedAt" TIMESTAMP(3),
ADD COLUMN     "refusedPeer" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "secretHash" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "ConnectShare_secretHash_key" ON "ConnectShare"("secretHash");
