import type { Prisma } from '@jibbr/database';
import prisma from '../config/database.js';
import {
  MAX_AI_CHATS,
  readStoredPayload,
  type StoredAiChat,
  type StoredAiMessage,
  type StoredAiUpload,
} from './chats.js';

type ChatRow = {
  id: string;
  title: string;
  updatedAt: Date;
  payload: Prisma.JsonValue;
  projectId: string | null;
};

function fromRow(row: ChatRow): StoredAiChat | null {
  const payload = readStoredPayload(row.payload);
  if (!payload) return null;
  if (payload.messages.length === 0 && payload.uploads.length === 0) return null;
  return {
    id: row.id,
    title: row.title,
    updatedAt: row.updatedAt.getTime(),
    messages: payload.messages,
    uploads: payload.uploads,
    projectId: row.projectId,
  };
}

function jsonObject(fields: Record<string, Prisma.InputJsonValue | null | undefined>): Prisma.InputJsonObject {
  const row: Record<string, Prisma.InputJsonValue | null> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) row[key] = value;
  }
  return row;
}

function messageJson(message: StoredAiMessage): Prisma.InputJsonObject {
  const context = message.context?.map((chunk) => jsonObject({
    source: chunk.source,
    page: chunk.page,
    section: chunk.section,
    type: chunk.type,
    text: chunk.text,
  }));
  return jsonObject({
    id: message.id,
    role: message.role,
    content: message.content,
    committed: message.committed === true,
    error: message.error,
    route: message.route,
    requestedModel: message.requestedModel,
    model: message.model,
    context: context && context.length > 0 ? context : undefined,
    vote: message.vote,
    voteComment: message.voteComment,
  });
}

function uploadJson(upload: StoredAiUpload): Prisma.InputJsonObject {
  return jsonObject({
    localId: upload.localId,
    id: upload.id,
    filename: upload.filename,
    bytes: upload.bytes,
    status: upload.status,
    detail: upload.detail,
    pages: upload.pages,
    messageId: upload.messageId,
    placed: upload.placed,
  });
}

function chatPayload(chat: StoredAiChat): Prisma.InputJsonObject {
  return jsonObject({
    messages: chat.messages.map(messageJson),
    uploads: (chat.uploads ?? []).map(uploadJson),
  });
}

function savedChat(row: ChatRow, chat: StoredAiChat): StoredAiChat {
  return fromRow(row) ?? {
    id: chat.id,
    title: row.title,
    updatedAt: row.updatedAt.getTime(),
    messages: chat.messages,
    uploads: chat.uploads ?? [],
    projectId: row.projectId,
  };
}

/** `undefined` keeps the column. A missing project becomes the common history. */
async function resolveProjectId(userId: string, projectId: string | null | undefined): Promise<string | null | undefined> {
  if (projectId === undefined) return undefined;
  if (!projectId) return null;
  const found = await prisma.aiProject.findFirst({
    where: { id: projectId, userId },
    select: { id: true },
  });
  return found ? found.id : null;
}

export const aiChats = {
  async list(userId: string): Promise<StoredAiChat[]> {
    const rows: ChatRow[] = await prisma.aiChat.findMany({
      where: { userId },
      orderBy: { updatedAt: 'desc' },
      take: MAX_AI_CHATS,
    });
    const chats: StoredAiChat[] = [];
    for (const row of rows) {
      const chat = fromRow(row);
      if (chat) chats.push(chat);
    }
    return chats;
  },

  /** Returns null when the id is already owned by a different user. */
  async save(userId: string, chat: StoredAiChat): Promise<StoredAiChat | null> {
    const existing = await prisma.aiChat.findUnique({
      where: { id: chat.id },
      select: { userId: true },
    });
    if (existing && existing.userId !== userId) return null;

    const projectId = await resolveProjectId(userId, chat.projectId);
    const data = {
      title: chat.title,
      payload: chatPayload(chat),
      updatedAt: new Date(chat.updatedAt),
      ...(projectId !== undefined ? { projectId } : {}),
    };
    const saved = existing
      ? await prisma.aiChat.update({ where: { id: chat.id }, data })
      : await prisma.aiChat.create({
        data: { id: chat.id, userId, ...data, projectId: projectId ?? null },
      });

    await trim(userId);
    return savedChat(saved, chat);
  },

  async remove(userId: string, id: string): Promise<void> {
    await prisma.aiChat.deleteMany({ where: { id, userId } });
  },
};

async function trim(userId: string): Promise<void> {
  const rows: { id: string }[] = await prisma.aiChat.findMany({
    where: { userId },
    orderBy: { updatedAt: 'desc' },
    select: { id: true },
  });
  const extra = rows.slice(MAX_AI_CHATS).map((row) => row.id);
  if (extra.length === 0) return;
  await prisma.aiChat.deleteMany({ where: { userId, id: { in: extra } } });
}
