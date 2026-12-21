import { EnvsyncError } from './errors.js';
import type { Vault } from './bitwarden.js';
import type { Io } from './io.js';

export const UNLOCK_TIP =
  '팁: 셸에서 한 번 잠금을 풀어 두면 다음 명령부터 비밀번호를 묻지 않습니다. ' +
  'bash/zsh: eval "$(envsync unlock)" / PowerShell: envsync unlock | Invoke-Expression';

/** 잠겨 있으면 마스터 비밀번호를 묻는다. tip이 true면 비밀번호를 물은 뒤 envsync unlock을 안내한다. */
export async function ensureUnlocked(vault: Vault, io: Io, opts: { tip?: boolean } = {}): Promise<void> {
  const status = await vault.status();
  if (status === 'unlocked') return;
  if (status === 'unauthenticated') {
    throw new EnvsyncError('NOT_LOGGED_IN', 'Bitwarden에 로그인되어 있지 않습니다.', 'bw login');
  }
  if (!io.interactive) {
    throw new EnvsyncError(
      'VAULT_LOCKED',
      'Bitwarden 보관함이 잠겨 있고 비대화형이라 잠금을 풀 수 없습니다.',
      '터미널에서 envsync 명령을 직접 실행하거나, 셸에서 envsync unlock으로 BW_SESSION을 설정한 뒤 실행하세요.',
    );
  }
  const password = await io.promptSecret('Bitwarden 마스터 비밀번호: ');
  await vault.unlock(password);
  if (opts.tip ?? true) io.info(UNLOCK_TIP);
}
