import type { Vault } from '../bitwarden.js';
import { EnvsyncError } from '../errors.js';
import type { Io } from '../io.js';
import { ensureUnlocked } from '../session.js';
import { DEFAULT_TTL_MS, type SessionStore } from '../session-store.js';

/** posix: bash/zsh/sh, pwsh: PowerShell(Windows PowerShell 5.1 포함), cmd: 명령 프롬프트. */
export const SHELLS = ['posix', 'fish', 'pwsh', 'cmd'] as const;
export type Shell = (typeof SHELLS)[number];

const ALIASES: Record<string, Shell> = {
  posix: 'posix',
  sh: 'posix',
  bash: 'posix',
  zsh: 'posix',
  fish: 'fish',
  pwsh: 'pwsh',
  powershell: 'pwsh',
  cmd: 'cmd',
};

export function parseShell(name: string): Shell {
  const s = ALIASES[name.toLowerCase()];
  if (!s) throw new EnvsyncError('USAGE', `알 수 없는 셸입니다: ${name}`, '--shell bash|zsh|fish|pwsh|cmd');
  return s;
}

/** --shell이 없을 때: $SHELL(Git Bash·WSL 포함)을 먼저 보고, Windows면 PowerShell, 그 밖은 posix. */
export function detectShell(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Shell {
  const sh = (env.SHELL ?? '').replace(/\\/g, '/').split('/').pop()?.replace(/\.exe$/i, '') ?? '';
  if (sh === 'fish') return 'fish';
  if (['bash', 'zsh', 'sh', 'ksh', 'dash'].includes(sh)) return 'posix';
  return platform === 'win32' ? 'pwsh' : 'posix';
}

/** bw 세션 토큰은 base64다. 셸이 해석할 문자가 섞이면 eval에 넘기지 않는다. */
const TOKEN_RE = /^[A-Za-z0-9+/=_-]+$/;

export function exportLine(shell: Shell, token: string): string {
  if (!TOKEN_RE.test(token)) throw new EnvsyncError('BW_ERROR', 'bw 세션 토큰 형식이 예상과 다릅니다.');
  switch (shell) {
    case 'posix':
      return `export BW_SESSION='${token}'`;
    case 'fish':
      return `set -gx BW_SESSION '${token}'`;
    case 'pwsh':
      return `$env:BW_SESSION = '${token}'`;
    case 'cmd':
      return `set "BW_SESSION=${token}"`;
  }
}

export function unsetLine(shell: Shell): string {
  switch (shell) {
    case 'posix':
      return 'unset BW_SESSION';
    case 'fish':
      return 'set -e BW_SESSION';
    case 'pwsh':
      return 'Remove-Item Env:BW_SESSION -ErrorAction SilentlyContinue';
    case 'cmd':
      return 'set BW_SESSION=';
  }
}

/** 사용자가 그대로 실행해야 하는 한 줄. stdout이 터미널이면 토큰 대신 이것을 보여 준다. */
export function usageLine(shell: Shell, command: 'unlock' | 'lock'): string {
  const c = command === 'unlock' ? 'unlock --export' : 'lock';
  switch (shell) {
    case 'posix':
      return `eval "$(envsync ${c})"`;
    case 'fish':
      return `envsync ${c} --shell fish | source`;
    case 'pwsh':
      return `envsync ${c} | Invoke-Expression`;
    case 'cmd':
      return `for /f "delims=" %i in ('envsync ${c} --shell cmd') do %i`;
  }
}

/**
 * 잠금을 풀고 세션 토큰을 돌려준다. 이미 유효한 BW_SESSION(환경변수)이 있으면 비밀번호를 묻지 않고 그 토큰을 쓴다.
 * store가 있으면 만료 시각과 함께 저장해, 이 PC의 다른 터미널(이미 실행 중인 프로그램 포함)의 envsync도 쓰게 한다.
 * vault는 저장된 세션을 읽지 않는 것이어야 한다. 그래야 비밀번호 없이 저장된 토큰을 꺼내 출력할 수 없다.
 */
export async function unlock(
  vault: Vault,
  io: Io,
  opts: { store?: SessionStore | null; ttlMs?: number; now?: Date } = {},
): Promise<{ token: string; expiresAt?: string }> {
  await ensureUnlocked(vault, io, { tip: false });
  const token = vault.sessionToken();
  if (!token) {
    throw new EnvsyncError('BW_ERROR', '세션 토큰을 얻지 못했습니다.', 'bw lock으로 잠근 뒤 envsync unlock을 다시 실행하세요.');
  }
  exportLine('posix', token); // 형식 확인
  if (!opts.store) return { token };
  const expiresAt = new Date((opts.now ?? new Date()).getTime() + (opts.ttlMs ?? DEFAULT_TTL_MS)).toISOString();
  await opts.store.write({ token, expiresAt });
  return { token, expiresAt };
}

/** 저장된 세션을 지우고 bw lock으로 세션 토큰을 무효로 만든다(이 PC의 모든 터미널에 적용). 셸에서 BW_SESSION을 지우는 한 줄을 돌려준다. */
export async function lock(vault: Vault, shell: Shell, store?: SessionStore | null): Promise<string> {
  await store?.clear();
  const status = await vault.status();
  if (status === 'unauthenticated') {
    throw new EnvsyncError('NOT_LOGGED_IN', 'Bitwarden에 로그인되어 있지 않습니다.', 'bw login');
  }
  await vault.lock();
  return unsetLine(shell);
}
