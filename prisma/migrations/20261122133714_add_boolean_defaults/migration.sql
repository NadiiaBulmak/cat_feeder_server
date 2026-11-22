-- AlterTable
ALTER TABLE "Feeder" ADD COLUMN     "isActive" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "isAutoMode" BOOLEAN NOT NULL DEFAULT false;
