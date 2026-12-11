import { Request, Response } from "express";
import { renderEmailEjs } from "../helper.js";
import { emailQueue, emailQueueName } from "../jobs/EmailJob.js";
import prisma from "../config/database.js";
import { forwardAsk, forwardUpload, ragApiBaseFromEnv, readAskAnswer } from "../ai/assistant.js";
import { aiUsage as aiUsageStore } from "../ai/usage.js";

function internalAuthorized(req: Request): boolean {
  const expected = process.env.INTERNAL_SERVICE_SECRET?.trim();
  const got = req.get("x-internal-secret")?.trim();
  return Boolean(expected) && got === expected;
}

const ROOM_ID = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * Asks the assistant for one channel, thread, or DM mention.
 * The socket service is the only caller. Tokens are billed to the person who asked.
 */
export const askRoom = async (req: Request, res: Response) => {
  if (!internalAuthorized(req)) return res.status(401).json({ detail: "Unauthorized" });
  const userId = typeof req.body?.userId === "string" ? req.body.userId.trim() : "";
  const question = typeof req.body?.question === "string" ? req.body.question.trim() : "";
  const roomConversationId = typeof req.body?.roomConversationId === "string" ? req.body.roomConversationId.trim() : "";
  const files = Array.isArray(req.body?.files) ? req.body.files.slice(0, 5) : [];
  if (!userId || !question) return res.status(400).json({ detail: "That question could not be sent." });

  const attachmentIds: string[] = [];
  if (ROOM_ID.test(roomConversationId) && files.length > 0) {
    const boundary = `----jibbrai${Date.now()}`;
    const chunks: Buffer[] = [];
    for (const file of files) {
      if (!file || typeof file !== "object") continue;
      const name = typeof file.name === "string" ? file.name.replace(/["\r\n]/g, "") : "file";
      const mime = typeof file.mimeType === "string" ? file.mimeType : "application/octet-stream";
      const bytes = typeof file.base64 === "string" ? Buffer.from(file.base64, "base64") : Buffer.alloc(0);
      if (bytes.byteLength === 0 || bytes.byteLength > 2 * 1024 * 1024) continue;
      chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${mime}\r\n\r\n`));
      chunks.push(bytes);
      chunks.push(Buffer.from("\r\n"));
    }
    if (chunks.length > 0) {
      chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="conversation_id"\r\n\r\n${roomConversationId}\r\n--${boundary}--\r\n`));
      try {
        const uploaded = await forwardUpload({
          ragBase: ragApiBaseFromEnv(),
          method: "POST",
          path: "/api/uploads",
          contentType: `multipart/form-data; boundary=${boundary}`,
          body: Buffer.concat(chunks),
        });
        const payload = JSON.parse(uploaded.body) as { uploads?: { id?: string; status?: string }[]; id?: string; status?: string };
        const rows = Array.isArray(payload.uploads) ? payload.uploads : [payload];
        for (const row of rows) {
          if (row && row.status === "ready" && typeof row.id === "string") attachmentIds.push(row.id);
        }
      } catch {
        attachmentIds.length = 0;
      }
    }
  }

  try {
    const result = await forwardAsk({
      ragBase: ragApiBaseFromEnv(),
      body: {
        question,
        history: [],
        model: "flash",
        ...(attachmentIds.length > 0
          ? { conversation_id: roomConversationId, attachment_ids: attachmentIds.slice(-5) }
          : {}),
      },
      bypassCache: req.body?.bypassCache === true,
    });
    const read = readAskAnswer(result.status, result.contentType, result.body);
    try {
      await aiUsageStore.record(userId, read.billed);
    } catch {
      // The answer still returns. The running total can catch up on a later ask.
    }
    return res.json({
      answer: read.answer,
      sources: read.sources,
      route: read.route,
      ...(read.error ? { error: read.error } : {}),
    });
  } catch {
    return res.status(502).json({ detail: "The assistant could not be reached." });
  }
};

/** Internal: check if an email is registered (has a Jibbr account). Used by messaging-service before sending bridge invites. */
export const checkEmailRegistered = async (req: Request, res: Response) => {
  try {
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    if (!email) {
      return res.status(400).json({ registered: false, message: "Email is required" });
    }
    const user = await prisma.user.findUnique({
      where: { email },
      select: { id: true }
    });
    return res.status(200).json({ registered: !!user });
  } catch (error) {
    console.error("Error in checkEmailRegistered:", error);
    return res.status(500).json({ registered: false, message: "Internal server error" });
  }
};

const INVITE_TOKEN_PATTERN = /^[A-Za-z0-9-]{8,128}$/;

/**
 * Desktop (Electron) deep link for a bridge invite. Prefers an explicit `desktopUrl`,
 * then `token`, then the `token` query param of the web `url` (older messaging-service
 * callers only send `url`). Returns null when no safe token can be found.
 */
const resolveBridgeInviteDesktopUrl = (body: Record<string, unknown>): string | null => {
  const explicit = typeof body.desktopUrl === "string" ? body.desktopUrl : "";
  let token = typeof body.token === "string" ? body.token : "";
  if (!token && explicit.startsWith("jibbr://")) {
    try {
      token = new URL(explicit).searchParams.get("token") || "";
    } catch {
      token = "";
    }
  }
  if (!token && typeof body.url === "string") {
    try {
      token = new URL(body.url).searchParams.get("token") || "";
    } catch {
      token = "";
    }
  }
  if (!INVITE_TOKEN_PATTERN.test(token)) return null;
  return `jibbr://bridge-invite?token=${encodeURIComponent(token)}`;
};

export const sendBridgeInviteEmail = async (req: Request, res: Response) => {
  try {
    const { to, channelName, inviterName, url } = req.body;
    if (!to || !channelName || !inviterName || !url) {
      return res.status(400).json({
        message: "Missing required fields: to, channelName, inviterName, url",
      });
    }

    const emailBody = await renderEmailEjs("bridge-invite", {
      inviteeName: to.split("@")[0] || "there",
      channelName,
      inviterName,
      url,
      desktopUrl: resolveBridgeInviteDesktopUrl(req.body ?? {}),
    });

    await emailQueue.add(emailQueueName, {
      to,
      subject: `Jibbr | You're invited to Bridge Channel: ${channelName}`,
      body: emailBody,
    });

    return res.status(200).json({ message: "Email queued successfully" });
  } catch (error) {
    console.error("Error sending bridge invite email:", error);
    return res.status(500).json({ message: "Internal server error" });
  }
};
