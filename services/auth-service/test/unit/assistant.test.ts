import { describe, expect, it } from 'vitest';
import {
  billedTokensFromUpstream,
  forwardAsk,
  forwardUpload,
  ragApiBaseFromEnv,
  sanitizeAskBody,
} from '../../src/ai/assistant.js';

describe('Enterprise AI forward', () => {
  it('keeps only the ask fields', () => {
    expect(sanitizeAskBody({
      question: 'who is vikram?',
      history: [{ role: 'user', content: 'earlier', extra: true }, { role: 'nope', content: 'x' }],
      conversation_id: 'chat-1',
      attachment_ids: ['a', 'b', 'c', 'd', 'e', 'f'],
      authorization: 'Bearer jibbr',
    })).toEqual({
      ok: true,
      body: {
        question: 'who is vikram?',
        history: [{ role: 'user', content: 'earlier' }],
        conversation_id: 'chat-1',
        attachment_ids: ['b', 'c', 'd', 'e', 'f'],
      },
    });
    const pro = sanitizeAskBody({ question: 'leave policy', history: [], model: 'pro' });
    expect(pro.ok && pro.body.model).toBe('pro');
    const dropped = sanitizeAskBody({ question: 'leave policy', history: [], model: 'turbo' });
    expect(dropped.ok && dropped.body.model).toBeUndefined();
  });

  it('bills a finished ask and a failed model run, and skips a cache hit', () => {
    const done = [
      'event: token\ndata: {"text":"Hello"}\n\n',
      'event: done\ndata: {"cached":false,"model":"pro","token_usage":{"billed_tokens":60}}\n\n',
    ].join('');
    expect(billedTokensFromUpstream(200, 'text/event-stream', done)).toBe(60);
    const cached = 'event: done\ndata: {"cached":true,"token_usage":{"billed_tokens":40}}\n\n';
    expect(billedTokensFromUpstream(200, 'text/event-stream', cached)).toBe(0);
    const failed = 'event: error\ndata: {"detail":"connection to the model failed","token_usage":{"billed_tokens":12}}\n\n';
    expect(billedTokensFromUpstream(200, 'text/event-stream', failed)).toBe(12);
    expect(billedTokensFromUpstream(500, 'application/json', JSON.stringify({
      detail: 'Search failed',
      token_usage: { billed_tokens: 9 },
    }))).toBe(9);
    expect(billedTokensFromUpstream(429, 'application/json', '{"detail":"busy"}')).toBe(0);
  });

  it('asks Enterprise AI with the service key and no Authorization header', async () => {
    const calls: { url: string; authorization: string | null; key: string | null; bypass: string | null }[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        authorization: headers.get('Authorization'),
        key: headers.get('X-Enterprise-AI-Key'),
        bypass: headers.get('X-Bypass-Cache'),
      });
      return new Response('event: done\ndata: {"route":"documents","erp_status":"","cached":false}\n\n', {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }) as typeof fetch;

    const result = await forwardAsk({
      ragBase: 'http://assistant.example',
      body: { question: 'How long is the daily working day?', history: [] },
      bypassCache: true,
      env: { RAG_SERVICE_TOKEN: 'test-key' },
      fetchImpl,
    });

    expect(calls).toEqual([{
      url: 'http://assistant.example/api/ask/stream',
      authorization: null,
      key: 'test-key',
      bypass: '1',
    }]);
    expect(result.body).not.toContain('Bearer');
  });

  it('uploads a chat file with no Authorization header', async () => {
    let authorization: string | null = 'set';
    let key: string | null = null;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      authorization = headers.get('Authorization');
      key = headers.get('X-Enterprise-AI-Key');
      expect(String(input)).toBe('http://assistant.example/api/uploads');
      expect(init?.method).toBe('POST');
      return new Response(JSON.stringify({ id: 'file_1', status: 'ready' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;
    const result = await forwardUpload({
      ragBase: 'http://assistant.example',
      method: 'POST',
      path: '/api/uploads',
      contentType: 'multipart/form-data; boundary=x',
      body: new Uint8Array([1]),
      env: { RAG_SERVICE_TOKEN: 'test-key' },
      fetchImpl,
    });
    expect(authorization).toBeNull();
    expect(key).toBe('test-key');
    expect(result.status).toBe(200);
  });

  it('reads the assistant host from RAG_API_URL', async () => {
    expect(ragApiBaseFromEnv({ RAG_API_URL: 'http://assistant.example/' })).toBe('http://assistant.example');
    expect(() => ragApiBaseFromEnv({})).toThrow('RAG_API_URL is not set');
    await expect(forwardAsk({
      ragBase: 'http://assistant.example',
      body: { question: 'Hello', history: [] },
      bypassCache: false,
      env: {},
      fetchImpl: fetch,
    })).rejects.toThrow('RAG_SERVICE_TOKEN is not set');
  });
});
