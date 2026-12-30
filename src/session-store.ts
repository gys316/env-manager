import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { EnvsyncError } from './errors.js';
import type { Runner } from './exec.js';

/**
 * 여러 터미널이 같이 쓰는 Bitwarden 세션 토큰 저장소. `envsync unlock`이 쓰고, BW_SESSION이 없는 envsync 명령이 읽는다.
 *
 * - Windows: DPAPI(CurrentUser)로 암호화한 파일 %LOCALAPPDATA%\envsync\bw-session.dpapi
 * - macOS: 로그인 키체인의 일반 암호 항목(서비스 envsync, 계정 bw-session)
 * - Linux 등: $XDG_RUNTIME_DIR/envsync/bw-session (권한 0600, 로그아웃하면 지워지는 메모리 파일 시스템)
 *
 * 어느 쪽이든 같은 사용자 계정으로 도는 프로그램은 읽을 수 있다. 만료 시각을 같이 저장하고 지나면 쓰지 않는다.
 * 토큰은 명령줄 인자로 넘기지 않는다(stdin으로만 넘긴다).
 */
export interface SessionStore {
  /** 사람이 읽는 저장 위치. */
  readonly where: string;
  read(now?: Date): Promise<StoredSession | undefined>;
  write(session: StoredSession): Promise<void>;
  clear(): Promise<void>;
}

export type StoredSession = { token: string; expiresAt: string };

/** 같은 사용자의 다른 프로그램이 DPAPI 블롭을 아무 맥락 없이 풀지 못하게 하는 추가 엔트로피. 비밀은 아니다. */
const DPAPI_ENTROPY = 'envsync-bw-session-v1';
const KEYCHAIN_SERVICE = 'envsync';
const KEYCHAIN_ACCOUNT = 'bw-session';
const TOKEN_RE = /^[A-Za-z0-9+/=_-]+$/;

export const DEFAULT_TTL_MS = 8 * 60 * 60 * 1000;

/** `30m`, `8h`, `1d` 형식. 최대 7일. */
export function parseTtl(text: string): number {
  const m = /^(\d+)([mhd])$/.exec(text.trim());
  const unit = m ? { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as 'm' | 'h' | 'd'] : 0;
  const ms = m ? Number(m[1]) * unit : 0;
  if (!ms || ms > 7 * 86_400_000) throw new EnvsyncError('USAGE', `--ttl 형식이 올바르지 않습니다: ${text}`, '예: --ttl 30m, --ttl 8h, --ttl 1d (최대 7d)');
  return ms;
}

function encode(s: StoredSession): string {
  return Buffer.from(JSON.stringify({ v: 1, token: s.token, expiresAt: s.expiresAt }), 'utf8').toString('base64');
}

/** 손상되었거나 만료된 기록은 undefined. */
function decode(b64: string, now: Date): StoredSession | undefined {
  try {
    const o = JSON.parse(Buffer.from(b64.trim(), 'base64').toString('utf8')) as Partial<StoredSession> & { v?: number };
    if (o.v !== 1 || typeof o.token !== 'string' || !TOKEN_RE.test(o.token) || typeof o.expiresAt !== 'string') return undefined;
    const exp = Date.parse(o.expiresAt);
    if (!Number.isFinite(exp) || exp <= now.getTime()) return undefined;
    return { token: o.token, expiresAt: o.expiresAt };
  } catch {
    return undefined;
  }
}

function ps(script: string): [string, string[]] {
  return ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]];
}

const DPAPI_PREFIX = `Add-Type -AssemblyName System.Security; $e = [System.Text.Encoding]::UTF8.GetBytes('${DPAPI_ENTROPY}'); $s = [System.Security.Cryptography.DataProtectionScope]::CurrentUser; $in = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim());`;
const PROTECT = `${DPAPI_PREFIX} [Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::Protect($in, $e, $s))`;
const UNPROTECT = `${DPAPI_PREFIX} [Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::Unprotect($in, $e, $s))`;

class DpapiStore implements SessionStore {
  readonly where: string;
  constructor(
    private readonly runner: Runner,
    private readonly file: string,
  ) {
    this.where = `Windows DPAPI 파일 ${file}`;
  }

  async read(now = new Date()): Promise<StoredSession | undefined> {
    let blob: string;
    try {
      blob = (await readFile(this.file, 'utf8')).trim();
    } catch {
      return undefined;
    }
    const [cmd, args] = ps(UNPROTECT);
    const r = await this.runner(cmd, args, { input: blob });
    if (r.code !== 0) return undefined;
    return decode(r.stdout.toString('utf8'), now);
  }

  async write(s: StoredSession): Promise<void> {
    const [cmd, args] = ps(PROTECT);
    const r = await this.runner(cmd, args, { input: encode(s) });
    const blob = r.stdout.toString('utf8').trim();
    if (r.code !== 0 || !blob) throw new EnvsyncError('UNEXPECTED', 'Windows DPAPI로 세션을 암호화하지 못했습니다.', 'powershell.exe가 PATH에 있어야 합니다.');
    await mkdir(path.dirname(this.file), { recursive: true });
    await writeFile(this.file, `${blob}\n`, 'utf8');
  }

  async clear(): Promise<void> {
    await rm(this.file, { force: true });
  }
}

class KeychainStore implements SessionStore {
  readonly where = `macOS 키체인 항목 ${KEYCHAIN_SERVICE}/${KEYCHAIN_ACCOUNT}`;
  constructor(private readonly runner: Runner) {}

  async read(now = new Date()): Promise<StoredSession | undefined> {
    const r = await this.runner('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT, '-w']);
    if (r.code !== 0) return undefined;
    return decode(r.stdout.toString('utf8'), now);
  }

  /** `-w 값`을 명령줄에 두면 프로세스 목록에 보이므로 `security -i`에 stdin으로 명령을 넘긴다. 값은 base64라 따옴표 문제가 없다. */
  async write(s: StoredSession): Promise<void> {
    const line = `add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${KEYCHAIN_ACCOUNT} -l "envsync Bitwarden session" -w "${encode(s)}"\n`;
    const r = await this.runner('security', ['-i'], { input: line });
    if (r.code !== 0 || /error/i.test(r.stderr)) throw new EnvsyncError('UNEXPECTED', 'macOS 키체인에 세션을 저장하지 못했습니다.', '로그인 키체인이 잠겨 있지 않은지 확인하세요.');
  }

  async clear(): Promise<void> {
    // 항목이 없으면 security가 44로 끝난다. 지울 것이 없는 것도 성공이다.
    await this.runner('security', ['delete-generic-password', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT]);
  }
}

class RuntimeFileStore implements SessionStore {
  readonly where: string;
  constructor(private readonly file: string) {
    this.where = `파일 ${file} (권한 0600)`;
  }

  async read(now = new Date()): Promise<StoredSession | undefined> {
    try {
      return decode(await readFile(this.file, 'utf8'), now);
    } catch {
      return undefined;
    }
  }

  async write(s: StoredSession): Promise<void> {
    const dir = path.dirname(this.file);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
    await rm(this.file, { force: true });
    await writeFile(this.file, `${encode(s)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  }

  async clear(): Promise<void> {
    await rm(this.file, { force: true });
  }
}

/** 이 PC에서 쓸 저장소. 쓸 곳이 없으면(Linux에 XDG_RUNTIME_DIR이 없는 경우 등) null. */
export function sessionStore(runner: Runner, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): SessionStore | null {
  if (platform === 'win32') {
    const base = env.LOCALAPPDATA;
    return base ? new DpapiStore(runner, path.join(base, 'envsync', 'bw-session.dpapi')) : null;
  }
  if (platform === 'darwin') return new KeychainStore(runner);
  const runtime = env.XDG_RUNTIME_DIR;
  return runtime ? new RuntimeFileStore(path.join(runtime, 'envsync', 'bw-session')) : null;
}

/** `envsync run`이 자식에게 넣는 변수. 이것이 있으면 저장된 세션을 읽지 않는다. */
export const NO_STORED_SESSION_ENV = 'ENVSYNC_NO_STORED_SESSION';
