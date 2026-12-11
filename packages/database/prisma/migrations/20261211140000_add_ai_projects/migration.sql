-- Personal Jibbr AI folders. Existing chats stay in the common history.
CREATE TABLE "AiProject" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AiProject_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "AiProject_userId_updatedAt_idx" ON "AiProject"("userId", "updatedAt");

ALTER TABLE "AiProject" ADD CONSTRAINT "AiProject_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "AiChat" ADD COLUMN "projectId" TEXT;

CREATE INDEX "AiChat_userId_projectId_idx" ON "AiChat"("userId", "projectId");

ALTER TABLE "AiChat" ADD CONSTRAINT "AiChat_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "AiProject"("id") ON DELETE SET NULL ON UPDATE CASCADE;
