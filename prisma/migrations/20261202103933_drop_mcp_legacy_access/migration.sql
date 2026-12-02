/*
  Warnings:

  - You are about to drop the column `blockedActions` on the `McpAssignment` table. All the data in the column will be lost.
  - You are about to drop the column `mode` on the `McpAssignment` table. All the data in the column will be lost.
  - You are about to drop the column `roleId` on the `McpAssignment` table. All the data in the column will be lost.
  - You are about to drop the `McpRole` table. If the table is not empty, all the data it contains will be lost.

*/
-- DropForeignKey
ALTER TABLE "McpAssignment" DROP CONSTRAINT "McpAssignment_roleId_fkey";

-- DropForeignKey
ALTER TABLE "McpRole" DROP CONSTRAINT "McpRole_serverId_fkey";

-- DropIndex
DROP INDEX "McpAssignment_roleId_idx";

-- AlterTable
ALTER TABLE "McpAssignment" DROP COLUMN "blockedActions",
DROP COLUMN "mode",
DROP COLUMN "roleId";

-- DropTable
DROP TABLE "McpRole";
