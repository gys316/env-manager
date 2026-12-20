import { test, expect } from 'vitest';
import { readFile, writeFile, access } from 'node:fs/promises';
import path from 'node:path';
import { VaultBackend, SopsBackend, noteName, keyNoteName, ATTACHMENT_PREFIX } from '../src/backend.js';
import type { Config } from '../src/config.js';
import type { SopsFormat } from '../src/sops.js';
import { FakeVault, FakeSops } from './fakes.js';
import { tmpRepoWith } from './helpers.js';

/** 노트에 들어가는 작은 파일만 다루는 테스트: 작업 트리를 읽지 않는다. */
const NO_ROOT = path.join('/', 'envsync-no-root');
const cfg = (o: Partial<Config> = {}): Config => ({ version: 1, repo: 'kys/app', mode: 'vault', files: ['.env'], ...o });
const sopsCfg = (o: Partial<Config> = {}) => cfg({ mode: 'sops', sops: { recipient: 'age1fake' }, ...o });

async function sopsSetup(files: Record<string, string>, sops = new FakeSops(), config = sopsCfg(), withKey = true) {
  const root = await tmpRepoWith(files);
  const vault = new FakeVault({ state: 'unlocked' });
  if (withKey) await vault.upsertNote('envsync:kys/app:age-key', 'AGE-SECRET-KEY-FAKE');
  const saved: Config[] = [];
  const be = new SopsBackend(root, vault, sops, config, async (c) => {
    saved.push(c);
  });
  return { root, vault, be, saved, sops };
}

test('note names', () => {
  expect(noteName('kys/app', 'a/.env')).toBe('envsync:kys/app:a/.env');
  expect(keyNoteName('kys/app')).toBe('envsync:kys/app:age-key');
});

test('vault backend round-trips bytes and returns revisionDate', async () => {
  const be = new VaultBackend(NO_ROOT, new FakeVault({ state: 'unlocked' }), cfg());
  const content = Buffer.from('A=1\r\nB=한글\r\n');
  const { version } = await be.write('.env', content);
  expect(await be.read('.env')).toEqual({ content, version });
  expect(await be.version('.env')).toBe(version);
});

test('vault backend missing note -> null', async () => {
  const be = new VaultBackend(NO_ROOT, new FakeVault({ state: 'unlocked' }), cfg());
  expect(await be.read('.env')).toBeNull();
  expect(await be.version('.env')).toBeNull();
});

test('vault backend accepts exactly 7000 bytes', async () => {
  const be = new VaultBackend(NO_ROOT, new FakeVault({ state: 'unlocked' }), cfg());
  await expect(be.write('.env', Buffer.alloc(7000, 'a'))).resolves.toHaveProperty('version');
});

async function attachSetup(files: Record<string, string | Buffer>) {
  const root = await tmpRepoWith(files);
  const vault = new FakeVault({ state: 'unlocked' });
  return { root, vault, be: new VaultBackend(root, vault, cfg()) };
}
const big = (fill: string, n = 7001) => Buffer.alloc(n, fill);

test('vault backend stores >7000 bytes as an attachment and the note as a pointer', async () => {
  const content = big('a');
  const { be, vault } = await attachSetup({ '.env': content });
  const { version, warning } = await be.write('.env', content);
  expect(warning).toBeUndefined();
  const note = vault.notes.get('envsync:kys/app:.env')!;
  expect(note.notes.startsWith(ATTACHMENT_PREFIX)).toBe(true);
  expect(note.notes).not.toContain('aaaa');
  expect(note.attachments).toHaveLength(1);
  expect(version).toBe(`attachment:${note.attachments![0].id}`);
  expect(await be.read('.env')).toEqual({ content, version });
  expect(await be.version('.env')).toBe(version);
});

test('vault backend replaces the attachment on change and deletes the old one', async () => {
  const { be, vault, root } = await attachSetup({ '.env': big('a') });
  const v1 = (await be.write('.env', big('a'))).version;
  await writeFile(path.join(root, '.env'), big('b', 9000));
  const v2 = (await be.write('.env', big('b', 9000))).version;
  expect(v2).not.toBe(v1);
  expect(vault.notes.get('envsync:kys/app:.env')!.attachments).toHaveLength(1);
  expect(vault.blobs.size).toBe(1);
  expect(await be.read('.env')).toEqual({ content: big('b', 9000), version: v2 });
  expect(await be.version('.env')).toBe(v2);
});

test('vault backend moves back to the note when the file shrinks', async () => {
  const { be, vault } = await attachSetup({ '.env': big('a') });
  await be.write('.env', big('a'));
  const { version } = await be.write('.env', Buffer.from('A=1\n'));
  const note = vault.notes.get('envsync:kys/app:.env')!;
  expect(note.notes).toBe('A=1\n');
  expect(note.attachments).toEqual([]);
  expect(await be.read('.env')).toEqual({ content: Buffer.from('A=1\n'), version });
  expect(await be.version('.env')).toBe(version);
});

test('vault backend grows an existing small note into an attachment', async () => {
  const { be, vault } = await attachSetup({ '.env': big('c') });
  await be.write('.env', Buffer.from('A=1\n'));
  const id = vault.notes.get('envsync:kys/app:.env')!.id;
  await be.write('.env', big('c'));
  expect(vault.notes.get('envsync:kys/app:.env')!.id).toBe(id);
  expect((await be.read('.env'))?.content.equals(big('c'))).toBe(true);
});

test('small content that looks like a pointer is stored as an attachment', async () => {
  const content = Buffer.from(ATTACHMENT_PREFIX + '{"v":1,"id":"x","sha256":"y","size":1}');
  const { be, vault } = await attachSetup({ '.env': content });
  await be.write('.env', content);
  expect(vault.notes.get('envsync:kys/app:.env')!.attachments).toHaveLength(1);
  expect((await be.read('.env'))?.content.equals(content)).toBe(true);
});

test('premium error leaves a new item as "uploading", which reads as missing', async () => {
  const { be, vault } = await attachSetup({ '.env': big('a') });
  vault.noPremium = true;
  await expect(be.write('.env', big('a'))).rejects.toMatchObject({ code: 'PREMIUM_REQUIRED' });
  expect(await be.read('.env')).toBeNull();
  expect(await be.version('.env')).toBeNull();
  vault.noPremium = false;
  await be.write('.env', big('a'));
  expect((await be.read('.env'))?.content.equals(big('a'))).toBe(true);
});

test('failed upload keeps the previous remote content', async () => {
  const { be, vault, root } = await attachSetup({ '.env': big('a') });
  const v1 = (await be.write('.env', big('a'))).version;
  vault.corrupt = (b) => Buffer.concat([b, Buffer.from('x')]);
  await writeFile(path.join(root, '.env'), big('b'));
  await expect(be.write('.env', big('b'))).rejects.toMatchObject({ code: 'BW_ERROR' });
  vault.corrupt = undefined;
  expect(vault.notes.get('envsync:kys/app:.env')!.attachments).toHaveLength(1);
  expect(await be.read('.env')).toEqual({ content: big('a'), version: v1 });
  expect(await be.version('.env')).toBe(v1); // 실패한 업로드를 되돌려도 충돌로 보이지 않는다
});

test('read rejects an attachment whose hash does not match the pointer', async () => {
  const { be, vault } = await attachSetup({ '.env': big('a') });
  await be.write('.env', big('a'));
  vault.corrupt = () => big('z');
  await expect(be.read('.env')).rejects.toMatchObject({ code: 'BW_ERROR' });
});

test('read rejects a pointer whose attachment is gone', async () => {
  const { be, vault } = await attachSetup({ '.env': big('a') });
  await be.write('.env', big('a'));
  vault.notes.get('envsync:kys/app:.env')!.attachments = [];
  await expect(be.read('.env')).rejects.toMatchObject({ code: 'BW_ERROR' });
});

test('failing to delete old attachments is only a warning', async () => {
  const { be, vault, root } = await attachSetup({ '.env': big('a') });
  await be.write('.env', big('a'));
  vault.failDelete = true;
  await writeFile(path.join(root, '.env'), big('b'));
  const w = await be.write('.env', big('b'));
  expect(w.warning).toContain('1개');
  expect((await be.read('.env'))?.content.equals(big('b'))).toBe(true);
});

test('attachment write refuses when the file on disk differs from content', async () => {
  const { be, vault } = await attachSetup({ '.env': big('a') });
  await expect(be.write('.env', big('b'))).rejects.toMatchObject({ code: 'USAGE' });
  expect(vault.calls).not.toContain('addAttachment');
});

test('sops backend write/read round-trip and version is sha of .enc', async () => {
  const { be, root } = await sopsSetup({ '.env': 'A=1\n' });
  expect(await be.version('.env')).toBeNull();
  expect(await be.read('.env')).toBeNull();
  const res = await be.write('.env', Buffer.from('A=1\n'));
  expect(res.warning).toBeUndefined();
  const enc = await readFile(path.join(root, '.env.enc'));
  const { sha256 } = await import('../src/state.js');
  expect(res.version).toBe(sha256(enc));
  expect(await be.version('.env')).toBe(res.version);
  expect(await be.read('.env')).toEqual({ content: Buffer.from('A=1\n'), version: res.version });
});

test('sops backend skips rewrite when unchanged', async () => {
  const sops = new FakeSops();
  let calls = 0;
  const orig = sops.encryptFile.bind(sops);
  sops.encryptFile = async (...a) => {
    calls++;
    return orig(...a);
  };
  const { be } = await sopsSetup({ '.env': 'A=1\n' }, sops);
  const first = await be.write('.env', Buffer.from('A=1\n'));
  const second = await be.write('.env', Buffer.from('A=1\n'));
  expect(calls).toBe(1);
  expect(second.version).toBe(first.version);
});

test('sops backend falls back to binary when lossy', async () => {
  const { be, saved } = await sopsSetup({ '.env': 'A=1\n' }, new FakeSops({ lossy: new Set<SopsFormat>(['dotenv']) }));
  const res = await be.write('.env', Buffer.from('A=1\n'));
  expect(res.warning).toContain('binary');
  expect(saved.at(-1)?.formats).toEqual({ '.env': 'binary' });
  expect((await be.read('.env'))?.content.toString()).toBe('A=1\n');
});

test('sops backend falls back to binary when encrypt fails for the format', async () => {
  const { be, saved, root } = await sopsSetup({ '.env': 'A="x\ny"\n' }, new FakeSops({ failEncrypt: new Set<SopsFormat>(['dotenv']) }));
  const res = await be.write('.env', Buffer.from('A="x\ny"\n'));
  expect(res.warning).toContain('binary');
  expect(saved.at(-1)?.formats).toEqual({ '.env': 'binary' });
  expect((await readFile(path.join(root, '.env.enc'))).toString()).toContain('FAKE:binary:');
  // 이후에는 설정의 binary 형식을 그대로 쓴다.
  expect((await be.read('.env'))?.content.toString()).toBe('A="x\ny"\n');
});

test('sops backend: failure in binary itself is rethrown and leaves no .enc', async () => {
  const { be, root } = await sopsSetup(
    { '.env': 'A=1\n' },
    new FakeSops({ failEncrypt: new Set<SopsFormat>(['dotenv', 'binary']) }),
  );
  await expect(be.write('.env', Buffer.from('A=1\n'))).rejects.toMatchObject({ code: 'SOPS_ERROR' });
  await expect(access(path.join(root, '.env.enc'))).rejects.toBeTruthy();
  await expect(access(path.join(root, '.env.enc.tmp'))).rejects.toBeTruthy();
});

test('sops backend uses configured binary format directly', async () => {
  const { be, saved, root } = await sopsSetup(
    { '.env': 'A=1\n' },
    new FakeSops(),
    sopsCfg({ formats: { '.env': 'binary' } }),
  );
  const res = await be.write('.env', Buffer.from('A=1\n'));
  expect(res.warning).toBeUndefined();
  expect(saved).toEqual([]);
  expect((await readFile(path.join(root, '.env.enc'))).toString()).toContain('FAKE:binary:');
});

test('sops backend rewrites when content changed', async () => {
  const { be, root } = await sopsSetup({ '.env': 'A=1\n' });
  const a = await be.write('.env', Buffer.from('A=1\n'));
  await writeFile(path.join(root, '.env'), 'A=2\n');
  const b = await be.write('.env', Buffer.from('A=2\n'));
  expect(b.version).not.toBe(a.version);
  expect((await be.read('.env'))?.content.toString()).toBe('A=2\n');
});

test('sops backend without key note -> NOT_INITIALIZED', async () => {
  const { be } = await sopsSetup({ '.env': 'A=1\n' }, new FakeSops(), sopsCfg(), false);
  await expect(be.write('.env', Buffer.from('A=1\n'))).rejects.toMatchObject({ code: 'NOT_INITIALIZED' });
});

test('sops backend: key fetched once and cached', async () => {
  const { be, vault } = await sopsSetup({ '.env': 'A=1\n' });
  let finds = 0;
  const orig = vault.findNote.bind(vault);
  vault.findNote = async (n) => {
    finds++;
    return orig(n);
  };
  await be.write('.env', Buffer.from('A=1\n'));
  await be.read('.env');
  expect(finds).toBe(1);
});

test('sops backend trims whitespace around the stored key', async () => {
  const { be, vault } = await sopsSetup({ '.env': 'A=1\n' }, new FakeSops(), sopsCfg(), false);
  await vault.upsertNote('envsync:kys/app:age-key', 'AGE-SECRET-KEY-FAKE\r\n');
  await be.write('.env', Buffer.from('A=1\n'));
  expect((await be.read('.env'))?.content.toString()).toBe('A=1\n');
});

test('vault backend rejects non-UTF-8 content (UTF-16LE with BOM) and NUL bytes', async () => {
  const vault = new FakeVault({ state: 'unlocked' });
  const be = new VaultBackend(NO_ROOT, vault, cfg());
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('A=secretvalue\r\n', 'utf16le')]);
  const err = await be.write('.env', utf16).catch((e) => e);
  expect(err).toMatchObject({ code: 'UNSUPPORTED_FILE' });
  expect(String(err.message) + String(err.hint)).not.toContain('secretvalue');
  expect(String(err.hint)).toContain('--encrypt');
  await expect(be.write('.env', Buffer.from([0x41, 0x3d, 0x00, 0x31]))).rejects.toMatchObject({ code: 'UNSUPPORTED_FILE' });
  await expect(be.write('.env', Buffer.from([0x41, 0x3d, 0xc3]))).rejects.toMatchObject({ code: 'UNSUPPORTED_FILE' });
  expect(vault.notes.size).toBe(0);
});

test('sops backend read retries as binary when the configured format fails', async () => {
  const { be, root } = await sopsSetup({}, new FakeSops({ strictFormat: true }));
  await writeFile(path.join(root, '.env.enc'), 'FAKE:binary:' + Buffer.from('A=1\n').toString('base64'));
  const r = await be.read('.env');
  expect(r?.content.toString()).toBe('A=1\n');
  expect(r?.warning).toContain('.envsync.config');
});

test('sops backend read: both formats fail -> SOPS_ERROR with format/key hint', async () => {
  const { be, root } = await sopsSetup({}, new FakeSops({ strictFormat: true }));
  await writeFile(path.join(root, '.env.enc'), 'garbage');
  const err = await be.read('.env').catch((e) => e);
  expect(err).toMatchObject({ code: 'SOPS_ERROR' });
  expect(err.hint).toContain('.envsync.config');
  expect(err.hint).toContain('키');
});

test('sops backend write reports configChanged when it switches to binary', async () => {
  const { be } = await sopsSetup({ '.env': 'A=1\n' }, new FakeSops({ lossy: new Set<SopsFormat>(['dotenv']) }));
  expect((await be.write('.env', Buffer.from('A=1\n'))).configChanged).toBe(true);
  const plain = await sopsSetup({ '.env': 'A=1\n' });
  expect((await plain.be.write('.env', Buffer.from('A=1\n'))).configChanged).toBeUndefined();
});
