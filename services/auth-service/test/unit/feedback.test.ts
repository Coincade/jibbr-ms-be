import { describe, expect, it } from 'vitest';
import { forwardFeedback, sanitizeFeedbackBody } from '../../src/ai/feedback.js';
import { nextFeedbackThreshold, promptDue } from '../../src/ai/feedback-prompt.js';

describe('answer feedback', () => {
  it('keeps the vote and ignores a client employee id', () => {
    const parsed = sanitizeFeedbackBody({
      message_id: 'answer-1',
      vote: 'down',
      question: 'How many casual leaves?',
      answer: 'Twelve.',
      conversation_id: 'chat-12345678',
      employee_id: 'someone-else',
      comment: ' Wrong count ',
      sources: [{ source: 'Leave Policy.pdf', page: 2, section: '', type: 'document', text: 'Twelve days.' }],
      route: 'documents',
      model: 'flash',
    }, 'user-1');
    expect(parsed).toEqual({
      ok: true,
      body: {
        message_id: 'answer-1',
        vote: 'down',
        question: 'How many casual leaves?',
        answer: 'Twelve.',
        conversation_id: 'chat-12345678',
        employee_id: 'user-1',
        comment: 'Wrong count',
        sources: [{ source: 'Leave Policy.pdf', page: 2, section: '', type: 'document', text: 'Twelve days.' }],
        route: 'documents',
        model: 'flash',
      },
    });
    expect(sanitizeFeedbackBody({ message_id: 'answer-1', vote: 'maybe', question: 'Q', answer: 'A' }, 'user-1').ok).toBe(false);
  });

  it('sends the service key and no Authorization header', async () => {
    const calls: { url: string; method: string | undefined; authorization: string | null; key: string | null; body: string }[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        method: init?.method,
        authorization: headers.get('Authorization'),
        key: headers.get('X-Enterprise-AI-Key'),
        body: typeof init?.body === 'string' ? init.body : '',
      });
      return new Response(JSON.stringify({ feedback_id: 41, message_id: 'answer-1', vote: 'up' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    await forwardFeedback({
      ragBase: 'http://assistant.example',
      method: 'POST',
      path: '/api/feedback',
      body: {
        message_id: 'answer-1',
        vote: 'up',
        question: 'How many casual leaves?',
        answer: 'Twelve.',
        employee_id: 'user-1',
      },
      env: { RAG_SERVICE_TOKEN: 'test-key' },
      fetchImpl,
    });
    await forwardFeedback({
      ragBase: 'http://assistant.example',
      method: 'DELETE',
      path: '/api/feedback/answer-1',
      env: { RAG_SERVICE_TOKEN: 'test-key' },
      fetchImpl,
    });

    expect(calls[0]).toMatchObject({
      url: 'http://assistant.example/api/feedback',
      method: 'POST',
      authorization: null,
      key: 'test-key',
    });
    expect(calls[0].body).toContain('"employee_id":"user-1"');
    expect(calls[0].body).not.toContain('Bearer');
    expect(calls[1]).toMatchObject({
      url: 'http://assistant.example/api/feedback/answer-1',
      method: 'DELETE',
      authorization: null,
      key: 'test-key',
    });
  });

  it('picks a prompt between 50 and 60 answers', () => {
    expect(nextFeedbackThreshold(() => 0)).toBe(50);
    expect(nextFeedbackThreshold(() => 0.999)).toBe(60);
    expect(promptDue(49, 50)).toBe(false);
    expect(promptDue(50, 50)).toBe(true);
    expect(promptDue(60, 0)).toBe(false);
    expect(promptDue(25, 25)).toBe(false);
  });
});
