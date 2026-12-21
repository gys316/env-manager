# envsync

기여 규칙 전체는 [CONTRIBUTING.md](CONTRIBUTING.md)를 따른다. 특히 다음은 꼭 지킨다.

- 커밋 제목은 Conventional Commits(`feat:`, `fix:`, `docs:`, `ci:`, `chore:`, `test:` 등)로 쓴다. CI가 이 제목으로 버전을 올리고 태그와 Release를 만든다. `feat` → minor, `fix` 등 → patch, `docs`/`ci`/`chore`/`test`만 있으면 릴리스하지 않는다.
- `package.json`의 `version`과 문서의 설치 URL 태그(`archive/refs/tags/vX.Y.Z`)는 손으로 고치지 않는다. release 워크플로가 고친다.
- `src/`를 고치면 `npm run build`로 `dist/`를 다시 만들어 같이 커밋한다.
- 변경 후 `npm test`를 돌린다.
