---
name: envsync-secret-new
description: "아직 envsync(Bitwarden)에 없는 비밀번호·API 키를 사용자가 채팅을 거치지 않고 직접 등록하게 하는 스킬. envsync run이 SECRET_NOT_FOUND/SECRET_EMPTY를 냈을 때, 작업에 새 키가 필요할 때, 사용자가 키를 채팅에 붙여넣으려 하거나 이미 붙여넣었을 때 사용한다."
---

# 새 비밀값을 envsync에 등록하기

값은 **사용자가 직접** 넣는다. 너는 값을 묻지도, 받지도, 출력하지도 않는다. 등록이 끝나면 `envsync:<프로젝트>:<키>` 참조로 쓴다(`envsync-secret-ref` 스킬).

등록한 값은 Bitwarden의 envsync 폴더에 있는 `envsync:<프로젝트>:@secrets` 보안 노트에 `KEY="값"` 줄로 저장된다. 프로젝트가 이미 envsync로 관리하는 레포면 그 레포 이름(`owner/repo`)으로, 아니면 사용자가 정한 이름 그대로 저장된다.

> **클라우드 세션(`BWS_ACCESS_TOKEN`이 있는 곳)에서는** 값이 Secrets Manager의 `<프로젝트>` 프로젝트에 비밀값으로 저장된다. 클립보드와 터미널 입력은 쓸 수 없으니 아래 **C(빈 자리)**만 쓴다: `envsync secret set envsync:<프로젝트>:<키> --placeholder --json`을 실행한 뒤 사용자에게 "Bitwarden 웹 앱의 Secrets Manager에서 `<프로젝트>` 프로젝트의 `<키>` 비밀값을 열어 값을 붙여넣고 저장하세요"라고 안내한다. 머신 계정에 쓰기 권한이 없어 `BW_ERROR`가 나거나 프로젝트가 없어 `SECRET_NOT_FOUND`가 나면, 사용자에게 웹 앱에서 프로젝트를 만들고(또는 비밀값을 직접 추가하고) 머신 계정에 읽기, 쓰기 권한을 주라고 안내한다. 추가했다고 하면 `envsync secret ls <프로젝트> --json`으로 확인한다.

## 1. 이름 정하기

- **프로젝트**: 현재 레포에서 쓰는 값이면 레포 이름(짧은 이름도 됨). 여러 곳에서 쓰는 개인 키면 서비스 이름(`openai`, `github` 등). 사용자가 이미 참조를 줬으면 그대로 쓴다.
- **키**: 앱이 읽는 환경변수 이름(`OPENAI_API_KEY`). 영문자/`_`로 시작하고 영문자·숫자·`_ . -`만 쓴다.
- 이미 있는지 먼저 본다: `envsync secret ls <프로젝트> --json`.

## 2. 사용자에게 값을 넣게 하기

아래 셋 중 하나를 사용자에게 안내한다. **기본은 A**다.

**A. 클립보드 (사용자가 복사만 하면 됨)**

1. 사용자에게: "`<키>` 값을 클립보드에 복사한 뒤 알려 주세요. 채팅에는 붙여넣지 마세요."
2. 사용자가 복사했다고 하면 실행: `envsync secret set envsync:<프로젝트>:<키> --clipboard --json`
3. 값은 클립보드에서 바로 Bitwarden으로 가고 출력에는 나오지 않는다. 결과의 `result`가 `added`/`changed`면 성공이다. 사용자에게 클립보드를 다른 내용으로 덮어쓰라고 알린다.

**B. 터미널에서 직접 입력**

사용자에게 별도 터미널에서 실행하라고 안내한다(입력 내용은 화면에 표시되지 않음):

```
envsync secret set envsync:<프로젝트>:<키>
```

**C. Bitwarden에 빈 자리를 만들고 거기에 붙여넣기**

1. 실행: `envsync secret set envsync:<프로젝트>:<키> --placeholder --json`
2. 결과의 `item`(예: `envsync:myapp:@secrets`)을 사용자에게 알려 준다: "Bitwarden 앱의 envsync 폴더에서 `<item>` 항목을 열고 메모의 `<키>=` 뒤에 값을 붙여넣고 저장하세요. 저장하면 바로 쓸 수 있습니다."
3. 사용자가 저장했다고 하면 `envsync secret ls <프로젝트> --json`으로 그 키가 `empty`에서 빠졌는지 확인한다.

## 3. 확인과 사용

- 확인은 `envsync secret ls <프로젝트> --json`으로 키 이름과 `empty`만 본다. 값을 출력해 확인하지 않는다.
- 이후 `envsync run -e <키>=envsync:<프로젝트>:<키> -- <명령>`으로 쓴다.

## 오류 처리

- `CONFIRMATION_REQUIRED` (8): 그 키에 이미 다른 값이 있다. 바꿔도 되는지 사용자에게 묻고, 승인하면 같은 명령에 `--yes`를 붙여 다시 실행한다.
- `USAGE` (2) "클립보드가 비어 있습니다": 사용자에게 다시 복사해 달라고 한다. "값을 받을 방법이 없습니다": `--clipboard`나 `--placeholder`를 빠뜨렸다.
- `MISSING_DEPENDENCY` (7) 클립보드 도구 없음: B나 C를 안내한다.
- 경고 "같은 프로젝트의 다른 파일에도 있습니다": 레포의 `.env`에 같은 키가 있다. 값이 다르면 참조가 모호해지므로 사용자에게 알리고, 쓸 때 `envsync:<프로젝트>:@secrets:<키>`처럼 파일까지 적는다.
- `VAULT_LOCKED` / `NOT_LOGGED_IN`: `envsync-secret-ref` 스킬의 오류 처리와 같다. 비밀번호를 받지 않는다.

## 사용자가 값을 채팅에 붙여넣었을 때

그 값을 명령에 쓰지 말고, 이미 대화 기록에 남았으니 서비스에서 키를 새로 발급(교체)한 뒤 위 방법으로 등록하라고 권한다.
