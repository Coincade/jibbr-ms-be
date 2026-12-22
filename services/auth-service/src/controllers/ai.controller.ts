import { Request, Response } from 'express';
import {
  billedTokensFromUpstream,
  forwardAsk,
  forwardAssistantHealth,
  forwardUpload,
  ragApiBaseFromEnv,
  sanitizeAskBody,
  type AskForwardResult,
} from '../ai/assistant.js';
import { aiUsage as aiUsageStore } from '../ai/usage.js';
import { aiChats } from '../ai/chat-store.js';
import { sanitizeAiChat } from '../ai/chats.js';
import { aiProjects, sanitizeAiProject } from '../ai/projects.js';
import { feedbackMessageId, forwardFeedback, sanitizeFeedbackBody } from '../ai/feedback.js';
import { aiFeedbackPrompt } from '../ai/feedback-prompt.js';

export const askAi = async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) return res.status(401).json({ status: 401, message: 'Unauthorized' });
  const parsed = sanitizeAskBody(req.body);
  if (!parsed.ok) return res.status(400).json({ detail: parsed.message });

  const abort = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) abort.abort();
  };
  res.on('close', onClose);
  try {
    const result = await forwardAsk({
      ragBase: ragApiBaseFromEnv(),
      body: parsed.body,
      bypassCache: req.get('X-Bypass-Cache') === '1',
      signal: abort.signal,
    });
    let tokensUsed: number | null = null;
    try {
      tokensUsed = await aiUsageStore.record(
        userId,
        billedTokensFromUpstream(result.status, result.contentType, result.body),
      );
    } catch {
      tokensUsed = null;
    }
    if (abort.signal.aborted || res.writableEnded) return;
    res.status(result.status);
    res.setHeader('Content-Type', result.contentType);
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    if (tokensUsed != null) res.setHeader('X-Ai-Tokens-Used', String(tokensUsed));
    return res.send(result.body);
  } catch {
    if (abort.signal.aborted || res.writableEnded) return;
    return res.status(502).json({ detail: 'The assistant could not be reached.' });
  } finally {
    res.off('close', onClose);
  }
};

const CONVERSATION_ID = /^[A-Za-z0-9_-]{8,64}$/;
const UPLOAD_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_UPLOAD_BODY = 11 * 1024 * 1024;

export const aiUsage = async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) return res.status(401).json({ status: 401, message: 'Unauthorized' });
  try {
    const used = await aiUsageStore.read(userId);
    return res.json({ used });
  } catch {
    return res.status(503).json({ detail: 'AI token usage could not be read.' });
  }
};

export const assistantHealth = async (req: Request, res: Response) => {
  await proxyEnterprise(req, res, 'The assistant could not be reached.', (signal) => forwardAssistantHealth({
    ragBase: ragApiBaseFromEnv(),
    signal,
  }));
};

export const uploadToAi = async (req: Request, res: Response) => {
  const contentType = req.get('content-type') || '';
  if (!contentType.toLowerCase().includes('multipart/form-data')) {
    return res.status(400).json({ detail: 'That file could not be uploaded.' });
  }
  let body: Uint8Array;
  try {
    body = await readRawBody(req, MAX_UPLOAD_BODY);
  } catch (error) {
    if (error instanceof UploadTooLargeError) {
      return res.status(413).json({ detail: 'That file is larger than 2 MB.' });
    }
    return res.status(400).json({ detail: 'That file could not be uploaded.' });
  }
  if (body.byteLength === 0) return res.status(400).json({ detail: 'That file could not be uploaded.' });
  await proxyEnterprise(req, res, 'The file could not be uploaded.', (signal) => forwardUpload({
    ragBase: ragApiBaseFromEnv(),
    method: 'POST',
    path: '/api/uploads',
    contentType,
    body,
    signal,
  }));
};

export const listAiUploads = async (req: Request, res: Response) => {
  const conversationId = conversationIdFrom(req.query.conversation_id);
  if (!conversationId) return res.status(400).json({ detail: 'The attached files could not be loaded.' });
  await proxyEnterprise(req, res, 'The attached files could not be loaded.', (signal) => forwardUpload({
    ragBase: ragApiBaseFromEnv(),
    method: 'GET',
    path: `/api/uploads?conversation_id=${encodeURIComponent(conversationId)}`,
    signal,
  }));
};

export const getAiUpload = async (req: Request, res: Response) => {
  const id = uploadIdFrom(firstParam(req.params.id));
  if (!id) return res.status(400).json({ detail: 'That file is not in this chat.' });
  await proxyEnterprise(req, res, 'That file is not in this chat.', (signal) => forwardUpload({
    ragBase: ragApiBaseFromEnv(),
    method: 'GET',
    path: `/api/uploads/${encodeURIComponent(id)}`,
    signal,
  }));
};

export const deleteAiUpload = async (req: Request, res: Response) => {
  const id = uploadIdFrom(firstParam(req.params.id));
  const conversationId = conversationIdFrom(req.query.conversation_id);
  if (!id || !conversationId) return res.status(400).json({ detail: 'That file could not be removed.' });
  await proxyEnterprise(req, res, 'That file could not be removed.', (signal) => forwardUpload({
    ragBase: ragApiBaseFromEnv(),
    method: 'DELETE',
    path: `/api/uploads/${encodeURIComponent(id)}?conversation_id=${encodeURIComponent(conversationId)}`,
    signal,
  }));
};

async function proxyEnterprise(
  req: Request,
  res: Response,
  failureDetail: string,
  run: (signal: AbortSignal) => Promise<AskForwardResult>,
) {
  const userId = req.user?.id;
  if (!userId) return res.status(401).json({ status: 401, message: 'Unauthorized' });
  const abort = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) abort.abort();
  };
  res.on('close', onClose);
  try {
    const result = await run(abort.signal);
    if (abort.signal.aborted || res.writableEnded) return;
    res.status(result.status);
    res.setHeader('Content-Type', result.contentType || 'application/json');
    res.setHeader('Cache-Control', 'no-cache');
    return res.send(result.body);
  } catch {
    if (abort.signal.aborted || res.writableEnded) return;
    return res.status(502).json({ detail: failureDetail });
  } finally {
    res.off('close', onClose);
  }
}

class UploadTooLargeError extends Error {}

export const listAiChats = async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) return res.status(401).json({ status: 401, message: 'Unauthorized' });
  const conversations = await aiChats.list(userId);
  return res.json({ conversations });
};

export const saveAiChat = async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) return res.status(401).json({ status: 401, message: 'Unauthorized' });
  const id = firstParam(req.params.id);
  const parsed = sanitizeAiChat(typeof id === 'string' ? id : '', req.body);
  if (!parsed.ok) return res.status(400).json({ detail: parsed.message });
  const saved = await aiChats.save(userId, parsed.chat);
  if (!saved) return res.status(404).json({ detail: 'That chat belongs to another account.' });
  return res.json(saved);
};

export const listAiProjects = async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) return res.status(401).json({ status: 401, message: 'Unauthorized' });
  const projects = await aiProjects.list(userId);
  return res.json({ projects });
};

export const saveAiProject = async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) return res.status(401).json({ status: 401, message: 'Unauthorized' });
  const id = firstParam(req.params.id);
  const parsed = sanitizeAiProject(typeof id === 'string' ? id : '', req.body);
  if (!parsed.ok) return res.status(400).json({ detail: parsed.message });
  const saved = await aiProjects.save(userId, parsed.project);
  if (saved === 'full') return res.status(409).json({ detail: 'You can keep 20 projects.' });
  if (!saved) return res.status(404).json({ detail: 'That project belongs to another account.' });
  return res.json(saved);
};

export const removeAiProject = async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) return res.status(401).json({ status: 401, message: 'Unauthorized' });
  const id = firstParam(req.params.id);
  if (typeof id === 'string' && id) await aiProjects.remove(userId, id);
  return res.status(204).send();
};

export const saveAiFeedback = async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) return res.status(401).json({ status: 401, message: 'Unauthorized' });
  const parsed = sanitizeFeedbackBody(req.body, userId);
  if (!parsed.ok) return res.status(400).json({ detail: parsed.message });
  await proxyEnterprise(req, res, 'That vote could not be saved.', (signal) => forwardFeedback({
    ragBase: ragApiBaseFromEnv(),
    method: 'POST',
    path: '/api/feedback',
    body: parsed.body,
    signal,
  }));
};

export const clearAiFeedback = async (req: Request, res: Response) => {
  const messageId = feedbackMessageId(firstParam(req.params.messageId));
  if (!messageId) return res.status(400).json({ detail: 'That vote could not be cleared.' });
  await proxyEnterprise(req, res, 'That vote could not be cleared.', (signal) => forwardFeedback({
    ragBase: ragApiBaseFromEnv(),
    method: 'DELETE',
    path: `/api/feedback/${encodeURIComponent(messageId)}`,
    signal,
  }));
};

export const readAiFeedbackPrompt = async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) return res.status(401).json({ status: 401, message: 'Unauthorized' });
  try {
    return res.json(await aiFeedbackPrompt.read(userId));
  } catch {
    return res.status(503).json({ detail: 'The feedback prompt could not be read.' });
  }
};

export const countAiFeedbackPrompt = async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) return res.status(401).json({ status: 401, message: 'Unauthorized' });
  try {
    return res.json(await aiFeedbackPrompt.count(userId));
  } catch {
    return res.status(503).json({ detail: 'The feedback prompt could not be updated.' });
  }
};

export const finishAiFeedbackPrompt = async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) return res.status(401).json({ status: 401, message: 'Unauthorized' });
  try {
    return res.json(await aiFeedbackPrompt.finish(userId));
  } catch {
    return res.status(503).json({ detail: 'The feedback prompt could not be updated.' });
  }
};

export const removeAiChat = async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) return res.status(401).json({ status: 401, message: 'Unauthorized' });
  const id = firstParam(req.params.id);
  if (typeof id === 'string' && id) await aiChats.remove(userId, id);
  return res.status(204).send();
};

function firstParam(value: unknown): unknown {
  return Array.isArray(value) ? value[0] : value;
}

function conversationIdFrom(value: unknown): string | null {
  return typeof value === 'string' && CONVERSATION_ID.test(value) ? value : null;
}

function uploadIdFrom(value: unknown): string | null {
  return typeof value === 'string' && UPLOAD_ID.test(value) ? value : null;
}

function readRawBody(req: Request, limit: number): Promise<Uint8Array> {
  if (req.readableEnded) return Promise.resolve(new Uint8Array());
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (error?: Error, body?: Uint8Array) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve(body ?? new Uint8Array());
    };
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        req.destroy();
        finish(new UploadTooLargeError());
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => finish(undefined, new Uint8Array(Buffer.concat(chunks))));
    req.on('error', (error) => finish(error));
  });
}
