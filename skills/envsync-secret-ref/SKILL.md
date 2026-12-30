---
name: envsync-secret-ref
description: "envsync:<프로젝트>:<키> 형식의 비밀값 참조를 쓰는 스킬. 사용자가 채팅에 envsync:myapp:OPENAI_API_KEY 같은 참조를 적었을 때, 또는 작업에 비밀번호·API 키·토큰이 필요할 때 사용한다. 값을 직접 읽지 않고 envsync run으로 명령의 환경변수나 인자에만 넣는다."
---

# envsync 참조로 비밀값 쓰기

사용자는 비밀값을 채팅에 붙여넣지 않고 `envsync:<프로젝트>:<키>`라는 **참조**만 준다. 참조는 Bitwarden의 envsync 항목을 가리킨다. 너는 값을 보지 않고, 값이 필요한 명령을 `envsync run`으로 감싸서 실행한다. envsync가 참조를 실제 값으로 바꿔 자식 프로세스에만 넘기고, 출력에 그 값이 나오면 `***`로 가린다.

## 참조 형식

- `envsync:<프로젝트>:<키>`: 프로젝트의 모든 항목(레포의 `.env` 파일들과 `@secrets`)에서 키를 찾는다.
- `envsync:<프로젝트>:<파일>:<키>`: 파일까지 지정한다(`AMBIGUOUS_REF`일 때). 예: `envsync:gys316/app:backend/.env:DB_URL`.
- 프로젝트는 레포 이름(`owner/repo`), `/` 뒤의 짧은 이름(`repo`), 또는 레포와 상관없는 이름(`openai`, `aws-personal` 등)이다.

## 절대 규칙

1. **값을 읽거나 출력하지 않는다.** `envsync run -- printenv`, `echo $KEY`, `env`, 값을 파일에 쓰기, base64·hex 등으로 바꿔 출력하기, 값을 일부만 출력하기를 하지 않는다. 출력 가리기는 원래 값 그대로인 경우만 막는다. 값을 다른 형태로 바꾸면 그대로 대화 기록에 남는다.
2. 참조를 실제 값으로 바꾼 파일(`.env` 등)을 만들지 않는다. 참조만 적은 파일(예: `.env.refs`)은 만들어도 되고 커밋해도 된다.
3. 사용자가 채팅에 값을 직접 붙여넣었으면 쓰지 말고, `envsync-secret-new` 스킬로 등록하라고 안내한다(값이 이미 대화 기록에 남았으니 키를 바꾸는 것도 권한다).
4. `--no-mask`는 쓰지 않는다(사람이 직접 터미널에서 쓰는 옵션).
5. 마스터 비밀번호와 `BW_SESSION`, `BWS_ACCESS_TOKEN`을 요청하거나 받지 않고, `bw unlock`, `envsync unlock`을 실행하지 않는다. `BWS_ACCESS_TOKEN`을 출력하거나 `bws` 명령을 직접 실행해 값을 보지 않는다.

## 쓰는 법

명령의 옵션이 envsync 옵션으로 읽히지 않도록 실행할 명령은 항상 `--` 뒤에 쓴다.

```bash
# 환경변수로 넣기: NAME=참조, 또는 참조만 쓰면 키 이름이 변수 이름이 된다
envsync run -e OPENAI_API_KEY=envsync:myapp:OPENAI_API_KEY -- npm test
envsync run -e envsync:myapp:OPENAI_API_KEY -- python script.py

# 인자 안의 참조도 바뀐다(헤더 등). 단, 인자는 같은 PC의 프로세스 목록에 보이므로 가능하면 환경변수를 쓴다
envsync run -- curl -H "Authorization: Bearer envsync:myapp:API_TOKEN" https://api.example.com/me

# 참조만 담은 파일. 값 대신 참조를 적어 두면 커밋해도 된다
#   .env.refs:  OPENAI_API_KEY=envsync:myapp:OPENAI_API_KEY
envsync run --env-file .env.refs -- npm run dev
```

- 현재 셸의 환경변수 값이 참조이면 그것도 바뀐다.
- 자식 프로세스에는 `BW_SESSION`과 `BWS_ACCESS_TOKEN`을 넘기지 않는다.
- 종료 코드는 실행한 명령의 것을 그대로 돌려준다. envsync 자체 오류는 stderr의 `[envsync] 오류(<코드>)` 줄로 알 수 있다.
- 4자보다 짧은 값은 가리지 못한다고 경고가 나온다.

## 어떤 키가 있는지 볼 때

`envsync secret ls [프로젝트] --json`. 값은 나오지 않고 `secrets[]`에 `project`, `file`, `item`(Bitwarden 항목 이름), `keys`, `empty`(값이 빈 키)가 나온다. 사용자가 프로젝트나 키 이름을 정확히 모를 때 쓴다.

## 오류 처리

| 코드 (exit) | 할 일 |
|---|---|
| `SECRET_NOT_FOUND` (10) | 사용자에게 키 이름을 확인하고, 아직 없으면 `envsync-secret-new` 스킬로 등록을 안내한다. |
| `SECRET_EMPTY` (10) | 빈 자리만 있다. 힌트에 나온 Bitwarden 항목에 값을 붙여넣으라고 안내한다(`envsync-secret-new` 참고). |
| `AMBIGUOUS_REF` (10) | 같은 키가 여러 파일에 다른 값으로 있거나 짧은 프로젝트 이름이 여러 레포와 맞는다. 힌트대로 파일이나 `owner/repo`까지 적은 참조로 다시 실행한다. 어느 쪽인지 모르면 사용자에게 묻는다. |
| `VAULT_LOCKED` (4) / `NOT_LOGGED_IN` (3) | 비밀번호를 받지 말고 안내한다: "Claude Code 입력창에 `! envsync unlock`을 입력하면 비밀번호 입력 창이 뜹니다(또는 다른 터미널에서 `envsync unlock`). 푼 뒤 알려 주세요. Claude Code는 다시 시작하지 않아도 됩니다". 사용자가 알려 주면 같은 명령을 다시 실행한다. `NOT_LOGGED_IN`이면 `bw login`이 먼저다. |
| `MISSING_DEPENDENCY` (7) | `bw`가 없다. `envsync` 스킬의 설치 흐름을 따른다. |
| `USAGE` (2) | `--` 를 빠뜨렸거나 `-e` 형식이 틀렸다. 메시지대로 고친다. |

## 클라우드 세션 (Bitwarden Secrets Manager)

사용자 PC가 아닌 곳(Claude Code 클라우드 세션, CI)에서는 개인 보관함을 열 수 없다. 대신 환경변수 `BWS_ACCESS_TOKEN`(Secrets Manager 머신 계정 토큰)이 있으면 envsync가 같은 참조를 `bws` CLI로 자동으로 푼다. 쓰는 법은 위와 똑같다.

- 있는지 확인: `test -n "$BWS_ACCESS_TOKEN" && echo set` 처럼 **있는지만** 본다. 값을 출력하지 않는다.
- 참조의 프로젝트는 Secrets Manager의 프로젝트 이름, 키는 비밀값 이름이다. 파일 자리(`envsync:p:file:KEY`)는 무시된다.
- 새 키는 `envsync-secret-new` 스킬의 빈 자리(`--placeholder`) 방법으로 만든다. 머신 계정에 그 프로젝트의 쓰기 권한이 있어야 한다. 값은 사용자가 웹 앱에서 붙여넣는다.

| 상황 | 할 일 |
|---|---|
| `BWS_ACCESS_TOKEN`이 없음 | 사용자에게 안내한다: "Secrets Manager에서 머신 계정 토큰을 발급해 클라우드 환경 설정의 환경 변수 `BWS_ACCESS_TOKEN`에 넣고 새 세션을 시작하세요(README의 '클라우드·CI에서 쓰기'). 토큰은 채팅에 붙여넣지 마세요." |
| `MISSING_DEPENDENCY` (7) | `bws`가 없다. README의 설정 스크립트로 설치하라고 안내한다. 이번 세션에서 바로 써야 하면 README의 `curl … unzip` 명령으로 설치해도 된다. |
| `NOT_LOGGED_IN` (3) | 토큰이 틀렸거나 폐기되었다. 새 토큰을 환경 설정에 넣으라고 안내한다. |
| `BW_ERROR` "서버에 연결하지 못했습니다" | 네트워크 허용 목록에 `identity.bitwarden.com`, `api.bitwarden.com`(EU는 `.eu`)을 추가하라고 안내한다. |
| `SECRET_NOT_FOUND` (10) | Secrets Manager에 그 프로젝트·키가 없거나 머신 계정에 읽기 권한이 없다. `envsync secret ls --json`으로 보이는 프로젝트와 키를 확인하고 사용자에게 알린다. |
