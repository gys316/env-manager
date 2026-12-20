import { readFile, rename, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import type { Attachment, Vault } from './bitwarden.js';
import type { Config } from './config.js';
import { fileFormat } from './detect.js';
import { EnvsyncError } from './errors.js';
import type { Sops, SopsFormat } from './sops.js';
import { sha256 } from './state.js';

export type Remote = { content: Buffer; version: string; warning?: string };

/** configChanged: 쓰는 도중 `.envsync.config`(formats)를 바꿨다(커밋 안내가 필요). */
export type WriteResult = { version: string; warning?: string; configChanged?: true };

export interface Backend {
  read(path: string): Promise<Remote | null>;
  version(path: string): Promise<string | null>;
  write(path: string, content: Buffer): Promise<WriteResult>;
}

export const noteName = (repo: string, filePath: string): string => `envsync:${repo}:${filePath}`;
export const keyNoteName = (repo: string): string => `envsync:${repo}:age-key`;

/** 노트 본문에 직접 넣는 한도. 넘으면 같은 항목의 첨부파일에 저장한다. */
const MAX_NOTE_BYTES = 7000;

/** 노트 본문이 이 접두어로 시작하면 내용이 아니라 첨부를 가리키는 포인터다. */
export const ATTACHMENT_PREFIX = 'envsync:attachment ';

/** id가 null이면 "올리는 중"(첨부를 붙이기 전에 만든 항목): 원격에 없는 것으로 본다. */
type Pointer = { v: 1; id: string | null; sha256: string; size: number };

function parsePointer(notes: string): Pointer | undefined {
  if (!notes.startsWith(ATTACHMENT_PREFIX)) return undefined;
  try {
    const p = JSON.parse(notes.slice(ATTACHMENT_PREFIX.length)) as Partial<Pointer>;
    if (p.v === 1 && (p.id === null || typeof p.id === 'string') && typeof p.sha256 === 'string' && typeof p.size === 'number') {
      return { v: 1, id: p.id, sha256: p.sha256, size: p.size };
    }
  } catch {
    // 아래에서 오류
  }
  throw new EnvsyncError('BW_ERROR', 'Bitwarden 항목의 첨부 포인터를 해석할 수 없습니다.', '로컬 파일이 맞으면 envsync push --force 로 다시 올리세요.');
}

const pointerText = (p: Pointer): string => ATTACHMENT_PREFIX + JSON.stringify(p);

/**
 * 첨부로 저장한 파일의 원격 버전은 첨부 id다. 첨부를 올리거나 지워도 항목의 revisionDate가 바뀌므로
 * (옛 첨부 정리, 실패한 업로드 되돌리기) revisionDate를 쓰면 내용이 같은데도 충돌로 보인다.
 * 첨부 id는 올릴 때마다 새로 생기므로 내용이 바뀌면 반드시 바뀐다.
 */
const attachmentVersion = (id: string): string => `attachment:${id}`;

export class VaultBackend implements Backend {
  constructor(
    private readonly root: string,
    private readonly vault: Vault,
    private readonly config: Config,
  ) {}

  async read(p: string): Promise<Remote | null> {
    const note = await this.vault.findNote(noteName(this.config.repo, p));
    if (!note) return null;
    const ptr = parsePointer(note.notes);
    if (!ptr) return { content: Buffer.from(note.notes, 'utf8'), version: note.revisionDate };
    if (ptr.id === null) return null;
    if (!note.attachments?.some((a) => a.id === ptr.id)) {
      throw new EnvsyncError('BW_ERROR', `${p}: Bitwarden 항목에 내용이 담긴 첨부파일이 없습니다.`, '로컬 파일이 맞으면 envsync push --force 로 다시 올리세요.');
    }
    const content = await this.vault.getAttachment(note.id, ptr.id);
    if (sha256(content) !== ptr.sha256) {
      throw new EnvsyncError('BW_ERROR', `${p}: 내려받은 첨부파일이 기록된 해시와 다릅니다.`, '로컬 파일이 맞으면 envsync push --force 로 다시 올리세요.');
    }
    return { content, version: attachmentVersion(ptr.id) };
  }

  async version(p: string): Promise<string | null> {
    const note = await this.vault.findNote(noteName(this.config.repo, p));
    if (!note) return null;
    const ptr = parsePointer(note.notes);
    if (!ptr) return note.revisionDate;
    return ptr.id === null ? null : attachmentVersion(ptr.id);
  }

  /**
   * 전제(SopsBackend.write와 같음): 큰 파일은 작업 트리의 평문 파일(<root>/<path>)을 bw에 그대로 넘기므로
   * content는 디스크의 그 파일 내용과 같아야 한다. 평문 사본은 만들지 않는다.
   */
  async write(p: string, content: Buffer): Promise<WriteResult> {
    // 노트와 diff는 문자열로 다루므로 UTF-8로 그대로 되돌릴 수 없는 내용(UTF-16, 바이너리)은 받지 않는다.
    if (content.includes(0) || !Buffer.from(content.toString('utf8'), 'utf8').equals(content)) {
      throw new EnvsyncError(
        'UNSUPPORTED_FILE',
        `${p}: UTF-8 텍스트가 아니라 Bitwarden 노트에 그대로 저장할 수 없습니다.`,
        '파일을 UTF-8로 다시 저장하거나(PowerShell 5.1의 > 리디렉션은 UTF-16으로 저장합니다), envsync init --encrypt 로 sops 모드를 사용하세요.',
      );
    }
    const name = noteName(this.config.repo, p);
    const text = content.toString('utf8');
    if (content.length <= MAX_NOTE_BYTES && !text.startsWith(ATTACHMENT_PREFIX)) {
      const note = await this.vault.upsertNote(name, text);
      const stale = note.attachments ?? [];
      if (stale.length === 0) return { version: note.revisionDate };
      // 첨부를 지우면 revisionDate가 다시 바뀌므로 정리한 뒤의 값을 버전으로 쓴다.
      const failed = await this.removeAttachments(note.id, stale, null);
      const after = await this.vault.findNote(name);
      return this.result(p, after?.revisionDate ?? note.revisionDate, failed);
    }
    return this.writeAttachment(p, name, content);
  }

  private async writeAttachment(p: string, name: string, content: Buffer): Promise<WriteResult> {
    const hash = sha256(content);
    const plainPath = path.join(this.root, ...p.split('/'));
    if (!(await readFile(plainPath)).equals(content)) {
      throw new EnvsyncError('USAGE', `${p}: 올리는 도중 파일이 바뀌었습니다.`, '다시 push하세요.');
    }

    // (1) 첨부를 붙일 항목. 새 항목은 "올리는 중" 포인터로 만든다(중간에 실패해도 빈 내용으로 읽히지 않게).
    const item =
      (await this.vault.findNote(name)) ??
      (await this.vault.upsertNote(name, pointerText({ v: 1, id: null, sha256: hash, size: content.length })));
    const before = new Set((item.attachments ?? []).map((a) => a.id));

    // (2) 새 첨부를 올리고 (3) 내려받아 확인한다. 포인터를 바꾸기 전이라 실패해도 원격은 이전 내용 그대로다.
    const added = (await this.vault.addAttachment(item.id, plainPath)).attachments?.filter((a) => !before.has(a.id)) ?? [];
    if (added.length !== 1) {
      throw new EnvsyncError('BW_ERROR', `${p}: 올린 첨부파일을 Bitwarden 항목에서 찾을 수 없습니다.`);
    }
    const attachmentId = added[0].id;
    const back = await this.vault.getAttachment(item.id, attachmentId);
    if (!back.equals(content)) {
      await this.vault.deleteAttachment(item.id, attachmentId).catch(() => {});
      throw new EnvsyncError('BW_ERROR', `${p}: 올린 첨부파일이 원본과 일치하지 않습니다.`);
    }

    // (4) 포인터를 새 첨부로 바꾼다. (5) 옛 첨부를 지운다.
    const note = await this.vault.upsertNote(name, pointerText({ v: 1, id: attachmentId, sha256: hash, size: content.length }));
    const failed = await this.removeAttachments(note.id, note.attachments ?? [], attachmentId);
    return this.result(p, attachmentVersion(attachmentId), failed);
  }

  /** 옛 첨부를 지우지 못했어도 내용은 이미 맞으므로 경고로만 알린다. */
  private result(p: string, version: string, failedDeletes: number): WriteResult {
    if (failedDeletes === 0) return { version };
    return {
      version,
      warning: `${p}: Bitwarden 항목의 이전 첨부파일 ${failedDeletes}개를 지우지 못했습니다. 내용은 정상이며, 다음에 이 파일을 push할 때 다시 지웁니다.`,
    };
  }

  /** keep 말고 모든 첨부를 지우고, 지우지 못한 개수를 돌려준다. */
  private async removeAttachments(itemId: string, attachments: Attachment[], keep: string | null): Promise<number> {
    let failed = 0;
    for (const a of attachments) {
      if (a.id === keep) continue;
      try {
        await this.vault.deleteAttachment(itemId, a.id);
      } catch (e) {
        if (!(e instanceof EnvsyncError)) throw e;
        failed++;
      }
    }
    return failed;
  }
}

export class SopsBackend implements Backend {
  private identity?: string;

  constructor(
    private readonly root: string,
    private readonly vault: Vault,
    private readonly sops: Sops,
    private config: Config,
    private readonly onConfigChange: (c: Config) => Promise<void>,
  ) {}

  private encPath(p: string): string {
    return path.join(this.root, ...p.split('/')) + '.enc';
  }

  private format(p: string): SopsFormat {
    return this.config.formats?.[p] ?? fileFormat(p) ?? 'dotenv';
  }

  private recipient(): string {
    const r = this.config.sops?.recipient;
    if (!r) throw new EnvsyncError('NOT_INITIALIZED', 'sops 수신자(recipient) 설정이 없습니다.', 'envsync init --encrypt');
    return r;
  }

  /** 개인키는 처음 필요할 때 한 번만 읽어 인스턴스 메모리에만 둔다. */
  private async key(): Promise<string> {
    if (this.identity) return this.identity;
    const note = await this.vault.findNote(keyNoteName(this.config.repo));
    const identity = note?.notes.trim() ?? '';
    if (identity === '') {
      throw new EnvsyncError('NOT_INITIALIZED', 'Bitwarden에 age 개인키 항목이 없습니다.', 'envsync init --encrypt 로 키를 만들거나 다른 기기에서 키를 옮겨 오세요.');
    }
    return (this.identity = identity);
  }

  private async readEnc(p: string): Promise<Buffer | null> {
    try {
      return await readFile(this.encPath(p));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
  }

  async version(p: string): Promise<string | null> {
    const enc = await this.readEnc(p);
    return enc ? sha256(enc) : null;
  }

  async read(p: string): Promise<Remote | null> {
    const enc = await this.readEnc(p);
    if (!enc) return null;
    const identity = await this.key();
    const f = this.format(p);
    const version = sha256(enc);
    const isSopsError = (e: unknown) => e instanceof EnvsyncError && e.code === 'SOPS_ERROR';
    try {
      return { content: await this.sops.decryptFile(this.encPath(p), f, identity), version };
    } catch (e) {
      if (f === 'binary' || !isSopsError(e)) throw e;
    }
    // 다른 PC에서 binary로 바꾼 뒤 .envsync.config의 formats를 커밋하지 않은 경우: binary로 다시 시도한다.
    // (sops는 형식이 다르면 복호화에 실패하므로, binary로 성공하면 binary 암호문이다.)
    try {
      const content = await this.sops.decryptFile(this.encPath(p), 'binary', identity);
      return {
        content,
        version,
        warning: `${p}: .enc 파일이 binary 형식인데 .envsync.config의 formats에 기록이 없습니다. 이 파일을 binary로 바꾼 PC에서 .envsync.config를 커밋했는지 확인하세요.`,
      };
    } catch (e) {
      if (!isSopsError(e)) throw e;
      throw new EnvsyncError(
        'SOPS_ERROR',
        `${p}.enc 복호화에 실패했습니다.`,
        `.envsync.config의 형식(formats) 기록이 .enc와 맞지 않거나(.envsync.config가 .enc와 함께 커밋되었는지 확인), 이 레포의 age 키가 아니거나, 파일이 손상되었습니다.`,
      );
    }
  }

  /**
   * 전제: sops.encryptFile은 작업 트리의 평문 파일(<root>/<path>)을 직접 읽으므로,
   * 인자로 받은 content는 디스크의 그 파일 내용과 같아야 한다(push는 항상 디스크에서 읽은 내용을 넘긴다).
   * 암호문만 `<path>.enc.tmp`에 쓴 뒤 rename한다. 평문은 어디에도 쓰지 않는다.
   */
  async write(p: string, content: Buffer): Promise<WriteResult> {
    const identity = await this.key();
    const recipient = this.recipient();
    const encPath = this.encPath(p);
    const plainPath = path.join(this.root, ...p.split('/'));

    // (1) 기존 암호문이 이미 같은 내용이면 쓰지 않는다.
    const existing = await this.readEnc(p);
    if (existing) {
      try {
        const current = await this.sops.decryptFile(encPath, this.format(p), identity);
        if (current.equals(content)) return { version: sha256(existing) };
      } catch (e) {
        // 복호화 불가(손상, 형식 변경 등)면 새로 암호화해 덮어쓴다.
        if (!(e instanceof EnvsyncError && e.code === 'SOPS_ERROR')) throw e;
      }
    }

    // (2) 형식 f로 암호화 후 즉시 복호화해 바이트 비교한다.
    const f = this.format(p);
    const attempt = async (fmt: SopsFormat): Promise<Buffer | null> => {
      let cipher: Buffer;
      try {
        cipher = await this.sops.encryptFile(plainPath, fmt, recipient);
      } catch (e) {
        if (fmt !== 'binary' && e instanceof EnvsyncError && e.code === 'SOPS_ERROR') return null;
        throw e;
      }
      // 검증을 통과한 암호문만 .enc로 올린다(.tmp에서 복호화해 확인).
      const tmp = encPath + '.tmp';
      try {
        await writeFile(tmp, cipher);
        const back = await this.sops.decryptFile(tmp, fmt, identity);
        if (!back.equals(content)) return null;
        await rename(tmp, encPath);
        return cipher;
      } finally {
        await rm(tmp, { force: true });
      }
    };

    let cipher = await attempt(f);
    if (cipher) return { version: sha256(cipher) };
    if (f === 'binary') {
      throw new EnvsyncError('SOPS_ERROR', `${p}: binary 형식으로 암호화한 내용이 원본과 일치하지 않습니다.`);
    }

    // (3) 보존되지 않거나 암호화가 실패한 형식은 binary로 대체한다.
    cipher = await attempt('binary');
    if (!cipher) throw new EnvsyncError('SOPS_ERROR', `${p}: binary 형식으로 암호화한 내용이 원본과 일치하지 않습니다.`);
    this.config = { ...this.config, formats: { ...this.config.formats, [p]: 'binary' } };
    await this.onConfigChange(this.config);
    return {
      version: sha256(cipher),
      configChanged: true,
      warning: `${p}: SOPS ${f} 형식에서 내용이 보존되지 않아 binary 형식으로 암호화했습니다 (git diff에 키 이름이 보이지 않음)`,
    };
  }
}
