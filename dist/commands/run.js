import { readFile } from 'node:fs/promises';
import path from 'node:path';
import crossSpawn from 'cross-spawn';
import { parseDotenv } from '../diff.js';
import { EnvsyncError } from '../errors.js';
import { Masker, MIN_MASK_LENGTH } from '../mask.js';
import { NO_STORED_SESSION_ENV } from '../session-store.js';
import { findRefs, isKeyName, parseRef, replaceRefs } from '../secrets.js';
/** 자식에게 넘기지 않는 변수: 자식이 보관함 전체나 Secrets Manager의 다른 비밀값을 열 수 없게 한다. */
const STRIPPED_ENV = ['BW_SESSION', 'ENVSYNC_BW_PASSWORD', 'BWS_ACCESS_TOKEN'];
function parseAssignment(spec) {
    const ref = parseRef(spec);
    if (ref)
        return [ref.key, spec];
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
export async function prepareRun(store, argv, opts, baseEnv, cwd = process.cwd()) {
    if (argv.length === 0)
        throw new EnvsyncError('USAGE', '실행할 명령이 없습니다.', 'envsync run -- <명령> [인자...]');
    const assigned = {};
    for (const f of opts.envFiles) {
        let text;
        try {
            text = await readFile(path.resolve(cwd, f), 'utf8');
        }
        catch {
            throw new EnvsyncError('USAGE', `--env-file 파일을 읽을 수 없습니다: ${f}`);
        }
        let map;
        try {
            map = parseDotenv(text);
        }
        catch {
            throw new EnvsyncError('USAGE', `--env-file을 KEY=값 형식으로 해석할 수 없습니다: ${f}`);
        }
        for (const [k, v] of map)
            assigned[k] = v;
    }
    for (const spec of opts.env) {
        const [k, v] = parseAssignment(spec);
        assigned[k] = v;
    }
    const env = {};
    for (const [k, v] of Object.entries(baseEnv))
        if (v !== undefined && !STRIPPED_ENV.includes(k))
            env[k] = v;
    Object.assign(env, assigned);
    // 자식이 envsync를 다시 불러 저장된 세션(envsync unlock)으로 보관함을 여는 것을 막는다.
    env[NO_STORED_SESSION_ENV] = '1';
    const refTexts = new Map();
    const collect = (s) => {
        for (const r of findRefs(s))
            refTexts.set(r.text, r);
    };
    argv.forEach(collect);
    Object.values(env).forEach(collect);
    const values = new Map();
    for (const [text, ref] of refTexts)
        values.set(text, await store.resolve(ref));
    return {
        argv: argv.map((a) => replaceRefs(a, values)),
        env: Object.fromEntries(Object.entries(env).map(([k, v]) => [k, replaceRefs(v, values)])),
        secrets: [...values.values()],
        refs: [...refTexts.keys()],
        short: [...values].filter(([, v]) => v.length < MIN_MASK_LENGTH).map(([r]) => r),
    };
}
/**
 * 명령을 실행하고 종료 코드를 돌려준다. mask이면 stdout/stderr를 거쳐 비밀값을 `***`로 바꾼다.
 * stdin은 그대로 넘긴다. Windows의 .cmd(npm 등)는 cross-spawn이 처리한다.
 */
export function spawnMasked(run, opts) {
    const out = opts.stdout ?? process.stdout;
    const err = opts.stderr ?? process.stderr;
    return new Promise((resolve) => {
        const child = crossSpawn(run.argv[0], run.argv.slice(1), {
            env: run.env,
            cwd: opts.cwd,
            stdio: ['inherit', opts.mask ? 'pipe' : 'inherit', opts.mask ? 'pipe' : 'inherit'],
        });
        const maskers = [];
        if (opts.mask) {
            const mo = new Masker(run.secrets, (s) => out.write(s));
            const me = new Masker(run.secrets, (s) => err.write(s));
            maskers.push(mo, me);
            child.stdout?.on('data', (d) => mo.push(d));
            child.stderr?.on('data', (d) => me.push(d));
        }
        // Ctrl+C는 자식에게도 가므로 자식이 끝날 때까지 기다렸다가 남은 출력을 내보낸다.
        const ignore = () => { };
        process.on('SIGINT', ignore);
        let settled = false;
        const finish = (code) => {
            if (settled)
                return;
            settled = true;
            process.off('SIGINT', ignore);
            for (const m of maskers)
                m.end();
            resolve(code);
        };
        child.on('error', (e) => {
            err.write(`[envsync] 명령을 실행할 수 없습니다: ${run.argv[0]}${e.code === 'ENOENT' ? ' (찾을 수 없음)' : ''}\n`);
            finish(e.code === 'ENOENT' ? 127 : 126);
        });
        child.on('close', (code, signal) => {
            if (code !== null)
                return finish(code);
            const signals = { SIGINT: 2, SIGTERM: 15, SIGKILL: 9, SIGHUP: 1 };
            finish(128 + (signal ? (signals[signal] ?? 1) : 1));
        });
    });
}
