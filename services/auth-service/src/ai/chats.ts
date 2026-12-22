export const MAX_AI_CHATS = 40;
const MAX_MESSAGES = 200;
const MAX_CONTENT = 100_000;
const MAX_TITLE = 80;
const MAX_UPLOADS = 5;
const MAX_CONTEXT = 12;
const MAX_CONTEXT_TEXT = 8_000;

const CHAT_ID = /^[A-Za-z0-9_-]{8,64}$/;
const PROJECT_ID = CHAT_ID;
const ROUTES = new Set([
  'documents',
  'uploads',
  'uploads+documents',
  'general',
]);

export interface StoredAiUpload {
  localId: string;
  id: string;
  filename: string;
  bytes: number;
  status: 'ready' | 'failed';
  detail: string;
  pages: number;
  messageId?: string;
  placed?: boolean;
}

export interface StoredAiMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  committed?: boolean;
  error?: string;
  route?: string;
  requestedModel?: 'flash' | 'pro';
  model?: 'flash' | 'pro';
  context?: Array<{ source: string; page: number | null; section: string; type: string; text: string }>;
  vote?: 'up' | 'down';
  voteComment?: string;
}

export interface StoredAiChat {
  id: string;
  title: string;
  updatedAt: number;
  messages: StoredAiMessage[];
  uploads?: StoredAiUpload[];
  /**
   * Folder this chat belongs to. `null` is the common history.
   * Absent means this save does not change the folder already stored.
   */
  projectId?: string | null;
}

export type SanitizeResult =
  | { ok: true; chat: StoredAiChat }
  | { ok: false; message: string };

/** Read a stored JSON payload back into the same shape `sanitizeAiChat` writes. */
export function readStoredPayload(payload: unknown): { messages: StoredAiMessage[]; uploads: StoredAiUpload[] } | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const row = payload as Record<string, unknown>;
  return {
    messages: sanitizeMessages(row.messages),
    uploads: sanitizeUploads(row.uploads),
  };
}

export function sanitizeAiChat(id: string, body: unknown): SanitizeResult {
  if (!CHAT_ID.test(id)) return { ok: false, message: 'That chat id is not valid.' };
  if (!body || typeof body !== 'object') return { ok: false, message: 'The chat could not be read.' };
  const row = body as Record<string, unknown>;
  if (typeof row.id === 'string' && row.id !== id) return { ok: false, message: 'The chat id does not match.' };

  const messages = sanitizeMessages(row.messages);
  const uploads = sanitizeUploads(row.uploads);
  if (messages.length === 0 && uploads.length === 0) {
    return { ok: false, message: 'An empty chat is not saved.' };
  }

  const titleSource = typeof row.title === 'string' && row.title.trim()
    ? row.title.trim()
    : messages.find((message) => message.role === 'user')?.content ?? 'New chat';
  const updatedAt = typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt) && row.updatedAt > 0
    ? Math.floor(row.updatedAt)
    : Date.now();

  return {
    ok: true,
    chat: {
      id,
      title: titleSource.replace(/\s+/g, ' ').slice(0, MAX_TITLE),
      updatedAt,
      messages,
      uploads,
      projectId: readProjectId(row),
    },
  };
}

/** Missing or unreadable means "leave the stored folder alone". */
function readProjectId(row: Record<string, unknown>): string | null | undefined {
  if (!Object.prototype.hasOwnProperty.call(row, 'projectId')) return undefined;
  if (row.projectId === null || row.projectId === '') return null;
  if (typeof row.projectId === 'string' && PROJECT_ID.test(row.projectId)) return row.projectId;
  return undefined;
}

function sanitizeMessages(value: unknown): StoredAiMessage[] {
  if (!Array.isArray(value)) return [];
  const messages: StoredAiMessage[] = [];
  for (const item of value.slice(0, MAX_MESSAGES)) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    if (row.role !== 'user' && row.role !== 'assistant') continue;
    if (typeof row.content !== 'string') continue;
    if (!row.content && row.role === 'user') continue;
    const content = row.content.slice(0, MAX_CONTENT);
    const error = typeof row.error === 'string' && row.error.trim() ? row.error.trim().slice(0, 2000) : undefined;
    if (row.role === 'assistant' && !content && !error) continue;
    const context = sanitizeContext(row.context);
    const requestedModel = row.requestedModel === 'flash' || row.requestedModel === 'pro' ? row.requestedModel : undefined;
    const model = row.model === 'flash' || row.model === 'pro' ? row.model : undefined;
    const route = typeof row.route === 'string' && ROUTES.has(row.route) ? row.route : undefined;
    const vote = row.role === 'assistant' && row.committed === true && !error && (row.vote === 'up' || row.vote === 'down')
      ? row.vote
      : undefined;
    const voteComment = vote === 'down' && typeof row.voteComment === 'string' && row.voteComment.trim()
      ? row.voteComment.trim().slice(0, 2000)
      : undefined;
    messages.push({
      id: typeof row.id === 'string' && row.id.trim() ? row.id.trim().slice(0, 64) : `${row.role}-${messages.length}`,
      role: row.role,
      content,
      committed: row.committed === true,
      ...(error ? { error } : {}),
      ...(route ? { route } : {}),
      ...(requestedModel ? { requestedModel } : {}),
      ...(model ? { model } : {}),
      ...(context.length > 0 ? { context } : {}),
      ...(vote ? { vote } : {}),
      ...(voteComment ? { voteComment } : {}),
    });
  }
  return messages;
}

function sanitizeContext(value: unknown): NonNullable<StoredAiMessage['context']> {
  if (!Array.isArray(value)) return [];
  const chunks: NonNullable<StoredAiMessage['context']> = [];
  for (const item of value.slice(0, MAX_CONTEXT)) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    if (typeof row.source !== 'string' || typeof row.text !== 'string') continue;
    chunks.push({
      source: row.source.slice(0, 300),
      page: typeof row.page === 'number' && Number.isFinite(row.page) ? row.page : null,
      section: typeof row.section === 'string' ? row.section.slice(0, 300) : '',
      type: typeof row.type === 'string' ? row.type.slice(0, 40) : 'page',
      text: row.text.slice(0, MAX_CONTEXT_TEXT),
    });
  }
  return chunks;
}

function sanitizeUploads(value: unknown): StoredAiUpload[] {
  if (!Array.isArray(value)) return [];
  const uploads: StoredAiUpload[] = [];
  for (const item of value) {
    if (uploads.length >= MAX_UPLOADS) break;
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    if (row.status !== 'ready' && row.status !== 'failed') continue;
    if (typeof row.filename !== 'string' || !row.filename.trim()) continue;
    const id = typeof row.id === 'string' && row.id.trim() ? row.id.trim().slice(0, 128) : '';
    const localId = typeof row.localId === 'string' && row.localId.trim() ? row.localId.trim().slice(0, 128) : id;
    if (!localId || (row.status === 'ready' && !id)) continue;
    uploads.push({
      localId,
      id: id || localId,
      filename: row.filename.trim().slice(0, 300),
      bytes: typeof row.bytes === 'number' && row.bytes > 0 ? Math.floor(row.bytes) : 0,
      status: row.status,
      detail: typeof row.detail === 'string' ? row.detail.slice(0, 500) : '',
      pages: typeof row.pages === 'number' && row.pages > 0 ? Math.floor(row.pages) : 0,
      ...(typeof row.messageId === 'string' && row.messageId ? { messageId: row.messageId.slice(0, 64) } : {}),
      ...(row.placed === true ? { placed: true } : row.placed === false ? { placed: false } : {}),
    });
  }
  return uploads;
}
