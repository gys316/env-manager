import { EnvsyncError } from './errors.js';
import type { Vault } from './bitwarden.js';
import type { Io } from './io.js';

export const UNLOCK_TIP =
  '팁: 아무 터미널에서나 envsync unlock을 한 번 실행하면 한동안(기본 8시간) 이 PC의 다른 터미널에서도 비밀번호를 묻지 않습니다.';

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
      '다른 터미널에서 envsync unlock을 실행해 잠금을 푼 뒤 다시 실행하세요(이미 실행 중인 프로그램도 재시작할 필요 없음).',
    );
  }
  const password = await io.promptSecret('Bitwarden 마스터 비밀번호: ');
  await vault.unlock(password);
  if (opts.tip ?? true) io.info(UNLOCK_TIP);
}
