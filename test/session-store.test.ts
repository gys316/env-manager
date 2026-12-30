import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import type { Runner } from '../src/exec.js';
import { parseTtl, sessionStore } from '../src/session-store.js';

const now = new Date('2026-12-30T00:00:00Z');
const later = '2026-12-30T08:00:00.000Z';

/** 실제 DPAPI 대신 base64를 뒤집는 가짜 PowerShell과 메모리 키체인. 호출 인자를 기록한다. */
function fakeRunner(): { run: Runner; calls: Array<{ command: string; args: string[]; input?: string }>; keychain: Map<string, string> } {
  const calls: Array<{ command: string; args: string[]; input?: string }> = [];
  const keychain = new Map<string, string>();
  const ok = (s: string) => ({ code: 0, stdout: Buffer.from(s), stderr: '' });
  const run: Runner = async (command, args, opts) => {
    const input = opts?.input?.toString();
    calls.push({ command, args: [...args], input });
    if (command === 'powershell.exe') return ok([...(input ?? '').trim()].reverse().join(''));
    if (command === 'security' && args[0] === '-i') {
      const m = /-w "([^"]+)"/.exec(input ?? '');
      keychain.set('bw-session', m![1]!);
      return ok('');
    }
    if (command === 'security' && args[0] === 'find-generic-password') {
      const v = keychain.get('bw-session');
      return v ? ok(`${v}\n`) : { code: 44, stdout: Buffer.alloc(0), stderr: 'not found' };
    }
    if (command === 'security' && args[0] === 'delete-generic-password') {
      keychain.delete('bw-session');
      return ok('');
    }
    throw new Error(`unexpected ${command}`);
  };
  return { run, calls, keychain };
}

test('parseTtl', () => {
  expect(parseTtl('30m')).toBe(30 * 60_000);
  expect(parseTtl('8h')).toBe(8 * 3_600_000);
  expect(parseTtl('1d')).toBe(86_400_000);
  for (const bad of ['0h', '8', '8w', '8d', '']) expect(() => parseTtl(bad)).toThrow(expect.objectContaining({ code: 'USAGE' }));
});

describe('Linux: XDG_RUNTIME_DIR file', () => {
  test('write/read/expire/clear with 0600 permissions', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'xdg-'));
    const store = sessionStore(fakeRunner().run, 'linux', { XDG_RUNTIME_DIR: dir })!;
    expect(await store.read(now)).toBeUndefined();
    await store.write({ token: 'TOK+/=', expiresAt: later });
    expect(await store.read(now)).toEqual({ token: 'TOK+/=', expiresAt: later });
    expect(await store.read(new Date(later))).toBeUndefined();
    const file = path.join(dir, 'envsync', 'bw-session');
    if (process.platform !== 'win32') {
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      expect((await stat(path.dirname(file))).mode & 0o777).toBe(0o700);
    }
    await store.write({ token: 'NEW', expiresAt: later });
    expect((await store.read(now))?.token).toBe('NEW');
    await store.clear();
    expect(await store.read(now)).toBeUndefined();
    await store.clear();
  });

  test('a corrupt or tampered record is ignored', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'xdg-'));
    const store = sessionStore(fakeRunner().run, 'linux', { XDG_RUNTIME_DIR: dir })!;
    await store.write({ token: 'TOK', expiresAt: later });
    const file = path.join(dir, 'envsync', 'bw-session');
    await writeFile(file, 'not base64 json');
    expect(await store.read(now)).toBeUndefined();
    const evil = Buffer.from(JSON.stringify({ v: 1, token: "x'; rm -rf ~", expiresAt: later })).toString('base64');
    await writeFile(file, evil);
    expect(await store.read(now)).toBeUndefined();
  });

  test('no XDG_RUNTIME_DIR -> no store', () => {
    expect(sessionStore(fakeRunner().run, 'linux', {})).toBeNull();
  });
});

describe('Windows: DPAPI file', () => {
  test('protects through PowerShell stdin, never argv, and round-trips', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'lad-'));
    const f = fakeRunner();
    const store = sessionStore(f.run, 'win32', { LOCALAPPDATA: dir })!;
    expect(store.where).toContain('DPAPI');
    await store.write({ token: 'SECRETTOKEN', expiresAt: later });
    expect(f.calls[0]!.args.join(' ')).toContain('ProtectedData]::Protect');
    expect(f.calls[0]!.args.join(' ')).toContain('CurrentUser');
    const onDisk = await readFile(path.join(dir, 'envsync', 'bw-session.dpapi'), 'utf8');
    expect(onDisk).not.toContain(Buffer.from('SECRETTOKEN').toString('base64').slice(0, 8));
    expect(await store.read(now)).toEqual({ token: 'SECRETTOKEN', expiresAt: later });
    expect(f.calls[1]!.args.join(' ')).toContain('ProtectedData]::Unprotect');
    for (const c of f.calls) expect(c.args.join(' ')).not.toContain('SECRETTOKEN');
    await store.clear();
    expect(await store.read(now)).toBeUndefined();
  });

  test('no LOCALAPPDATA -> no store', () => {
    expect(sessionStore(fakeRunner().run, 'win32', {})).toBeNull();
  });
});

describe('macOS: keychain', () => {
  test('writes via security -i on stdin, reads with find-generic-password, clears', async () => {
    const f = fakeRunner();
    const store = sessionStore(f.run, 'darwin', {})!;
    await store.write({ token: 'SECRETTOKEN', expiresAt: later });
    expect(f.calls[0]).toMatchObject({ command: 'security', args: ['-i'] });
    expect(f.calls[0]!.input).toContain('add-generic-password -U -s envsync -a bw-session');
    expect(await store.read(now)).toEqual({ token: 'SECRETTOKEN', expiresAt: later });
    for (const c of f.calls) expect(c.args.join(' ')).not.toContain('SECRETTOKEN');
    await store.clear();
    expect(await store.read(now)).toBeUndefined();
  });
});
