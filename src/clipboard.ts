import { EnvsyncError } from './errors.js';
import type { Runner } from './exec.js';

type Candidate = [command: string, args: string[]];

function candidates(platform: NodeJS.Platform): Candidate[] {
  if (platform === 'win32') {
    return [
      [
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-Clipboard -Raw'],
      ],
    ];
  }
  if (platform === 'darwin') return [['pbpaste', []]];
  return [
    ['wl-paste', ['--no-newline']],
    ['xclip', ['-selection', 'clipboard', '-o']],
    ['xsel', ['--clipboard', '--output']],
  ];
}

/**
 * 클립보드의 텍스트를 읽는다. 앞뒤 공백·줄바꿈은 지운다(복사할 때 딸려 오는 경우가 많다).
 * 내용은 오류 메시지에 넣지 않는다.
 */
export async function readClipboard(runner: Runner, platform: NodeJS.Platform = process.platform): Promise<string> {
  let ran = false;
  for (const [command, args] of candidates(platform)) {
    const r = await runner(command, args);
    if (r.code === 127) continue;
    ran = true;
    if (r.code !== 0) continue;
    return r.stdout.toString('utf8').replace(/^\uFEFF/, '').trim();
  }
  if (!ran) {
    throw new EnvsyncError(
      'MISSING_DEPENDENCY',
      '클립보드를 읽을 도구를 찾을 수 없습니다.',
      platform === 'linux' ? 'wl-clipboard, xclip, xsel 중 하나를 설치하거나 터미널에서 직접 입력하세요.' : '터미널에서 직접 입력하세요.',
    );
  }
  return '';
}
