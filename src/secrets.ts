import { VaultBackend } from './backend.js';
import type { Note, Vault } from './bitwarden.js';
import { parseDotenv } from './diff.js';
import { EnvsyncError } from './errors.js';

/**
 * 비밀값 참조: `envsync:<프로젝트>:<키>` 또는 `envsync:<프로젝트>:<파일>:<키>`.
 * 프로젝트는 레포 이름(`owner/repo`) 또는 `/` 뒤의 짧은 이름(`repo`), 아니면 레포와 상관없는 임의의 이름이다.
 */
export type SecretRef = { text: string; project: string; file?: string; key: string };

/** 레포에 속하지 않은 비밀값(직접 등록하거나 가져온 값)을 담는 노트의 파일 자리 이름. */
export const SECRETS_FILE = '@secrets';
const NOTE_PREFIX = 'envsync:';
/** 참조로 찾지 않는 노트(sops 모드의 age 개인키). */
const RESERVED_FILES = new Set(['age-key']);
const MAX_SECRETS_BYTES = 7000;

const KEY = '[A-Za-z_][A-Za-z0-9_.-]*';
const SEG = '[^:\\s"\'`=;,]+';
const REF_SOURCE = `envsync:(${SEG}):(?:(${SEG}):)?(${KEY})`;
const KEY_RE = new RegExp(`^${KEY}$`);

const toRef = (m: RegExpExecArray): SecretRef => ({ text: m[0], project: m[1], ...(m[2] ? { file: m[2] } : {}), key: m[3] });

/** 문자열 전체가 참조 하나이면 해석하고, 아니면 null. */
export function parseRef(text: string): SecretRef | null {
  const m = new RegExp(`^${REF_SOURCE}$`).exec(text);
  return m ? toRef(m) : null;
}

/** 문자열 안에 들어 있는 참조를 모두 찾는다(헤더 값처럼 앞뒤에 다른 글자가 붙어 있어도 된다). */
export function findRefs(text: string): SecretRef[] {
  return [...text.matchAll(new RegExp(REF_SOURCE, 'g'))].map((m) => toRef(m as RegExpExecArray));
}

/** 찾은 참조를 values(참조 문자열 → 값)로 바꾼다. */
export function replaceRefs(text: string, values: Map<string, string>): string {
  return text.replace(new RegExp(REF_SOURCE, 'g'), (whole) => values.get(whole) ?? whole);
}

export const isKeyName = (k: string): boolean => KEY_RE.test(k);

/** 우리가 쓰는 값은 항상 큰따옴표로 감싼다(parseDotenv가 되돌릴 수 있는 이스케이프만 쓴다). 빈 값은 `KEY=`. */
function quote(v: string): string {
  return `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r')}"`;
}

export function serializeSecrets(values: Map<string, string>): string {
  const lines = [
    '# envsync 비밀값. 참조: envsync:<프로젝트>:<키>',
    '# 빈 값(KEY=)은 = 뒤에 값을 붙여넣으면 됩니다.',
    ...[...values].map(([k, v]) => `${k}=${v === '' ? '' : quote(v)}`),
  ];
  return lines.join('\n') + '\n';
}

export type SecretEntry = { repo: string; file: string; item: string };

export type SecretListing = { project: string; file: string; item: string; keys: string[]; empty: string[]; opaque?: true };

/** 참조를 값으로 푸는 곳: Bitwarden 보관함(SecretStore) 또는 Secrets Manager(BwsSecretSource). */
export interface SecretSource {
  resolve(ref: SecretRef): Promise<string>;
  /** 키 이름만 돌려준다(값 없음). */
  list(project?: string): Promise<SecretListing[]>;
}

export type SetResult = {
  item: string;
  /** added/changed: 새로 쓰거나 바꿨다. unchanged: 같은 값이라 쓰지 않았다. placeholder: 빈 항목을 만들었다. exists: 이미 있어 그대로 뒀다. */
  status: 'added' | 'changed' | 'unchanged' | 'placeholder' | 'exists';
  /** 같은 키가 들어 있는 같은 프로젝트의 다른 파일(참조가 모호해질 수 있음). */
  alsoIn: string[];
  /** placeholder일 때 사용자가 값을 채우는 곳 안내. */
  fillHint?: string;
};

export type ImportResult = { item: string; added: string[]; changed: string[]; unchanged: string[] };

export type RemoveResult = {
  item: string;
  /** 지운 뒤에도 같은 키가 남아 있는 같은 프로젝트의 다른 파일(참조는 계속 그 값으로 풀린다). */
  alsoIn: string[];
};

/** 비밀값을 쓰고 지우는 곳: Bitwarden 보관함의 `@secrets` 항목(SecretStore) 또는 Secrets Manager(BwsSecretSource). */
export interface SecretWriter {
  /** value가 null이면 빈 자리만 만든다(이미 있으면 그대로). confirmOverwrite는 다른 값이 이미 있을 때만 불린다. */
  set(project: string, key: string, value: string | null, confirmOverwrite: () => Promise<void>): Promise<SetResult>;
  /** confirm에는 바뀔 키 이름만 넘긴다. */
  import(
    project: string,
    incoming: Map<string, string>,
    confirm: (diff: { item: string; added: string[]; changed: string[] }) => Promise<void>,
  ): Promise<ImportResult>;
  /** 지우기 전에 confirm(item)을 부른다. */
  remove(project: string, key: string, confirm: (item: string) => Promise<void>): Promise<RemoveResult>;
}

export function checkKeyName(key: string): void {
  if (!isKeyName(key)) throw new EnvsyncError('USAGE', `키 이름이 올바르지 않습니다: ${key}`, '영문자/_로 시작하고 영문자·숫자·_ . - 만 쓸 수 있습니다.');
}

/** import에서 들어온 값과 지금 값을 비교해 키 이름을 나눈다. */
export function diffIncoming(current: (k: string) => string | undefined, incoming: Map<string, string>): Omit<ImportResult, 'item'> {
  const added: string[] = [];
  const changed: string[] = [];
  const unchanged: string[] = [];
  for (const [k, v] of incoming) {
    const old = current(k);
    if (old === undefined) added.push(k);
    else if (old !== v) changed.push(k);
    else unchanged.push(k);
  }
  return { added: added.sort(), changed: changed.sort(), unchanged: unchanged.sort() };
}

/** Bitwarden의 envsync 노트에서 키 단위로 비밀값을 찾고 쓴다. 값은 오류 메시지나 결과에 넣지 않는다. */
export class SecretStore implements SecretSource, SecretWriter {
  private notes?: Note[];
  private parsed = new Map<string, Map<string, string> | null>();

  constructor(private readonly vault: Vault) {}

  private async all(): Promise<Note[]> {
    this.notes ??= await this.vault.listNotes(NOTE_PREFIX);
    return this.notes;
  }

  async entries(): Promise<SecretEntry[]> {
    const out: SecretEntry[] = [];
    for (const n of await this.all()) {
      const rest = n.name.slice(NOTE_PREFIX.length);
      const sep = rest.indexOf(':');
      if (sep <= 0 || sep === rest.length - 1) continue;
      const repo = rest.slice(0, sep);
      const file = rest.slice(sep + 1);
      if (RESERVED_FILES.has(file)) continue;
      out.push({ repo, file, item: n.name });
    }
    return out.sort((a, b) => (a.item < b.item ? -1 : a.item > b.item ? 1 : 0));
  }

  /** 프로젝트 이름을 Bitwarden에 있는 레포 이름으로 바꾼다. 정확히 같은 이름이 우선이고, 짧은 이름이 여럿과 맞으면 모호하다. */
  async repoFor(project: string): Promise<string | null> {
    const repos = [...new Set((await this.entries()).map((e) => e.repo))];
    if (repos.includes(project)) return project;
    const hits = repos.filter((r) => r.endsWith(`/${project}`));
    if (hits.length > 1) {
      throw new EnvsyncError('AMBIGUOUS_REF', `프로젝트 이름 "${project}"이(가) 여러 레포와 맞습니다: ${hits.join(', ')}`, `envsync:${hits[0]}:<키> 처럼 owner/repo로 적으세요.`);
    }
    return hits[0] ?? null;
  }

  /** 노트를 dotenv로 읽는다. 첨부로 저장한 큰 파일도 읽는다. dotenv가 아니면(YAML 등) null. */
  private async values(e: SecretEntry): Promise<Map<string, string> | null> {
    if (this.parsed.has(e.item)) return this.parsed.get(e.item) ?? null;
    const backend = new VaultBackend('', this.vault, { version: 1, repo: e.repo, mode: 'vault', files: [] });
    const remote = await backend.read(e.file);
    let map: Map<string, string> | null = null;
    if (remote) {
      try {
        map = parseDotenv(remote.content.toString('utf8'));
      } catch {
        map = null;
      }
    }
    this.parsed.set(e.item, map);
    return map;
  }

  async resolve(ref: SecretRef): Promise<string> {
    const notFound = (what: string) =>
      new EnvsyncError(
        'SECRET_NOT_FOUND',
        `${ref.text}: ${what}`,
        `값을 등록하려면 사용자가 envsync secret set ${ref.project}:${ref.key} 를 실행하거나, envsync secret ls --json 으로 있는 키를 확인하세요.`,
      );
    const repo = await this.repoFor(ref.project);
    if (!repo) throw notFound(`Bitwarden에 "${ref.project}" 프로젝트가 없습니다.`);
    const files = (await this.entries()).filter((e) => e.repo === repo && (ref.file === undefined || e.file === ref.file));
    if (files.length === 0) throw notFound(`${repo}에 ${ref.file} 파일이 없습니다.`);

    const hits: Array<{ file: string; item: string; value: string }> = [];
    for (const e of files) {
      const v = (await this.values(e))?.get(ref.key);
      if (v !== undefined) hits.push({ file: e.file, item: e.item, value: v });
    }
    if (hits.length === 0) throw notFound(`${repo}에 ${ref.key} 키가 없습니다.`);
    if (new Set(hits.map((h) => h.value)).size > 1) {
      throw new EnvsyncError(
        'AMBIGUOUS_REF',
        `${ref.text}: ${ref.key} 키가 여러 파일에 서로 다른 값으로 있습니다: ${hits.map((h) => h.file).join(', ')}`,
        `파일까지 적으세요. 예: envsync:${ref.project}:${hits[0].file}:${ref.key}`,
      );
    }
    if (hits[0].value === '') {
      throw new EnvsyncError(
        'SECRET_EMPTY',
        `${ref.text}: 값이 비어 있습니다.`,
        `사용자가 Bitwarden의 "${hits[0].item}" 항목에서 ${ref.key}= 뒤에 값을 붙여넣거나, envsync secret set ${ref.project}:${ref.key} 를 실행해야 합니다.`,
      );
    }
    return hits[0].value;
  }

  /** 키 이름만 돌려준다(값 없음). */
  async list(project?: string): Promise<SecretListing[]> {
    const repo = project === undefined ? undefined : await this.repoFor(project);
    if (project !== undefined && !repo) return [];
    const out: SecretListing[] = [];
    for (const e of await this.entries()) {
      if (repo !== undefined && e.repo !== repo) continue;
      const map = await this.values(e);
      if (!map) {
        out.push({ project: e.repo, file: e.file, item: e.item, keys: [], empty: [], opaque: true });
        continue;
      }
      const keys = [...map.keys()].sort();
      out.push({ project: e.repo, file: e.file, item: e.item, keys, empty: keys.filter((k) => map.get(k) === '') });
    }
    return out;
  }

  /** `@secrets` 노트의 현재 내용과 노트 이름. */
  private async secretsNote(project: string): Promise<{ repo: string; item: string; values: Map<string, string> }> {
    const repo = (await this.repoFor(project)) ?? project;
    const item = `${NOTE_PREFIX}${repo}:${SECRETS_FILE}`;
    const note = await this.vault.findNote(item);
    if (!note) return { repo, item, values: new Map() };
    try {
      return { repo, item, values: parseDotenv(note.notes) };
    } catch {
      throw new EnvsyncError('BW_ERROR', `Bitwarden의 "${item}" 항목을 KEY=값 형식으로 해석할 수 없습니다.`, 'Bitwarden에서 그 항목의 형식을 고치세요.');
    }
  }

  private async otherFiles(repo: string, key: string): Promise<string[]> {
    const out: string[] = [];
    for (const e of await this.entries()) {
      if (e.repo !== repo || e.file === SECRETS_FILE) continue;
      if ((await this.values(e))?.has(key)) out.push(e.file);
    }
    return out;
  }

  private async save(item: string, values: Map<string, string>): Promise<void> {
    const text = serializeSecrets(values);
    if (Buffer.byteLength(text, 'utf8') > MAX_SECRETS_BYTES) {
      throw new EnvsyncError('USAGE', `${item} 항목이 ${MAX_SECRETS_BYTES}바이트를 넘습니다.`, '다른 프로젝트 이름으로 나눠 저장하세요.');
    }
    await this.vault.upsertNote(item, text);
    this.notes = undefined;
    this.parsed.delete(item);
  }

  /**
   * 프로젝트의 `@secrets` 노트에 키를 쓴다. value가 null이면 빈 자리(KEY=)만 만든다(이미 있으면 그대로).
   * confirmOverwrite는 다른 값이 이미 있을 때만 불린다.
   */
  async set(project: string, key: string, value: string | null, confirmOverwrite: () => Promise<void>): Promise<SetResult> {
    checkKeyName(key);
    const { repo, item, values } = await this.secretsNote(project);
    const alsoIn = await this.otherFiles(repo, key);
    const old = values.get(key);
    if (value === null) {
      if (old !== undefined) return { item, status: 'exists', alsoIn };
      values.set(key, '');
      await this.save(item, values);
      const fillHint = `Bitwarden에 "${item}" 항목을 만들었습니다. 그 항목의 메모에서 ${key}= 뒤에 값을 붙여넣고 저장하세요.`;
      return { item, status: 'placeholder', alsoIn, fillHint };
    }
    if (old === value) return { item, status: 'unchanged', alsoIn };
    if (old !== undefined && old !== '') await confirmOverwrite();
    values.set(key, value);
    await this.save(item, values);
    return { item, status: old === undefined ? 'added' : 'changed', alsoIn };
  }

  /** 여러 키를 한 번에 `@secrets`에 합친다. confirm에는 바뀔 키 이름만 넘긴다. */
  async import(
    project: string,
    incoming: Map<string, string>,
    confirm: (diff: { item: string; added: string[]; changed: string[] }) => Promise<void>,
  ): Promise<ImportResult> {
    const { item, values } = await this.secretsNote(project);
    const d = diffIncoming((k) => values.get(k), incoming);
    if (d.added.length + d.changed.length === 0) return { item, ...d };
    await confirm({ item, added: d.added, changed: d.changed });
    for (const [k, v] of incoming) values.set(k, v);
    await this.save(item, values);
    return { item, ...d };
  }

  /**
   * `@secrets` 항목에서 키를 지운다. 레포 파일(.env 등)에만 있는 키는 지우지 않는다(로컬 파일을 고쳐 push해야 한다).
   * 키가 하나도 남지 않아도 항목은 빈 채로 둔다.
   */
  async remove(project: string, key: string, confirm: (item: string) => Promise<void>): Promise<RemoveResult> {
    checkKeyName(key);
    const { repo, item, values } = await this.secretsNote(project);
    const alsoIn = await this.otherFiles(repo, key);
    if (!values.has(key)) {
      if (alsoIn.length > 0) {
        throw new EnvsyncError(
          'USAGE',
          `${key} 키는 ${SECRETS_FILE} 항목이 아니라 레포 파일에 있습니다: ${alsoIn.join(', ')}`,
          '레포 파일의 키는 로컬 파일에서 지운 뒤 envsync push 로 올리세요.',
        );
      }
      throw new EnvsyncError('SECRET_NOT_FOUND', `envsync:${project}:${key}: "${item}" 항목에 ${key} 키가 없습니다.`, '있는 키는 envsync secret ls --json 으로 확인하세요.');
    }
    await confirm(item);
    values.delete(key);
    await this.save(item, values);
    return { item, alsoIn };
  }
}
