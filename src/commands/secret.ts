import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { readClipboard } from '../clipboard.js';
import type { FileResult } from '../context.js';
import { parseDotenv } from '../diff.js';
import { EnvsyncError } from '../errors.js';
import type { Runner } from '../exec.js';
import type { Io } from '../io.js';
import { parseRef, SECRETS_FILE, type SecretListing, type SecretRef, type SecretSource, type SecretWriter } from '../secrets.js';

export type SecretDeps = { store: SecretWriter; io: Io; runner: Runner };

/** `envsync:p:KEY`, `p:KEY`, 파일이 `@secrets`인 4단 참조를 받는다. */
export function parseSetTarget(input: string, command = 'secret set'): SecretRef {
  const ref = parseRef(input.startsWith('envsync:') ? input : `envsync:${input}`);
  if (!ref) {
    throw new EnvsyncError('USAGE', `참조 형식이 올바르지 않습니다: ${input}`, 'envsync:<프로젝트>:<키> (예: envsync:myapp:OPENAI_API_KEY)');
  }
  if (ref.file !== undefined && ref.file !== SECRETS_FILE) {
    throw new EnvsyncError(
      'USAGE',
      `${command}은(는) 프로젝트의 ${SECRETS_FILE} 항목에만 씁니다: ${input}`,
      '레포 파일의 값은 로컬 파일을 고친 뒤 envsync push 로 올리세요.',
    );
  }
  return ref;
}

const needConfirm = (what: string, files: FileResult[]) =>
  new EnvsyncError('CONFIRMATION_REQUIRED', `${what} 확인이 필요합니다.`, '사용자 승인을 받은 뒤 --yes를 붙여 다시 실행하세요.', files);

async function confirmOrThrow(io: Io, yes: boolean, question: string, files: FileResult[]): Promise<void> {
  if (yes) return;
  if (io.interactive) {
    if (await io.confirm(question)) return;
    throw new EnvsyncError('USAGE', '취소했습니다.');
  }
  throw needConfirm(question, files);
}

export type SetOptions = { clipboard?: boolean; placeholder?: boolean; yes?: boolean };

/**
 * 값을 받는 방법: --clipboard(클립보드), --placeholder(빈 자리만 만들고 사용자가 Bitwarden에서 붙여넣음),
 * 그 밖에는 터미널에서 화면에 표시하지 않고 입력받는다. 값은 출력하지 않는다.
 */
export async function secretSet(deps: SecretDeps, target: string, opts: SetOptions): Promise<{ files: FileResult[]; extra: Record<string, unknown> }> {
  const { store, io } = deps;
  const ref = parseSetTarget(target);
  if (opts.clipboard && opts.placeholder) throw new EnvsyncError('USAGE', '--clipboard와 --placeholder는 함께 쓸 수 없습니다.');

  let value: string | null;
  if (opts.placeholder) value = null;
  else if (opts.clipboard) {
    value = await readClipboard(deps.runner);
    if (value === '') throw new EnvsyncError('USAGE', '클립보드가 비어 있습니다.', '값을 복사한 뒤 다시 실행하세요.');
  } else if (io.interactive) {
    value = (await io.promptSecret(`${ref.key} 값을 붙여넣으세요 (화면에 표시되지 않음): `)).trim();
    if (value === '') throw new EnvsyncError('USAGE', '값을 입력하지 않았습니다.');
  } else {
    throw new EnvsyncError(
      'USAGE',
      '값을 받을 방법이 없습니다(비대화형).',
      '값을 클립보드에 복사한 뒤 --clipboard, 또는 빈 자리를 만드는 --placeholder, 또는 사용자가 터미널에서 직접 envsync secret set을 실행하세요.',
    );
  }

  const res = await store.set(ref.project, ref.key, value, () =>
    confirmOrThrow(io, !!opts.yes, `${ref.key}에 이미 값이 있습니다. 바꿀까요?`, [{ path: SECRETS_FILE, status: 'local-changed', changed: [ref.key] }]),
  );

  const refText = `envsync:${ref.project}:${ref.key}`;
  if (res.alsoIn.length > 0) {
    io.warn(`${ref.key} 키가 같은 프로젝트의 다른 파일에도 있습니다: ${res.alsoIn.join(', ')}. 값이 다르면 ${refText} 참조가 모호해지니 파일까지 적으세요.`);
  }
  const status: FileResult['status'] = res.status === 'added' || res.status === 'changed' || res.status === 'placeholder' ? 'pushed' : 'unchanged';
  const file: FileResult = { path: SECRETS_FILE, status };
  if (res.status === 'added' || res.status === 'placeholder') file.added = [ref.key];
  if (res.status === 'changed') file.changed = [ref.key];

  if (res.status === 'placeholder') {
    io.info(res.fillHint ?? `"${res.item}"에 빈 ${ref.key} 자리를 만들었습니다.`);
  } else if (res.status === 'exists') {
    io.info(`${ref.key} 자리가 이미 있습니다: "${res.item}"`);
  } else {
    io.info(`${res.status === 'unchanged' ? '이미 같은 값입니다' : '저장했습니다'}: ${refText}`);
  }
  if (opts.clipboard && (res.status === 'added' || res.status === 'changed')) {
    io.warn('클립보드에 값이 남아 있습니다. 다른 내용을 복사해 덮어쓰세요.');
  }
  return { files: [file], extra: { ref: refText, item: res.item, result: res.status } };
}

/** 프로젝트의 @secrets 항목(bws면 Secrets Manager 프로젝트)에서 키를 지운다. 지우기 전에 확인받는다. */
export async function secretRemove(deps: Pick<SecretDeps, 'store' | 'io'>, target: string, opts: { yes?: boolean }): Promise<{ files: FileResult[]; extra: Record<string, unknown> }> {
  const { store, io } = deps;
  const ref = parseSetTarget(target, 'secret rm');
  const refText = `envsync:${ref.project}:${ref.key}`;
  const res = await store.remove(ref.project, ref.key, (item) =>
    confirmOrThrow(io, !!opts.yes, `"${item}"에서 ${ref.key}를 지울까요? 되돌릴 수 없습니다.`, [
      { path: SECRETS_FILE, status: 'local-changed', removed: [ref.key] },
    ]),
  );
  io.info(`지웠습니다: ${refText} ("${res.item}")`);
  if (res.alsoIn.length > 0) {
    io.warn(`${ref.key} 키가 같은 프로젝트의 다른 파일에 남아 있어 ${refText} 참조는 계속 그 값으로 풀립니다: ${res.alsoIn.join(', ')}`);
  }
  return { files: [{ path: SECRETS_FILE, status: 'pushed', removed: [ref.key] }], extra: { ref: refText, item: res.item, result: 'removed' } };
}

export async function secretList(deps: { store: Pick<SecretSource, 'list'>; io: Io }, project?: string): Promise<SecretListing[]> {
  const list = await deps.store.list(project);
  for (const l of list) {
    if (l.opaque) deps.io.info(`${l.project}  ${l.file}  (KEY=값 형식이 아님)`);
    else deps.io.info(`${l.project}  ${l.file}  ${l.keys.map((k) => (l.empty.includes(k) ? `${k}(비어 있음)` : k)).join(' ')}`);
  }
  if (list.length === 0) deps.io.info(project ? `"${project}" 프로젝트에 비밀값이 없습니다.` : 'Bitwarden에 envsync 비밀값이 없습니다.');
  return list;
}

/** KEY=값 파일의 값을 프로젝트의 @secrets 항목으로 옮긴다. 원본 파일은 지우지 않는다. */
export async function secretImport(
  deps: SecretDeps,
  project: string,
  file: string,
  opts: { yes?: boolean; cwd?: string },
): Promise<{ files: FileResult[]; extra: Record<string, unknown> }> {
  let text: string;
  try {
    text = await readFile(path.resolve(opts.cwd ?? process.cwd(), file), 'utf8');
  } catch {
    throw new EnvsyncError('USAGE', `파일을 읽을 수 없습니다: ${file}`);
  }
  let incoming: Map<string, string>;
  try {
    incoming = parseDotenv(text);
  } catch {
    throw new EnvsyncError('UNSUPPORTED_FILE', `${file}을(를) KEY=값 형식으로 해석할 수 없습니다.`, '사용자가 KEY=값 형식으로 고치거나 envsync secret set으로 하나씩 등록하세요.');
  }
  if (incoming.size === 0) throw new EnvsyncError('USAGE', `${file}에 KEY=값 줄이 없습니다.`);

  const res = await deps.store.import(project, incoming, async (d) => {
    await confirmOrThrow(deps.io, !!opts.yes, `"${d.item}"에 추가 ${d.added.length}개, 변경 ${d.changed.length}개를 올릴까요?`, [
      { path: SECRETS_FILE, status: 'local-changed', added: d.added, changed: d.changed, removed: [] },
    ]);
  });
  const wrote = res.added.length + res.changed.length > 0;
  deps.io.info(wrote ? `"${res.item}"에 올렸습니다: ${[...res.added.map((k) => `+${k}`), ...res.changed.map((k) => `~${k}`)].join(' ')}` : '바뀐 키가 없습니다.');
  if (wrote) deps.io.info(`원본 파일(${file})은 그대로 있습니다. 옮긴 값을 확인한 뒤 지우세요.`);
  return {
    files: [{ path: SECRETS_FILE, status: wrote ? 'pushed' : 'unchanged', added: res.added, changed: res.changed, removed: [] }],
    extra: { item: res.item, refs: [...incoming.keys()].map((k) => `envsync:${project}:${k}`) },
  };
}
