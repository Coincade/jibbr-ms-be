import prisma from '../config/database.js';
import { checkSpecialMentionRateLimit } from '../libs/rateLimiter.js';
import PushService from './push.service.js';

export const JIBBR_AI_MENTION_ID = 'jibbr-ai';
const JIBBR_AI_EMAIL = 'jibbr-ai@users.jibbr.invalid';
const LINE_CAP = 500;
const HISTORY = 20;
const FILE_CAP = 2 * 1024 * 1024;

export interface AssistantMeta {
  askerId: string;
  status: 'pending' | 'done' | 'error';
  question?: string;
  sourceMessageId?: string;
  sources?: { source: string; page: number | null; text: string }[];
  route?: string;
}

export function findJibbrAiQuestion(content: string): { mentioned: boolean; question: string } {
  const token = /@\[[^\]]*\]\(jibbr-ai\)/i;
  if (token.test(content)) {
    return {
      mentioned: true,
      question: content.replace(/@\[[^\]]*\]\(jibbr-ai\)/gi, ' ').replace(/\s+/g, ' ').trim(),
    };
  }
  if (/@jibbr ai\b/i.test(content)) {
    return {
      mentioned: true,
      question: content.replace(/@jibbr ai\b/gi, ' ').replace(/\s+/g, ' ').trim(),
    };
  }
  return { mentioned: false, question: '' };
}

function roomConversationId(channelId: string | null, conversationId: string | null, threadRootId: string | null): string {
  const raw = threadRootId
    ? `roomth${threadRootId}`
    : channelId
      ? `roomch${channelId}`
      : `roomdm${conversationId ?? ''}`;
  const cleaned = raw.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
  return cleaned.length >= 8 ? cleaned : `${cleaned}jibbrai`.slice(0, 64);
}

function clip(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > LINE_CAP ? `${flat.slice(0, LINE_CAP)}…` : flat;
}

async function ensureBotUser(): Promise<{ id: string; name: string }> {
  const existing = await prisma.user.findUnique({ where: { email: JIBBR_AI_EMAIL }, select: { id: true, name: true } });
  if (existing) return { id: existing.id, name: existing.name || 'Jibbr AI' };
  try {
    const created = await prisma.user.create({
      data: {
        email: JIBBR_AI_EMAIL,
        name: 'Jibbr AI',
        password: `unusable-${JIBBR_AI_MENTION_ID}-login-disabled`,
        email_verified_at: new Date(),
      },
      select: { id: true, name: true },
    });
    return { id: created.id, name: created.name || 'Jibbr AI' };
  } catch {
    const again = await prisma.user.findUnique({ where: { email: JIBBR_AI_EMAIL }, select: { id: true, name: true } });
    if (again) return { id: again.id, name: again.name || 'Jibbr AI' };
    throw new Error('Jibbr AI could not answer this.');
  }
}

async function loadTranscript(input: {
  channelId: string | null;
  conversationId: string | null;
  threadRootId: string | null;
  before: Date;
  botUserId: string;
  excludeId?: string;
}): Promise<string> {
  const where = input.threadRootId
    ? {
        deletedAt: null,
        createdAt: { lt: input.before },
        OR: [{ id: input.threadRootId }, { replyToId: input.threadRootId }],
      }
    : {
        deletedAt: null,
        createdAt: { lt: input.before },
        replyToId: null,
        ...(input.channelId ? { channelId: input.channelId } : { conversationId: input.conversationId }),
      };
  const rows = await prisma.message.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    take: HISTORY,
    include: { user: { select: { id: true, name: true } } },
  });
  const lines = rows
    .reverse()
    .map((row) => {
      if (input.excludeId && row.id === input.excludeId) return '';
      const text = clip(row.content || '');
      if (!text) return '';
      const name = row.userId === input.botUserId ? 'Jibbr AI' : (row.user.name || 'Someone');
      return `${name}: ${text}`;
    })
    .filter(Boolean);
  return lines.join('\n');
}

async function readFiles(attachments: { originalName?: string; filename?: string; mimeType?: string; size?: number; url?: string }[]): Promise<{ name: string; mimeType: string; base64: string }[]> {
  const chosen = attachments.filter((file) => file.url && /^https?:\/\//i.test(file.url) && (file.size ?? 1) > 0 && (file.size ?? 0) <= FILE_CAP).slice(0, 5);
  const files: { name: string; mimeType: string; base64: string }[] = [];
  for (const file of chosen) {
    try {
      const response = await fetch(file.url as string, { signal: AbortSignal.timeout(8000) });
      if (!response.ok) continue;
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.byteLength === 0 || bytes.byteLength > FILE_CAP) continue;
      files.push({
        name: file.originalName || file.filename || 'file',
        mimeType: file.mimeType || 'application/octet-stream',
        base64: bytes.toString('base64'),
      });
    } catch {
      // A file the assistant cannot read is left out of the question.
    }
  }
  return files;
}

function authServiceBase(): string {
  const configured = process.env.AUTH_SERVICE_INTERNAL_URL?.trim();
  if (configured) return configured.replace(/\/$/, '');
  if (process.env.NODE_ENV === 'production') {
    console.error('[jibbr-ai] AUTH_SERVICE_INTERNAL_URL is not set; channel mentions cannot reach auth');
  }
  return 'http://127.0.0.1:3001';
}

async function askAuth(body: Record<string, unknown>): Promise<{ answer: string; sources: AssistantMeta['sources']; route: string; error?: string }> {
  const secret = process.env.INTERNAL_SERVICE_SECRET?.trim();
  const base = authServiceBase();
  if (!secret) {
    console.error('[jibbr-ai] INTERNAL_SERVICE_SECRET is not set');
    return { answer: '', sources: [], route: '', error: 'Jibbr AI could not answer this.' };
  }
  let response: Response;
  try {
    response = await fetch(`${base}/api/internal/ai/room-ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-internal-secret': secret },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(120000),
    });
  } catch (error) {
    const cause = error instanceof Error ? (error as { cause?: { code?: string } }).cause : undefined;
    console.error('[jibbr-ai] could not reach auth at', base, cause?.code || (error instanceof Error ? error.message : 'error'));
    return { answer: '', sources: [], route: '', error: 'Jibbr AI could not answer this.' };
  }
  const payload = await response.json().catch(() => null) as { answer?: string; sources?: AssistantMeta['sources']; route?: string; error?: string; detail?: string } | null;
  if (!response.ok || !payload) {
    console.error('[jibbr-ai] auth rejected the mention', response.status);
    return { answer: '', sources: [], route: '', error: payload?.detail || 'Jibbr AI could not answer this.' };
  }
  return {
    answer: typeof payload.answer === 'string' ? payload.answer : '',
    sources: Array.isArray(payload.sources) ? payload.sources : [],
    route: typeof payload.route === 'string' ? payload.route : '',
    ...(payload.error ? { error: payload.error } : {}),
  };
}

function broadcast(io: any, roomId: string, event: string, payload: unknown) {
  io.to(roomId).emit(event, payload);
}

export async function answerJibbrAiMention(input: {
  io: any;
  askerId: string;
  content: string;
  channelId: string | null;
  conversationId: string | null;
  replyToId: string | null;
  isThreadReply: boolean;
  attachments: { originalName?: string; filename?: string; mimeType?: string; size?: number; url?: string }[];
  sourceMessageId: string;
}): Promise<void> {
  const found = findJibbrAiQuestion(input.content);
  if (!found.mentioned) return;
  const roomId = input.channelId || input.conversationId;
  if (!roomId) return;

  const rate = await checkSpecialMentionRateLimit(`jibbr-ai:${input.askerId}:${roomId}`, 1, 30);
  if (!rate.allowed) {
    input.io.to(`user_${input.askerId}`).emit('jibbr_ai_notice', { message: 'Wait a moment before asking Jibbr AI again.' });
    return;
  }
  const bot = await ensureBotUser();
  const threadRootId = input.isThreadReply && input.replyToId ? input.replyToId : null;
  const empty = !found.question;
  const opening = empty ? 'Ask a question after @Jibbr AI.' : 'Jibbr AI is answering.';
  const meta: AssistantMeta = {
    askerId: input.askerId,
    status: empty ? 'error' : 'pending',
    question: found.question,
    sourceMessageId: input.sourceMessageId,
  };
  const message = await prisma.message.create({
    data: {
      content: opening,
      userId: bot.id,
      channelId: input.channelId,
      conversationId: input.conversationId,
      replyToId: threadRootId,
      assistantMeta: meta as object,
    },
    include: { user: { select: { id: true, name: true, image: true } } },
  });
  const createdEvent = input.channelId ? 'new_message' : 'new_direct_message';
  const payload = {
    id: message.id,
    content: message.content,
    channelId: message.channelId,
    conversationId: message.conversationId,
    userId: message.userId,
    createdAt: message.createdAt.toISOString(),
    updatedAt: message.updatedAt.toISOString(),
    replyToId: message.replyToId,
    assistantMeta: meta,
    user: { id: message.user.id, name: message.user.name ?? 'Jibbr AI', image: message.user.image ?? undefined },
    attachments: [],
    reactions: [],
  };
  broadcast(input.io, roomId, createdEvent, payload);
  if (empty) return;

  const transcript = await loadTranscript({
    channelId: input.channelId,
    conversationId: input.conversationId,
    threadRootId,
    before: message.createdAt,
    botUserId: bot.id,
    excludeId: input.sourceMessageId,
  });
  const question = transcript
    ? `Recent conversation:\n${transcript}\n\nQuestion: ${found.question}`
    : found.question;
  const files = await readFiles(input.attachments);
  let result: { answer: string; sources: AssistantMeta['sources']; route: string; error?: string };
  try {
    result = await askAuth({
      userId: input.askerId,
      question,
      roomConversationId: roomConversationId(input.channelId, input.conversationId, threadRootId),
      files,
    });
  } catch {
    result = { answer: '', sources: [], route: '', error: 'Jibbr AI could not answer this.' };
  }
  const failed = Boolean(result.error) || !result.answer;
  const nextMeta: AssistantMeta = {
    ...meta,
    status: failed ? 'error' : 'done',
    sources: result.sources,
    route: result.route,
  };
  const content = failed ? (result.error || 'Jibbr AI could not answer this.') : result.answer;
  await prisma.message.update({
    where: { id: message.id },
    data: { content, assistantMeta: nextMeta as object },
  });
  broadcast(input.io, roomId, 'jibbr_ai_reply', {
    messageId: message.id,
    content,
    assistantMeta: nextMeta,
    channelId: input.channelId,
    conversationId: input.conversationId,
  });
  let askerOnline = false;
  try {
    const presence = await import('../websocket/index.js');
    askerOnline = await presence.isUserOnline(input.askerId);
  } catch {
    askerOnline = false;
  }
  if (!askerOnline) {
    const preview = content.replace(/\s+/g, ' ').trim().slice(0, 140);
    void PushService.sendToUser(input.askerId, {
      title: 'Jibbr AI',
      body: preview || 'Your answer is ready.',
      data: { channelId: input.channelId, conversationId: input.conversationId, messageId: message.id },
    }).catch(() => undefined);
  }
}

export async function retryJibbrAiMention(input: {
  io: any;
  askerId: string;
  messageId: string;
}): Promise<void> {
  const message = await prisma.message.findUnique({ where: { id: input.messageId } });
  if (!message || message.deletedAt) return;
  const meta = message.assistantMeta as AssistantMeta | null;
  if (!meta || meta.askerId !== input.askerId || !meta.question) return;
  const roomId = message.channelId || message.conversationId;
  if (!roomId) return;
  const bot = await ensureBotUser();
  if (message.userId !== bot.id) return;
  const pending: AssistantMeta = { ...meta, status: 'pending', sources: [] };
  await prisma.message.update({
    where: { id: message.id },
    data: { content: 'Jibbr AI is answering.', assistantMeta: pending as object },
  });
  broadcast(input.io, roomId, 'jibbr_ai_reply', {
    messageId: message.id,
    content: 'Jibbr AI is answering.',
    assistantMeta: pending,
    channelId: message.channelId,
    conversationId: message.conversationId,
  });
  const source = meta.sourceMessageId
    ? await prisma.message.findUnique({ where: { id: meta.sourceMessageId }, include: { attachments: true } })
    : null;
  const transcript = await loadTranscript({
    channelId: message.channelId,
    conversationId: message.conversationId,
    threadRootId: message.replyToId,
    before: message.createdAt,
    botUserId: bot.id,
    excludeId: meta.sourceMessageId,
  });
  const question = transcript ? `Recent conversation:\n${transcript}\n\nQuestion: ${meta.question}` : meta.question;
  let result: { answer: string; sources: AssistantMeta['sources']; route: string; error?: string };
  try {
    result = await askAuth({
      userId: input.askerId,
      question,
      roomConversationId: roomConversationId(message.channelId, message.conversationId, message.replyToId),
      files: await readFiles(source?.attachments ?? []),
      bypassCache: true,
    });
  } catch {
    result = { answer: '', sources: [], route: '', error: 'Jibbr AI could not answer this.' };
  }
  const failed = Boolean(result.error) || !result.answer;
  const nextMeta: AssistantMeta = { ...pending, status: failed ? 'error' : 'done', sources: result.sources, route: result.route };
  const content = failed ? (result.error || 'Jibbr AI could not answer this.') : result.answer;
  await prisma.message.update({ where: { id: message.id }, data: { content, assistantMeta: nextMeta as object } });
  broadcast(input.io, roomId, 'jibbr_ai_reply', {
    messageId: message.id,
    content,
    assistantMeta: nextMeta,
    channelId: message.channelId,
    conversationId: message.conversationId,
  });
}
