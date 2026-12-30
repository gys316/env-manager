import { EnvsyncError } from './errors.js';
const FOLDER_NAME = 'envsync';
const MISSING_HINT = 'winget install Bitwarden.CLI 또는 npm i -g @bitwarden/cli';
/** 실제 bw는 빈 노트에 notes: null을, 첨부 크기는 문자열로 돌려준다. */
function toNote(i) {
    const note = { id: i.id, name: i.name, notes: i.notes ?? '', revisionDate: i.revisionDate };
    if (Array.isArray(i.attachments)) {
        note.attachments = i.attachments.map((a) => ({ id: a.id, fileName: a.fileName ?? '', size: Number(a.size ?? 0) }));
    }
    return note;
}
const b64 = (value) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
export class BwCli {
    runner;
    exe;
    session;
    loadSession;
    folderId;
    constructor(runner, exe, session, 
    /** BW_SESSION이 없을 때 처음 bw를 부르기 직전에 한 번 불러 세션을 얻는다(envsync unlock이 저장한 세션). */
    loadSession) {
        this.runner = runner;
        this.exe = exe;
        this.session = session;
        this.loadSession = loadSession;
    }
    loaded = false;
    /** 비밀(stdin/env 내용)이 오류 메시지에 들어가지 않도록 메시지는 고정 문구만 쓴다. */
    async bw(args, opts = {}) {
        if (!this.exe)
            throw new EnvsyncError('MISSING_DEPENDENCY', 'Bitwarden CLI(bw)를 찾을 수 없습니다.', MISSING_HINT);
        if (!this.session && this.loadSession && !this.loaded) {
            this.loaded = true;
            this.session = await this.loadSession();
        }
        const env = { ...opts.extraEnv };
        if (this.session)
            env.BW_SESSION = this.session;
        const r = await this.runner(this.exe.command, [...this.exe.prefixArgs, ...args], { input: opts.input, env });
        if (r.code === 0)
            return r;
        if (r.code === 127)
            throw new EnvsyncError('MISSING_DEPENDENCY', 'Bitwarden CLI(bw)를 실행할 수 없습니다.', MISSING_HINT);
        const err = r.stderr.toLowerCase();
        if (err.includes('not logged in'))
            throw new EnvsyncError('NOT_LOGGED_IN', 'Bitwarden에 로그인되어 있지 않습니다.', 'bw login');
        if (err.includes('locked'))
            throw new EnvsyncError('VAULT_LOCKED', 'Bitwarden 보관함이 잠겨 있습니다.');
        if (err.includes('premium')) {
            throw new EnvsyncError('PREMIUM_REQUIRED', 'Bitwarden 첨부파일을 쓰려면 프리미엄(또는 조직) 계정이 필요합니다.', '7000바이트를 넘는 파일은 첨부로 저장합니다. 프리미엄이 없으면 envsync init --encrypt 로 sops 모드를 사용하세요.');
        }
        throw new EnvsyncError('BW_ERROR', `bw ${args.slice(0, 2).join(' ')} 실행에 실패했습니다.`);
    }
    parse(r) {
        try {
            return JSON.parse(r.stdout.toString('utf8'));
        }
        catch {
            throw new EnvsyncError('BW_ERROR', 'bw 출력을 해석할 수 없습니다.');
        }
    }
    async status() {
        const s = await this.rawStatus();
        // BW_SESSION이 오래되어 잠겨 보이면, 다른 터미널에서 envsync unlock으로 저장한 새 세션을 한 번 시도한다.
        if (s === 'locked' && this.session && this.loadSession && !this.loaded) {
            this.loaded = true;
            const stored = await this.loadSession();
            if (stored && stored !== this.session) {
                const previous = this.session;
                this.session = stored;
                const again = await this.rawStatus();
                if (again === 'unlocked')
                    return again;
                this.session = previous;
            }
        }
        return s;
    }
    async rawStatus() {
        const s = this.parse(await this.bw(['status'])).status;
        if (s !== 'unauthenticated' && s !== 'locked' && s !== 'unlocked') {
            throw new EnvsyncError('BW_ERROR', 'bw 상태를 알 수 없습니다.');
        }
        return s;
    }
    async unlock(password) {
        let token = '';
        try {
            const r = await this.bw(['unlock', '--passwordenv', 'ENVSYNC_BW_PASSWORD', '--raw'], {
                extraEnv: { ENVSYNC_BW_PASSWORD: password },
            });
            token = r.stdout.toString('utf8').trim();
        }
        catch (e) {
            if (e instanceof EnvsyncError && e.code === 'MISSING_DEPENDENCY')
                throw e;
            throw new EnvsyncError('BW_ERROR', '마스터 비밀번호가 틀렸거나 잠금 해제 실패');
        }
        if (!token)
            throw new EnvsyncError('BW_ERROR', '마스터 비밀번호가 틀렸거나 잠금 해제 실패');
        this.session = token;
    }
    sessionToken() {
        return this.session;
    }
    async lock() {
        await this.bw(['lock']);
        this.session = undefined;
    }
    async sync() {
        await this.bw(['sync']);
    }
    async lookupFolder(create) {
        if (this.folderId)
            return this.folderId;
        const folders = this.parse(await this.bw(['list', 'folders', '--search', FOLDER_NAME]));
        const found = folders.find((f) => f.name === FOLDER_NAME);
        if (found)
            return (this.folderId = found.id);
        if (!create)
            return null;
        const made = this.parse(await this.bw(['create', 'folder'], { input: b64({ name: FOLDER_NAME }) }));
        return (this.folderId = made.id);
    }
    async findNote(name) {
        const folderId = await this.lookupFolder(false);
        if (!folderId)
            return null;
        const items = this.parse(await this.bw(['list', 'items', '--folderid', folderId, '--search', name]));
        const hits = items.filter((i) => i.name === name && i.type === 2);
        if (hits.length === 0)
            return null;
        if (hits.length > 1) {
            throw new EnvsyncError('DUPLICATE_ITEM', `같은 이름의 항목이 ${hits.length}개 있습니다: ${name}`, 'Bitwarden에서 중복 항목을 정리하세요.');
        }
        return toNote(hits[0]);
    }
    async listNotes(prefix) {
        const folderId = await this.lookupFolder(false);
        if (!folderId)
            return [];
        const items = this.parse(await this.bw(['list', 'items', '--folderid', folderId, '--search', prefix]));
        return items.filter((i) => i.type === 2 && i.name.startsWith(prefix)).map(toNote);
    }
    async upsertNote(name, content) {
        const folderId = (await this.lookupFolder(true));
        const existing = await this.findNote(name);
        let result;
        if (!existing) {
            result = this.parse(await this.bw(['create', 'item'], {
                input: b64({ type: 2, name, notes: content, folderId, secureNote: { type: 0 } }),
            }));
        }
        else {
            const item = this.parse(await this.bw(['get', 'item', existing.id]));
            item.notes = content;
            result = this.parse(await this.bw(['edit', 'item', existing.id], { input: b64(item) }));
        }
        return toNote(result);
    }
    /** bw는 첨부를 디스크 경로로만 받는다(stdin 불가). 첨부 이름은 파일 이름이 된다. */
    async addAttachment(itemId, filePath) {
        return toNote(this.parse(await this.bw(['create', 'attachment', '--file', filePath, '--itemid', itemId])));
    }
    /** --output 없이 --raw면 bw가 복호화한 바이트를 stdout으로 쓴다. 평문 파일을 만들지 않는다. */
    async getAttachment(itemId, attachmentId) {
        return (await this.bw(['get', 'attachment', attachmentId, '--itemid', itemId, '--raw'])).stdout;
    }
    async deleteAttachment(itemId, attachmentId) {
        await this.bw(['delete', 'attachment', attachmentId, '--itemid', itemId]);
    }
    async deleteItem(itemId) {
        await this.bw(['delete', 'item', itemId, '--permanent']);
    }
}
