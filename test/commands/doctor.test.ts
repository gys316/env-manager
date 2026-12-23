import { describe, expect, test } from 'vitest';
import { checkLines, doctor, type Check, type DoctorDeps } from '../../src/commands/doctor.js';
import type { Runner, RunResult } from '../../src/exec.js';
import { FakeVault, MemoryIo } from '../fakes.js';

const ok = (stdout = ''): RunResult => ({ code: 0, stdout: Buffer.from(stdout, 'utf8'), stderr: '' });

type FakeOpts = {
  /** 클립보드 상태. undefined면 클립보드 도구가 없다(127). */
  clipboard?: { text: string; mangle?: (s: string) => string };
  bws?: { projects?: unknown[]; secrets?: unknown[]; stderr?: string };
};

/** bw/bws --version, bws project/secret list, PowerShell/pbcopy/pbpaste를 흉내 내는 러너. */
function fakeRunner(opts: FakeOpts): { run: Runner; commands: string[] } {
  const commands: string[] = [];
  const clip = opts.clipboard;
  const run: Runner = async (command, args, o) => {
    commands.push([command, ...args].join(' '));
    if (args.includes('--version')) return ok(command === 'bws' ? 'bws 1.0.0\n' : '2026.11.0\n');
    if (command === 'bws') {
      if (opts.bws?.stderr) return { code: 1, stdout: Buffer.alloc(0), stderr: opts.bws.stderr };
      if (args.includes('project')) return ok(JSON.stringify(opts.bws?.projects ?? []));
      return ok(JSON.stringify(opts.bws?.secrets ?? []));
    }
    if (!clip) return { code: 127, stdout: Buffer.alloc(0), stderr: '' };
    const script = args.join(' ');
    if (command === 'pbcopy') {
      clip.text = Buffer.from(o?.input ?? '').toString('utf8');
      return ok();
    }
    if (script.includes('Set-Clipboard')) {
      clip.text = Buffer.from(String(o?.input ?? ''), 'base64').toString('utf8');
      return ok();
    }
    return ok(clip.mangle ? clip.mangle(clip.text) : clip.text);
  };
  return { run, commands };
}

function deps(over: Partial<DoctorDeps> & { fake?: FakeOpts } = {}): DoctorDeps & { vault: FakeVault; io: MemoryIo; commands: string[] } {
  const { run, commands } = fakeRunner(over.fake ?? {});
  const vault = (over.vault as FakeVault | undefined) ?? new FakeVault();
  const io = (over.io as MemoryIo | undefined) ?? new MemoryIo({ interactive: false });
  return {
    runner: run,
    bw: { command: 'bw', prefixArgs: [] },
    bws: null,
    env: {},
    platform: 'win32',
    nodeVersion: 'v22.12.0',
    ...over,
    vault,
    io,
    commands,
  };
}

const byId = (checks: Check[], id: string) => checks.find((c) => c.id === id);
const all = { attachment: true, clipboard: true };

describe('doctor', () => {
  test('everything works: attachment round trip, Windows clipboard restored, bws skipped', async () => {
    const clipboard = { text: 'user text' };
    const d = deps({ fake: { clipboard } });
    const checks = await doctor(d, all);
    expect(checks.map((c) => [c.id, c.status])).toEqual([
      ['node', 'ok'],
      ['bw.cli', 'ok'],
      ['bw.unlock', 'ok'],
      ['bw.sync', 'ok'],
      ['bw.attachment', 'ok'],
      ['secrets.backend', 'ok'],
      ['bws', 'skip'],
      ['clipboard', 'ok'],
    ]);
    // 임시 항목은 지워지고 첨부 경로를 실제로 탔다
    expect(d.vault.notes.size).toBe(0);
    expect(d.vault.calls).toEqual(['addAttachment', 'getAttachment', 'deleteItem']);
    // 클립보드는 원래 텍스트로 되돌린다
    expect(clipboard.text).toBe('user text');
    expect(checkLines(checks).at(-1)).toBe('모두 통과');
  });

  test('no premium -> attachment fails with PREMIUM_REQUIRED and the temp item is still removed', async () => {
    const vault = new FakeVault();
    vault.noPremium = true;
    const d = deps({ vault, fake: { clipboard: { text: '' } } });
    const c = byId(await doctor(d, all), 'bw.attachment');
    expect(c).toMatchObject({ status: 'fail', code: 'PREMIUM_REQUIRED' });
    expect(vault.notes.size).toBe(0);
  });

  test('corrupted download -> fail', async () => {
    const vault = new FakeVault();
    vault.corrupt = (b) => b.subarray(1);
    const c = byId(await doctor(deps({ vault }), { attachment: true, clipboard: false }), 'bw.attachment');
    expect(c).toMatchObject({ status: 'fail', code: 'BW_ERROR' });
  });

  test('locked vault without a terminal -> unlock fails, attachment skipped', async () => {
    const d = deps({ vault: new FakeVault({ state: 'locked' }) });
    const checks = await doctor(d, { attachment: true, clipboard: false });
    expect(byId(checks, 'bw.unlock')).toMatchObject({ status: 'fail', code: 'VAULT_LOCKED' });
    expect(byId(checks, 'bw.attachment')?.status).toBe('skip');
  });

  test('locked vault in a terminal -> asks for the master password', async () => {
    const io = new MemoryIo({ interactive: true, secret: 'pw' });
    const d = deps({ vault: new FakeVault({ state: 'locked', password: 'pw' }), io });
    const checks = await doctor(d, { attachment: false, clipboard: false });
    expect(byId(checks, 'bw.unlock')).toMatchObject({ status: 'ok', detail: '마스터 비밀번호로 잠금 해제함' });
    expect(byId(checks, 'bw.attachment')?.status).toBe('skip');
  });

  test('bw missing or logged out', async () => {
    expect(byId(await doctor(deps({ bw: null }), { attachment: true, clipboard: false }), 'bw.cli')).toMatchObject({
      status: 'fail',
      code: 'MISSING_DEPENDENCY',
    });
    const out = await doctor(deps({ vault: new FakeVault({ state: 'unauthenticated' }) }), { attachment: true, clipboard: false });
    expect(byId(out, 'bw.unlock')).toMatchObject({ status: 'fail', code: 'NOT_LOGGED_IN', hint: 'bw login' });
  });

  test('bws with a token: counts projects and secrets without printing values', async () => {
    const d = deps({
      bws: { command: 'bws', prefixArgs: [] },
      env: { BWS_ACCESS_TOKEN: '0.tok' },
      fake: {
        bws: {
          projects: [{ id: 'p1', name: 'app' }],
          secrets: [
            { id: 's1', projectId: 'p1', key: 'A', value: 'super-secret-value' },
            { id: 's2', projectId: 'p1', key: 'B', value: '' },
          ],
        },
      },
    });
    const checks = await doctor(d, { attachment: false, clipboard: false });
    expect(byId(checks, 'secrets.backend')?.detail).toBe('Secrets Manager(bws)');
    expect(byId(checks, 'bws')).toMatchObject({ status: 'ok', detail: '프로젝트 1개, 비밀값 2개(빈 값 1개) · bws 1.0.0' });
    expect(JSON.stringify(checks)).not.toContain('super-secret-value');
    expect(JSON.stringify(checks)).not.toContain('0.tok');
  });

  test('bws: bad token, no projects, token without bws, bws without token', async () => {
    const bws = { command: 'bws', prefixArgs: [] };
    const off = { attachment: false, clipboard: false };
    const bad = await doctor(deps({ bws, env: { BWS_ACCESS_TOKEN: 't' }, fake: { bws: { stderr: 'Error: invalid_client' } } }), off);
    expect(byId(bad, 'bws')).toMatchObject({ status: 'fail', code: 'NOT_LOGGED_IN' });
    expect(byId(await doctor(deps({ bws, env: { BWS_ACCESS_TOKEN: 't' } }), off), 'bws')?.status).toBe('warn');
    expect(byId(await doctor(deps({ env: { BWS_ACCESS_TOKEN: 't' } }), off), 'bws')).toMatchObject({ status: 'fail', code: 'MISSING_DEPENDENCY' });
    expect(byId(await doctor(deps({ bws }), off), 'bws')?.status).toBe('skip');
  });

  test('clipboard that loses Korean -> encoding failure, original restored', async () => {
    const clipboard = { text: 'keep', mangle: (s: string) => s.replace(/[^\x00-\x7f]/g, '?') };
    const c = byId(await doctor(deps({ fake: { clipboard } }), { attachment: false, clipboard: true }), 'clipboard');
    expect(c).toMatchObject({ status: 'fail', detail: '영문은 맞지만 한글이 깨졌습니다(인코딩 문제).' });
    expect(clipboard.text).toBe('keep');
  });

  test('macOS round trip uses pbcopy/pbpaste with a UTF-8 locale; Linux only reads', async () => {
    const mac = deps({ platform: 'darwin', fake: { clipboard: { text: 'x' } } });
    expect(byId(await doctor(mac, { attachment: false, clipboard: true }), 'clipboard')?.status).toBe('ok');
    expect(mac.commands.some((c) => c.startsWith('pbcopy'))).toBe(true);

    const linux = deps({ platform: 'linux', fake: { clipboard: { text: 'x' } } });
    expect(byId(await doctor(linux, { attachment: false, clipboard: true }), 'clipboard')?.status).toBe('ok');
    const noTool = deps({ platform: 'linux' });
    expect(byId(await doctor(noTool, { attachment: false, clipboard: true }), 'clipboard')?.status).toBe('warn');
    const noToolWin = deps({ platform: 'win32' });
    expect(byId(await doctor(noToolWin, { attachment: false, clipboard: true }), 'clipboard')).toMatchObject({ status: 'fail', code: 'MISSING_DEPENDENCY' });
  });

  test('old Node is reported', async () => {
    expect(byId(await doctor(deps({ nodeVersion: 'v22.11.0' }), { attachment: false, clipboard: false }), 'node')?.status).toBe('fail');
    expect(byId(await doctor(deps({ nodeVersion: 'v24.0.0' }), { attachment: false, clipboard: false }), 'node')?.status).toBe('ok');
  });

  test('checkLines shows code and hint for failures', () => {
    const lines = checkLines([
      { id: 'a', title: 'A', status: 'ok' },
      { id: 'b', title: 'B', status: 'fail', code: 'PREMIUM_REQUIRED', detail: 'd', hint: 'h' },
      { id: 'c', title: 'C', status: 'warn', detail: 'w' },
    ]);
    expect(lines).toEqual(['✓ A', '✗ B: d', '    코드: PREMIUM_REQUIRED', '    해결: h', '! C: w', '실패 1개, 경고 1개']);
  });
});
