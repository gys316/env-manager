# 기여 가이드

## 개발 환경

```bash
git clone https://github.com/gys316/env-manager && cd env-manager
npm install
npm test
npm run build
```

- `src/`를 고쳤다면 `npm run build`로 `dist/`를 다시 만들어 같은 커밋에 넣으세요. GitHub tarball 설치는 커밋된 `dist/`를 그대로 쓰고, CI가 `dist/`가 최신인지 검사합니다.

## 커밋 제목 규칙 (중요)

릴리스는 CI가 커밋 제목을 보고 자동으로 냅니다. 그래서 커밋 제목은 반드시 [Conventional Commits](https://www.conventionalcommits.org/ko/) 형식으로 씁니다.

```
<타입>(<범위, 선택>): <설명>
```

| 타입 | 언제 | 릴리스 |
| --- | --- | --- |
| `feat` | 새 기능 | minor (0.2.0 → 0.3.0) |
| `fix` | 버그 수정 | patch (0.2.0 → 0.2.1) |
| `perf` `refactor` `revert` `build` | 성능, 구조 변경, 되돌리기, 빌드·의존성 | patch |
| `docs` `ci` `chore` `test` `style` | 문서, CI, 잡일, 테스트, 서식 | 릴리스 안 함 |

- 깨지는 변경은 `feat!:`처럼 `!`를 붙이거나 본문에 `BREAKING CHANGE: <설명>`을 적습니다. 1.0.0 전에는 minor, 그 뒤에는 major로 올라갑니다.
- 예: `feat(vault): store large files as attachments`, `fix: read origin URL from git config`, `docs: README 설치 절차 정리`
- 타입이 없는 제목(예: `Update README`)은 릴리스에서 무시됩니다. 기능이나 수정이 그런 제목으로만 들어가면 릴리스가 나가지 않습니다.
- PR은 merge commit으로 병합하므로 PR 안의 각 커밋 제목이 그대로 쓰입니다.

## 릴리스

직접 할 일은 없습니다. `main`의 CI가 통과하면 [release 워크플로](.github/workflows/release.yml)가 다음을 합니다.

1. 마지막 `v*` 태그 이후 커밋 제목으로 다음 버전을 정합니다 (`scripts/release.mjs`).
2. `package.json`, `package-lock.json`, README·INSTALL.md·`skills/envsync/SKILL.md`의 설치 URL 버전을 고칩니다.
3. `chore(release): vX.Y.Z [skip ci]` 커밋과 `vX.Y.Z` 태그를 `main`에 푸시하고 GitHub Release를 만듭니다.

버전 파일과 설치 URL은 손으로 고치지 마세요. 원하는 단계로 바로 내야 하면 Actions의 release 워크플로를 **Run workflow**로 실행해 `patch`/`minor`/`major`를 고릅니다. 다음 버전을 미리 보려면 `node scripts/release.mjs --dry-run`을 실행합니다.
