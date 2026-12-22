import { describe, expect, it } from 'vitest';
import { sanitizeAiChat } from '../../src/ai/chats.js';

describe('sanitizeAiChat', () => {
  it('keeps a committed turn and drops an in-progress upload', () => {
    const parsed = sanitizeAiChat('chat-12345678', {
      id: 'chat-12345678',
      title: 'Leave policy',
      updatedAt: 1_700_000_000_000,
      messages: [
        { id: 'u1', role: 'user', content: 'What is the leave policy?', committed: true },
        { id: 'a1', role: 'assistant', content: 'Ten days.', committed: true, route: 'documents', model: 'flash' },
      ],
      uploads: [
        { localId: 'local', id: 'file-1', filename: 'note.txt', bytes: 12, status: 'ready', detail: '', pages: 1, placed: true, messageId: 'u1' },
        { localId: 'busy', id: 'busy', filename: 'pending.pdf', bytes: 12, status: 'uploading', detail: '', pages: 0 },
      ],
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.chat.messages).toHaveLength(2);
    expect(parsed.chat.messages[1].committed).toBe(true);
    const voted = sanitizeAiChat('chat-12345678', {
      messages: [
        { id: 'u1', role: 'user', content: 'What is the leave policy?', committed: true },
        { id: 'a1', role: 'assistant', content: 'Ten days.', committed: true, vote: 'down', voteComment: 'Too short.' },
        { id: 'a2', role: 'assistant', content: 'Nope', committed: false, vote: 'up' },
      ],
    });
    expect(voted.ok && voted.chat.messages[1]).toEqual(expect.objectContaining({ vote: 'down', voteComment: 'Too short.' }));
    expect(voted.ok && voted.chat.messages[2].vote).toBeUndefined();
    expect(parsed.chat.uploads).toEqual([
      expect.objectContaining({ id: 'file-1', placed: true, messageId: 'u1' }),
    ]);
  });

  it('keeps a failed answer out of the committed history', () => {
    const parsed = sanitizeAiChat('chat-12345678', {
      messages: [
        { id: 'u1', role: 'user', content: 'Hello', committed: false },
        { id: 'a1', role: 'assistant', content: '', committed: false, error: 'Stopped before the answer finished.' },
      ],
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.chat.messages.every((message) => message.committed === false)).toBe(true);
    expect(parsed.chat.messages[1].error).toBe('Stopped before the answer finished.');
  });

  it('leaves the folder alone when a save does not mention one', () => {
    const parsed = sanitizeAiChat('chat-12345678', {
      messages: [{ id: 'u1', role: 'user', content: 'Hello', committed: true }],
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.chat.projectId).toBeUndefined();
  });

  it('reads a folder id and a move back to the common history', () => {
    const assigned = sanitizeAiChat('chat-12345678', {
      projectId: 'project-1',
      messages: [{ id: 'u1', role: 'user', content: 'Hello', committed: true }],
    });
    const cleared = sanitizeAiChat('chat-12345678', {
      projectId: null,
      messages: [{ id: 'u1', role: 'user', content: 'Hello', committed: true }],
    });
    expect(assigned.ok && assigned.chat.projectId).toBe('project-1');
    expect(cleared.ok && cleared.chat.projectId).toBe(null);
  });

  it('rejects an empty chat and a mismatched id', () => {
    expect(sanitizeAiChat('chat-12345678', { messages: [] }).ok).toBe(false);
    expect(sanitizeAiChat('chat-12345678', { id: 'other-chat-id', messages: [{ role: 'user', content: 'Hi' }] }).ok).toBe(false);
    expect(sanitizeAiChat('short', { messages: [{ role: 'user', content: 'Hi' }] }).ok).toBe(false);
  });
});
