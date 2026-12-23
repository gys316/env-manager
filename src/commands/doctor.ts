import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Vault } from '../bitwarden.js';
import { BwsCli, secretsBackend } from '../bws.js';
import { readClipboard, writeClipboard } from '../clipboard.js';
import { EnvsyncError, type ErrorCode } from '../errors.js';
import type { Executable, Runner } from '../exec.js';
import type { Io } from '../io.js';
import { ensureUnlocked } from '../session.js';

/**
 * envsync doctor: 실제 계정과 실제 도구로 기능이 동작하는지 한 번에 확인한다.
 * 단위 테스트는 가짜 bw/bws만 쓰므로, 프리미엄 첨부·Secrets Manager·Windows 클립보드는 사용자 컴퓨터에서 이걸로 확인한다.
 * 점검 결과에는 비밀값을 넣지 않는다(키 이름·개수·버전만).
 */

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'skip';
export type Check = { id: string; title: string; status: CheckStatus; detail?: string; code?: ErrorCode; hint?: string };

export type DoctorOptions = { attachment: boolean; clipboard: boolean };

export type DoctorDeps = {
  runner: Runner;
  io: Io;
  vault: Vault;
  bw: Executable | null;
  bws: Executable | null;
  env: Record<string, string | undefined>;
  platform: NodeJS.Platform;
  nodeVersion: string;
  /** 임시 파일을 만들 곳(테스트용). */
  tmp?: string;
};

/** 노트 본문 한도(7000바이트)를 넘겨 실제로 첨부 경로를 타게 하는 크기. */
const ATTACHMENT_TEST_BYTES = 8192;
const DOCTOR_PREFIX = 'envsync:doctor:';

const failFrom = (id: string, title: string, e: unknown, fallbackHint?: string): Check => {
  if (e instanceof EnvsyncError) {
    return { id, title, status: 'fail', code: e.code, detail: e.message, ...(e.hint || fallbackHint ? { hint: e.hint ?? fallbackHint } : {}) };
  }
  return { id, title, status: 'fail', code: 'UNEXPECTED', detail: '예상하지 못한 오류가 발생했습니다.', hint: 'ENVSYNC_DEBUG=1 로 다시 실행하면 자세한 내용을 볼 수 있습니다.' };
};

async function cliVersion(runner: Runner, exe: Executable): Promise<string | undefined> {
  try {
    const r = await runner(exe.command, [...exe.prefixArgs, '--version']);
    if (r.code !== 0) return undefined;
    const line = r.stdout.toString('utf8').trim().split(/\r?\n/)[0] ?? '';
    return line.slice(0, 40) || undefined;
  } catch {
    return undefined;
  }
}

function checkNode(version: string): Check {
  const [major, minor] = version.replace(/^v/, '').split('.').map(Number);
  const ok = major > 22 || (major === 22 && minor >= 12);
  return ok
    ? { id: 'node', title: 'Node.js', status: 'ok', detail: version }
    : { id: 'node', title: 'Node.js', status: 'fail', code: 'MISSING_DEPENDENCY', detail: `${version} (22.12 이상 필요)`, hint: 'Node.js 22.12 이상을 설치하세요.' };
}

/** bw 설치 → 로그인/잠금 → sync 순서. 앞 단계가 실패하면 뒤 단계는 skip. */
async function checkBw(d: DoctorDeps, out: Check[]): Promise<boolean> {
  if (!d.bw) {
    out.push({
      id: 'bw.cli',
      title: 'Bitwarden CLI(bw)',
      status: 'fail',
      code: 'MISSING_DEPENDENCY',
      detail: 'PATH에서 bw를 찾지 못했습니다.',
      hint: 'winget install Bitwarden.CLI 또는 npm i -g @bitwarden/cli',
    });
    return false;
  }
  const version = await cliVersion(d.runner, d.bw);
  out.push({ id: 'bw.cli', title: 'Bitwarden CLI(bw)', status: 'ok', detail: [version, d.bw.prefixArgs[0] ?? d.bw.command].filter(Boolean).join(' · ') });

  try {
    const before = await d.vault.status();
    if (before === 'unauthenticated') {
      out.push({ id: 'bw.unlock', title: 'Bitwarden 로그인/잠금 해제', status: 'fail', code: 'NOT_LOGGED_IN', detail: '로그인되어 있지 않습니다.', hint: 'bw login' });
      return false;
    }
    await ensureUnlocked(d.vault, d.io);
    const how = before === 'unlocked' ? (d.env.BW_SESSION ? 'BW_SESSION으로 열려 있음' : '열려 있음') : '마스터 비밀번호로 잠금 해제함';
    out.push({ id: 'bw.unlock', title: 'Bitwarden 로그인/잠금 해제', status: 'ok', detail: how });
  } catch (e) {
    out.push(failFrom('bw.unlock', 'Bitwarden 로그인/잠금 해제', e));
    return false;
  }

  try {
    await d.vault.sync();
    out.push({ id: 'bw.sync', title: 'Bitwarden 서버 동기화(bw sync)', status: 'ok' });
  } catch (e) {
    out.push(failFrom('bw.sync', 'Bitwarden 서버 동기화(bw sync)', e, '네트워크와 bw config server 설정을 확인하세요.'));
    return false;
  }
  return true;
}

/**
 * 7000바이트를 넘는 파일을 첨부로 저장하는 경로(프리미엄 필요)를 실제로 확인한다.
 * envsync 폴더에 임시 항목을 만들고 무작위 내용 8 KB를 첨부 → 내려받아 비교 → 항목을 영구 삭제한다.
 */
async function checkAttachment(d: DoctorDeps): Promise<Check> {
  const id = 'bw.attachment';
  const title = 'Bitwarden 첨부파일(프리미엄, 7000바이트 초과 파일)';
  const name = `${DOCTOR_PREFIX}${randomBytes(4).toString('hex')}`;
  const dir = await mkdtemp(path.join(d.tmp ?? tmpdir(), 'envsync-doctor-'));
  const file = path.join(dir, 'doctor-check.bin');
  // 비밀이 아닌 무작위 바이트. 노트 본문으로는 들어갈 수 없는 크기다.
  const content = Buffer.from(randomBytes(ATTACHMENT_TEST_BYTES / 2).toString('hex'), 'utf8');
  let itemId: string | undefined;
  let result: Check;
  try {
    await writeFile(file, content);
    const note = await d.vault.upsertNote(name, 'envsync doctor가 만든 임시 항목입니다. 남아 있으면 지워도 됩니다.');
    itemId = note.id;
    const withAttachment = await d.vault.addAttachment(note.id, file);
    const att = withAttachment.attachments?.find((a) => a.fileName === 'doctor-check.bin') ?? withAttachment.attachments?.at(-1);
    if (!att) throw new EnvsyncError('BW_ERROR', '첨부를 올렸지만 bw가 첨부 목록을 돌려주지 않았습니다.', 'bw를 최신 버전으로 올리세요.');
    const back = await d.vault.getAttachment(note.id, att.id);
    result = back.equals(content)
      ? { id, title, status: 'ok', detail: `${content.length}바이트 올리기/내려받기 일치` }
      : {
          id,
          title,
          status: 'fail',
          code: 'BW_ERROR',
          detail: `내려받은 첨부가 올린 내용과 다릅니다(${back.length}/${content.length}바이트).`,
          hint: 'bw를 최신 버전으로 올린 뒤 다시 확인하세요. 계속되면 큰 파일은 envsync init --encrypt(sops 모드)로 관리하세요.',
        };
  } catch (e) {
    result = failFrom(id, title, e);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  if (itemId) {
    try {
      await d.vault.deleteItem(itemId);
    } catch {
      return {
        ...result,
        status: result.status === 'ok' ? 'warn' : result.status,
        hint: [result.hint, `임시 항목 "${name}"을(를) 지우지 못했습니다. Bitwarden의 envsync 폴더에서 직접 지우세요.`].filter(Boolean).join(' '),
      };
    }
  }
  return result;
}

/** Secrets Manager(bws): 토큰과 bws가 둘 다 없으면 쓰지 않는 것으로 보고 skip한다. */
async function checkBws(d: DoctorDeps, out: Check[]): Promise<void> {
  const token = d.env.BWS_ACCESS_TOKEN || undefined;
  let backend: string;
  try {
    backend = secretsBackend(d.env);
  } catch (e) {
    out.push(failFrom('secrets.backend', '참조(envsync:...)를 읽을 곳', e));
    return;
  }
  out.push({
    id: 'secrets.backend',
    title: '참조(envsync:...)를 읽을 곳',
    status: 'ok',
    detail: backend === 'bws' ? 'Secrets Manager(bws)' : '개인 보관함(bw)',
  });

  if (!d.bws && !token) {
    out.push({ id: 'bws', title: 'Bitwarden Secrets Manager(bws)', status: 'skip', detail: 'bws와 BWS_ACCESS_TOKEN이 없어 건너뜁니다(클라우드/CI에서만 필요).' });
    return;
  }
  if (!d.bws) {
    out.push({
      id: 'bws',
      title: 'Bitwarden Secrets Manager(bws)',
      status: backend === 'bws' ? 'fail' : 'warn',
      code: 'MISSING_DEPENDENCY',
      detail: 'BWS_ACCESS_TOKEN은 있지만 PATH에서 bws를 찾지 못했습니다.',
      hint: 'https://github.com/bitwarden/sdk-sm/releases 에서 bws를 받아 PATH에 두세요.',
    });
    return;
  }
  const version = await cliVersion(d.runner, d.bws);
  if (!token) {
    out.push({
      id: 'bws',
      title: 'Bitwarden Secrets Manager(bws)',
      status: 'skip',
      detail: `bws ${version ?? ''}는 있지만 BWS_ACCESS_TOKEN이 없어 연결은 건너뜁니다.`.replace('  ', ' '),
      hint: '확인하려면 머신 계정 액세스 토큰을 BWS_ACCESS_TOKEN에 넣고 다시 실행하세요.',
    });
    return;
  }
  try {
    const cli = new BwsCli(d.runner, d.bws, token);
    const projects = await cli.projects();
    const secrets = await cli.secrets();
    const empty = secrets.filter((s) => s.value === '').length;
    const detail = `프로젝트 ${projects.length}개, 비밀값 ${secrets.length}개${empty ? `(빈 값 ${empty}개)` : ''}${version ? ` · ${version}` : ''}`;
    out.push(
      projects.length === 0
        ? {
            id: 'bws',
            title: 'Bitwarden Secrets Manager(bws)',
            status: 'warn',
            detail,
            hint: '토큰은 맞지만 머신 계정이 읽을 수 있는 프로젝트가 없습니다. Secrets Manager에서 머신 계정에 프로젝트 읽기 권한을 주세요.',
          }
        : { id: 'bws', title: 'Bitwarden Secrets Manager(bws)', status: 'ok', detail },
    );
  } catch (e) {
    out.push(failFrom('bws', 'Bitwarden Secrets Manager(bws)', e));
  }
}

/**
 * secret set --clipboard가 쓰는 클립보드 읽기를 확인한다. Windows/macOS는 한글이 섞인 표식을 써 넣고 다시 읽어
 * 인코딩까지 확인한 뒤 원래 텍스트를 되돌려 놓는다. Linux는 읽기 도구만 확인한다.
 */
async function checkClipboard(d: DoctorDeps): Promise<Check> {
  const id = 'clipboard';
  const title = '클립보드(secret set --clipboard)';
  // Linux에서 클립보드는 선택 기능이므로 도구가 없으면 경고로 둔다.
  const missing: CheckStatus = d.platform === 'linux' ? 'warn' : 'fail';
  const canWrite = d.platform === 'win32' || d.platform === 'darwin';
  if (!canWrite) {
    try {
      await readClipboard(d.runner, d.platform);
      return { id, title, status: 'ok', detail: '읽기 도구 확인(쓰기 왕복은 Windows/macOS에서만)' };
    } catch (e) {
      return { ...failFrom(id, title, e), status: missing };
    }
  }

  let original: string;
  try {
    original = await readClipboard(d.runner, d.platform);
  } catch (e) {
    return { ...failFrom(id, title, e), status: missing };
  }
  const marker = `envsync-doctor-${randomBytes(3).toString('hex')}-한글✓`;
  try {
    await writeClipboard(d.runner, marker, d.platform);
    const back = await readClipboard(d.runner, d.platform);
    if (back === marker) return { id, title, status: 'ok', detail: '한글 포함 쓰기/읽기 일치' };
    const asciiOk = back.startsWith(marker.slice(0, marker.indexOf('한')));
    return {
      id,
      title,
      status: 'fail',
      code: 'UNEXPECTED',
      detail: asciiOk ? '영문은 맞지만 한글이 깨졌습니다(인코딩 문제).' : '써 넣은 값을 다시 읽지 못했습니다.',
      hint:
        d.platform === 'win32'
          ? 'PowerShell 실행 정책이나 보안 프로그램이 Get-Clipboard를 막는지 확인하세요. 안 되면 secret set을 --clipboard 없이 실행해 직접 입력하세요.'
          : 'LANG을 UTF-8 로캘(예: en_US.UTF-8)로 설정한 셸에서 다시 확인하세요. 안 되면 secret set을 --clipboard 없이 실행해 직접 입력하세요.',
    };
  } catch (e) {
    return failFrom(id, title, e);
  } finally {
    // 텍스트였다면 되돌린다(앞뒤 공백은 읽을 때 지워져 복원되지 않는다). 이미지 등 텍스트가 아니면 되돌릴 수 없다.
    if (original !== '') await writeClipboard(d.runner, original, d.platform).catch(() => undefined);
  }
}

export async function doctor(d: DoctorDeps, opts: DoctorOptions): Promise<Check[]> {
  const out: Check[] = [checkNode(d.nodeVersion)];
  const bwReady = await checkBw(d, out);
  if (!opts.attachment) {
    out.push({ id: 'bw.attachment', title: 'Bitwarden 첨부파일(프리미엄, 7000바이트 초과 파일)', status: 'skip', detail: '--no-attachment' });
  } else if (!bwReady) {
    out.push({ id: 'bw.attachment', title: 'Bitwarden 첨부파일(프리미엄, 7000바이트 초과 파일)', status: 'skip', detail: 'bw 점검이 실패해 건너뜁니다.' });
  } else {
    out.push(await checkAttachment(d));
  }
  await checkBws(d, out);
  out.push(opts.clipboard ? await checkClipboard(d) : { id: 'clipboard', title: '클립보드(secret set --clipboard)', status: 'skip', detail: '--no-clipboard' });
  return out;
}

const MARK: Record<CheckStatus, string> = { ok: '✓', warn: '!', fail: '✗', skip: '-' };

export function checkLines(checks: Check[]): string[] {
  const lines: string[] = [];
  for (const c of checks) {
    lines.push(`${MARK[c.status]} ${c.title}${c.detail ? `: ${c.detail}` : ''}`);
    if (c.status === 'fail' || c.status === 'warn') {
      if (c.code) lines.push(`    코드: ${c.code}`);
      if (c.hint) lines.push(`    해결: ${c.hint}`);
    }
  }
  const failed = checks.filter((c) => c.status === 'fail').length;
  const warned = checks.filter((c) => c.status === 'warn').length;
  lines.push(failed ? `실패 ${failed}개${warned ? `, 경고 ${warned}개` : ''}` : warned ? `모두 통과(경고 ${warned}개)` : '모두 통과');
  return lines;
}
