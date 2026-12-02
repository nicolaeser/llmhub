-- AlterTable
ALTER TABLE "VirtualKey" ADD COLUMN     "systemPermissions" TEXT[] DEFAULT ARRAY[]::TEXT[];
