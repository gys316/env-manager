import { describe, expect, test } from 'vitest';
import { detectShell, exportLine, lock, parseShell, unlock, unsetLine, usageLine } from '../../src/commands/unlock.js';
import type { StoredSession } from '../../src/session-store.js';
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
    expect(usageLine('posix', 'unlock')).toBe('eval "$(envsync unlock --export)"');
    expect(usageLine('pwsh', 'unlock')).toBe('envsync unlock --export | Invoke-Expression');
  });
});

describe('unlock', () => {
  const now = new Date('2026-12-30T00:00:00Z');
  const memStore = () => {
    const store = { where: 'mem', saved: undefined as StoredSession | undefined, cleared: 0,
      read: async () => store.saved, write: async (x: StoredSession) => void (store.saved = x), clear: async () => void ((store.saved = undefined), store.cleared++) };
    return store;
  };

  test('locked: prompts once, no tip, returns the token', async () => {
    const io = new MemoryIo({ interactive: true, secret: 'pw' });
    expect(await unlock(new FakeVault({ state: 'locked', password: 'pw' }), io)).toEqual({ token: 'fake-session' });
    expect(io.prompts).toEqual(['Bitwarden 마스터 비밀번호: ']);
    expect(io.messages.join('\n')).not.toContain('envsync unlock');
  });

  test('with a store: saves the token with an expiry (default 8h, or ttl)', async () => {
    const store = memStore();
    const r = await unlock(new FakeVault({ state: 'locked', password: 'pw' }), new MemoryIo({ secret: 'pw' }), { store, now });
    expect(r.expiresAt).toBe('2026-12-30T08:00:00.000Z');
    expect(store.saved).toEqual({ token: 'fake-session', expiresAt: '2026-12-30T08:00:00.000Z' });
    await unlock(new FakeVault({ state: 'unlocked' }), new MemoryIo(), { store, now, ttlMs: 30 * 60_000 });
    expect(store.saved?.expiresAt).toBe('2026-12-30T00:30:00.000Z');
  });

  test('already unlocked: reuses the session without prompting', async () => {
    const io = new MemoryIo();
    expect((await unlock(new FakeVault({ state: 'unlocked' }), io)).token).toBe('fake-session');
    expect(io.prompts).toHaveLength(0);
  });

  test('non-interactive and locked -> VAULT_LOCKED, nothing stored', async () => {
    const store = memStore();
    await expect(unlock(new FakeVault({ state: 'locked' }), new MemoryIo({ interactive: false }), { store })).rejects.toMatchObject({
      code: 'VAULT_LOCKED',
    });
    expect(store.saved).toBeUndefined();
  });
});

describe('lock', () => {
  test('clears the store, locks the vault and returns the unset line', async () => {
    const v = new FakeVault({ state: 'unlocked' });
    let cleared = false;
    const store = { where: 'mem', read: async () => undefined, write: async () => {}, clear: async () => void (cleared = true) };
    expect(await lock(v, 'posix', store)).toBe('unset BW_SESSION');
    expect(await v.status()).toBe('locked');
    expect(cleared).toBe(true);
  });

  test('not logged in -> NOT_LOGGED_IN', async () => {
    await expect(lock(new FakeVault({ state: 'unauthenticated' }), 'posix')).rejects.toMatchObject({ code: 'NOT_LOGGED_IN' });
  });
});
