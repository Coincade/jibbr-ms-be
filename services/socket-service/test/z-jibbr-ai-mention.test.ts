import { describe, expect, it } from 'vitest';
import { findJibbrAiQuestion } from '../src/services/jibbr-ai-mention.service.js';

describe('jibbr ai mention question', () => {
  it('asks for a question when the message is only the mention', () => {
    expect(findJibbrAiQuestion('@[Jibbr AI](jibbr-ai)')).toEqual({ mentioned: true, question: '' });
  });

  it('keeps the words after the mention as the question', () => {
    expect(findJibbrAiQuestion('hey @[Jibbr AI](jibbr-ai) what was decided?')).toEqual({
      mentioned: true,
      question: 'hey what was decided?',
    });
  });

  it('ignores a normal message', () => {
    expect(findJibbrAiQuestion('see you at five')).toEqual({ mentioned: false, question: '' });
  });
});
