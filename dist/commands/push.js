import { readFile } from 'node:fs/promises';
import { diffFields, localPath, summaryLine } from '../context.js';
import { diffKeys } from '../diff.js';
import { fileFormat } from '../detect.js';
import { EnvsyncError } from '../errors.js';
import { sha256 } from '../state.js';
async function readLocal(abs) {
    try {
        return await readFile(abs);
    }
    catch (e) {
        if (e.code === 'ENOENT')
            return null;
        throw e;
    }
}
export async function push(ctx, opts) {
    const { config, backend, state, io } = ctx;
    const results = [];
    const locals = new Map();
    const candidates = [];
    /** --force면 손상된 원격(첨부 없음, 해시 불일치 등 BW_ERROR)도 덮어쓸 수 있도록 없는 것으로 본다. */
    const readRemote = async (p, force) => {
        try {
            return await backend.read(p);
        }
        catch (e) {
            if (!force || !(e instanceof EnvsyncError) || e.code !== 'BW_ERROR')
                throw e;
            io.warn(`${p}: 원격 내용을 읽지 못해(${e.message}) 로컬 내용으로 덮어씁니다.`);
            return null;
        }
    };
    for (const path of config.files) {
        const local = await readLocal(localPath(ctx.root, path));
        if (!local) {
            results.push({ path, status: 'local-missing' });
            continue;
        }
        const remote = await readRemote(path, opts.force);
        const rec = state.get(path);
        if (remote && !opts.force) {
            if (rec && remote.version !== rec.remoteVersion) {
                results.push({ path, status: 'conflict' });
                continue;
            }
            if (!rec && !remote.content.equals(local)) {
                results.push({ path, status: 'conflict' });
                continue;
            }
        }
        if (remote && remote.content.equals(local)) {
            state.set(path, { hash: sha256(local), remoteVersion: remote.version });
            results.push({ path, status: 'unchanged' });
            continue;
        }
        const format = fileFormat(path);
        const opaque = config.formats?.[path] === 'binary' || format === null;
        const diff = opaque
            ? { opaque: true }
            : diffFields(diffKeys(remote?.content ?? null, local, format));
        const r = { path, status: 'pushed', ...diff };
        locals.set(path, local);
        candidates.push(r);
        results.push(r);
    }
    const conflicts = results.filter((r) => r.status === 'conflict');
    if (conflicts.length > 0) {
        throw new EnvsyncError('CONFLICT', `원격이 마지막 동기화 이후 바뀌었거나 내용이 달라 push하지 않았습니다: ${conflicts.map((c) => c.path).join(', ')}`, 'envsync pull 후 다시 push하거나, 덮어쓰려면 --force를 사용하세요.', results);
    }
    // 확인이 필요할 때만 미리 보기를 찍는다. --yes면 결과는 cli가 파일별로 한 번 출력한다.
    if (candidates.length > 0) {
        if (!opts.yes) {
            for (const c of candidates)
                io.info(summaryLine(c));
            if (!io.interactive) {
                // 승인 전에 키 이름을 보여줄 수 있도록 올릴 후보(키 이름만)를 함께 돌려준다.
                throw new EnvsyncError('CONFIRMATION_REQUIRED', '확인이 필요한 작업입니다.', '변경 내용을 확인한 뒤 --yes 옵션을 붙여 다시 실행하세요.', candidates);
            }
            if (!(await io.confirm('위 변경을 반영할까요?'))) {
                for (const c of candidates)
                    c.status = 'skipped';
                await state.save();
                return results;
            }
        }
    }
    let configChanged = false;
    try {
        for (const c of candidates) {
            const local = locals.get(c.path);
            const w = await backend.write(c.path, local);
            c.status = 'pushed';
            if (w.warning)
                c.warning = w.warning;
            if (w.configChanged)
                configChanged = true;
            state.set(c.path, { hash: sha256(local), remoteVersion: w.version });
        }
    }
    finally {
        await state.save();
    }
    for (const r of results)
        if (r.warning)
            io.warn(r.warning);
    if (config.mode === 'sops' && candidates.length > 0) {
        const encFiles = candidates.map((c) => `${c.path}.enc`);
        if (configChanged) {
            io.info(`.envsync.config가 바뀌었습니다(formats). 다른 PC에서 복호화할 수 있도록 .enc 파일과 함께 커밋하세요: ${['.envsync.config', ...encFiles].join(', ')}`);
        }
        else {
            io.info(`다음 파일을 git에 커밋하세요: ${encFiles.join(', ')}`);
        }
    }
    return results;
}
