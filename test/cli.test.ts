import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, test } from 'vitest';
import { spawnRunner } from '../src/exec.js';
import { makeTempRepo } from './helpers.js';

const cliPath = path.resolve('dist', 'cli.js');

beforeAll(() => {
  execSync('npm run build', { stdio: 'pipe' });
}, 120000);

const run = (args: string[], cwd: string) => spawnRunner(process.execPath, [cliPath, ...args], { cwd });

describe('cli', () => {
  test('dist/cli.js starts with a shebang', async () => {
    expect((await readFile(cliPath, 'utf8')).startsWith('#!/usr/bin/env node')).toBe(true);
  });

  test('status outside a git repo -> exit 2 with JSON error', async () => {
    const r = await run(['status', '--json'], await mkdtemp(path.join(tmpdir(), 'n')));
    expect(r.code).toBe(2);
    const lines = r.stdout.toString().trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] as string)).toMatchObject({ ok: false, command: 'status', error: { code: 'NOT_GIT_REPO' } });
  });

  test('push without init -> NOT_INITIALIZED, exit 2', async () => {
    const root = await makeTempRepo({ origin: 'git@github.com:o/r.git' });
    const r = await run(['push', '--yes', '--json'], root);
    expect(r.code).toBe(2);
    expect(JSON.parse(r.stdout.toString())).toMatchObject({ ok: false, error: { code: 'NOT_INITIALIZED' } });
    expect(r.stderr).not.toBe('');
  });

  test('init --yes --json in a repo creates config', async () => {
    const root = await makeTempRepo({ origin: 'git@github.com:o/r.git' });
    const r = await run(['init', '--yes', '--json'], root);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout.toString())).toMatchObject({ ok: true, command: 'init', warnings: [] });
    expect(existsSync(path.join(root, '.envsync.config'))).toBe(true);
  });

  test('global options work after the subcommand and text mode keeps stdout empty', async () => {
    const root = await makeTempRepo();
    const r = await run(['init', '--repo', 'o/r', '--yes'], root);
    expect(r.code).toBe(0);
    expect(r.stdout.toString()).toBe('');
    const again = await run(['init', '--repo', 'o/r', '--yes'], root);
    expect(again.code).toBe(2);
    expect(again.stderr).toContain('envsync status');
  });

  test('add and remove update the config', async () => {
    const root = await makeTempRepo({ origin: 'git@github.com:o/r.git' });
    await run(['init', '--yes'], root);
    const add = await run(['add', '.env.local', '--json'], root);
    expect(add.code).toBe(0);
    expect(JSON.parse(await readFile(path.join(root, '.envsync.config'), 'utf8')).files).toContain('.env.local');
    const rm = await run(['remove', '.env.local', '--json'], root);
    expect(rm.code).toBe(0);
    expect(JSON.parse(await readFile(path.join(root, '.envsync.config'), 'utf8')).files).not.toContain('.env.local');
  });

  test('--help lists all commands', async () => {
    const r = await run(['--help'], process.cwd());
    expect(r.code).toBe(0);
    const out = r.stdout.toString();
    for (const c of ['init', 'push', 'pull', 'status', 'add', 'remove', 'run', 'secret', 'doctor']) expect(out).toContain(c);
  });

  test('--version prints package version', async () => {
    const r = await run(['--version'], process.cwd());
    expect(r.code).toBe(0);
    expect(r.stdout.toString().trim()).toMatch(/^\d+\.\d+\.\d+$/);
  });

  test('doctor --json without bw -> one JSON line, MISSING_DEPENDENCY exit 7', async () => {
    const empty = await mkdtemp(path.join(tmpdir(), 'nopath-'));
    const r = await spawnRunner(process.execPath, [cliPath, 'doctor', '--json', '--no-clipboard'], {
      env: { PATH: empty, Path: empty, BWS_ACCESS_TOKEN: '' },
    });
    expect(r.code).toBe(7);
    const lines = r.stdout.toString().trim().split('\n');
    expect(lines).toHaveLength(1);
    const out = JSON.parse(lines[0] as string);
    expect(out).toMatchObject({ ok: false, command: 'doctor' });
    expect(out.checks.find((c: { id: string }) => c.id === 'bw.cli')).toMatchObject({ status: 'fail', code: 'MISSING_DEPENDENCY' });
    expect(out.checks.find((c: { id: string }) => c.id === 'clipboard')).toMatchObject({ status: 'skip' });
  });

  test('unknown command -> exit 2', async () => {
    const r = await run(['bogus'], process.cwd());
    expect(r.code).toBe(2);
  });

  describe.skipIf(process.platform === 'win32')('run / secret with a fake bw', () => {
    /** 메모리 대신 JSON 파일에 항목을 두는 가짜 bw. 실제 bw처럼 BW_SESSION 없이는 잠겨 있다. */
    async function fakeBw(items: Array<{ name: string; notes: string }>): Promise<{ env: Record<string, string>; db: string }> {
      const dir = await mkdtemp(path.join(tmpdir(), 'fakebw-'));
      const db = path.join(dir, 'db.json');
      await writeFile(db, JSON.stringify(items.map((it, i) => ({ id: `i${i}`, type: 2, folderId: 'F', revisionDate: 'r', ...it }))));
      const script = `#!${process.execPath}
const fs = require('node:fs');
const db = ${JSON.stringify(db)};
const a = process.argv.slice(2);
const items = JSON.parse(fs.readFileSync(db, 'utf8'));
const out = (v) => process.stdout.write(JSON.stringify(v));
const stdin = () => JSON.parse(Buffer.from(fs.readFileSync(0, 'utf8'), 'base64').toString('utf8'));
if (a[0] === 'status') out({ status: process.env.BW_SESSION === 'sess' ? 'unlocked' : 'locked' });
else if (a[0] === 'unlock') { if (process.env[a[2]] === 'pw') process.stdout.write('sess'); else { process.stderr.write('Invalid master password.'); process.exit(1); } }
else if (a[0] === 'lock') {}
else if (a[0] === 'sync') {}
else if (a[0] === 'list' && a[1] === 'folders') out([{ id: 'F', name: 'envsync' }]);
else if (a[0] === 'list' && a[1] === 'items') out(items.filter((i) => i.name.includes(a[a.indexOf('--search') + 1])));
else if (a[0] === 'create' && a[1] === 'item') { const it = { ...stdin(), id: 'n' + items.length, revisionDate: 'r' }; items.push(it); fs.writeFileSync(db, JSON.stringify(items)); out(it); }
else if (a[0] === 'get' && a[1] === 'item') out(items.find((i) => i.id === a[2]));
else if (a[0] === 'edit' && a[1] === 'item') { const it = stdin(); items[items.findIndex((i) => i.id === a[2])] = it; fs.writeFileSync(db, JSON.stringify(items)); out(it); }
else { process.stderr.write('unsupported'); process.exit(1); }
`;
      await writeFile(path.join(dir, 'bw'), script, { mode: 0o755 });
      // ENVSYNC_NO_GUI: macOS CI 등에서 실제 비밀번호 창이 뜨지 않게 한다.
      return { env: { PATH: `${dir}${path.delimiter}${process.env.PATH}`, BW_SESSION: 'sess', ENVSYNC_NO_GUI: '1' }, db };
    }

    test('run injects the value, masks output and keeps the exit code', async () => {
      const { env } = await fakeBw([{ name: 'envsync:kys/app:.env', notes: 'OPENAI_KEY=sk-live-abcdef\n' }]);
      const r = await spawnRunner(
        process.execPath,
        [cliPath, 'run', '-e', 'K=envsync:app:OPENAI_KEY', '--', process.execPath, '-e', 'console.log("key=" + process.env.K + " session=" + process.env.BW_SESSION); process.exit(4)'],
        { env },
      );
      expect(r.code).toBe(4);
      expect(r.stdout.toString()).toBe('key=*** session=undefined\n');
    });

    test('run reports a missing secret with exit 10 on stderr only', async () => {
      const { env } = await fakeBw([]);
      const r = await spawnRunner(process.execPath, [cliPath, 'run', '--', 'echo', 'envsync:app:NOPE'], { env });
      expect(r.code).toBe(10);
      expect(r.stdout.toString()).toBe('');
      expect(r.stderr).toContain('SECRET_NOT_FOUND');
    });

    test('run without an unlocked vault -> VAULT_LOCKED (exit 4)', async () => {
      const { env } = await fakeBw([]);
      const r = await spawnRunner(process.execPath, [cliPath, 'run', '--', 'true'], { env: { ...env, BW_SESSION: '' } });
      expect(r.code).toBe(4);
    });

    test('unlock reuses a valid BW_SESSION and prints only the export line on stdout', async () => {
      const { env } = await fakeBw([]);
      const r = await spawnRunner(process.execPath, [cliPath, 'unlock', '--no-store', '--shell', 'bash'], { env });
      expect(r.code).toBe(0);
      expect(r.stdout.toString()).toBe("export BW_SESSION='sess'\n");
      const ps = await spawnRunner(process.execPath, [cliPath, 'unlock', '--no-store', '--shell', 'pwsh'], { env });
      expect(ps.stdout.toString()).toBe("$env:BW_SESSION = 'sess'\n");
    });

    test('unlock when locked and non-interactive -> VAULT_LOCKED, nothing on stdout', async () => {
      const { env } = await fakeBw([]);
      const r = await spawnRunner(process.execPath, [cliPath, 'unlock', '--no-store', '--export'], { env: { ...env, BW_SESSION: '' } });
      expect(r.code).toBe(4);
      expect(r.stdout.toString()).toBe('');
    });

    // macOS는 키체인, Windows는 DPAPI에 저장하므로 실제 저장소를 건드리지 않도록 Linux(XDG_RUNTIME_DIR 파일)에서만 돌린다.
    test.runIf(process.platform === 'linux')('unlock in one terminal is used by another without BW_SESSION, until lock', async () => {
      const { env } = await fakeBw([{ name: 'envsync:kys/app:@secrets', notes: 'TOKEN=abcdef\n' }]);
      const runtime = await mkdtemp(path.join(tmpdir(), 'xdg-'));
      const shared = { ...env, XDG_RUNTIME_DIR: runtime };
      const un = await spawnRunner(process.execPath, [cliPath, 'unlock', '--shell', 'bash'], { env: shared });
      expect(un.code).toBe(0);
      expect(un.stderr).toContain('다른 터미널');
      const stored = await readFile(path.join(runtime, 'envsync', 'bw-session'), 'utf8');
      expect(stored).not.toContain('sess'); // base64 JSON

      // 다른 창: BW_SESSION 없음, 또는 예전 토큰
      for (const session of ['', 'stale']) {
        const ls = await spawnRunner(process.execPath, [cliPath, 'secret', 'ls', 'app', '--json'], { env: { ...shared, BW_SESSION: session } });
        expect(ls.code).toBe(0);
        expect(JSON.parse(ls.stdout.toString())).toMatchObject({ ok: true, secrets: [{ keys: ['TOKEN'] }] });
      }

      // envsync run의 자식은 저장된 세션을 쓰지 않는다.
      const child = await spawnRunner(
        process.execPath,
        [cliPath, 'run', '--', process.execPath, '-e', 'console.log(process.env.ENVSYNC_NO_STORED_SESSION)'],
        { env: { ...shared, BW_SESSION: '' } },
      );
      expect(child.stdout.toString()).toBe('1\n');

      const lk = await spawnRunner(process.execPath, [cliPath, 'lock'], { env: { ...shared, BW_SESSION: '' } });
      expect(lk.code).toBe(0);
      const after = await spawnRunner(process.execPath, [cliPath, 'secret', 'ls', 'app', '--json'], { env: { ...shared, BW_SESSION: '' } });
      expect(after.code).toBe(4);
    });

    test('unlock without --export never prints the token (e.g. Claude Code ! command)', async () => {
      const { env } = await fakeBw([]);
      const runtime = await mkdtemp(path.join(tmpdir(), 'xdg-'));
      const r = await spawnRunner(process.execPath, [cliPath, 'unlock'], { env: { ...env, XDG_RUNTIME_DIR: runtime } });
      expect(r.stdout.toString()).toBe('');
      expect(r.stderr).not.toContain('sess');
      const noStore = await spawnRunner(process.execPath, [cliPath, 'unlock', '--no-store'], { env });
      expect(noStore.code).toBe(2);
    });

    // 가짜 zenity로 "터미널 없음 → 비밀번호 창" 흐름을 확인한다(Linux만: 다른 OS는 실제 창 도구를 쓰므로).
    test.runIf(process.platform === 'linux')('no terminal: asks for the password in a dialog, stores the session, prints nothing', async () => {
      const { env } = await fakeBw([{ name: 'envsync:kys/app:@secrets', notes: 'TOKEN=abcdef\n' }]);
      const gui = await mkdtemp(path.join(tmpdir(), 'gui-'));
      const runtime = await mkdtemp(path.join(tmpdir(), 'xdg-'));
      const zenity = (body: string) => writeFile(path.join(gui, 'zenity'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      const guiEnv = { ...env, BW_SESSION: '', ENVSYNC_NO_GUI: '', DISPLAY: ':0', XDG_RUNTIME_DIR: runtime, PATH: `${gui}${path.delimiter}${env.PATH}` };

      await zenity('echo pw');
      const r = await spawnRunner(process.execPath, [cliPath, 'unlock'], { env: guiEnv });
      expect(r.code).toBe(0);
      expect(r.stdout.toString()).toBe('');
      expect(r.stderr).toContain('비밀번호 입력 창');
      expect(r.stderr).not.toContain('pw\n');
      const ls = await spawnRunner(process.execPath, [cliPath, 'secret', 'ls', 'app', '--json'], { env: guiEnv });
      expect(ls.code).toBe(0);

      await spawnRunner(process.execPath, [cliPath, 'lock'], { env: guiEnv });
      await zenity('exit 1');
      const cancel = await spawnRunner(process.execPath, [cliPath, 'unlock'], { env: guiEnv });
      expect(cancel.code).toBe(4);
      expect(cancel.stderr).toContain('취소');

      await zenity('echo wrong');
      const wrong = await spawnRunner(process.execPath, [cliPath, 'unlock'], { env: guiEnv });
      expect(wrong.code).not.toBe(0);
      expect(wrong.stderr).not.toContain('wrong');

      // 화면이 없으면 창을 띄우지 않고 바로 끝난다.
      const headless = await spawnRunner(process.execPath, [cliPath, 'unlock'], { env: { ...guiEnv, DISPLAY: '' } });
      expect(headless.code).toBe(4);
    });

    test('lock prints the unset line', async () => {
      const { env } = await fakeBw([]);
      const r = await spawnRunner(process.execPath, [cliPath, 'lock', '--shell', 'fish'], { env });
      expect(r.code).toBe(0);
      expect(r.stdout.toString()).toBe('set -e BW_SESSION\n');
    });

    test('secret set --placeholder then ls --json shows the empty key', async () => {
      const { env } = await fakeBw([]);
      const set = await spawnRunner(process.execPath, [cliPath, 'secret', 'set', 'envsync:newapp:TOKEN', '--placeholder', '--json'], { env });
      expect(set.code).toBe(0);
      expect(JSON.parse(set.stdout.toString())).toMatchObject({ ok: true, command: 'secret set', item: 'envsync:newapp:@secrets', result: 'placeholder' });
      const ls = await spawnRunner(process.execPath, [cliPath, 'secret', 'ls', 'newapp', '--json'], { env });
      expect(JSON.parse(ls.stdout.toString())).toMatchObject({ ok: true, secrets: [{ project: 'newapp', file: '@secrets', keys: ['TOKEN'], empty: ['TOKEN'] }] });
    });
  });
});

