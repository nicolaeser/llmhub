-- AlterTable
ALTER TABLE "VirtualKey" ADD COLUMN     "kind" TEXT NOT NULL DEFAULT 'api',
ADD COLUMN     "mcpServerIds" TEXT[] DEFAULT ARRAY[]::TEXT[];
