import { readFile } from 'node:fs/promises';
import { EnvsyncError } from '../src/errors.js';
import type { Sops, SopsFormat } from '../src/sops.js';
import type { Runner } from '../src/exec.js';
import type { Attachment, Note, Vault, VaultStatus } from '../src/bitwarden.js';
import type { Io } from '../src/io.js';

export type RecordedCall = { command: string; args: string[]; input?: string | Buffer; env?: Record<string, string> };

/** 응답을 순서대로 소비하는 녹화용 Runner. args는 prefixArgs 이후(러너에 전달된 그대로)다. */
export function recordingRunner(responses: Array<{ code?: number; stdout?: string; stderr?: string }>): {
  run: Runner;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  let i = 0;
  const run: Runner = async (command, args, opts) => {
    calls.push({ command, args: [...args], input: opts?.input, env: opts?.env });
    const r = responses[i++];
    if (!r) throw new Error(`recordingRunner: unexpected call #${i} (${args.join(' ')})`);
    return { code: r.code ?? 0, stdout: Buffer.from(r.stdout ?? '', 'utf8'), stderr: r.stderr ?? '' };
  };
  return { run, calls };
}

export class FakeVault implements Vault {
  state: VaultStatus;
  password?: string;
  notes = new Map<string, Note>();
  /** 첨부 내용: 첨부 id → 바이트. */
  blobs = new Map<string, Buffer>();
  /** true면 실제 bw의 프리미엄 없는 계정처럼 첨부를 거부한다. */
  noPremium = false;
  /** getAttachment가 돌려줄 내용을 바꿔 손상을 흉내 낸다. */
  corrupt?: (b: Buffer) => Buffer;
  failDelete = false;
  calls: string[] = [];
  private seq = 0;
  private ids = 0;

  constructor(opts: { state?: VaultStatus; password?: string } = {}) {
    this.state = opts.state ?? 'unlocked';
    this.password = opts.password;
  }

  async status(): Promise<VaultStatus> {
    return this.state;
  }

  async unlock(password: string): Promise<void> {
    if (this.password === undefined || password !== this.password) {
      throw new EnvsyncError('BW_ERROR', '마스터 비밀번호가 틀렸거나 잠금 해제 실패');
    }
    this.state = 'unlocked';
  }

  sessionToken(): string | undefined {
    return this.state === 'unlocked' ? 'fake-session' : undefined;
  }

  async lock(): Promise<void> {
    if (this.state === 'unlocked') this.state = 'locked';
  }

  async sync(): Promise<void> {}

  async findNote(name: string): Promise<Note | null> {
    return this.notes.get(name) ?? null;
  }

  async listNotes(prefix: string): Promise<Note[]> {
    return [...this.notes.values()].filter((n) => n.name.startsWith(prefix));
  }

  async upsertNote(name: string, content: string): Promise<Note> {
    const existing = this.notes.get(name);
    const note: Note = {
      id: existing?.id ?? `id-${++this.ids}`,
      name,
      notes: content,
      revisionDate: `rev-${++this.seq}`,
      attachments: existing?.attachments ?? [],
    };
    this.notes.set(name, note);
    return note;
  }

  private byId(itemId: string): Note {
    for (const n of this.notes.values()) if (n.id === itemId) return n;
    throw new EnvsyncError('BW_ERROR', 'not found');
  }

  async addAttachment(itemId: string, filePath: string): Promise<Note> {
    this.calls.push('addAttachment');
    if (this.noPremium) {
      throw new EnvsyncError('PREMIUM_REQUIRED', 'Bitwarden 첨부파일을 쓰려면 프리미엄(또는 조직) 계정이 필요합니다.');
    }
    const note = this.byId(itemId);
    const data = await readFile(filePath);
    const a: Attachment = { id: `att-${++this.ids}`, fileName: filePath.split(/[\\/]/).pop() as string, size: data.length };
    this.blobs.set(a.id, data);
    note.attachments = [...(note.attachments ?? []), a];
    note.revisionDate = `rev-${++this.seq}`;
    return { ...note };
  }

  async getAttachment(itemId: string, attachmentId: string): Promise<Buffer> {
    this.calls.push('getAttachment');
    const note = this.byId(itemId);
    const data = this.blobs.get(attachmentId);
    if (!data || !note.attachments?.some((a) => a.id === attachmentId)) throw new EnvsyncError('BW_ERROR', 'not found');
    return this.corrupt ? this.corrupt(data) : data;
  }

  async deleteAttachment(itemId: string, attachmentId: string): Promise<void> {
    this.calls.push('deleteAttachment');
    if (this.failDelete) throw new EnvsyncError('BW_ERROR', 'bw delete attachment 실행에 실패했습니다.');
    const note = this.byId(itemId);
    note.attachments = (note.attachments ?? []).filter((a) => a.id !== attachmentId);
    this.blobs.delete(attachmentId);
    note.revisionDate = `rev-${++this.seq}`;
  }

  async deleteItem(itemId: string): Promise<void> {
    this.calls.push('deleteItem');
    const note = this.byId(itemId);
    for (const a of note.attachments ?? []) this.blobs.delete(a.id);
    this.notes.delete(note.name);
  }
}

/** 암호문 = "FAKE:<format>:<base64(평문)>". lossy 형식은 복호화 때 끝 줄바꿈 하나를 잃는다. */
export class FakeSops implements Sops {
  lossy: Set<SopsFormat>;
  failEncrypt: Set<SopsFormat>;
  /** true이면 실제 sops처럼 암호화 형식과 다른 형식으로 복호화하면 실패한다. */
  strictFormat: boolean;

  constructor(opts: { lossy?: Set<SopsFormat>; failEncrypt?: Set<SopsFormat>; strictFormat?: boolean } = {}) {
    this.lossy = opts.lossy ?? new Set();
    this.failEncrypt = opts.failEncrypt ?? new Set();
    this.strictFormat = opts.strictFormat ?? false;
  }

  async checkVersion(): Promise<void> {}

  async encryptFile(plainPath: string, format: SopsFormat, _recipient: string): Promise<Buffer> {
    if (this.failEncrypt.has(format)) throw new EnvsyncError('SOPS_ERROR', 'sops 암호화에 실패했습니다.');
    const plain = await readFile(plainPath);
    return Buffer.from(`FAKE:${format}:${plain.toString('base64')}`, 'utf8');
  }

  async decryptFile(encPath: string, format: SopsFormat, identity: string): Promise<Buffer> {
    if (identity !== 'AGE-SECRET-KEY-FAKE') throw new EnvsyncError('SOPS_ERROR', 'sops 복호화에 실패했습니다.');
    const text = (await readFile(encPath)).toString('utf8');
    const m = /^FAKE:(dotenv|yaml|binary):(.*)$/s.exec(text);
    if (!m) throw new EnvsyncError('SOPS_ERROR', 'sops 복호화에 실패했습니다.');
    let plain = Buffer.from(m[2], 'base64');
    if (this.lossy.has(m[1] as SopsFormat) && plain.length > 0 && plain[plain.length - 1] === 0x0a) {
      plain = plain.subarray(0, plain.length - 1);
    }
    if (this.strictFormat && m[1] !== format) throw new EnvsyncError('SOPS_ERROR', 'sops 복호화에 실패했습니다.');
    return plain;
  }
}

export class MemoryIo implements Io {
  interactive: boolean;
  json: boolean;
  confirmAnswer: boolean;
  secret: string;
  messages: string[] = [];
  prompts: string[] = [];
  answers: string[];

  constructor(
    opts: { interactive?: boolean; json?: boolean; confirmAnswer?: boolean; secret?: string; answers?: string[] } = {},
  ) {
    this.answers = [...(opts.answers ?? [])];
    this.interactive = opts.interactive ?? true;
    this.json = opts.json ?? false;
    this.confirmAnswer = opts.confirmAnswer ?? true;
    this.secret = opts.secret ?? '';
  }

  info(msg: string): void {
    this.messages.push(msg);
  }
  warn(msg: string): void {
    this.messages.push(msg);
  }
  async confirm(msg: string): Promise<boolean> {
    this.prompts.push(msg);
    return this.confirmAnswer;
  }
  async prompt(msg: string): Promise<string> {
    this.prompts.push(msg);
    return this.answers.shift() ?? '';
  }
  async promptSecret(msg: string): Promise<string> {
    this.prompts.push(msg);
    return this.secret;
  }
}
