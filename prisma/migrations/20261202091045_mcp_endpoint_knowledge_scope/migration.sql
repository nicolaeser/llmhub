-- AlterTable
ALTER TABLE "VirtualKey" ADD COLUMN     "knowledgeStoreIds" TEXT[] DEFAULT ARRAY[]::TEXT[];
