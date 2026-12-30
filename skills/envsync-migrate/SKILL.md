---
name: envsync-migrate
description: "기존 .env·YAML 비밀값 파일이나 비밀번호·API 키를 모아 둔 텍스트 파일을 envsync(Bitwarden)로 옮기는 스킬. 사용자가 기존 env를 envsync로 이관하자고 하거나, 비밀값을 따로 파일에 넣어 두고 경로를 알려 줄 때 사용한다."
---

# 기존 비밀값을 envsync로 옮기기

두 가지 경우가 있다. 어느 쪽이든 **파일 내용을 읽거나 출력하지 않는다**(Read/cat/type 금지). 파일 이름, 키 이름, envsync의 `--json` 결과만 본다.

- **레포의 `.env`/YAML 파일**: 레포를 envsync로 관리하게 한다(파일 통째로 동기화). → 흐름 A
- **레포와 상관없는 비밀값 파일**(예: `~/keys.txt`, 에이전트에게 주려고 따로 만든 파일): 키 단위로 `@secrets` 항목에 옮기고 참조로 쓴다. → 흐름 B

시작 전에 `envsync --version`과 `bw --version`으로 설치를 확인한다. 없으면 `envsync` 스킬의 설치 흐름을 따른다.

## 흐름 A: 레포의 env 파일

1. 레포 루트에서 `envsync status --json`.
   - `NOT_INITIALIZED`이면 `envsync init --yes --json`. vault 모드는 비밀번호 없이 끝나고 `.env`, `.env.*`, YAML 파일을 찾아 `config.files`에 넣는다(예시 파일 제외). 찾은 파일 목록을 사용자에게 보여 준다. SOPS 모드를 원하면 사용자가 직접 `envsync init --encrypt`를 실행하게 한다.
   - 빠진 파일은 `envsync add <파일> --json`, 비밀값이 아닌 파일은 `envsync remove <파일> --json`.
2. git에 이미 커밋된 비밀값 파일이 있는지 본다: `git ls-files -- <파일>`. 커밋돼 있으면 사용자에게 알린다. 히스토리에 값이 남아 있으니 키 교체를 권하고, `git rm --cached <파일>`은 사용자 승인 후에만 한다. envsync가 `.gitignore`에 파일을 추가했으면 그 변경을 커밋하라고 안내한다.
3. `envsync push --json`(`--yes` 없이). `CONFIRMATION_REQUIRED`와 함께 파일별 `added` 키 이름이 나온다. 이 목록을 사용자에게 보여 주고 승인받는다.
4. 승인 후 `envsync push --yes --json`. 결과를 파일과 키 이름으로 요약한다.
5. 다른 PC에서는 클론 후 `envsync pull`로 받으면 된다고 안내한다.
6. 앱이 아니라 에이전트 작업에 그 값이 필요하면 `envsync:<레포>:<키>` 참조로 쓸 수 있다고 알린다(`envsync-secret-ref`). YAML 파일 값은 참조로 찾지 못한다(KEY=값 파일만).

## 흐름 B: 따로 모아 둔 비밀값 파일

1. 파일이 `KEY=값` 줄로 되어 있어야 한다(주석 `#`, 빈 줄 가능). 형식을 확인하려고 파일을 열지 않는다. 아래 명령이 `UNSUPPORTED_FILE`을 내면 사용자에게 `KEY=값` 형식으로 고쳐 달라고 하거나, 키마다 `envsync-secret-new` 스킬로 등록하게 한다.
2. 프로젝트 이름을 정한다(레포 이름 또는 서비스 이름. `envsync-secret-new`의 이름 규칙과 같다).
3. `envsync secret import <프로젝트> <파일> --json`. `CONFIRMATION_REQUIRED`와 함께 `added`/`changed` 키 이름이 나온다. 이 목록을 사용자에게 보여 주고, `changed`가 있으면 기존 값을 덮어쓴다는 점도 알린 뒤 승인받는다.
4. 승인 후 `envsync secret import <프로젝트> <파일> --yes --json`. 결과의 `refs`(참조 목록)를 사용자에게 알려 준다.
5. `envsync secret ls <프로젝트> --json`으로 키가 모두 있는지 확인한다.
6. 원본 파일은 envsync가 지우지 않는다. 사용자에게 확인 후 지우라고 안내한다(사용자가 지워 달라고 하면 그때 지운다). CLAUDE.md나 메모에 그 파일 경로를 적어 두었으면 참조(`envsync:<프로젝트>:<키>`)로 바꾸자고 제안한다.

## 오류 처리

`envsync` 스킬과 같다. 특히 `VAULT_LOCKED`/`NOT_LOGGED_IN`이면 비밀번호를 받지 말고, 사용자에게 `! envsync unlock`(비밀번호 입력 창) 또는 다른 터미널에서 `envsync unlock`을 실행해 달라고 안내하고(Claude Code 재시작 불필요), 알려 주면 다시 실행한다.
