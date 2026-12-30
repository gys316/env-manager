import { EnvsyncError } from './errors.js';
import type { Executable, Runner, RunResult } from './exec.js';

export type VaultStatus = 'unauthenticated' | 'locked' | 'unlocked';
export type Attachment = { id: string; fileName: string; size: number };
/** attachments는 bw가 첨부 목록을 돌려줄 때만 채운다(없으면 undefined). */
export type Note = { id: string; name: string; notes: string; revisionDate: string; attachments?: Attachment[] };

export interface Vault {
  status(): Promise<VaultStatus>;
  unlock(password: string): Promise<void>;
  /** 이 프로세스가 쓰는 세션 토큰(BW_SESSION). 잠금 해제 전이면 undefined. */
  sessionToken(): string | undefined;
  /** bw lock: 이 PC에서 발급된 세션 토큰을 모두 무효로 만든다. */
  lock(): Promise<void>;
  sync(): Promise<void>;
  findNote(name: string): Promise<Note | null>;
  /** envsync 폴더에서 이름이 prefix로 시작하는 보안 노트를 모두 돌려준다. */
  listNotes(prefix: string): Promise<Note[]>;
  upsertNote(name: string, content: string): Promise<Note>;
  /** 디스크의 파일을 항목에 첨부한다. 첨부 목록이 담긴 항목을 돌려준다. */
  addAttachment(itemId: string, filePath: string): Promise<Note>;
  getAttachment(itemId: string, attachmentId: string): Promise<Buffer>;
  deleteAttachment(itemId: string, attachmentId: string): Promise<void>;
  /** 항목을 휴지통을 거치지 않고 지운다(envsync doctor의 임시 항목 정리용). */
  deleteItem(itemId: string): Promise<void>;
}

const FOLDER_NAME = 'envsync';
const MISSING_HINT = 'winget install Bitwarden.CLI 또는 npm i -g @bitwarden/cli';

type RawItem = {
  id: string;
  name: string;
  notes?: string | null;
  revisionDate: string;
  type?: number;
  attachments?: Array<{ id: string; fileName?: string | null; size?: string | number | null }> | null;
};

/** 실제 bw는 빈 노트에 notes: null을, 첨부 크기는 문자열로 돌려준다. */
function toNote(i: RawItem): Note {
  const note: Note = { id: i.id, name: i.name, notes: i.notes ?? '', revisionDate: i.revisionDate };
  if (Array.isArray(i.attachments)) {
    note.attachments = i.attachments.map((a) => ({ id: a.id, fileName: a.fileName ?? '', size: Number(a.size ?? 0) }));
  }
  return note;
}

const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value), 'utf8').toString('base64');

export class BwCli implements Vault {
  private folderId?: string;

  constructor(
    private readonly runner: Runner,
    private readonly exe: Executable | null,
    private session?: string,
    /** BW_SESSION이 없을 때 처음 bw를 부르기 직전에 한 번 불러 세션을 얻는다(envsync unlock이 저장한 세션). */
    private readonly loadSession?: () => Promise<string | undefined>,
  ) {}

  private loaded = false;

  /** 비밀(stdin/env 내용)이 오류 메시지에 들어가지 않도록 메시지는 고정 문구만 쓴다. */
  private async bw(args: string[], opts: { input?: string; extraEnv?: Record<string, string> } = {}): Promise<RunResult> {
    if (!this.exe) throw new EnvsyncError('MISSING_DEPENDENCY', 'Bitwarden CLI(bw)를 찾을 수 없습니다.', MISSING_HINT);
    if (!this.session && this.loadSession && !this.loaded) {
      this.loaded = true;
      this.session = await this.loadSession();
    }
    const env: Record<string, string> = { ...opts.extraEnv };
    if (this.session) env.BW_SESSION = this.session;
    const r = await this.runner(this.exe.command, [...this.exe.prefixArgs, ...args], { input: opts.input, env });
    if (r.code === 0) return r;
    if (r.code === 127) throw new EnvsyncError('MISSING_DEPENDENCY', 'Bitwarden CLI(bw)를 실행할 수 없습니다.', MISSING_HINT);
    const err = r.stderr.toLowerCase();
    if (err.includes('not logged in')) throw new EnvsyncError('NOT_LOGGED_IN', 'Bitwarden에 로그인되어 있지 않습니다.', 'bw login');
    if (err.includes('locked')) throw new EnvsyncError('VAULT_LOCKED', 'Bitwarden 보관함이 잠겨 있습니다.');
    if (err.includes('premium')) {
      throw new EnvsyncError(
        'PREMIUM_REQUIRED',
        'Bitwarden 첨부파일을 쓰려면 프리미엄(또는 조직) 계정이 필요합니다.',
        '7000바이트를 넘는 파일은 첨부로 저장합니다. 프리미엄이 없으면 envsync init --encrypt 로 sops 모드를 사용하세요.',
      );
    }
    throw new EnvsyncError('BW_ERROR', `bw ${args.slice(0, 2).join(' ')} 실행에 실패했습니다.`);
  }

  private parse<T>(r: RunResult): T {
    try {
      return JSON.parse(r.stdout.toString('utf8')) as T;
    } catch {
      throw new EnvsyncError('BW_ERROR', 'bw 출력을 해석할 수 없습니다.');
    }
  }

  async status(): Promise<VaultStatus> {
    const s = await this.rawStatus();
    // BW_SESSION이 오래되어 잠겨 보이면, 다른 터미널에서 envsync unlock으로 저장한 새 세션을 한 번 시도한다.
    if (s === 'locked' && this.session && this.loadSession && !this.loaded) {
      this.loaded = true;
      const stored = await this.loadSession();
      if (stored && stored !== this.session) {
        const previous = this.session;
        this.session = stored;
        const again = await this.rawStatus();
        if (again === 'unlocked') return again;
        this.session = previous;
      }
    }
    return s;
  }

  private async rawStatus(): Promise<VaultStatus> {
    const s = this.parse<{ status?: string }>(await this.bw(['status'])).status;
    if (s !== 'unauthenticated' && s !== 'locked' && s !== 'unlocked') {
      throw new EnvsyncError('BW_ERROR', 'bw 상태를 알 수 없습니다.');
    }
    return s;
  }

  async unlock(password: string): Promise<void> {
    let token = '';
    try {
      const r = await this.bw(['unlock', '--passwordenv', 'ENVSYNC_BW_PASSWORD', '--raw'], {
        extraEnv: { ENVSYNC_BW_PASSWORD: password },
      });
      token = r.stdout.toString('utf8').trim();
    } catch (e) {
      if (e instanceof EnvsyncError && e.code === 'MISSING_DEPENDENCY') throw e;
      throw new EnvsyncError('BW_ERROR', '마스터 비밀번호가 틀렸거나 잠금 해제 실패');
    }
    if (!token) throw new EnvsyncError('BW_ERROR', '마스터 비밀번호가 틀렸거나 잠금 해제 실패');
    this.session = token;
  }

  sessionToken(): string | undefined {
    return this.session;
  }

  async lock(): Promise<void> {
    await this.bw(['lock']);
    this.session = undefined;
  }

  async sync(): Promise<void> {
    await this.bw(['sync']);
  }

  private async lookupFolder(create: boolean): Promise<string | null> {
    if (this.folderId) return this.folderId;
    const folders = this.parse<Array<{ id: string; name: string }>>(
      await this.bw(['list', 'folders', '--search', FOLDER_NAME]),
    );
    const found = folders.find((f) => f.name === FOLDER_NAME);
    if (found) return (this.folderId = found.id);
    if (!create) return null;
    const made = this.parse<{ id: string }>(await this.bw(['create', 'folder'], { input: b64({ name: FOLDER_NAME }) }));
    return (this.folderId = made.id);
  }

  async findNote(name: string): Promise<Note | null> {
    const folderId = await this.lookupFolder(false);
    if (!folderId) return null;
    const items = this.parse<RawItem[]>(
      await this.bw(['list', 'items', '--folderid', folderId, '--search', name]),
    );
    const hits = items.filter((i) => i.name === name && i.type === 2);
    if (hits.length === 0) return null;
    if (hits.length > 1) {
      throw new EnvsyncError('DUPLICATE_ITEM', `같은 이름의 항목이 ${hits.length}개 있습니다: ${name}`, 'Bitwarden에서 중복 항목을 정리하세요.');
    }
    return toNote(hits[0]);
  }

  async listNotes(prefix: string): Promise<Note[]> {
    const folderId = await this.lookupFolder(false);
    if (!folderId) return [];
    const items = this.parse<RawItem[]>(
      await this.bw(['list', 'items', '--folderid', folderId, '--search', prefix]),
    );
    return items.filter((i) => i.type === 2 && i.name.startsWith(prefix)).map(toNote);
  }

  async upsertNote(name: string, content: string): Promise<Note> {
    const folderId = (await this.lookupFolder(true)) as string;
    const existing = await this.findNote(name);
    let result: RawItem;
    if (!existing) {
      result = this.parse<RawItem>(
        await this.bw(['create', 'item'], {
          input: b64({ type: 2, name, notes: content, folderId, secureNote: { type: 0 } }),
        }),
      );
    } else {
      const item = this.parse<Record<string, unknown>>(await this.bw(['get', 'item', existing.id]));
      item.notes = content;
      result = this.parse<RawItem>(await this.bw(['edit', 'item', existing.id], { input: b64(item) }));
    }
    return toNote(result);
  }

  /** bw는 첨부를 디스크 경로로만 받는다(stdin 불가). 첨부 이름은 파일 이름이 된다. */
  async addAttachment(itemId: string, filePath: string): Promise<Note> {
    return toNote(this.parse<RawItem>(await this.bw(['create', 'attachment', '--file', filePath, '--itemid', itemId])));
  }

  /** --output 없이 --raw면 bw가 복호화한 바이트를 stdout으로 쓴다. 평문 파일을 만들지 않는다. */
  async getAttachment(itemId: string, attachmentId: string): Promise<Buffer> {
    return (await this.bw(['get', 'attachment', attachmentId, '--itemid', itemId, '--raw'])).stdout;
  }

  async deleteAttachment(itemId: string, attachmentId: string): Promise<void> {
    await this.bw(['delete', 'attachment', attachmentId, '--itemid', itemId]);
  }

  async deleteItem(itemId: string): Promise<void> {
    await this.bw(['delete', 'item', itemId, '--permanent']);
  }
}
