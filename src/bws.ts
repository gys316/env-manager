import { EnvsyncError } from './errors.js';
import type { Executable, Runner, RunResult } from './exec.js';
import {
  checkKeyName,
  diffIncoming,
  type ImportResult,
  type RemoveResult,
  type SecretListing,
  type SecretRef,
  type SecretSource,
  type SecretWriter,
  type SetResult,
} from './secrets.js';

/**
 * Bitwarden Secrets Manager(bws CLI) 백엔드. 머신 계정의 액세스 토큰(BWS_ACCESS_TOKEN) 하나로
 * 그 계정이 읽을 수 있는 프로젝트의 비밀값만 읽는다. 클라우드/CI처럼 개인 보관함을 열 수 없는 곳에서 쓴다.
 *
 * `envsync:<프로젝트>:<키>`의 프로젝트는 Secrets Manager의 프로젝트 이름, 키는 비밀값의 이름(key)이다.
 * `envsync:<프로젝트>:<파일>:<키>`의 파일 자리는 무시한다(Secrets Manager에는 파일이 없다).
 * 쓰기(secret set/import/rm)는 머신 계정에 그 프로젝트의 "읽기, 쓰기" 권한이 있어야 한다.
 */

export type BwsProject = { id: string; name: string };
export type BwsSecret = { id: string; projectId: string | null; key: string; value: string };

const MISSING_HINT =
  'https://github.com/bitwarden/sdk-sm/releases 에서 bws를 받아 PATH에 두세요(Linux/macOS: curl https://bws.bitwarden.com/install | sh, Rust: cargo install bws).';
const TOKEN_HINT = 'Secrets Manager에서 머신 계정의 액세스 토큰을 새로 발급해 BWS_ACCESS_TOKEN에 넣으세요. EU 서버는 BWS_SERVER_URL=https://vault.bitwarden.eu 도 설정합니다.';

const WRITE_HINT = 'Secrets Manager에서 머신 계정에 그 프로젝트의 "읽기, 쓰기(Can read, write)" 권한을 주세요.';

const NETWORK_HINT =
  '네트워크가 identity.bitwarden.com 과 api.bitwarden.com(EU: identity.bitwarden.eu, api.bitwarden.eu)에 접속할 수 있어야 합니다. 클라우드 환경이면 네트워크 허용 목록에 두 도메인을 추가하세요.';

type SecretsEnv = Record<string, string | undefined>;
export type SecretsBackend = 'bw' | 'bws';

/**
 * 참조를 풀 곳. ENVSYNC_SECRETS_BACKEND(bw|bws)가 우선이고, 없으면 BWS_ACCESS_TOKEN이 있을 때 bws, 아니면 bw.
 */
export function secretsBackend(env: SecretsEnv): SecretsBackend {
  const v = env.ENVSYNC_SECRETS_BACKEND?.trim();
  if (v) {
    if (v === 'bw' || v === 'bws') return v;
    throw new EnvsyncError('USAGE', `ENVSYNC_SECRETS_BACKEND 값이 올바르지 않습니다: ${v.slice(0, 20)}`, 'bw 또는 bws');
  }
  return env.BWS_ACCESS_TOKEN ? 'bws' : 'bw';
}

export class BwsCli {
  constructor(
    private readonly runner: Runner,
    private readonly exe: Executable | null,
    private readonly token: string | undefined,
  ) {}

  /** 토큰은 환경변수로만 넘긴다(명령줄에 넣으면 프로세스 목록에 보인다). bws 오류 문구는 그대로 내보내지 않는다. */
  private async bws(args: string[]): Promise<RunResult> {
    if (!this.exe) throw new EnvsyncError('MISSING_DEPENDENCY', 'Bitwarden Secrets Manager CLI(bws)를 찾을 수 없습니다.', MISSING_HINT);
    if (!this.token) {
      throw new EnvsyncError('NOT_LOGGED_IN', 'BWS_ACCESS_TOKEN이 설정되어 있지 않습니다.', TOKEN_HINT);
    }
    // 전역 옵션을 앞에 둔다. 뒤에 두면 `--` 다음의 위치 인자로 읽힌다.
    const r = await this.runner(this.exe.command, [...this.exe.prefixArgs, '--output', 'json', '--color', 'no', ...args], {
      env: { BWS_ACCESS_TOKEN: this.token },
    });
    if (r.code === 0) return r;
    if (r.code === 127) throw new EnvsyncError('MISSING_DEPENDENCY', 'Bitwarden Secrets Manager CLI(bws)를 실행할 수 없습니다.', MISSING_HINT);
    const err = r.stderr.toLowerCase();
    if (/access token|decryption key|unauthori[sz]ed|401|invalid_client|invalid_grant/.test(err)) {
      throw new EnvsyncError('NOT_LOGGED_IN', 'bws 액세스 토큰이 올바르지 않거나 만료(폐기)되었습니다.', TOKEN_HINT);
    }
    if (/\b403\b|forbidden|not authorized|permission/.test(err)) {
      throw new EnvsyncError('BW_ERROR', `bws ${args.slice(0, 2).join(' ')}: 머신 계정에 권한이 없습니다.`, WRITE_HINT);
    }
    if (/error sending request|tunnel error|dns error|connection refused|timed out/.test(err)) {
      throw new EnvsyncError('BW_ERROR', 'bws가 Bitwarden 서버에 연결하지 못했습니다.', NETWORK_HINT);
    }
    throw new EnvsyncError('BW_ERROR', `bws ${args.slice(0, 2).join(' ')} 실행에 실패했습니다.`, '같은 bws 명령(예: bws project list)을 직접 실행해 원인을 확인하세요.');
  }

  private parse<T>(r: RunResult): T {
    try {
      return JSON.parse(r.stdout.toString('utf8')) as T;
    } catch {
      throw new EnvsyncError('BW_ERROR', 'bws 출력을 해석할 수 없습니다.');
    }
  }

  async projects(): Promise<BwsProject[]> {
    const raw = this.parse<Array<{ id: string; name: string }>>(await this.bws(['project', 'list']));
    return raw.map((p) => ({ id: p.id, name: p.name }));
  }

  /** 머신 계정이 읽을 수 있는 비밀값 전부(값 포함). 값은 메모리에만 둔다. */
  async secrets(): Promise<BwsSecret[]> {
    const raw = this.parse<Array<{ id: string; projectId?: string | null; key: string; value?: string | null }>>(
      await this.bws(['secret', 'list']),
    );
    return raw.map((s) => ({ id: s.id, projectId: s.projectId ?? null, key: s.key, value: s.value ?? '' }));
  }

  /**
   * bws는 값을 명령줄 인자로만 받는다(stdin, 파일 입력 없음). 그래서 bws가 도는 짧은 동안 같은 PC의 다른 사용자가
   * 프로세스 목록에서 값을 볼 수 있다. 출력(새 비밀값의 JSON, 값 포함)은 해석하지 않고 버린다.
   */
  async createSecret(key: string, value: string, projectId: string): Promise<void> {
    // 값이 -로 시작해도 옵션으로 읽히지 않게 `--` 뒤에 둔다.
    await this.bws(['secret', 'create', '--', key, value, projectId]);
  }

  async editSecretValue(id: string, value: string): Promise<void> {
    await this.bws(['secret', 'edit', id, `--value=${value}`]);
  }

  async deleteSecrets(ids: string[]): Promise<void> {
    await this.bws(['secret', 'delete', ...ids]);
  }
}

export type BwsApi = Pick<BwsCli, 'projects' | 'secrets' | 'createSecret' | 'editSecretValue' | 'deleteSecrets'>;

/** bws로 `envsync:` 참조를 풀고, 비밀값을 쓰고 지운다. 값은 오류 메시지나 결과에 넣지 않는다. */
export class BwsSecretSource implements SecretSource, SecretWriter {
  private cache?: { projects: BwsProject[]; secrets: BwsSecret[] };

  constructor(private readonly cli: BwsApi) {}

  private async load(): Promise<{ projects: BwsProject[]; secrets: BwsSecret[] }> {
    this.cache ??= { projects: await this.cli.projects(), secrets: await this.cli.secrets() };
    return this.cache;
  }

  /**
   * 프로젝트 이름 찾기: 정확히 같은 이름 → (참조가 owner/repo이면) repo 부분과 같은 이름 → `/<이름>`으로 끝나는 이름.
   * 같은 단계에서 여럿이 맞으면 모호하다.
   */
  async projectFor(name: string): Promise<BwsProject | null> {
    const { projects } = await this.load();
    const short = name.includes('/') ? name.slice(name.lastIndexOf('/') + 1) : null;
    const steps: Array<(p: BwsProject) => boolean> = [
      (p) => p.name === name,
      (p) => short !== null && p.name === short,
      (p) => short === null && p.name.endsWith(`/${name}`),
    ];
    for (const match of steps) {
      const hits = projects.filter(match);
      if (hits.length > 1) {
        throw new EnvsyncError(
          'AMBIGUOUS_REF',
          `프로젝트 이름 "${name}"이(가) Secrets Manager의 여러 프로젝트와 맞습니다: ${hits.map((p) => p.name).join(', ')}`,
          'Secrets Manager에서 프로젝트 이름이 겹치지 않게 바꾸세요.',
        );
      }
      if (hits.length === 1) return hits[0];
    }
    return null;
  }

  async resolve(ref: SecretRef): Promise<string> {
    const notFound = (what: string) =>
      new EnvsyncError(
        'SECRET_NOT_FOUND',
        `${ref.text}: ${what}`,
        `사용자가 Bitwarden Secrets Manager의 "${ref.project}" 프로젝트에 ${ref.key} 비밀값을 만들고, 머신 계정에 그 프로젝트 읽기 권한을 줘야 합니다. 있는 키는 envsync secret ls --json 으로 확인하세요.`,
      );
    const project = await this.projectFor(ref.project);
    if (!project) throw notFound(`머신 계정이 읽을 수 있는 "${ref.project}" 프로젝트가 없습니다.`);
    const { secrets } = await this.load();
    const hits = secrets.filter((s) => s.projectId === project.id && s.key === ref.key);
    if (hits.length === 0) throw notFound(`"${project.name}" 프로젝트에 ${ref.key} 키가 없습니다.`);
    if (new Set(hits.map((h) => h.value)).size > 1) {
      throw new EnvsyncError(
        'AMBIGUOUS_REF',
        `${ref.text}: "${project.name}" 프로젝트에 ${ref.key} 키가 ${hits.length}개 있고 값이 서로 다릅니다.`,
        '사용자가 Secrets Manager에서 중복된 비밀값을 하나만 남겨야 합니다.',
      );
    }
    if (hits[0].value === '') {
      throw new EnvsyncError('SECRET_EMPTY', `${ref.text}: 값이 비어 있습니다.`, `사용자가 Secrets Manager의 "${project.name}" 프로젝트에서 ${ref.key} 값을 채워야 합니다.`);
    }
    return hits[0].value;
  }

  /** 키 이름만 돌려준다(값 없음). file은 "bws", item은 "bws:<프로젝트 이름>". */
  async list(project?: string): Promise<SecretListing[]> {
    const { projects, secrets } = await this.load();
    let chosen = projects;
    if (project !== undefined) {
      const p = await this.projectFor(project);
      chosen = p ? [p] : [];
    }
    return chosen
      .map((p) => {
        const mine = secrets.filter((s) => s.projectId === p.id);
        const keys = [...new Set(mine.map((s) => s.key))].sort();
        const empty = keys.filter((k) => mine.filter((s) => s.key === k).every((s) => s.value === ''));
        return { project: p.name, file: 'bws', item: `bws:${p.name}`, keys, empty };
      })
      .sort((a, b) => (a.project < b.project ? -1 : a.project > b.project ? 1 : 0));
  }

  /** 쓸 프로젝트. 없으면 만들지 않는다(머신 계정이 만든 프로젝트는 사람이 권한을 다시 줘야 해서 헷갈린다). */
  private async writeProject(name: string): Promise<BwsProject> {
    const p = await this.projectFor(name);
    if (p) return p;
    throw new EnvsyncError(
      'SECRET_NOT_FOUND',
      `머신 계정이 쓸 수 있는 "${name}" 프로젝트가 Secrets Manager에 없습니다.`,
      `사용자가 Bitwarden 웹 앱의 Secrets Manager에서 "${name}" 프로젝트를 만들고 머신 계정에 읽기, 쓰기 권한을 줘야 합니다.`,
    );
  }

  private async hits(project: BwsProject, key: string): Promise<BwsSecret[]> {
    return (await this.load()).secrets.filter((s) => s.projectId === project.id && s.key === key);
  }

  private single(project: BwsProject, key: string, hits: BwsSecret[]): BwsSecret | undefined {
    if (hits.length > 1) {
      throw new EnvsyncError(
        'AMBIGUOUS_REF',
        `"${project.name}" 프로젝트에 ${key} 키가 ${hits.length}개 있습니다.`,
        '사용자가 Secrets Manager에서 중복된 비밀값을 하나만 남겨야 합니다.',
      );
    }
    return hits[0];
  }

  async set(project: string, key: string, value: string | null, confirmOverwrite: () => Promise<void>): Promise<SetResult> {
    checkKeyName(key);
    const p = await this.writeProject(project);
    const item = `bws:${p.name}`;
    const old = this.single(p, key, await this.hits(p, key));
    if (value === null) {
      if (old) return { item, status: 'exists', alsoIn: [] };
      await this.cli.createSecret(key, '', p.id);
      this.cache = undefined;
      const fillHint = `Secrets Manager의 "${p.name}" 프로젝트에 빈 ${key} 비밀값을 만들었습니다. Bitwarden 웹 앱에서 그 비밀값을 열어 값을 붙여넣고 저장하세요.`;
      return { item, status: 'placeholder', alsoIn: [], fillHint };
    }
    if (old?.value === value) return { item, status: 'unchanged', alsoIn: [] };
    if (old && old.value !== '') await confirmOverwrite();
    if (old) await this.cli.editSecretValue(old.id, value);
    else await this.cli.createSecret(key, value, p.id);
    this.cache = undefined;
    return { item, status: old ? 'changed' : 'added', alsoIn: [] };
  }

  async import(
    project: string,
    incoming: Map<string, string>,
    confirm: (diff: { item: string; added: string[]; changed: string[] }) => Promise<void>,
  ): Promise<ImportResult> {
    for (const k of incoming.keys()) checkKeyName(k);
    const p = await this.writeProject(project);
    const item = `bws:${p.name}`;
    const current = new Map<string, BwsSecret>();
    for (const k of incoming.keys()) {
      const s = this.single(p, k, await this.hits(p, k));
      if (s) current.set(k, s);
    }
    const d = diffIncoming((k) => current.get(k)?.value, incoming);
    if (d.added.length + d.changed.length === 0) return { item, ...d };
    await confirm({ item, added: d.added, changed: d.changed });
    try {
      for (const k of d.added) await this.cli.createSecret(k, incoming.get(k) as string, p.id);
      for (const k of d.changed) await this.cli.editSecretValue((current.get(k) as BwsSecret).id, incoming.get(k) as string);
    } finally {
      this.cache = undefined;
    }
    return { item, ...d };
  }

  /** 같은 이름의 비밀값이 여럿이면 모두 지운다(참조가 모호해지는 원인이므로). */
  async remove(project: string, key: string, confirm: (item: string) => Promise<void>): Promise<RemoveResult> {
    checkKeyName(key);
    const p = await this.writeProject(project);
    const item = `bws:${p.name}`;
    const hits = await this.hits(p, key);
    if (hits.length === 0) {
      throw new EnvsyncError('SECRET_NOT_FOUND', `envsync:${project}:${key}: "${p.name}" 프로젝트에 ${key} 키가 없습니다.`, '있는 키는 envsync secret ls --json 으로 확인하세요.');
    }
    await confirm(item);
    await this.cli.deleteSecrets(hits.map((h) => h.id));
    this.cache = undefined;
    return { item, alsoIn: [] };
  }
}
