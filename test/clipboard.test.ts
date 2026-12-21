import { expect, test } from 'vitest';
import { readClipboard, writeClipboard } from '../src/clipboard.js';
import { recordingRunner } from './fakes.js';

test('windows uses PowerShell Get-Clipboard and trims', async () => {
  const r = recordingRunner([{ stdout: '\uFEFFvalue\r\n' }]);
  expect(await readClipboard(r.run, 'win32')).toBe('value');
  expect(r.calls[0].command).toBe('powershell.exe');
  expect(r.calls[0].args.join(' ')).toContain('Get-Clipboard -Raw');
});

test('linux falls back through wl-paste, xclip, xsel', async () => {
  const r = recordingRunner([{ code: 127 }, { code: 1 }, { stdout: 'v' }]);
  expect(await readClipboard(r.run, 'linux')).toBe('v');
  expect(r.calls.map((c) => c.command)).toEqual(['wl-paste', 'xclip', 'xsel']);
});

test('no tool at all -> MISSING_DEPENDENCY', async () => {
  const r = recordingRunner([{ code: 127 }]);
  await expect(readClipboard(r.run, 'darwin')).rejects.toMatchObject({ code: 'MISSING_DEPENDENCY' });
});

test('writeClipboard on Windows sends base64 over stdin so the console code page cannot break Korean', async () => {
  const r = recordingRunner([{}]);
  expect(await writeClipboard(r.run, '값-한글', 'win32')).toBe(true);
  expect(r.calls[0].command).toBe('powershell.exe');
  expect(r.calls[0].args.join(' ')).toContain('Set-Clipboard');
  expect(r.calls[0].args.join(' ')).not.toContain('한글');
  expect(Buffer.from(String(r.calls[0].input), 'base64').toString('utf8')).toBe('값-한글');
});

test('writeClipboard: macOS pbcopy with UTF-8 locale; Linux unsupported', async () => {
  const r = recordingRunner([{}]);
  expect(await writeClipboard(r.run, 'v', 'darwin')).toBe(true);
  expect(r.calls[0]).toMatchObject({ command: 'pbcopy', env: { LANG: 'en_US.UTF-8' } });
  expect(await writeClipboard(recordingRunner([]).run, 'v', 'linux')).toBe(false);
});
