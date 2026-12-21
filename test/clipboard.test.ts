import { expect, test } from 'vitest';
import { readClipboard } from '../src/clipboard.js';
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
