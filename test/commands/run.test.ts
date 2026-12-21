import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { prepareRun, spawnMasked } from '../../src/commands/run.js';
import { SecretStore } from '../../src/secrets.js';
import { FakeVault } from '../fakes.js';

async function store(): Promise<SecretStore> {
  const v = new FakeVault();
  await v.upsertNote('envsync:kys/app:.env', 'OPENAI_KEY=sk-test-123456\nTOKEN=tok-abcdef\nPIN=12\n');
  return new SecretStore(v);
}

const sink = () => {
  const parts: string[] = [];
  return { parts, write: (s: string) => void parts.push(s), text: () => parts.join('') };
};

describe('prepareRun', () => {
  test('resolves -e, bare refs, env files, inherited env and argv; strips BW_SESSION', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'envsync-run-'));
    await writeFile(path.join(dir, '.env.refs'), 'FROM_FILE=envsync:app:TOKEN\nPLAIN=hello\n');
    const r = await prepareRun(
      await store(),
      ['curl', '-H', 'Authorization: Bearer envsync:app:OPENAI_KEY'],
      { env: ['MY_KEY=envsync:app:OPENAI_KEY', 'envsync:app:TOKEN'], envFiles: ['.env.refs'] },
      { PATH: '/bin', BW_SESSION: 'sess', INHERITED: 'envsync:kys/app:.env:TOKEN' },
      dir,
    );
    expect(r.argv).toEqual(['curl', '-H', 'Authorization: Bearer sk-test-123456']);
    expect(r.env).toMatchObject({
      PATH: '/bin',
      MY_KEY: 'sk-test-123456',
      TOKEN: 'tok-abcdef',
      FROM_FILE: 'tok-abcdef',
      PLAIN: 'hello',
      INHERITED: 'tok-abcdef',
    });
    expect(r.env.BW_SESSION).toBeUndefined();
    expect(new Set(r.secrets)).toEqual(new Set(['sk-test-123456', 'tok-abcdef']));
    expect(r.short).toEqual([]);
  });

  test('reports refs too short to mask; usage errors', async () => {
    const s = await store();
    expect((await prepareRun(s, ['x'], { env: ['envsync:app:PIN'], envFiles: [] }, {})).short).toEqual(['envsync:app:PIN']);
    await expect(prepareRun(s, [], { env: [], envFiles: [] }, {})).rejects.toMatchObject({ code: 'USAGE' });
    await expect(prepareRun(s, ['x'], { env: ['=oops'], envFiles: [] }, {})).rejects.toMatchObject({ code: 'USAGE' });
    await expect(prepareRun(s, ['x'], { env: ['A=envsync:app:NOPE'], envFiles: [] }, {})).rejects.toMatchObject({ code: 'SECRET_NOT_FOUND' });
  });
});

describe('spawnMasked', () => {
  test('child sees the value; stdout and stderr are masked; exit code passes through', async () => {
    const r = await prepareRun(
      await store(),
      [process.execPath, '-e', 'console.log("out " + process.env.K); console.error("err " + process.env.K); process.exit(3)'],
      { env: ['K=envsync:app:OPENAI_KEY'], envFiles: [] },
      process.env,
    );
    const out = sink();
    const err = sink();
    const code = await spawnMasked(r, { mask: true, stdout: out, stderr: err });
    expect(code).toBe(3);
    expect(out.text()).toBe('out ***\n');
    expect(err.text()).toBe('err ***\n');
  });

  test('missing command -> 127', async () => {
    const err = sink();
    const code = await spawnMasked({ argv: ['envsync-no-such-cmd'], env: { PATH: process.env.PATH ?? '' }, secrets: [], refs: [], short: [] }, { mask: true, stdout: sink(), stderr: err });
    expect(code).toBe(127);
    expect(err.text()).toContain('envsync-no-such-cmd');
  });
});
