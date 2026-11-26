import { describe, it, expect } from 'vitest';
import { parseGrokStreamJson } from '../parse.js';

const lines = (...objs: unknown[]): string => objs.map((o) => JSON.stringify(o)).join('\n');

describe('parseGrokStreamJson', () => {
  it('returns empty result for empty output', () => {
    expect(parseGrokStreamJson('')).toEqual({ sessionId: null, summary: '', errorMessage: null });
  });

  it('joins text chunks and reads session id and usage from the end event', () => {
    const out = lines(
      { type: 'thought', data: 'hmm' },
      { type: 'text', data: 'Hello, ' },
      { type: 'text', data: 'world.' },
      { type: 'end', sessionId: 'abc', usage: { input_tokens: 12, output_tokens: 3 } },
    );
    expect(parseGrokStreamJson(out)).toEqual({
      sessionId: 'abc',
      summary: 'Hello, world.',
      errorMessage: null,
      inputTokens: 12,
      outputTokens: 3,
    });
  });

  it('does not include thoughts in the summary', () => {
    const out = lines({ type: 'thought', data: 'secret' }, { type: 'text', data: 'answer' });
    expect(parseGrokStreamJson(out).summary).toBe('answer');
  });

  it('ignores unknown event types and non-JSON noise', () => {
    const out = ['not json', lines({ type: 'plan', entries: [] }, { type: 'text', data: 'ok' })].join(
      '\n',
    );
    expect(parseGrokStreamJson(out).summary).toBe('ok');
  });

  it('captures error events', () => {
    const out = lines({ type: 'error', message: 'rate limited' });
    expect(parseGrokStreamJson(out).errorMessage).toBe('rate limited');
  });

  it('accepts the single-object --output-format json form', () => {
    const out = JSON.stringify({
      text: 'Final answer',
      sessionId: 'json-1',
      stopReason: 'end_turn',
      usage: { input_tokens: 7, output_tokens: 2 },
    });
    const parsed = parseGrokStreamJson(out);
    expect(parsed.summary).toBe('Final answer');
    expect(parsed.sessionId).toBe('json-1');
    expect(parsed.inputTokens).toBe(7);
  });

  it('falls back to plain text output', () => {
    expect(parseGrokStreamJson('Just text\n').summary).toBe('Just text');
  });
});
