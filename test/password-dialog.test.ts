import { describe, expect, test } from 'vitest';
import { dialogUnavailableReason, promptPasswordDialog } from '../src/password-dialog.js';
import { recordingRunner } from './fakes.js';

describe('dialogUnavailableReason', () => {
  test('Windows/macOS: available unless SSH or opted out', () => {
    expect(dialogUnavailableReason('win32', {})).toBeNull();
    expect(dialogUnavailableReason('darwin', {})).toBeNull();
    expect(dialogUnavailableReason('darwin', { SSH_CONNECTION: '1 2 3 4' })).toContain('SSH');
    expect(dialogUnavailableReason('win32', { ENVSYNC_NO_GUI: '1' })).toContain('ENVSYNC_NO_GUI');
  });
  test('Linux needs a display', () => {
    expect(dialogUnavailableReason('linux', {})).not.toBeNull();
    expect(dialogUnavailableReason('linux', { DISPLAY: ':0' })).toBeNull();
    expect(dialogUnavailableReason('linux', { WAYLAND_DISPLAY: 'wayland-0' })).toBeNull();
  });
});

describe('promptPasswordDialog', () => {
  test('Windows: WinForms script via -EncodedCommand, password comes back base64 on stdout', async () => {
    const r = recordingRunner([{ stdout: Buffer.from('비밀 pw', 'utf8').toString('base64') }]);
    expect(await promptPasswordDialog(r.run, 'win32')).toBe('비밀 pw');
    const call = r.calls[0]!;
    expect(call.command).toBe('powershell.exe');
    expect(call.args).toContain('-STA');
    const script = Buffer.from(call.args[call.args.indexOf('-EncodedCommand') + 1]!, 'base64').toString('utf16le');
    expect(script).toContain('UseSystemPasswordChar = $true');
    expect(script).toContain('ShowDialog');
  });

  test('Windows cancel (exit 2) -> VAULT_LOCKED', async () => {
    const r = recordingRunner([{ code: 2 }]);
    await expect(promptPasswordDialog(r.run, 'win32')).rejects.toMatchObject({ code: 'VAULT_LOCKED', message: expect.stringContaining('취소') });
  });

  test('macOS: hidden-answer dialog, trailing newline stripped, -128 is cancel', async () => {
    const ok = recordingRunner([{ stdout: 'p w\n' }]);
    expect(await promptPasswordDialog(ok.run, 'darwin')).toBe('p w');
    expect(ok.calls[0]!.command).toBe('osascript');
    expect(ok.calls[0]!.args.join(' ')).toContain('with hidden answer');
    const cancel = recordingRunner([{ code: 1, stderr: 'execution error: User canceled. (-128)' }]);
    await expect(promptPasswordDialog(cancel.run, 'darwin')).rejects.toMatchObject({ message: expect.stringContaining('취소') });
    const broken = recordingRunner([{ code: 1, stderr: 'No user interaction allowed. (-1713)' }]);
    await expect(promptPasswordDialog(broken.run, 'darwin')).rejects.toMatchObject({ message: '비밀번호 입력 창을 띄우지 못했습니다.' });
  });

  test('Linux: zenity, then kdialog when zenity is missing, else a hint', async () => {
    const z = recordingRunner([{ stdout: 'pw\n' }]);
    expect(await promptPasswordDialog(z.run, 'linux')).toBe('pw');
    expect(z.calls[0]!.args).toContain('--password');
    const k = recordingRunner([{ code: 127 }, { stdout: 'pw\n' }]);
    expect(await promptPasswordDialog(k.run, 'linux')).toBe('pw');
    expect(k.calls[1]!.command).toBe('kdialog');
    const none = recordingRunner([{ code: 127 }, { code: 127 }]);
    await expect(promptPasswordDialog(none.run, 'linux')).rejects.toMatchObject({ code: 'VAULT_LOCKED', hint: expect.stringContaining('zenity') });
  });

  test('empty password is refused, and the password never shows in errors', async () => {
    const r = recordingRunner([{ stdout: '\n' }]);
    await expect(promptPasswordDialog(r.run, 'linux')).rejects.toMatchObject({ code: 'VAULT_LOCKED' });
    const leak = recordingRunner([{ code: 3, stdout: 'hunter2', stderr: 'hunter2' }]);
    const err = await promptPasswordDialog(leak.run, 'linux').catch((e) => e);
    expect(`${err.message} ${err.hint}`).not.toContain('hunter2');
  });
});
