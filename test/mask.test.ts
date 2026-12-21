import { describe, expect, test } from 'vitest';
import { Masker, maskText } from '../src/mask.js';

function feed(secrets: string[], chunks: string[]): { out: string; writes: string[] } {
  const writes: string[] = [];
  const m = new Masker(secrets, (s) => writes.push(s));
  for (const c of chunks) m.push(Buffer.from(c, 'utf8'));
  m.end();
  return { out: writes.join(''), writes };
}

describe('Masker', () => {
  test('masks whole values and leaves the rest', () => {
    expect(maskText('key=sk-123456 ok sk-123456', ['sk-123456'])).toBe('key=*** ok ***');
  });

  test('masks a value split across chunks at every position', () => {
    const secret = 'sk-ABCDEFGH';
    const text = `before ${secret} after`;
    for (let i = 1; i < text.length; i++) {
      for (let j = i + 1; j < text.length; j++) {
        const { out } = feed([secret], [text.slice(0, i), text.slice(i, j), text.slice(j)]);
        expect(out).toBe('before *** after');
      }
    }
  });

  test('holds back only a possible prefix, flushes it on end', () => {
    const { writes } = feed(['secret-value'], ['hello sec']);
    expect(writes[0]).toBe('hello ');
    expect(writes.join('')).toBe('hello sec');
  });

  test('longer value wins; short values are not masked', () => {
    expect(maskText('abcdXYZ abcd', ['abcd', 'abcdXYZ'])).toBe('*** ***');
    expect(maskText('a1 b2c', ['a1', 'b2c'])).toBe('a1 b2c');
  });

  test('multi-byte characters split across chunks', () => {
    const secret = '비밀값입니다';
    const buf = Buffer.from(`x ${secret} y`, 'utf8');
    const writes: string[] = [];
    const m = new Masker([secret], (s) => writes.push(s));
    for (const b of buf) m.push(Buffer.from([b]));
    m.end();
    expect(writes.join('')).toBe('x *** y');
  });
});
