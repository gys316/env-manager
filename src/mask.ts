import { StringDecoder } from 'node:string_decoder';

export const MASK = '***';
/** 이보다 짧은 값은 가리지 않는다(출력의 흔한 글자까지 지워 버리므로). */
export const MIN_MASK_LENGTH = 4;

/**
 * 스트림 출력에서 비밀값을 `***`로 바꾼다. 청크 경계에 걸친 값도 가리도록,
 * 끝부분이 어떤 비밀값의 앞부분일 수 있으면 다음 청크(또는 end)까지 내보내지 않는다.
 */
export class Masker {
  private readonly secrets: string[];
  private readonly maxLength: number;
  private readonly decoder = new StringDecoder('utf8');
  private pending = '';

  constructor(
    secrets: Iterable<string>,
    private readonly write: (s: string) => void,
  ) {
    // 긴 값을 먼저 맞춰 본다(한 값이 다른 값의 앞부분인 경우).
    this.secrets = [...new Set(secrets)].filter((s) => s.length >= MIN_MASK_LENGTH).sort((a, b) => b.length - a.length);
    this.maxLength = this.secrets[0]?.length ?? 0;
  }

  push(chunk: Buffer | string): void {
    this.pending += typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    this.drain(false);
  }

  end(): void {
    this.pending += this.decoder.end();
    this.drain(true);
  }

  private drain(final: boolean): void {
    const s = this.pending;
    let out = '';
    let i = 0;
    let plainStart = 0;
    while (i < s.length) {
      const hit = this.secrets.find((sec) => s.startsWith(sec, i));
      if (hit) {
        out += s.slice(plainStart, i) + MASK;
        i += hit.length;
        plainStart = i;
        continue;
      }
      if (!final && s.length - i < this.maxLength) {
        const rest = s.length - i;
        if (this.secrets.some((sec) => sec.length > rest && sec.startsWith(s.slice(i)))) break;
      }
      i++;
    }
    out += s.slice(plainStart, i);
    this.pending = s.slice(i);
    if (out) this.write(out);
  }
}

/** 한 번에 가리기(오류 메시지 등). */
export function maskText(text: string, secrets: Iterable<string>): string {
  let out = '';
  const m = new Masker(secrets, (s) => (out += s));
  m.push(text);
  m.end();
  return out;
}
