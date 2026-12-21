import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { parseSetTarget, secretImport, secretList, secretSet, type SecretDeps } from '../../src/commands/secret.js';
import type { Runner } from '../../src/exec.js';
import { SecretStore } from '../../src/secrets.js';
import { FakeVault, MemoryIo } from '../fakes.js';

const clip = (text: string): Runner => async () => ({ code: 0, stdout: Buffer.from(text), stderr: '' });

function deps(opts: { vault?: FakeVault; io?: MemoryIo; runner?: Runner } = {}): SecretDeps & { vault: FakeVault; io: MemoryIo } {
  const vault = opts.vault ?? new FakeVault();
  const io = opts.io ?? new MemoryIo({ interactive: false, json: true });
  return { vault, io, store: new SecretStore(vault), runner: opts.runner ?? clip('') };
}

describe('parseSetTarget', () => {
  test('accepts envsync:p:K, p:K and p:@secrets:K only', () => {
    expect(parseSetTarget('envsync:p:K')).toMatchObject({ project: 'p', key: 'K' });
    expect(parseSetTarget('p:K')).toMatchObject({ project: 'p', key: 'K' });
    expect(parseSetTarget('p:@secrets:K')).toMatchObject({ project: 'p', key: 'K' });
    expect(() => parseSetTarget('p:.env:K')).toThrow(/@secrets/);
    expect(() => parseSetTarget('nope')).toThrow();
  });
});

describe('secretSet', () => {
  test('--clipboard stores the trimmed clipboard value and never echoes it', async () => {
    const d = deps({ runner: clip('  sk-from-clipboard\r\n') });
    const r = await secretSet(d, 'envsync:myapp:OPENAI_KEY', { clipboard: true });
    expect(r.files).toEqual([{ path: '@secrets', status: 'pushed', added: ['OPENAI_KEY'] }]);
    expect(r.extra).toMatchObject({ ref: 'envsync:myapp:OPENAI_KEY', item: 'envsync:myapp:@secrets', result: 'added' });
    expect(await d.store.resolve({ text: 'envsync:myapp:OPENAI_KEY', project: 'myapp', key: 'OPENAI_KEY' })).toBe('sk-from-clipboard');
    expect(JSON.stringify(r) + d.io.messages.join('\n')).not.toContain('sk-from-clipboard');
  });

  test('empty clipboard and non-interactive without a source are usage errors', async () => {
    await expect(secretSet(deps(), 'p:K', { clipboard: true })).rejects.toMatchObject({ code: 'USAGE' });
    await expect(secretSet(deps(), 'p:K', {})).rejects.toMatchObject({ code: 'USAGE' });
  });

  test('interactive prompt is used when no flag is given', async () => {
    const d = deps({ io: new MemoryIo({ interactive: true, secret: 'typed-value' }) });
    await secretSet(d, 'p:K', {});
    expect(d.io.prompts[0]).toContain('K');
    expect(d.vault.notes.get('envsync:p:@secrets')?.notes).toContain('K="typed-value"');
  });

  test('overwrite needs --yes when non-interactive', async () => {
    const d = deps({ runner: clip('new-value') });
    await d.vault.upsertNote('envsync:p:@secrets', 'K="old-value"\n');
    await expect(secretSet(d, 'p:K', { clipboard: true })).rejects.toMatchObject({
      code: 'CONFIRMATION_REQUIRED',
      details: [{ path: '@secrets', changed: ['K'] }],
    });
    expect(d.vault.notes.get('envsync:p:@secrets')?.notes).toBe('K="old-value"\n');
    const r = await secretSet(d, 'p:K', { clipboard: true, yes: true });
    expect(r.files[0]).toMatchObject({ status: 'pushed', changed: ['K'] });
  });

  test('--placeholder creates an empty slot and tells the item name', async () => {
    const d = deps();
    const r = await secretSet(d, 'p:TOKEN', { placeholder: true });
    expect(r.extra).toMatchObject({ item: 'envsync:p:@secrets', result: 'placeholder' });
    expect(d.vault.notes.get('envsync:p:@secrets')?.notes).toMatch(/^TOKEN=$/m);
    expect(d.io.messages.join('\n')).toContain('envsync:p:@secrets');
  });
});

describe('secretImport / secretList', () => {
  test('import requires confirmation, then uploads key names only', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'envsync-imp-'));
    await writeFile(path.join(dir, 'keys.txt'), 'A=alpha-secret\nB=beta-secret\n');
    const d = deps();
    await expect(secretImport(d, 'p', 'keys.txt', { cwd: dir })).rejects.toMatchObject({
      code: 'CONFIRMATION_REQUIRED',
      details: [{ path: '@secrets', added: ['A', 'B'] }],
    });
    expect(d.vault.notes.size).toBe(0);
    const r = await secretImport(d, 'p', 'keys.txt', { cwd: dir, yes: true });
    expect(r.extra).toMatchObject({ refs: ['envsync:p:A', 'envsync:p:B'] });
    expect(JSON.stringify(r)).not.toContain('alpha-secret');
    const list = await secretList(d, 'p');
    expect(list).toEqual([{ project: 'p', file: '@secrets', item: 'envsync:p:@secrets', keys: ['A', 'B'], empty: [] }]);
  });

  test('import rejects files that are not KEY=value', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'envsync-imp-'));
    await writeFile(path.join(dir, 'k.txt'), 'just a key on its own line\n');
    await expect(secretImport(deps(), 'p', 'k.txt', { cwd: dir, yes: true })).rejects.toMatchObject({ code: 'UNSUPPORTED_FILE' });
  });
});
