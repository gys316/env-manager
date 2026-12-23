import { describe, expect, test } from 'vitest';
import { BwsCli, BwsSecretSource, secretsBackend, type BwsProject, type BwsSecret } from '../src/bws.js';
import { prepareRun } from '../src/commands/run.js';
import { parseRef } from '../src/secrets.js';
import { recordingRunner } from './fakes.js';

const exe = { command: 'bws', prefixArgs: [] as string[] };
const ref = (t: string) => parseRef(t)!;

describe('secretsBackend', () => {
  test('BWS_ACCESS_TOKEN selects bws; explicit setting wins', () => {
    expect(secretsBackend({})).toBe('bw');
    expect(secretsBackend({ BWS_ACCESS_TOKEN: '' })).toBe('bw');
    expect(secretsBackend({ BWS_ACCESS_TOKEN: 't' })).toBe('bws');
    expect(secretsBackend({ BWS_ACCESS_TOKEN: 't', ENVSYNC_SECRETS_BACKEND: 'bw' })).toBe('bw');
    expect(secretsBackend({ ENVSYNC_SECRETS_BACKEND: 'bws' })).toBe('bws');
    expect(() => secretsBackend({ ENVSYNC_SECRETS_BACKEND: 'vault' })).toThrow(/ENVSYNC_SECRETS_BACKEND/);
  });
});

describe('BwsCli', () => {
  test('token goes through env only; asks for json without color', async () => {
    const r = recordingRunner([
      { stdout: '[{"object":"project","id":"p1","organizationId":"o","name":"app","creationDate":"","revisionDate":""}]' },
      { stdout: '[{"object":"secret","id":"s1","organizationId":"o","projectId":"p1","key":"K","value":"v","note":""}]' },
    ]);
    const cli = new BwsCli(r.run, exe, '0.secret-token');
    expect(await cli.projects()).toEqual([{ id: 'p1', name: 'app' }]);
    expect(await cli.secrets()).toEqual([{ id: 's1', projectId: 'p1', key: 'K', value: 'v' }]);
    expect(r.calls[0].args).toEqual(['--output', 'json', '--color', 'no', 'project', 'list']);
    expect(r.calls[1].args).toEqual(['--output', 'json', '--color', 'no', 'secret', 'list']);
    for (const c of r.calls) {
      expect(c.env?.BWS_ACCESS_TOKEN).toBe('0.secret-token');
      expect(c.args.join(' ')).not.toContain('secret-token');
    }
  });

  test('writes pass the value after -- or as --value=, never print it, and map permission errors', async () => {
    const r = recordingRunner([{ stdout: '{}' }, { stdout: '{}' }, { stdout: '' }, { code: 1, stderr: 'Error: 403 Forbidden' }]);
    const cli = new BwsCli(r.run, exe, 't');
    await cli.createSecret('K', '-starts-with-dash', 'p1');
    await cli.editSecretValue('s1', '--value-like');
    await cli.deleteSecrets(['s1', 's2']);
    expect(r.calls.map((c) => c.args.slice(4))).toEqual([
      ['secret', 'create', '--', 'K', '-starts-with-dash', 'p1'],
      ['secret', 'edit', 's1', '--value=--value-like'],
      ['secret', 'delete', 's1', 's2'],
    ]);
    const err = await cli.createSecret('K', 'hunter2', 'p1').catch((e) => e);
    expect(err.code).toBe('BW_ERROR');
    expect(err.hint).toMatch(/쓰기/);
    expect(`${err.message} ${err.hint}`).not.toContain('hunter2');
  });

  test('missing binary, missing token, bad token, other failures', async () => {
    expect((await new BwsCli(recordingRunner([]).run, null, 't').projects().catch((e) => e)).code).toBe('MISSING_DEPENDENCY');
    expect((await new BwsCli(recordingRunner([]).run, exe, undefined).projects().catch((e) => e)).code).toBe('NOT_LOGGED_IN');
    const bad = recordingRunner([{ code: 1, stderr: "Error: \n   0: Doesn't contain a decryption key\n" }]);
    expect((await new BwsCli(bad.run, exe, 't').projects().catch((e) => e)).code).toBe('NOT_LOGGED_IN');
    const other = recordingRunner([{ code: 1, stderr: 'boom value=hunter2' }]);
    const err = await new BwsCli(other.run, exe, 't').secrets().catch((e) => e);
    expect(err.code).toBe('BW_ERROR');
    expect(err.message).not.toContain('hunter2');
    const net = recordingRunner([{ code: 1, stderr: 'error sending request for url (https://identity.bitwarden.com/connect/token)\n tunnel error: unsuccessful' }]);
    const netErr = await new BwsCli(net.run, exe, 't').projects().catch((e) => e);
    expect(netErr.code).toBe('BW_ERROR');
    expect(netErr.hint).toContain('identity.bitwarden.com');
    const notFound = recordingRunner([{ code: 127 }]);
    expect((await new BwsCli(notFound.run, exe, 't').projects().catch((e) => e)).code).toBe('MISSING_DEPENDENCY');
  });
});

function source(projects: BwsProject[], secrets: BwsSecret[]) {
  let calls = 0;
  const db = secrets.map((s) => ({ ...s }));
  const writes: string[] = [];
  let next = 100;
  const src = new BwsSecretSource({
    projects: async () => (calls++, projects),
    secrets: async () => (calls++, db.map((s) => ({ ...s }))),
    createSecret: async (key, value, projectId) => {
      writes.push(`create ${key} ${projectId}`);
      db.push({ id: `s${next++}`, projectId, key, value });
    },
    editSecretValue: async (id, value) => {
      writes.push(`edit ${id}`);
      db.find((s) => s.id === id)!.value = value;
    },
    deleteSecrets: async (ids) => {
      writes.push(`delete ${ids.join(' ')}`);
      for (const id of ids) db.splice(db.findIndex((s) => s.id === id), 1);
    },
  });
  return { src, calls: () => calls, db, writes };
}

const projects: BwsProject[] = [
  { id: 'p1', name: 'gys316/env-manager' },
  { id: 'p2', name: 'myapp' },
  { id: 'p3', name: 'empty' },
];
const secrets: BwsSecret[] = [
  { id: 's1', projectId: 'p1', key: 'API_KEY', value: 'k-env-manager' },
  { id: 's2', projectId: 'p2', key: 'API_KEY', value: 'k-myapp' },
  { id: 's3', projectId: 'p2', key: 'BLANK', value: '' },
  { id: 's4', projectId: 'p2', key: 'DUP', value: 'a' },
  { id: 's5', projectId: 'p2', key: 'DUP', value: 'b' },
  { id: 's6', projectId: 'p2', key: 'SAME', value: 'x' },
  { id: 's7', projectId: 'p2', key: 'SAME', value: 'x' },
  { id: 's8', projectId: null, key: 'ORPHAN', value: 'o' },
];

describe('BwsSecretSource', () => {
  test('resolves by exact name, short name and owner/repo; ignores the file segment; loads once', async () => {
    const { src, calls } = source(projects, secrets);
    expect(await src.resolve(ref('envsync:gys316/env-manager:API_KEY'))).toBe('k-env-manager');
    expect(await src.resolve(ref('envsync:env-manager:API_KEY'))).toBe('k-env-manager');
    expect(await src.resolve(ref('envsync:myapp:API_KEY'))).toBe('k-myapp');
    expect(await src.resolve(ref('envsync:someone/myapp:API_KEY'))).toBe('k-myapp');
    expect(await src.resolve(ref('envsync:myapp:.env:API_KEY'))).toBe('k-myapp');
    expect(await src.resolve(ref('envsync:myapp:SAME'))).toBe('x');
    expect(calls()).toBe(2);
  });

  test('not found, empty, duplicate and ambiguous project errors carry no values', async () => {
    const { src } = source([...projects, { id: 'p4', name: 'other/env-manager' }], secrets);
    const err = async (t: string) => src.resolve(ref(t)).catch((e) => e);
    expect((await err('envsync:nope:API_KEY')).code).toBe('SECRET_NOT_FOUND');
    expect((await err('envsync:myapp:MISSING')).code).toBe('SECRET_NOT_FOUND');
    expect((await err('envsync:empty:API_KEY')).code).toBe('SECRET_NOT_FOUND');
    expect((await err('envsync:myapp:BLANK')).code).toBe('SECRET_EMPTY');
    const dup = await err('envsync:myapp:DUP');
    expect(dup.code).toBe('AMBIGUOUS_REF');
    expect(`${dup.message} ${dup.hint}`).not.toMatch(/\ba\b|\bb\b/);
    expect((await err('envsync:env-manager:API_KEY')).code).toBe('AMBIGUOUS_REF');
    expect(await src.resolve(ref('envsync:gys316/env-manager:API_KEY'))).toBe('k-env-manager');
  });

  test('list shows key names only', async () => {
    const { src } = source(projects, secrets);
    const all = await src.list();
    expect(all.map((l) => l.project)).toEqual(['empty', 'gys316/env-manager', 'myapp']);
    expect(all[2]).toEqual({ project: 'myapp', file: 'bws', item: 'bws:myapp', keys: ['API_KEY', 'BLANK', 'DUP', 'SAME'], empty: ['BLANK'] });
    expect(JSON.stringify(all)).not.toContain('k-myapp');
    expect(await src.list('env-manager')).toHaveLength(1);
    expect(await src.list('nope')).toEqual([]);
  });

  test('envsync run resolves through bws and strips BWS_ACCESS_TOKEN from the child', async () => {
    const { src } = source(projects, secrets);
    const r = await prepareRun(src, ['node', 'app.js'], { env: ['envsync:myapp:API_KEY'], envFiles: [] }, {
      PATH: '/bin',
      BWS_ACCESS_TOKEN: '0.tok',
    });
    expect(r.env.API_KEY).toBe('k-myapp');
    expect(r.env.BWS_ACCESS_TOKEN).toBeUndefined();
  });
});

describe('BwsSecretSource writes', () => {
  const never = async () => {
    throw new Error('should not confirm');
  };
  const confirmFail = async () => {
    throw new Error('confirm-called');
  };

  test('set creates a new secret, edits an existing one after confirm, and skips the same value', async () => {
    const { src, writes } = source(projects, secrets);
    expect(await src.set('myapp', 'NEW', 'n-value', never)).toEqual({ item: 'bws:myapp', status: 'added', alsoIn: [] });
    expect(await src.resolve(ref('envsync:myapp:NEW'))).toBe('n-value');
    expect(await src.set('myapp', 'NEW', 'n-value', never)).toMatchObject({ status: 'unchanged' });
    await expect(src.set('myapp', 'API_KEY', 'other', confirmFail)).rejects.toThrow('confirm-called');
    expect(await src.set('myapp', 'API_KEY', 'other', async () => {})).toMatchObject({ status: 'changed' });
    expect(await src.resolve(ref('envsync:myapp:API_KEY'))).toBe('other');
    expect(await src.set('myapp', 'BLANK', 'filled', never)).toMatchObject({ status: 'changed' });
    expect(await src.set('env-manager', 'X', 'x-value', never)).toMatchObject({ item: 'bws:gys316/env-manager', status: 'added' });
    expect(writes).toEqual(['create NEW p2', 'edit s2', 'edit s3', 'create X p1']);
  });

  test('placeholder creates an empty secret once; unknown project and duplicates are errors', async () => {
    const { src, writes } = source(projects, secrets);
    const r = await src.set('myapp', 'TOKEN', null, never);
    expect(r).toMatchObject({ status: 'placeholder' });
    expect(r.fillHint).toContain('Secrets Manager');
    expect(await src.set('myapp', 'TOKEN', null, never)).toMatchObject({ status: 'exists' });
    expect(writes).toEqual(['create TOKEN p2']);
    expect((await src.set('nope', 'K', 'v', never).catch((e) => e)).code).toBe('SECRET_NOT_FOUND');
    expect((await src.set('myapp', 'DUP', 'v', never).catch((e) => e)).code).toBe('AMBIGUOUS_REF');
    expect((await src.set('myapp', '1BAD', 'v', never).catch((e) => e)).code).toBe('USAGE');
  });

  test('import reports added/changed/unchanged, confirms once with key names only, then writes', async () => {
    const { src, writes } = source(projects, secrets);
    const incoming = new Map([
      ['API_KEY', 'k-myapp'],
      ['BLANK', 'now-filled'],
      ['FRESH', 'fresh-value'],
    ]);
    const seen: unknown[] = [];
    const r = await src.import('myapp', incoming, async (d) => void seen.push(d));
    expect(seen).toEqual([{ item: 'bws:myapp', added: ['FRESH'], changed: ['BLANK'] }]);
    expect(r).toEqual({ item: 'bws:myapp', added: ['FRESH'], changed: ['BLANK'], unchanged: ['API_KEY'] });
    expect(writes).toEqual(['create FRESH p2', 'edit s3']);
    expect(await src.resolve(ref('envsync:myapp:FRESH'))).toBe('fresh-value');
    expect(JSON.stringify(seen) + JSON.stringify(r)).not.toMatch(/fresh-value|now-filled/);
    expect(await src.import('myapp', new Map([['API_KEY', 'k-myapp']]), confirmFail)).toMatchObject({ unchanged: ['API_KEY'] });
    expect((await src.import('myapp', new Map([['DUP', 'z']]), confirmFail).catch((e) => e)).code).toBe('AMBIGUOUS_REF');
  });

  test('remove deletes every secret with that key after confirm', async () => {
    const { src, writes, db } = source(projects, secrets);
    await expect(src.remove('myapp', 'DUP', confirmFail)).rejects.toThrow('confirm-called');
    expect(writes).toEqual([]);
    expect(await src.remove('myapp', 'DUP', async () => {})).toEqual({ item: 'bws:myapp', alsoIn: [] });
    expect(writes).toEqual(['delete s4 s5']);
    expect(db.some((s) => s.key === 'DUP')).toBe(false);
    expect((await src.remove('myapp', 'DUP', async () => {}).catch((e) => e)).code).toBe('SECRET_NOT_FOUND');
    expect((await src.remove('nope', 'K', async () => {}).catch((e) => e)).code).toBe('SECRET_NOT_FOUND');
  });
});
