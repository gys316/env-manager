#!/usr/bin/env node
// 다음 릴리스 버전을 정하고 버전이 적힌 파일들을 갱신한다. CI(.github/workflows/release.yml)가 실행한다.
//
//   node scripts/release.mjs [--bump auto|patch|minor|major] [--dry-run]
//
// auto(기본)는 마지막 v* 태그 이후 커밋 제목(Conventional Commits)으로 정한다.
//   feat → minor, fix/perf/refactor/revert/build → patch, `!` 또는 BREAKING CHANGE → major
//   (1.0.0 전에는 major 대신 minor). docs/ci/chore/test/style 뿐이면 릴리스하지 않는다.
// 결과는 GITHUB_OUTPUT(있으면)에 released, version, tag, previous_tag 로 남긴다.
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** 설치 URL의 태그를 적어 둔 문서. */
export const DOC_FILES = ['README.md', 'INSTALL.md', 'skills/envsync/SKILL.md'];

const ORDER = { none: 0, patch: 1, minor: 2, major: 3 };
const PATCH_TYPES = new Set(['fix', 'perf', 'refactor', 'revert', 'build']);

/**
 * 커밋 하나가 요구하는 올림 단계.
 * @param {string} message 제목과 본문
 * @returns {'none'|'patch'|'minor'|'major'}
 */
export function commitBump(message) {
  const [subject = '', ...body] = message.split('\n');
  const m = /^(\w+)(?:\([^)]*\))?(!)?:\s/.exec(subject);
  if (!m) return 'none';
  if (m[2] || body.some((l) => /^BREAKING[ -]CHANGE:/.test(l))) return 'major';
  const type = m[1].toLowerCase();
  if (type === 'feat') return 'minor';
  return PATCH_TYPES.has(type) ? 'patch' : 'none';
}

/**
 * @param {string} current 지금 버전 (예: 0.1.0)
 * @param {'patch'|'minor'|'major'} bump
 */
export function bumpVersion(current, bump) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(current);
  if (!m) throw new Error(`버전 형식이 아닙니다: ${current}`);
  let [major, minor, patch] = m.slice(1).map(Number);
  // 1.0.0 전에는 깨지는 변경도 minor 로 올린다 (semver 0.x 관례).
  if (bump === 'major' && major === 0) bump = 'minor';
  if (bump === 'major') return `${major + 1}.0.0`;
  if (bump === 'minor') return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

/**
 * @param {string} current
 * @param {string[]} messages 마지막 태그 이후 커밋 메시지
 * @returns {string|null} 다음 버전, 릴리스할 변경이 없으면 null
 */
export function nextVersion(current, messages) {
  let bump = 'none';
  for (const msg of messages) {
    const b = commitBump(msg);
    if (ORDER[b] > ORDER[bump]) bump = b;
  }
  return bump === 'none' ? null : bumpVersion(current, bump);
}

/** 문서 속 설치 URL과 태그 표기를 새 버전으로 바꾼다. */
export function updateDocText(text, version) {
  return text
    .replace(/(archive\/refs\/tags\/)v\d+\.\d+\.\d+(\.tar\.gz)/g, `$1v${version}$2`)
    .replace(/(릴리스 태그\(`)v\d+\.\d+\.\d+(`\))/g, `$1v${version}$2`);
}

function git(...args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();
}

function readJson(path) {
  return JSON.parse(readFileSync(`${ROOT}/${path}`, 'utf8'));
}

function writeJson(path, data) {
  writeFileSync(`${ROOT}/${path}`, `${JSON.stringify(data, null, 2)}\n`);
}

function setOutput(values) {
  for (const [k, v] of Object.entries(values)) console.log(`${k}=${v}`);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      Object.entries(values).map(([k, v]) => `${k}=${v}\n`).join(''),
    );
  }
}

function main(argv) {
  const bumpArg = argv.includes('--bump') ? argv[argv.indexOf('--bump') + 1] : 'auto';
  if (!['auto', 'patch', 'minor', 'major'].includes(bumpArg)) {
    throw new Error(`--bump 은 auto|patch|minor|major 중 하나여야 합니다: ${bumpArg}`);
  }
  const dryRun = argv.includes('--dry-run');

  const pkg = readJson('package.json');
  let previousTag = '';
  try {
    previousTag = git('describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*');
  } catch {
    // 태그가 하나도 없으면 전체 이력을 본다.
  }
  const range = previousTag ? `${previousTag}..HEAD` : 'HEAD';
  const log = git('log', range, '--format=%B%x00');
  const messages = log.split('\0').map((s) => s.trim()).filter(Boolean);

  const version =
    bumpArg === 'auto' ? nextVersion(pkg.version, messages) : bumpVersion(pkg.version, bumpArg);
  if (!version) {
    console.error(`${previousTag || '처음'} 이후 릴리스할 변경(feat/fix 등)이 없습니다.`);
    setOutput({ released: 'false' });
    return;
  }

  if (!dryRun) {
    pkg.version = version;
    writeJson('package.json', pkg);
    const lock = readJson('package-lock.json');
    lock.version = version;
    if (lock.packages?.['']) lock.packages[''].version = version;
    writeJson('package-lock.json', lock);
    for (const file of DOC_FILES) {
      const path = `${ROOT}/${file}`;
      writeFileSync(path, updateDocText(readFileSync(path, 'utf8'), version));
    }
  }
  setOutput({ released: 'true', version, tag: `v${version}`, previous_tag: previousTag });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
}
