import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { pull } from '../../src/commands/pull.js';
import { push } from '../../src/commands/push.js';
import { status } from '../../src/commands/status.js';
import { FakeVault } from '../fakes.js';
import { makeCtx } from './ctx.js';

const N = 'envsync:kys/app:.env';
const st = async (c: Awaited<ReturnType<typeof makeCtx>>) => (await status(c.ctx))[0].status;

test('status reports synced / local-changed / remote-changed / conflict / local-only', async () => {
  const a = await makeCtx({ files: ['.env'], local: { '.env': 'A=1' } });
  expect(await st(a)).toBe('local-only');
  await push(a.ctx, { yes: true, force: false });
  expect(await st(a)).toBe('synced');
  await writeFile(join(a.root, '.env'), 'A=2');
  expect(await st(a)).toBe('local-changed');
  await a.vault.upsertNote(N, 'A=7');
  expect(await st(a)).toBe('conflict');
  await writeFile(join(a.root, '.env'), 'A=1');
  expect(await st(a)).toBe('remote-changed');
});

test('status missing / remote-only / differs / synced without state', async () => {
  const empty = await makeCtx({ files: ['.env'], local: {} });
  expect(await st(empty)).toBe('missing');
  const vault = new FakeVault({ state: 'unlocked' });
  await vault.upsertNote(N, 'A=1');
  expect(await st(await makeCtx({ files: ['.env'], local: {}, vault }))).toBe('remote-only');
  expect(await st(await makeCtx({ files: ['.env'], local: { '.env': 'A=2' }, vault }))).toBe('differs');
  expect(await st(await makeCtx({ files: ['.env'], local: { '.env': 'A=1' }, vault }))).toBe('synced');
});

test('status does not write state file', async () => {
  const a = await makeCtx({ files: ['.env'], local: { '.env': 'A=1' } });
  await status(a.ctx);
  const { existsSync } = await import('node:fs');
  expect(existsSync(join(a.root, '.git', 'envsync', 'state.json'))).toBe(false);
});

test('large files round-trip through attachments: push, status, pull on another PC, shrink', async () => {
  const big = 'A=' + 'x'.repeat(8000) + '\n';
  const a = await makeCtx({ files: ['.env'], local: { '.env': big } });
  await push(a.ctx, { yes: true, force: false });
  expect(await st(a)).toBe('synced');

  const b = await makeCtx({ files: ['.env'], local: {}, vault: a.vault });
  await pull(b.ctx, { force: false });
  expect(await readFile(join(b.root, '.env'), 'utf8')).toBe(big);
  expect(await st(b)).toBe('synced');

  const bigger = big + 'B=' + 'y'.repeat(100) + '\n';
  await writeFile(join(b.root, '.env'), bigger);
  await push(b.ctx, { yes: true, force: false });
  expect(await st(a)).toBe('remote-changed');
  await pull(a.ctx, { force: false });
  expect(await readFile(join(a.root, '.env'), 'utf8')).toBe(bigger);

  await writeFile(join(a.root, '.env'), 'A=1\n');
  await push(a.ctx, { yes: true, force: false });
  expect(await st(a)).toBe('synced');
  expect(await st(b)).toBe('remote-changed');
  expect(a.vault.blobs.size).toBe(0);
});

test('push --force repairs a remote whose attachment is gone', async () => {
  const big = 'A=' + 'x'.repeat(8000) + '\n';
  const a = await makeCtx({ files: ['.env'], local: { '.env': big } });
  await push(a.ctx, { yes: true, force: false });
  a.vault.notes.get(N)!.attachments = [];
  await expect(push(a.ctx, { yes: true, force: false })).rejects.toMatchObject({ code: 'BW_ERROR' });
  await push(a.ctx, { yes: true, force: true });
  expect(await st(a)).toBe('synced');
});
