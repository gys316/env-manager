import { describe, expect, test } from 'vitest';
import { parseDotenv } from '../src/diff.js';
import { findRefs, parseRef, replaceRefs, SecretStore, serializeSecrets } from '../src/secrets.js';
import { FakeVault } from './fakes.js';

function vaultWith(notes: Record<string, string>): FakeVault {
  const v = new FakeVault();
  for (const [name, content] of Object.entries(notes)) void v.upsertNote(name, content);
  return v;
}

const codeOf = (p: Promise<unknown>) => p.then(() => 'ok', (e: { code: string }) => e.code);

describe('refs', () => {
  test('parseRef: 3-part and 4-part', () => {
    expect(parseRef('envsync:myapp:OPENAI_KEY')).toEqual({ text: 'envsync:myapp:OPENAI_KEY', project: 'myapp', key: 'OPENAI_KEY' });
    expect(parseRef('envsync:o/r:backend/.env:DB_URL')).toMatchObject({ project: 'o/r', file: 'backend/.env', key: 'DB_URL' });
    expect(parseRef('envsync:myapp')).toBeNull();
    expect(parseRef('x envsync:a:B')).toBeNull();
  });

  test('findRefs / replaceRefs inside larger strings', () => {
    const s = 'Authorization: Bearer envsync:api:TOKEN and envsync:o/r:.env:K2';
    expect(findRefs(s).map((r) => r.text)).toEqual(['envsync:api:TOKEN', 'envsync:o/r:.env:K2']);
    expect(replaceRefs(s, new Map([['envsync:api:TOKEN', 'v1'], ['envsync:o/r:.env:K2', 'v2']]))).toBe('Authorization: Bearer v1 and v2');
  });

  test('serializeSecrets round-trips tricky values through parseDotenv', () => {
    const m = new Map([
      ['A', 'plain'],
      ['B', 'has "quotes" and \\ backslash # hash'],
      ['C', '-----BEGIN KEY-----\nabc\r\n-----END KEY-----'],
      ['D', ''],
      ['E', "it's"],
    ]);
    expect(parseDotenv(serializeSecrets(m))).toEqual(m);
  });
});

describe('SecretStore.resolve', () => {
  const base = {
    'envsync:kys/app:.env': 'API_KEY=abc123\nDB_URL=postgres://x\n',
    'envsync:kys/app:backend/.env': 'API_KEY=abc123\nOTHER=1\nEMPTY=\n',
    'envsync:kys/app:config.yml': 'a:\n  b: c\n',
    'envsync:kys/app:age-key': 'AGE-SECRET-KEY-1XYZ',
  };

  test('finds a key by full or short project name', async () => {
    const s = new SecretStore(vaultWith(base));
    expect(await s.resolve(parseRef('envsync:kys/app:DB_URL')!)).toBe('postgres://x');
    expect(await s.resolve(parseRef('envsync:app:DB_URL')!)).toBe('postgres://x');
    // 같은 값이 두 파일에 있으면 모호하지 않다
    expect(await s.resolve(parseRef('envsync:app:API_KEY')!)).toBe('abc123');
    expect(await s.resolve(parseRef('envsync:app:backend/.env:OTHER')!)).toBe('1');
  });

  test('errors: not found, empty, ambiguous values, ambiguous project, age-key ignored', async () => {
    const s = new SecretStore(
      vaultWith({ ...base, 'envsync:kys/app:.env.local': 'OTHER=2\n', 'envsync:zzz/app:.env': 'X=1\n' }),
    );
    expect(await codeOf(s.resolve(parseRef('envsync:kys/app:NOPE')!))).toBe('SECRET_NOT_FOUND');
    expect(await codeOf(s.resolve(parseRef('envsync:other:K')!))).toBe('SECRET_NOT_FOUND');
    expect(await codeOf(s.resolve(parseRef('envsync:kys/app:EMPTY')!))).toBe('SECRET_EMPTY');
    expect(await codeOf(s.resolve(parseRef('envsync:kys/app:OTHER')!))).toBe('AMBIGUOUS_REF');
    expect(await codeOf(s.resolve(parseRef('envsync:app:X')!))).toBe('AMBIGUOUS_REF');
    expect(await s.resolve(parseRef('envsync:zzz/app:X')!)).toBe('1');
    expect(await codeOf(s.resolve(parseRef('envsync:kys/app:age-key:AGE')!))).toBe('SECRET_NOT_FOUND');
  });

  test('error messages never contain values', async () => {
    const s = new SecretStore(vaultWith({ 'envsync:p:a.env': 'K=secret-one\n', 'envsync:p:b.env': 'K=secret-two\n' }));
    const e = (await s.resolve(parseRef('envsync:p:K')!).catch((x) => x)) as Error & { hint: string };
    expect(e.message + e.hint).not.toMatch(/secret-(one|two)/);
  });

  test('list returns key names only', async () => {
    const s = new SecretStore(vaultWith(base));
    const l = await s.list('app');
    expect(l.map((x) => x.file)).toEqual(['.env', 'backend/.env', 'config.yml']);
    expect(l[1]).toMatchObject({ keys: ['API_KEY', 'EMPTY', 'OTHER'], empty: ['EMPTY'] });
    expect(l[2]).toMatchObject({ opaque: true });
    expect(JSON.stringify(l)).not.toContain('abc123');
    expect(await s.list('nothing')).toEqual([]);
  });
});

describe('SecretStore.set / import', () => {
  test('add, unchanged, overwrite needs confirmation, placeholder', async () => {
    const v = vaultWith({ 'envsync:kys/app:.env': 'API_KEY=1\n' });
    const s = new SecretStore(v);
    let asked = 0;
    const confirm = async () => void asked++;
    expect(await s.set('app', 'NEW', 'v1', confirm)).toMatchObject({ item: 'envsync:kys/app:@secrets', status: 'added', alsoIn: [] });
    expect(await s.set('app', 'NEW', 'v1', confirm)).toMatchObject({ status: 'unchanged' });
    expect(asked).toBe(0);
    expect(await s.set('app', 'NEW', 'v2', confirm)).toMatchObject({ status: 'changed' });
    expect(asked).toBe(1);
    expect(await s.resolve(parseRef('envsync:app:NEW')!)).toBe('v2');
    // 레포 파일에도 같은 키가 있으면 알린다
    expect((await s.set('app', 'API_KEY', '1', confirm)).alsoIn).toEqual(['.env']);

    expect(await s.set('newproj', 'TOKEN', null, confirm)).toMatchObject({ item: 'envsync:newproj:@secrets', status: 'placeholder' });
    expect(await codeOf(s.resolve(parseRef('envsync:newproj:TOKEN')!))).toBe('SECRET_EMPTY');
    expect(await s.set('newproj', 'TOKEN', null, confirm)).toMatchObject({ status: 'exists' });
    // 빈 자리를 채울 때는 확인하지 않는다
    expect(await s.set('newproj', 'TOKEN', 'tok', confirm)).toMatchObject({ status: 'changed' });
    expect(asked).toBe(1);
    expect(await s.resolve(parseRef('envsync:newproj:TOKEN')!)).toBe('tok');
  });

  test('declined confirmation writes nothing', async () => {
    const v = vaultWith({ 'envsync:p:@secrets': 'K="old"\n' });
    const s = new SecretStore(v);
    const r = s.set('p', 'K', 'new', async () => {
      throw new Error('no');
    });
    await expect(r).rejects.toThrow('no');
    expect(v.notes.get('envsync:p:@secrets')?.notes).toBe('K="old"\n');
  });

  test('rejects bad key names', async () => {
    const s = new SecretStore(new FakeVault());
    expect(await codeOf(s.set('p', '1BAD', 'v', async () => {}))).toBe('USAGE');
  });

  test('import merges into @secrets with a key-name diff', async () => {
    const v = vaultWith({ 'envsync:p:@secrets': 'A="1"\nB="2"\n' });
    const s = new SecretStore(v);
    let seen: unknown;
    const r = await s.import('p', new Map([['A', '1'], ['B', '3'], ['C', '4']]), async (d) => void (seen = d));
    expect(seen).toEqual({ item: 'envsync:p:@secrets', added: ['C'], changed: ['B'] });
    expect(r).toMatchObject({ added: ['C'], changed: ['B'], unchanged: ['A'] });
    expect(parseDotenv(v.notes.get('envsync:p:@secrets')!.notes)).toEqual(new Map([['A', '1'], ['B', '3'], ['C', '4']]));
  });
});
