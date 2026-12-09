-- Jibbr AI transcripts. The id is the chat UUID both apps already use for file uploads.
CREATE TABLE IF NOT EXISTS "AiChat" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "AiChat_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "AiChat_userId_updatedAt_idx" ON "AiChat"("userId", "updatedAt");

DO $$ BEGIN
    ALTER TABLE "AiChat"
        ADD CONSTRAINT "AiChat_userId_fkey"
        FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;
