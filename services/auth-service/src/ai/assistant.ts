export function ragApiBaseFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.RAG_API_URL?.trim();
  if (!raw) throw new Error('RAG_API_URL is not set');
  return raw.replace(/\/$/, '');
}

function serviceKeyHeader(env: NodeJS.ProcessEnv): Record<string, string> {
  const token = env.RAG_SERVICE_TOKEN?.trim();
  if (!token) throw new Error('RAG_SERVICE_TOKEN is not set');
  return { 'X-Enterprise-AI-Key': token };
}

export interface AskPayload {
  question: string;
  history: { role: 'user' | 'assistant'; content: string }[];
  conversation_id?: string;
  attachment_ids?: string[];
  /** Omitted means flash. Only `flash` and `pro` are forwarded. */
  model?: 'flash' | 'pro';
}

export function sanitizeAskBody(input: unknown): { ok: true; body: AskPayload } | { ok: false; message: string } {
  if (!input || typeof input !== 'object') return { ok: false, message: 'That question could not be sent.' };
  const row = input as Record<string, unknown>;
  if (typeof row.question !== 'string' || !row.question.trim()) {
    return { ok: false, message: 'That question could not be sent.' };
  }
  if (row.history !== undefined && !Array.isArray(row.history)) {
    return { ok: false, message: 'That question could not be sent.' };
  }
  const history = (Array.isArray(row.history) ? row.history : []).flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const turn = item as Record<string, unknown>;
    const role = historyRole(turn.role);
    if (!role || typeof turn.content !== 'string') return [];
    return [{ role, content: turn.content }];
  });
  const body: AskPayload = { question: row.question, history };
  const conversationId = typeof row.conversation_id === 'string' ? row.conversation_id.trim() : '';
  const attachmentIds = Array.isArray(row.attachment_ids)
    ? row.attachment_ids.filter((id): id is string => typeof id === 'string' && id.trim().length > 0).map((id) => id.trim()).slice(-5)
    : [];
  if (conversationId && attachmentIds.length > 0) {
    body.conversation_id = conversationId;
    body.attachment_ids = attachmentIds;
  }
  if (row.model === 'flash' || row.model === 'pro') body.model = row.model;
  return { ok: true, body };
}

/** Billed tokens from a finished ask. A cache hit is 0. Other statuses are not billed. */
export function billedTokensFromUpstream(status: number, contentType: string, body: string): number {
  if (status === 500) return billedFromPayload(tryJson(body));
  if (status !== 200 || !contentType.toLowerCase().includes('text/event-stream')) return 0;
  let billed = 0;
  let cached = false;
  for (const block of body.replace(/\r\n/g, '\n').split('\n\n')) {
    let event = 'message';
    const data: string[] = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).trim());
    }
    if ((event !== 'done' && event !== 'error') || data.length === 0) continue;
    const payload = tryJson(data.join(''));
    if (!payload || typeof payload !== 'object') continue;
    if ((payload as { cached?: unknown }).cached === true) cached = true;
    const next = billedFromPayload(payload);
    if (next > 0) billed = next;
  }
  return cached ? 0 : billed;
}

export interface AskForwardResult {
  status: number;
  contentType: string;
  body: string;
}

/**
 * Forwards one question to Enterprise AI.
 * The Jibbr session is not forwarded. The service key comes from RAG_SERVICE_TOKEN.
 */
export async function forwardAsk(options: {
  ragBase: string;
  body: AskPayload;
  bypassCache: boolean;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): Promise<AskForwardResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    ...serviceKeyHeader(options.env ?? process.env),
  };
  if (options.bypassCache) headers['X-Bypass-Cache'] = '1';
  const response = await fetchImpl(`${options.ragBase.replace(/\/$/, '')}/api/ask/stream`, {
    method: 'POST',
    headers,
    body: JSON.stringify(options.body),
    signal: options.signal,
  });
  const raw = await response.text();
  const contentType = response.headers.get('content-type') || (response.ok ? 'text/event-stream' : 'application/json');
  return { status: response.status, contentType, body: raw };
}

/** Forwards an upload, list, or delete. Chat files do not need a token. */
export async function forwardUpload(options: {
  ragBase: string;
  method: 'GET' | 'POST' | 'DELETE';
  path: string;
  contentType?: string;
  body?: Uint8Array;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): Promise<AskForwardResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...serviceKeyHeader(options.env ?? process.env),
  };
  if (options.contentType) headers['Content-Type'] = options.contentType;
  const response = await fetchImpl(`${options.ragBase.replace(/\/$/, '')}${options.path}`, {
    method: options.method,
    headers,
    body: options.body,
    signal: options.signal,
  });
  const raw = await response.text();
  const contentType = response.headers.get('content-type') || 'application/json';
  return { status: response.status, contentType, body: raw };
}

/** Health has no token. The apps call this proxy instead of Enterprise AI. */
export async function forwardAssistantHealth(options: {
  ragBase: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): Promise<AskForwardResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(`${options.ragBase.replace(/\/$/, '')}/health`, {
    headers: { Accept: 'application/json' },
    signal: options.signal,
  });
  const raw = await response.text();
  const contentType = response.headers.get('content-type') || 'application/json';
  return { status: response.status, contentType, body: raw };
}

function historyRole(value: unknown): 'user' | 'assistant' | null {
  return value === 'user' || value === 'assistant' ? value : null;
}

function tryJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

export interface RoomAskResult {
  answer: string;
  sources: { source: string; page: number | null; text: string }[];
  route: string;
  error?: string;
  billed: number;
}

/** Reads a finished ask stream into one answer. Token pieces are joined as they arrived. */
export function readAskAnswer(status: number, contentType: string, body: string): RoomAskResult {
  const billed = billedTokensFromUpstream(status, contentType, body);
  if (status !== 200 || !contentType.toLowerCase().includes('text/event-stream')) {
    const payload = tryJson(body);
    const detail = payload && typeof payload === 'object' && typeof (payload as { detail?: unknown }).detail === 'string'
      ? (payload as { detail: string }).detail
      : 'Jibbr AI could not answer this.';
    return { answer: '', sources: [], route: '', error: detail, billed };
  }
  let answer = '';
  let route = '';
  const sources: RoomAskResult['sources'] = [];
  let error = '';
  for (const block of body.replace(/\r\n/g, '\n').split('\n\n')) {
    let event = 'message';
    const data: string[] = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).trim());
    }
    if (data.length === 0) continue;
    const payload = tryJson(data.join(''));
    if (!payload || typeof payload !== 'object') continue;
    const row = payload as Record<string, unknown>;
    if (event === 'token' && typeof row.text === 'string') answer += row.text;
    if (event === 'context' && Array.isArray(row.context)) {
      for (const item of row.context) {
        if (!item || typeof item !== 'object') continue;
        const chunk = item as Record<string, unknown>;
        if (typeof chunk.source !== 'string' || typeof chunk.text !== 'string') continue;
        sources.push({
          source: chunk.source,
          page: typeof chunk.page === 'number' ? chunk.page : null,
          text: chunk.text.slice(0, 400),
        });
      }
    }
    if (event === 'done' && typeof row.route === 'string') route = row.route;
    if (event === 'error') {
      error = typeof row.detail === 'string' && row.detail.trim() ? row.detail : 'Jibbr AI could not answer this.';
    }
  }
  return { answer: answer.trim(), sources, route, ...(error ? { error } : {}), billed };
}

function billedFromPayload(payload: unknown): number {
  if (!payload || typeof payload !== 'object') return 0;
  const usage = (payload as { token_usage?: unknown }).token_usage;
  if (!usage || typeof usage !== 'object') return 0;
  const billed = (usage as { billed_tokens?: unknown }).billed_tokens;
  if (typeof billed !== 'number' || !Number.isFinite(billed) || billed <= 0) return 0;
  return Math.floor(billed);
}
