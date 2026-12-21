import { describe, expect, test } from 'vitest';
import { detectShell, exportLine, lock, parseShell, unlock, unsetLine, usageLine } from '../../src/commands/unlock.js';
import { FakeVault, MemoryIo } from '../fakes.js';

describe('shell detection', () => {
  test('SHELL wins (Git Bash on Windows too), then platform', () => {
    expect(detectShell({ SHELL: '/bin/zsh' }, 'darwin')).toBe('posix');
    expect(detectShell({ SHELL: '/usr/bin/fish' }, 'linux')).toBe('fish');
    expect(detectShell({ SHELL: 'C:\\Program Files\\Git\\usr\\bin\\bash.exe' }, 'win32')).toBe('posix');
    expect(detectShell({}, 'win32')).toBe('pwsh');
    expect(detectShell({}, 'linux')).toBe('posix');
  });

  test('parseShell accepts aliases and rejects unknown names', () => {
    expect(parseShell('bash')).toBe('posix');
    expect(parseShell('PowerShell')).toBe('pwsh');
    expect(() => parseShell('tcsh')).toThrow(expect.objectContaining({ code: 'USAGE' }));
  });
});

describe('lines', () => {
  test('export lines per shell', () => {
    expect(exportLine('posix', 'abc+/=')).toBe("export BW_SESSION='abc+/='");
    expect(exportLine('fish', 'abc')).toBe("set -gx BW_SESSION 'abc'");
    expect(exportLine('pwsh', 'abc')).toBe("$env:BW_SESSION = 'abc'");
    expect(exportLine('cmd', 'abc')).toBe('set "BW_SESSION=abc"');
  });

  test('a token with shell characters is never emitted', () => {
    expect(() => exportLine('posix', "x'; rm -rf ~; '")).toThrow(expect.objectContaining({ code: 'BW_ERROR' }));
  });

  test('unset and usage lines', () => {
    expect(unsetLine('posix')).toBe('unset BW_SESSION');
    expect(unsetLine('pwsh')).toContain('Env:BW_SESSION');
    expect(usageLine('posix', 'unlock')).toBe('eval "$(envsync unlock)"');
    expect(usageLine('pwsh', 'unlock')).toBe('envsync unlock | Invoke-Expression');
  });
});

describe('unlock', () => {
  test('locked: prompts once, no tip, returns export line', async () => {
    const io = new MemoryIo({ interactive: true, secret: 'pw' });
    const line = await unlock(new FakeVault({ state: 'locked', password: 'pw' }), io, 'posix');
    expect(line).toBe("export BW_SESSION='fake-session'");
    expect(io.prompts).toEqual(['Bitwarden 마스터 비밀번호: ']);
    expect(io.messages.join('\n')).not.toContain('envsync unlock');
  });

  test('already unlocked: reuses the session without prompting', async () => {
    const io = new MemoryIo();
    expect(await unlock(new FakeVault({ state: 'unlocked' }), io, 'pwsh')).toBe("$env:BW_SESSION = 'fake-session'");
    expect(io.prompts).toHaveLength(0);
  });

  test('non-interactive and locked -> VAULT_LOCKED', async () => {
    await expect(unlock(new FakeVault({ state: 'locked' }), new MemoryIo({ interactive: false }), 'posix')).rejects.toMatchObject({
      code: 'VAULT_LOCKED',
    });
  });
});

describe('lock', () => {
  test('locks the vault and returns the unset line', async () => {
    const v = new FakeVault({ state: 'unlocked' });
    expect(await lock(v, 'posix')).toBe('unset BW_SESSION');
    expect(await v.status()).toBe('locked');
  });

  test('not logged in -> NOT_LOGGED_IN', async () => {
    await expect(lock(new FakeVault({ state: 'unauthenticated' }), 'posix')).rejects.toMatchObject({ code: 'NOT_LOGGED_IN' });
  });
});
