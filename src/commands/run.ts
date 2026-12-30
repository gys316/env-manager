import { readFile } from 'node:fs/promises';
import path from 'node:path';
import crossSpawn from 'cross-spawn';
import { parseDotenv } from '../diff.js';
import { EnvsyncError } from '../errors.js';
import { Masker, MIN_MASK_LENGTH } from '../mask.js';
import { NO_STORED_SESSION_ENV } from '../session-store.js';
import { findRefs, isKeyName, parseRef, replaceRefs, type SecretSource } from '../secrets.js';

export type RunOptions = {
  /** `NAME=값` 또는 참조만(`envsync:p:KEY`, 이름은 KEY). 값 안의 참조는 실제 값으로 바뀐다. */
  env: string[];
  /** KEY=값 파일. 값이 참조이면 실제 값으로 바뀐다(참조만 담은 파일은 커밋해도 된다). */
  envFiles: string[];
};

/** short: 너무 짧아 출력에서 가리지 못하는 값의 참조(값은 담지 않는다). */
export type PreparedRun = { argv: string[]; env: Record<string, string>; secrets: string[]; refs: string[]; short: string[] };

/** 자식에게 넘기지 않는 변수: 자식이 보관함 전체나 Secrets Manager의 다른 비밀값을 열 수 없게 한다. */
const STRIPPED_ENV = ['BW_SESSION', 'ENVSYNC_BW_PASSWORD', 'BWS_ACCESS_TOKEN'];

function parseAssignment(spec: string): [string, string] {
  const ref = parseRef(spec);
  if (ref) return [ref.key, spec];
  const eq = spec.indexOf('=');
  const name = eq > 0 ? spec.slice(0, eq) : '';
  if (!isKeyName(name)) {
    throw new EnvsyncError('USAGE', `-e 형식이 올바르지 않습니다: ${spec.slice(0, 40)}`, '-e NAME=envsync:<프로젝트>:<키> 또는 -e envsync:<프로젝트>:<키>');
  }
  return [name, spec.slice(eq + 1)];
}

/**
 * 명령 인자, -e, --env-file, 현재 환경변수에 있는 참조를 모두 찾아 값으로 바꾼다.
 * 값은 돌려주는 객체 안에만 있고 어디에도 출력하지 않는다.
 */
export async function prepareRun(
  store: Pick<SecretSource, 'resolve'>,
  argv: string[],
  opts: RunOptions,
  baseEnv: NodeJS.ProcessEnv,
  cwd: string = process.cwd(),
): Promise<PreparedRun> {
  if (argv.length === 0) throw new EnvsyncError('USAGE', '실행할 명령이 없습니다.', 'envsync run -- <명령> [인자...]');

  const assigned: Record<string, string> = {};
  for (const f of opts.envFiles) {
    let text: string;
    try {
      text = await readFile(path.resolve(cwd, f), 'utf8');
    } catch {
      throw new EnvsyncError('USAGE', `--env-file 파일을 읽을 수 없습니다: ${f}`);
    }
    let map: Map<string, string>;
    try {
      map = parseDotenv(text);
    } catch {
      throw new EnvsyncError('USAGE', `--env-file을 KEY=값 형식으로 해석할 수 없습니다: ${f}`);
    }
    for (const [k, v] of map) assigned[k] = v;
  }
  for (const spec of opts.env) {
    const [k, v] = parseAssignment(spec);
    assigned[k] = v;
  }

  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) if (v !== undefined && !STRIPPED_ENV.includes(k)) env[k] = v;
  Object.assign(env, assigned);
  // 자식이 envsync를 다시 불러 저장된 세션(envsync unlock)으로 보관함을 여는 것을 막는다.
  env[NO_STORED_SESSION_ENV] = '1';

  const refTexts = new Map<string, ReturnType<typeof parseRef>>();
  const collect = (s: string) => {
    for (const r of findRefs(s)) refTexts.set(r.text, r);
  };
  argv.forEach(collect);
  Object.values(env).forEach(collect);

  const values = new Map<string, string>();
  for (const [text, ref] of refTexts) values.set(text, await store.resolve(ref!));

  return {
    argv: argv.map((a) => replaceRefs(a, values)),
    env: Object.fromEntries(Object.entries(env).map(([k, v]) => [k, replaceRefs(v, values)])),
    secrets: [...values.values()],
    refs: [...refTexts.keys()],
    short: [...values].filter(([, v]) => v.length < MIN_MASK_LENGTH).map(([r]) => r),
  };
}

export type Sink = { write(s: string): void };

/**
 * 명령을 실행하고 종료 코드를 돌려준다. mask이면 stdout/stderr를 거쳐 비밀값을 `***`로 바꾼다.
 * stdin은 그대로 넘긴다. Windows의 .cmd(npm 등)는 cross-spawn이 처리한다.
 */
export function spawnMasked(
  run: PreparedRun,
  opts: { mask: boolean; stdout?: Sink; stderr?: Sink; cwd?: string },
): Promise<number> {
  const out = opts.stdout ?? process.stdout;
  const err = opts.stderr ?? process.stderr;
  return new Promise((resolve) => {
    const child = crossSpawn(run.argv[0], run.argv.slice(1), {
      env: run.env,
      cwd: opts.cwd,
      stdio: ['inherit', opts.mask ? 'pipe' : 'inherit', opts.mask ? 'pipe' : 'inherit'],
    });
    const maskers: Masker[] = [];
    if (opts.mask) {
      const mo = new Masker(run.secrets, (s) => out.write(s));
      const me = new Masker(run.secrets, (s) => err.write(s));
      maskers.push(mo, me);
      child.stdout?.on('data', (d: Buffer) => mo.push(d));
      child.stderr?.on('data', (d: Buffer) => me.push(d));
    }
    // Ctrl+C는 자식에게도 가므로 자식이 끝날 때까지 기다렸다가 남은 출력을 내보낸다.
    const ignore = () => {};
    process.on('SIGINT', ignore);
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      process.off('SIGINT', ignore);
      for (const m of maskers) m.end();
      resolve(code);
    };
    child.on('error', (e: NodeJS.ErrnoException) => {
      err.write(`[envsync] 명령을 실행할 수 없습니다: ${run.argv[0]}${e.code === 'ENOENT' ? ' (찾을 수 없음)' : ''}\n`);
      finish(e.code === 'ENOENT' ? 127 : 126);
    });
    child.on('close', (code, signal) => {
      if (code !== null) return finish(code);
      const signals: Record<string, number> = { SIGINT: 2, SIGTERM: 15, SIGKILL: 9, SIGHUP: 1 };
      finish(128 + (signal ? (signals[signal] ?? 1) : 1));
    });
  });
}
