export type FeedbackVote = 'up' | 'down';

export interface FeedbackPayload {
  message_id: string;
  vote: FeedbackVote;
  question: string;
  answer: string;
  conversation_id?: string;
  employee_id: string;
  comment?: string;
  sources?: Array<{ source: string; page: number | null; section: string; type: string; text: string }>;
  route?: string;
  model?: 'flash' | 'pro';
}

const MESSAGE_ID = /^[A-Za-z0-9._:-]{1,64}$/;
const CONVERSATION_ID = /^[A-Za-z0-9_-]{8,64}$/;
const ROUTES = new Set(['documents', 'uploads', 'uploads+documents', 'general']);
const MAX_TEXT = 100_000;
const MAX_COMMENT = 2_000;
const MAX_SOURCES = 12;
const MAX_SOURCE_TEXT = 8_000;

export function sanitizeFeedbackBody(
  input: unknown,
  employeeId: string,
): { ok: true; body: FeedbackPayload } | { ok: false; message: string } {
  if (!input || typeof input !== 'object') return { ok: false, message: 'That vote could not be saved.' };
  const row = input as Record<string, unknown>;
  const messageId = typeof row.message_id === 'string' ? row.message_id.trim() : '';
  if (!MESSAGE_ID.test(messageId)) return { ok: false, message: 'That vote could not be saved.' };
  if (row.vote !== 'up' && row.vote !== 'down') return { ok: false, message: 'That vote could not be saved.' };
  if (typeof row.question !== 'string' || !row.question.trim()) {
    return { ok: false, message: 'That vote could not be saved.' };
  }
  if (typeof row.answer !== 'string' || !row.answer.trim()) {
    return { ok: false, message: 'That vote could not be saved.' };
  }
  const body: FeedbackPayload = {
    message_id: messageId,
    vote: row.vote,
    question: row.question.slice(0, MAX_TEXT),
    answer: row.answer.slice(0, MAX_TEXT),
    employee_id: employeeId,
  };
  const conversationId = typeof row.conversation_id === 'string' ? row.conversation_id.trim() : '';
  if (conversationId && CONVERSATION_ID.test(conversationId)) body.conversation_id = conversationId;
  if (typeof row.comment === 'string' && row.comment.trim()) body.comment = row.comment.trim().slice(0, MAX_COMMENT);
  const sources = sanitizeSources(row.sources);
  if (sources.length > 0) body.sources = sources;
  if (typeof row.route === 'string' && ROUTES.has(row.route)) body.route = row.route;
  if (row.model === 'flash' || row.model === 'pro') body.model = row.model;
  return { ok: true, body };
}

export function feedbackMessageId(value: unknown): string | null {
  return typeof value === 'string' && MESSAGE_ID.test(value.trim()) ? value.trim() : null;
}

/** Forwards a vote to Enterprise AI. The Jibbr session is not forwarded. */
export async function forwardFeedback(options: {
  ragBase: string;
  method: 'POST' | 'DELETE';
  path: string;
  body?: FeedbackPayload;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): Promise<{ status: number; contentType: string; body: string }> {
  const token = (options.env ?? process.env).RAG_SERVICE_TOKEN?.trim();
  if (!token) throw new Error('RAG_SERVICE_TOKEN is not set');
  const fetchImpl = options.fetchImpl ?? fetch;
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'X-Enterprise-AI-Key': token,
  };
  if (options.body) headers['Content-Type'] = 'application/json';
  const response = await fetchImpl(`${options.ragBase.replace(/\/$/, '')}${options.path}`, {
    method: options.method,
    headers,
    body: options.body ? JSON.stringify(options.body) : undefined,
    signal: options.signal,
  });
  const raw = await response.text();
  const contentType = response.headers.get('content-type') || 'application/json';
  return { status: response.status, contentType, body: raw };
}

function sanitizeSources(value: unknown): NonNullable<FeedbackPayload['sources']> {
  if (!Array.isArray(value)) return [];
  const sources: NonNullable<FeedbackPayload['sources']> = [];
  for (const item of value.slice(0, MAX_SOURCES)) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    if (typeof row.source !== 'string' || typeof row.text !== 'string') continue;
    sources.push({
      source: row.source.slice(0, 300),
      page: typeof row.page === 'number' && Number.isFinite(row.page) ? row.page : null,
      section: typeof row.section === 'string' ? row.section.slice(0, 300) : '',
      type: typeof row.type === 'string' ? row.type.slice(0, 40) : 'page',
      text: row.text.slice(0, MAX_SOURCE_TEXT),
    });
  }
  return sources;
}
