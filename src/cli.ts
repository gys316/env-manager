#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { Command, CommanderError } from 'commander';
import { BwCli } from './bitwarden.js';
import { BwsCli, BwsSecretSource, secretsBackend } from './bws.js';
import { checkLines, doctor } from './commands/doctor.js';
import { addFile, removeFile } from './commands/files.js';
import { init } from './commands/init.js';
import { pull } from './commands/pull.js';
import { push } from './commands/push.js';
import { prepareRun, spawnMasked } from './commands/run.js';
import { secretImport, secretList, secretRemove, secretSet, type SecretDeps } from './commands/secret.js';
import { status } from './commands/status.js';
import { detectShell, exportLine, lock, parseShell, unlock, usageLine, type Shell } from './commands/unlock.js';
import { createContext, type Deps, type FileResult } from './context.js';
import { describeError, EnvsyncError, exitCodeFor } from './errors.js';
import { MIN_MASK_LENGTH as MIN_MASK } from './mask.js';
import { resolveExecutable, spawnRunner } from './exec.js';
import { createTerminalIo, type Io } from './io.js';
import { SecretStore, type SecretSource } from './secrets.js';
import { ensureUnlocked } from './session.js';
import { NO_STORED_SESSION_ENV, parseTtl, sessionStore } from './session-store.js';
import { dialogUnavailableReason, promptPasswordDialog } from './password-dialog.js';
import { SopsCli } from './sops.js';

type Globals = { yes?: boolean; json?: boolean; force?: boolean };
type Outcome = { files: FileResult[]; extra?: Record<string, unknown> };

const SYMBOLS: Partial<Record<FileResult['status'], string>> = {
  pushed: '✓',
  pulled: '✓',
  unchanged: '✓',
  synced: '✓',
};

function fileLine(r: FileResult): string {
  const parts = [
    ...(r.added ?? []).map((k) => `+${k}`),
    ...(r.changed ?? []).map((k) => `~${k}`),
    ...(r.removed ?? []).map((k) => `-${k}`),
  ];
  const keys = r.opaque ? ['(내용 변경됨)'] : parts;
  return [`${SYMBOLS[r.status] ?? '!'} ${r.path}`, r.status, ...keys].join('  ');
}

/** json 모드에서는 stdout에 JSON 한 줄만, 사람이 읽는 글은 모두 stderr로 보낸다. */
function makeDeps(io: Io, opts: { storedSession?: boolean } = {}): Deps {
  // BW_SESSION이 없으면 envsync unlock이 저장한 세션을 쓴다. envsync run의 자식 프로세스는 쓰지 않는다.
  const store = sessionStore(spawnRunner, process.platform, process.env);
  const useStore = (opts.storedSession ?? true) && store && process.env[NO_STORED_SESSION_ENV] !== '1';
  const load = useStore ? async () => (await store.read().catch(() => undefined))?.token : undefined;
  return {
    runner: spawnRunner,
    io,
    vault: new BwCli(spawnRunner, resolveExecutable('bw'), process.env.BW_SESSION || undefined, load),
    sops: new SopsCli(spawnRunner, resolveExecutable('sops')),
  };
}

/**
 * 비밀값을 읽고 쓰는 곳. BWS_ACCESS_TOKEN이 있으면(또는 ENVSYNC_SECRETS_BACKEND=bws) Secrets Manager,
 * 아니면 개인 보관함. 비밀값 명령은 레포 밖에서도 쓴다. 개인 보관함은 잠금 해제 후 최신 상태로 동기화한다.
 */
async function secretDeps(deps: Deps): Promise<SecretDeps & { store: SecretSource }> {
  if (secretsBackend(process.env) === 'bws') {
    const store = new BwsSecretSource(new BwsCli(deps.runner, resolveExecutable('bws'), process.env.BWS_ACCESS_TOKEN || undefined));
    return { store, io: deps.io, runner: deps.runner };
  }
  await ensureUnlocked(deps.vault, deps.io);
  await deps.vault.sync();
  return { store: new SecretStore(deps.vault), io: deps.io, runner: deps.runner };
}

const secretSource = async (deps: Deps): Promise<SecretSource> => (await secretDeps(deps)).store;

async function execute(command: string, g: Globals, fn: (deps: Deps, io: Io) => Promise<Outcome>): Promise<void> {
  const json = !!g.json;
  const base = createTerminalIo({ json });
  const warnings: string[] = [];
  const io: Io = {
    ...base,
    warn: (msg) => {
      warnings.push(msg);
      base.warn(msg);
    },
  };
  const deps = makeDeps(io);

  const emit = (payload: Record<string, unknown>) => void process.stdout.write(`${JSON.stringify(payload)}\n`);

  try {
    const { files, extra } = await fn(deps, io);
    if (json) emit({ ok: true, command, files, warnings, ...extra });
    else for (const f of files) io.info(fileLine(f));
    process.exitCode = 0;
  } catch (e) {
    const { code, message, hint, files, debug } = describeError(e, process.env.ENVSYNC_DEBUG === '1');
    if (debug) io.warn(debug);
    if (json) {
      emit({ ok: false, command, error: { code, message, ...(hint ? { hint } : {}) }, files });
    }
    // details(파일별 요약)는 명령이 이미 출력했으므로 메시지와 힌트만 쓴다.
    io.info(`오류: ${message}`);
    if (hint) io.info(`힌트: ${hint}`);
    process.exitCode = exitCodeFor(code);
  }
}

/**
 * envsync unlock 전용: 터미널에서 입력을 받을 수 없고 화면이 있으면 비밀번호 입력 창으로 묻는다.
 * 다른 명령(push, run 등)은 창을 띄우지 않는다. 에이전트가 실행한 명령이 갑자기 창을 띄우지 않게 하기 위해서다.
 */
function passwordIo(deps: Deps): Io {
  if (deps.io.interactive) return deps.io;
  const why = dialogUnavailableReason(process.platform, process.env);
  if (why) return deps.io;
  return {
    ...deps.io,
    interactive: true,
    promptSecret: async () => {
      deps.io.info('터미널에서 입력을 받을 수 없어 비밀번호 입력 창을 띄웁니다. 작업 표시줄이나 Dock에서 envsync 창을 찾아 입력하세요.');
      return promptPasswordDialog(deps.runner, process.platform);
    },
  };
}

// src/와 dist/ 모두 레포 루트의 package.json 한 단계 위
const VERSION = (
  JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
).version;

const collect = (v: string, prev: string[]): string[] => [...prev, v];

async function main(argv: string[]): Promise<void> {
  const program = new Command();
  program
    .name('envsync')
    .description('.env/YAML 비밀 파일을 Bitwarden(선택: SOPS)과 동기화합니다.')
    .version(VERSION, '-v, --version', '버전 표시')
    .option('--yes', '확인 없이 진행')
    .option('--json', 'stdout에 JSON 한 줄로 출력')
    .option('--force', '충돌/로컬 변경을 무시하고 덮어쓰기')
    .exitOverride();
  const g = (): Globals => program.opts<Globals>();
  const cwd = process.cwd();

  program
    .command('init')
    .description('레포에서 envsync를 초기화합니다.')
    .option('--encrypt', 'SOPS(age) 암호화 모드 사용')
    .option('--repo <owner/repo>', '레포 이름을 직접 지정')
    .action((o: { encrypt?: boolean; repo?: string }) =>
      execute('init', g(), async (deps) => {
        const r = await init(deps, cwd, { encrypt: !!o.encrypt, repo: o.repo, yes: !!g().yes });
        return {
          files: [],
          extra: { config: { repo: r.config.repo, mode: r.config.mode, files: r.config.files } },
        };
      }),
    );

  program
    .command('push')
    .description('로컬 파일을 Bitwarden에 올립니다.')
    .action(() =>
      execute('push', g(), async (deps) => {
        const ctx = await createContext(deps, cwd, { sync: true });
        return { files: await push(ctx, { yes: !!g().yes, force: !!g().force }) };
      }),
    );

  program
    .command('pull')
    .description('Bitwarden의 파일을 내려받습니다.')
    .action(() =>
      execute('pull', g(), async (deps) => {
        const ctx = await createContext(deps, cwd, { sync: true });
        return { files: await pull(ctx, { force: !!g().force }) };
      }),
    );

  program
    .command('status')
    .description('로컬과 Bitwarden의 동기화 상태를 봅니다.')
    .action(() =>
      execute('status', g(), async (deps) => {
        const ctx = await createContext(deps, cwd, { sync: true });
        return { files: await status(ctx) };
      }),
    );

  program
    .command('add <file>')
    .description('관리할 파일을 추가합니다.')
    .action((file: string) =>
      execute('add', g(), async (deps) => {
        const c = await addFile(deps, cwd, file);
        return { files: [], extra: { config: { files: c.files } } };
      }),
    );

  program
    .command('remove <file>')
    .description('관리 목록에서 파일을 뺍니다.')
    .action((file: string) =>
      execute('remove', g(), async (deps) => {
        const c = await removeFile(deps, cwd, file);
        return { files: [], extra: { config: { files: c.files } } };
      }),
    );

  program
    .command('run')
    .description('envsync:<프로젝트>:<키> 참조를 실제 값으로 바꿔 명령을 실행합니다. 출력에 나온 값은 ***로 가립니다. BWS_ACCESS_TOKEN이 있으면 Bitwarden Secrets Manager(bws)에서 읽습니다.')
    .option('-e, --env <spec>', 'NAME=envsync:<프로젝트>:<키> 또는 envsync:<프로젝트>:<키> (여러 번 가능)', collect, [])
    .option('--env-file <file>', '참조를 담은 KEY=값 파일 (여러 번 가능)', collect, [])
    .option('--no-mask', '출력을 가리지 않고 그대로 연결 (사람이 직접 실행할 때만)')
    .argument('<command...>', '실행할 명령과 인자. 명령의 옵션이 envsync 옵션으로 읽히지 않도록 반드시 -- 뒤에 적습니다')
    .action(async (command: string[], o: { env: string[]; envFile: string[]; mask: boolean }) => {
      const io = createTerminalIo({ json: false });
      const deps = makeDeps(io);
      try {
        const store = await secretSource(deps);
        const prepared = await prepareRun(store, command, { env: o.env, envFiles: o.envFile }, process.env);
        if (prepared.short.length > 0) {
          io.warn(`[envsync] ${MIN_MASK}자보다 짧은 값은 출력에서 가리지 않습니다: ${prepared.short.join(', ')}`);
        }
        process.exitCode = await spawnMasked(prepared, { mask: o.mask });
      } catch (e) {
        const { code, message, hint, debug } = describeError(e, process.env.ENVSYNC_DEBUG === '1');
        if (debug) io.warn(debug);
        io.info(`[envsync] 오류(${code}): ${message}`);
        if (hint) io.info(`[envsync] 힌트: ${hint}`);
        process.exitCode = exitCodeFor(code);
      }
    });

  /** unlock/lock: stdout에는 셸이 실행할 한 줄만 쓰고, 안내와 오류는 stderr로 보낸다. 저장된 세션은 읽지 않는다. */
  const shellCommand = (name: 'unlock' | 'lock', o: { shell?: string }, fn: (deps: Deps, sh: Shell) => Promise<void>) => async () => {
    const io = createTerminalIo({ json: false });
    try {
      if (g().json) throw new EnvsyncError('USAGE', `${name}은 --json을 지원하지 않습니다.`);
      const sh = o.shell ? parseShell(o.shell) : detectShell(process.env, process.platform);
      await fn(makeDeps(io, { storedSession: false }), sh);
      process.exitCode = 0;
    } catch (e) {
      const { code, message, hint, debug } = describeError(e, process.env.ENVSYNC_DEBUG === '1');
      if (debug) io.warn(debug);
      io.info(`오류: ${message}`);
      if (hint) io.info(`힌트: ${hint}`);
      process.exitCode = exitCodeFor(code);
    }
  };
  const until = (iso: string) => new Date(iso).toLocaleString();

  program
    .command('unlock')
    .description(
      'Bitwarden 잠금을 풀고 세션을 OS 보안 저장소에 만료 시각과 함께 저장합니다. 그동안 이 PC의 다른 터미널(이미 실행 중인 Claude Code 포함)에서도 비밀번호를 묻지 않습니다. ' +
        '터미널에서 입력을 받을 수 없으면(예: Claude Code의 ! envsync unlock) 비밀번호 입력 창을 띄웁니다. ' +
        '--export를 붙여 출력을 셸이 실행하면(eval "$(envsync unlock --export)") 그 셸에 BW_SESSION도 설정합니다.',
    )
    .option('--ttl <기간>', '저장한 세션을 쓸 기간: 30m, 8h, 1d (기본 8h, 최대 7d)')
    .option('--export', 'BW_SESSION을 설정하는 셸 명령을 stdout에 출력합니다(eval이나 Invoke-Expression으로 실행할 때만)')
    .option('--no-store', '세션을 저장하지 않고 이 셸에만 설정합니다(--export와 함께)')
    .option('--shell <shell>', '--export 출력의 셸 문법: bash|zsh|fish|pwsh|cmd (기본: 자동, 지정하면 --export 포함)')
    .action((o: { shell?: string; ttl?: string; store: boolean; export?: boolean }) =>
      shellCommand('unlock', o, async (deps, sh) => {
        const ttlMs = o.ttl ? parseTtl(o.ttl) : undefined;
        // 토큰은 요청했을 때만, 셸이 받아 실행하는 파이프로만 내보낸다. Claude Code의 ! 명령 출력처럼 대화에 남는 곳에 찍히지 않게 한다.
        const printLine = !!(o.export || o.shell);
        if (printLine && process.stdout.isTTY) {
          throw new EnvsyncError('USAGE', '--export 출력은 셸이 실행해야 BW_SESSION이 설정됩니다(화면에 토큰을 찍지 않습니다).', usageLine(sh, 'unlock'));
        }
        if (!o.store && !printLine) throw new EnvsyncError('USAGE', '--no-store는 --export와 함께 써야 합니다.', usageLine(sh, 'unlock'));
        const store = o.store ? sessionStore(deps.runner, process.platform, process.env) : null;
        if (!printLine && !store) {
          throw new EnvsyncError(
            'USAGE',
            '이 PC에는 세션을 저장할 곳이 없습니다(Linux는 XDG_RUNTIME_DIR이 필요합니다).',
            `이 셸에만 설정하려면: ${usageLine(sh, 'unlock')}`,
          );
        }
        const r = await unlock(deps.vault, passwordIo(deps), { store, ttlMs });
        if (printLine) process.stdout.write(`${exportLine(sh, r.token)}\n`);
        deps.io.info(
          r.expiresAt
            ? `Bitwarden 잠금을 풀었습니다. ${until(r.expiresAt)}까지 이 PC의 다른 터미널과 이미 실행 중인 프로그램에서도 envsync가 비밀번호를 묻지 않습니다. 끝나면 envsync lock`
            : 'Bitwarden 잠금을 풀었습니다. 이 셸에서는 envsync가 비밀번호를 묻지 않습니다. 끝나면 envsync lock',
        );
      })(),
    );

  program
    .command('lock')
    .description('저장된 세션을 지우고 Bitwarden을 잠급니다(세션 토큰 무효화, 이 PC의 모든 터미널에 적용). 셸에서 BW_SESSION을 지우는 줄을 출력합니다.')
    .option('--shell <shell>', '출력할 셸 문법: bash|zsh|fish|pwsh|cmd (기본: 자동)')
    .action((o: { shell?: string }) =>
      shellCommand('lock', o, async (deps, sh) => {
        const line = await lock(deps.vault, sh, sessionStore(deps.runner, process.platform, process.env));
        if (process.stdout.isTTY) {
          deps.io.info(`Bitwarden을 잠갔습니다. 셸의 BW_SESSION 변수까지 지우려면: ${usageLine(sh, 'lock')}`);
        } else {
          process.stdout.write(`${line}\n`);
          deps.io.info('Bitwarden을 잠갔습니다.');
        }
      })(),
    );

  program
    .command('doctor')
    .description('실제 계정과 도구로 bw(로그인, 프리미엄 첨부), bws(Secrets Manager), 클립보드가 동작하는지 점검합니다. 첨부 점검은 임시 항목을 만들었다가 지웁니다.')
    .option('--no-attachment', '첨부 점검(임시 항목 생성/삭제)을 건너뜁니다')
    .option('--no-clipboard', '클립보드 점검을 건너뜁니다(Windows/macOS는 점검 중 클립보드를 잠깐 바꿨다가 되돌립니다)')
    .action(async (o: { attachment: boolean; clipboard: boolean }) => {
      const json = !!g().json;
      const io = createTerminalIo({ json });
      const deps = makeDeps(io);
      const checks = await doctor(
        {
          runner: deps.runner,
          io,
          vault: deps.vault,
          bw: resolveExecutable('bw'),
          bws: resolveExecutable('bws'),
          env: process.env,
          platform: process.platform,
          nodeVersion: process.version,
        },
        { attachment: o.attachment, clipboard: o.clipboard },
      );
      const failed = checks.find((c) => c.status === 'fail');
      if (json) process.stdout.write(`${JSON.stringify({ ok: !failed, command: 'doctor', checks })}\n`);
      else for (const line of checkLines(checks)) io.info(line);
      process.exitCode = failed ? exitCodeFor(failed.code ?? 'UNEXPECTED') : 0;
    });

  const secret = program.command('secret').description('envsync:<프로젝트>:<키>로 참조하는 비밀값을 관리합니다. 값은 출력하지 않습니다.');

  secret
    .command('set <ref>')
    .description('비밀값을 프로젝트의 @secrets 항목(bws면 Secrets Manager 프로젝트)에 저장합니다. 기본은 화면에 표시하지 않고 입력받습니다.')
    .option('--clipboard', '클립보드에서 값을 읽습니다')
    .option('--placeholder', '빈 자리(KEY=)만 만들고, 값은 사용자가 Bitwarden에서 붙여넣습니다')
    .action((ref: string, o: { clipboard?: boolean; placeholder?: boolean }) =>
      execute('secret set', g(), async (deps) => secretSet(await secretDeps(deps), ref, { ...o, yes: !!g().yes })),
    );

  secret
    .command('ls [project]')
    .description('프로젝트별 비밀값 키 이름을 봅니다(값은 보여주지 않음).')
    .action((project: string | undefined) =>
      execute('secret ls', g(), async (deps) => ({ files: [], extra: { secrets: await secretList({ store: await secretSource(deps), io: deps.io }, project) } })),
    );

  secret
    .command('import <project> <file>')
    .description('KEY=값 파일의 값을 프로젝트의 @secrets 항목으로 옮깁니다(원본은 지우지 않음).')
    .action((project: string, file: string) =>
      execute('secret import', g(), async (deps) => secretImport(await secretDeps(deps), project, file, { yes: !!g().yes, cwd })),
    );

  secret
    .command('rm <ref>')
    .alias('remove')
    .description('프로젝트의 @secrets 항목에서 키를 지웁니다. 지우기 전에 확인받습니다(비대화형이면 --yes).')
    .action((ref: string) => execute('secret rm', g(), async (deps) => secretRemove(await secretDeps(deps), ref, { yes: !!g().yes })));

  try {
    await program.parseAsync(argv, { from: 'node' });
  } catch (e) {
    if (e instanceof CommanderError) {
      // --help, --version 은 0, 그 밖의 사용법 오류는 USAGE(2)
      process.exitCode = e.exitCode === 0 ? 0 : exitCodeFor('USAGE');
      return;
    }
    throw e;
  }
}

main(process.argv).catch((e: unknown) => {
  const { message, debug } = describeError(e, process.env.ENVSYNC_DEBUG === '1');
  if (debug) process.stderr.write(`${debug}\n`);
  process.stderr.write(`오류: ${message}\n`);
  process.exitCode = exitCodeFor('UNEXPECTED');
});
