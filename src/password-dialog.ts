import { EnvsyncError } from './errors.js';
import type { Runner } from './exec.js';

/**
 * 터미널에서 입력을 받을 수 없을 때(예: Claude Code의 `! envsync unlock`) OS 창을 띄워 마스터 비밀번호만 받는다.
 *
 * - Windows: Windows PowerShell 5.1의 WinForms 창(비밀번호 칸은 가려짐). 스크립트는 -EncodedCommand로 넘긴다.
 * - macOS: osascript `display dialog ... with hidden answer`
 * - Linux: zenity --password, 없으면 kdialog --password (DISPLAY나 WAYLAND_DISPLAY가 있을 때만)
 *
 * 비밀번호는 창 프로세스의 stdout 파이프로만 받는다(명령 인자, 파일, 로그에 남지 않는다).
 * 창은 5분 뒤 저절로 닫히고 취소와 같게 처리한다.
 */

const TIMEOUT_SEC = 300;
const TITLE = 'envsync';
const LABEL = 'Bitwarden 마스터 비밀번호를 입력하세요';

/** 창을 띄우면 안 되거나 띄울 수 없는 환경이면 그 이유, 띄워도 되면 null. */
export function dialogUnavailableReason(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string | null {
  if (env.ENVSYNC_NO_GUI === '1') return 'ENVSYNC_NO_GUI=1';
  const ssh = !!(env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT);
  if (platform === 'win32' || platform === 'darwin') return ssh ? 'SSH 접속' : null;
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return ssh ? 'SSH 접속(화면 없음)' : '화면(DISPLAY) 없음';
  return null;
}

/** 0: 확인(stdout = base64 UTF-8 비밀번호), 2: 취소 또는 시간 초과. */
const WINDOWS_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()
$f = New-Object System.Windows.Forms.Form
$f.Text = '${TITLE}'
$f.TopMost = $true
$f.StartPosition = 'CenterScreen'
$f.FormBorderStyle = 'FixedDialog'
$f.MaximizeBox = $false
$f.MinimizeBox = $false
$f.ShowInTaskbar = $true
$f.ClientSize = New-Object System.Drawing.Size(380, 130)
$l = New-Object System.Windows.Forms.Label
$l.Text = '${LABEL}'
$l.AutoSize = $true
$l.Location = New-Object System.Drawing.Point(14, 16)
$t = New-Object System.Windows.Forms.TextBox
$t.UseSystemPasswordChar = $true
$t.Location = New-Object System.Drawing.Point(16, 44)
$t.Size = New-Object System.Drawing.Size(348, 24)
$ok = New-Object System.Windows.Forms.Button
$ok.Text = '잠금 해제'
$ok.Location = New-Object System.Drawing.Point(196, 86)
$ok.Size = New-Object System.Drawing.Size(80, 28)
$ok.DialogResult = [System.Windows.Forms.DialogResult]::OK
$cancel = New-Object System.Windows.Forms.Button
$cancel.Text = '취소'
$cancel.Location = New-Object System.Drawing.Point(284, 86)
$cancel.Size = New-Object System.Drawing.Size(80, 28)
$cancel.DialogResult = [System.Windows.Forms.DialogResult]::Cancel
$f.AcceptButton = $ok
$f.CancelButton = $cancel
$f.Controls.AddRange(@($l, $t, $ok, $cancel))
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = ${TIMEOUT_SEC * 1000}
$timer.Add_Tick({ $f.DialogResult = [System.Windows.Forms.DialogResult]::Cancel; $f.Close() })
$timer.Start()
$f.Add_Shown({ $f.Activate(); $t.Focus() })
$r = $f.ShowDialog()
$timer.Stop()
if ($r -ne [System.Windows.Forms.DialogResult]::OK) { exit 2 }
[Console]::Out.Write([Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($t.Text)))
exit 0
`;

const MAC_SCRIPT = `display dialog "${LABEL}" with title "${TITLE}" default answer "" with hidden answer buttons {"취소", "잠금 해제"} default button "잠금 해제" cancel button "취소" with icon caution giving up after ${TIMEOUT_SEC}
set r to result
if gave up of r then error number -128
return text returned of r`;

type Attempt = { command: string; args: string[]; decode: (stdout: Buffer) => string; isCancel: (code: number, stderr: string) => boolean };

const stripNewline = (b: Buffer) => b.toString('utf8').replace(/\r?\n$/, '');

function attempts(platform: NodeJS.Platform): Attempt[] {
  if (platform === 'win32') {
    return [
      {
        command: 'powershell.exe',
        args: ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(WINDOWS_SCRIPT, 'utf16le').toString('base64')],
        decode: (b) => Buffer.from(b.toString('utf8').trim(), 'base64').toString('utf8'),
        isCancel: (code) => code === 2,
      },
    ];
  }
  if (platform === 'darwin') {
    return [{ command: 'osascript', args: ['-e', MAC_SCRIPT], decode: stripNewline, isCancel: (_c, err) => /-128/.test(err) }];
  }
  return [
    {
      command: 'zenity',
      args: ['--password', `--title=${TITLE} - ${LABEL}`, `--timeout=${TIMEOUT_SEC}`],
      decode: stripNewline,
      // 1: 취소, 5: 시간 초과
      isCancel: (code) => code === 1 || code === 5,
    },
    { command: 'kdialog', args: ['--title', TITLE, '--password', LABEL], decode: stripNewline, isCancel: (code) => code === 1 },
  ];
}

const NO_DIALOG_HINT = '터미널에서 envsync unlock을 직접 실행하세요.';

/** 비밀번호를 돌려준다. 취소하거나 창을 띄우지 못하면 VAULT_LOCKED. 비밀번호와 창의 stderr는 오류에 넣지 않는다. */
export async function promptPasswordDialog(runner: Runner, platform: NodeJS.Platform): Promise<string> {
  for (const a of attempts(platform)) {
    const r = await runner(a.command, a.args);
    if (r.code === 127) continue;
    if (r.code === 0) {
      const pw = a.decode(r.stdout);
      if (pw) return pw;
      throw new EnvsyncError('VAULT_LOCKED', '비밀번호를 입력하지 않았습니다.', 'envsync unlock을 다시 실행하세요.');
    }
    if (a.isCancel(r.code, r.stderr)) throw new EnvsyncError('VAULT_LOCKED', '비밀번호 입력을 취소했습니다(또는 5분이 지났습니다).', 'envsync unlock을 다시 실행하세요.');
    throw new EnvsyncError('VAULT_LOCKED', '비밀번호 입력 창을 띄우지 못했습니다.', NO_DIALOG_HINT);
  }
  throw new EnvsyncError(
    'VAULT_LOCKED',
    '비밀번호 입력 창을 띄울 도구가 없습니다.',
    platform === 'linux' ? `zenity나 kdialog를 설치하거나, ${NO_DIALOG_HINT}` : NO_DIALOG_HINT,
  );
}
