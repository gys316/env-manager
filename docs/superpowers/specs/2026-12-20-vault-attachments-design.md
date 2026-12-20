# vault 모드: 큰 파일을 Bitwarden 첨부파일로 저장

2026-10-22 설계에서 1차 범위 밖으로 둔 "첨부파일 방식"을 설계한다. 지금 vault 모드는 UTF-8 7000바이트를 넘는 파일을 `NOTE_TOO_LARGE`로 거부하고 sops 모드를 권한다.

## 목표

- vault 모드에서 7000바이트를 넘는 파일도 `push`/`pull`/`status`가 그대로 동작한다.
- 사용자가 할 일은 없다. 작은 파일은 지금처럼 노트에, 큰 파일은 같은 항목의 첨부파일에 저장된다.
- 기존 저장 형식(노트 본문 = 파일 내용)과 호환된다. 이미 올린 항목은 그대로 읽힌다.
- 평문을 새로 디스크에 쓰지 않는다.

범위 밖: UTF-8이 아닌 파일(UTF-16, 바이너리)을 첨부로 저장하는 것. 같은 방식으로 가능하지만 diff/요약이 키 이름을 뽑지 못하는 문제를 따로 다뤄야 해서 이번에는 `UNSUPPORTED_FILE`을 유지한다.

## Bitwarden CLI에서 확인한 사실

`bitwarden/clients`의 `apps/cli` 소스 기준:

- `bw create attachment --file <경로> --itemid <id>`: 파일을 **디스크 경로로만** 받는다(stdin 불가). 첨부 이름은 `basename(경로)`. 성공하면 항목 전체(JSON, `attachments` 배열 포함)를 출력한다.
- `bw get attachment <첨부id> --itemid <id> --raw`: `--output`이 없고 `--raw`이면 복호화한 바이트를 **stdout으로** 쓴다(`CliUtils.saveResultToFile`). 임시 파일이 필요 없다.
- `bw delete attachment <첨부id> --itemid <id>`.
- `bw list items`의 각 항목에 `attachments: [{ id, fileName, size, ... }]`가 들어 있다.
- 개인 보관함에서 첨부는 **프리미엄 전용**이다. 아니면 `Premium status is required to use this feature.`로 실패한다(조직 항목은 예외). 첨부 하나의 최대 크기는 500MB.

## 저장 구조

항목 이름·폴더·종류(보안 노트)는 그대로다: 폴더 `envsync`, 이름 `envsync:<repo>:<path>`.

| 파일 크기 | 노트 본문 | 첨부 |
|---|---|---|
| ≤ 7000바이트 | 파일 내용 (지금과 같음) | 없음 |
| > 7000바이트 | 포인터 한 줄 | 파일 내용 1개 |

포인터 형식(노트 본문 전체가 이 한 줄):

```
envsync:attachment {"v":1,"id":"<첨부 id>","sha256":"<내용 해시>","size":<바이트>}
```

- 노트 본문이 `envsync:attachment ` 로 시작하면 포인터로 읽는다. 7000바이트 이하라도 내용이 이 접두어로 시작하는 파일은 헷갈리지 않도록 첨부로 저장한다.
- `id`가 `null`인 포인터는 "올리는 중" 표시다(아래 쓰기 순서). 이 상태의 항목은 원격에 없는 것으로 본다.
- `sha256`으로 내려받은 내용을 검증한다.

## 원격 버전

- 노트 본문에 내용이 있는 항목: 지금처럼 `revisionDate`.
- 첨부로 저장한 항목: `attachment:<첨부 id>`. 첨부를 올리거나 지우는 것만으로도 서버가 항목의 `revisionDate`를 바꾸므로(옛 첨부 정리, 실패한 업로드 되돌리기), `revisionDate`를 쓰면 내용이 같은데도 다음 push가 `CONFLICT`가 된다. 첨부 id는 올릴 때마다 새로 생기므로 내용이 바뀌면 반드시 바뀌고, 정리 작업에는 바뀌지 않는다.
- 첨부에서 노트로 돌아올 때는 첨부를 지운 뒤 항목을 다시 읽어 그때의 `revisionDate`를 버전으로 기록한다.

`state.json` 형식은 바뀌지 않는다(버전은 원래 불투명한 문자열).

## 쓰기 순서 (> 7000바이트)

중간에 실패해도 원격이 깨진 내용을 가리키지 않도록, 새 첨부를 먼저 올리고 검증한 뒤 포인터를 바꾸고, 마지막에 옛 첨부를 지운다.

1. 항목이 없으면 `id: null` 포인터로 항목을 만든다(첨부를 붙이려면 항목 id가 필요하다).
2. 작업 트리의 평문 파일(`<root>/<path>`)을 그대로 `bw create attachment`에 넘긴다. sops 모드의 `encryptFile`과 같은 전제: 넘긴 `content`가 디스크의 그 파일과 같아야 한다. 올리기 직전에 다시 읽어 다르면 멈춘다. 평문 사본은 만들지 않는다.
3. 응답에서 새로 생긴 첨부 id를 찾고, `bw get attachment --raw`로 내려받아 바이트 비교한다. 다르면 새 첨부를 지우고 `BW_ERROR`.
4. 노트 본문을 새 포인터로 고친다. 이제 원격 버전은 `attachment:<새 id>`다.
5. 항목의 다른 첨부를 모두 지운다. 실패해도 내용은 이미 맞으므로 경고만 남긴다.

7000바이트 이하로 줄어든 경우: 노트 본문을 내용으로 고친 뒤, 남은 첨부를 지운다(실패하면 경고). 그 뒤 항목을 다시 읽어 `revisionDate`를 버전으로 쓴다.

## 읽기

`findNote` → 포인터가 아니면 지금과 같다. 포인터면 `id: null`은 `null`(원격 없음), 그 외에는 첨부를 내려받아 `sha256`을 확인한다. 첨부가 없거나 해시가 다르거나 포인터가 깨졌으면 `BW_ERROR`. push도 비교를 위해 원격을 먼저 읽으므로, `push --force`일 때는 이 `BW_ERROR`를 경고로 바꾸고 원격이 없는 것으로 보아 로컬 내용으로 덮어쓴다(손상 복구 경로). `version()`은 내려받지 않고 노트 본문만 본다(`id: null`이면 `null`).

## 알려진 한계

- 내용을 바꾸지 못한 업로드(검증 실패)가 기존 **노트 본문** 항목에서 일어나면, 첨부 추가·삭제로 `revisionDate`가 바뀌어 다음 push가 한 번 `CONFLICT`가 될 수 있다. 프리미엄 오류는 아무것도 올리기 전에 나므로 해당하지 않는다.
- 읽을 때마다 첨부를 내려받는다(push도 비교를 위해 원격을 읽는다). 수 MB 이하의 설정 파일에서는 문제 되지 않는다.

## 오류

- 새 코드 `PREMIUM_REQUIRED`(종료 코드 9): bw가 프리미엄 오류를 내면. 메시지는 "파일이 7000바이트를 넘어 첨부로 저장해야 하는데 Bitwarden 프리미엄이 필요합니다", 힌트는 `envsync init --encrypt`(sops 모드).
- `NOTE_TOO_LARGE`는 더 이상 vault 백엔드에서 나오지 않는다. 오류 코드와 종료 코드는 호환을 위해 남긴다.
- 오래된 계정은 `You must update your encryption key` 오류가 날 수 있다(웹 보관함에서 암호화 키 업데이트 필요). `BW_ERROR`로 나오고 README 문제 해결에 적는다.

## 바뀌는 곳

- `src/bitwarden.ts`: `Note.attachments`, `Vault.addAttachment / getAttachment / deleteAttachment`, 프리미엄 오류 판별.
- `src/backend.ts`: `VaultBackend`가 `root`를 받고 위 읽기/쓰기 규칙을 구현. `MAX_NOTE_BYTES`는 "노트에 직접 넣는 한도"로 남는다.
- `src/context.ts`: `new VaultBackend(root, vault, config)`.
- `src/commands/push.ts`: `--force`일 때 원격 읽기의 `BW_ERROR`를 경고로 바꾼다.
- `src/errors.ts`: `PREMIUM_REQUIRED`.
- `test/fakes.ts`: `FakeVault`에 첨부 지원. `test/backend.test.ts`, `test/bitwarden.test.ts`에 케이스 추가.
- README(모드 비교 표 크기 제한, 문제 해결), `skills/envsync`, `dist/`.
