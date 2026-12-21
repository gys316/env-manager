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
    // pbpaste는 로캘로 인코딩을 고른다. LANG이 없는 셸에서도 한글이 깨지지 않게 UTF-8을 지정한다.
    const r = await runner(command, args, command === 'pbpaste' ? { env: { LANG: 'en_US.UTF-8', LC_CTYPE: 'UTF-8' } } : undefined);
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

/**
 * 클립보드에 텍스트를 쓴다(envsync doctor의 왕복 점검용). Windows와 macOS만 지원한다.
 * Linux의 wl-copy/xclip/xsel은 클립보드를 지키려고 백그라운드에 남아 출력 파이프를 닫지 않아 기다리면 멈춘다.
 * Windows는 콘솔 코드 페이지와 무관하게 한글이 깨지지 않도록 base64로 넘겨 PowerShell 안에서 UTF-8로 푼다.
 * 반환값: true면 썼다, false면 이 플랫폼에서는 쓸 수 없다.
 */
export async function writeClipboard(runner: Runner, text: string, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  let r;
  if (platform === 'win32') {
    const script =
      '$t = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())); Set-Clipboard -Value $t';
    r = await runner('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      input: Buffer.from(text, 'utf8').toString('base64'),
    });
  } else if (platform === 'darwin') {
    // pbcopy는 로캘로 인코딩을 고른다. LANG이 없으면 한글이 깨지므로 UTF-8 로캘을 지정한다.
    r = await runner('pbcopy', [], { input: Buffer.from(text, 'utf8'), env: { LANG: 'en_US.UTF-8', LC_CTYPE: 'UTF-8' } });
  } else {
    return false;
  }
  if (r.code === 127) {
    throw new EnvsyncError('MISSING_DEPENDENCY', '클립보드에 쓸 도구를 찾을 수 없습니다.', platform === 'win32' ? 'powershell.exe가 PATH에 있어야 합니다.' : undefined);
  }
  if (r.code !== 0) throw new EnvsyncError('UNEXPECTED', '클립보드에 쓰지 못했습니다.');
  return true;
}
