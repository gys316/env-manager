<div align="center">

# envsync

**`.env`와 YAML 비밀값 파일을 Bitwarden에 동기화하는 CLI**

git에 올릴 수 없는 비밀값 파일을, 새 PC에서도 `envsync pull` 한 번으로 복원하세요.

[![CI](https://github.com/gys316/env-manager/actions/workflows/ci.yml/badge.svg)](https://github.com/gys316/env-manager/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/gys316/env-manager)](https://github.com/gys316/env-manager/releases)
![Node](https://img.shields.io/badge/node-%3E%3D22.12-brightgreen)

[빠른 시작](#빠른-시작) · [설치](#설치) · [사용법](#사용법) · [명령어](#명령어) · [문제 해결](#문제-해결)

</div>

---

## 왜 envsync인가요?

`.env`는 `.gitignore`에 들어 있어서 레포를 새로 클론하면 앱이 바로 실행되지 않습니다. 메신저로 파일을 주고받거나 메모장에 복사해 두는 대신, envsync는 이미 쓰고 있는 **Bitwarden 보관함**을 저장소로 씁니다.

- **명령 한 줄로 백업과 복원**: `envsync push`로 올리고, 다른 PC에서 `envsync pull`로 받습니다.
- **파일 자동 탐지**: `init`이 레포 안의 `.env*`, `.yml`/`.yaml` 파일을 찾아 줍니다.
- **안전한 충돌 처리**: 다른 PC의 변경을 덮어쓰지 않도록 충돌을 감지하고, 덮어쓸 때는 백업을 남깁니다.
- **값은 화면에 나오지 않음**: 출력에는 파일 경로와 키 이름(`+추가` `~변경` `-삭제`)만 보입니다.
- **두 가지 저장 방식**: Bitwarden에만 저장하는 `vault` 모드(기본), 암호화한 `.enc` 파일을 git에 커밋하는 `sops` 모드.
- **AI 에이전트 지원**: `--json` 출력과 Claude Code용 스킬을 제공합니다. 에이전트에게는 값 대신 `envsync:<프로젝트>:<키>` [참조](#비밀값-참조-envsync프로젝트키)만 주면 됩니다.

## 빠른 시작

```bash
# 1. 설치 (Node.js 22.12 이상, Bitwarden CLI 필요)
npm i -g @bitwarden/cli
npm i -g https://github.com/gys316/env-manager/archive/refs/tags/v0.3.0.tar.gz

# 2. 지금 PC에서 올리기 (레포 폴더에서)
bw login
envsync init
envsync push
git add .envsync.config .gitignore && git commit -m "chore: envsync"

# 3. 다른 PC에서 받기
git clone <레포 주소> && cd <레포>
bw login
envsync pull
```

끝입니다. 이제 어느 PC에서든 `envsync push` / `envsync pull`로 비밀값 파일을 맞출 수 있습니다.

## 설치

### 필요한 것

| 프로그램 | 버전 | 비고 |
|---|---|---|
| [Node.js](https://nodejs.org/) | 22.12 이상 | |
| git | | |
| [Bitwarden CLI](https://bitwarden.com/help/cli/) (`bw`) | | |
| [sops](https://github.com/getsops/sops) | 3.9 이상 | `sops` 모드를 쓸 때만 |
| [bws](https://bitwarden.com/help/secrets-manager-cli/) | | [클라우드·CI에서 참조를 풀 때만](#클라우드ci에서-쓰기-bitwarden-secrets-manager) |

### 1. Bitwarden CLI

```bash
winget install --id Bitwarden.CLI -e     # Windows
brew install bitwarden-cli               # macOS
npm i -g @bitwarden/cli                  # 어느 OS든
```

### 2. envsync

```bash
npm i -g https://github.com/gys316/env-manager/archive/refs/tags/v0.3.0.tar.gz
```

새 버전은 [Releases](https://github.com/gys316/env-manager/releases)에서 확인하고 URL의 버전만 바꿔 다시 설치하세요.

<details>
<summary>다른 설치 방법 (최신 main, 소스에서 빌드)</summary>

```bash
# 아직 릴리스되지 않은 최신 main
npm i -g https://github.com/gys316/env-manager/archive/refs/heads/main.tar.gz

# 클론한 폴더에서 직접 빌드
npm install && npm run build && npm link
```

</details>

### 3. sops (선택, `sops` 모드를 쓸 때만)

```bash
winget install --id SecretsOPerationS.SOPS -e   # Windows
brew install sops                               # macOS
# Linux: https://github.com/getsops/sops/releases 에서 바이너리를 받아 PATH에 둡니다
```

### 설치 확인

```bash
envsync --version
bw --version
sops --version --disable-version-check   # sops 모드를 쓸 때만
```

`envsync doctor`를 실행하면 bw 로그인, 프리미엄 첨부, bws, 클립보드까지 실제로 되는지 한 번에 확인합니다.

> [!TIP]
> Windows에서 winget으로 설치한 직후 명령을 찾지 못하면 터미널을 새로 여세요.

> [!TIP]
> **AI 에이전트에게 설치를 맡길 수도 있습니다.** "`https://github.com/gys316/env-manager/blob/main/INSTALL.md`를 읽고 envsync를 설치해줘"라고 요청하면, 에이전트가 [INSTALL.md](INSTALL.md) 절차대로 설치하고 Bitwarden 로그인만 직접 하도록 안내합니다.

## 사용법

모든 명령은 레포 루트나 그 하위 폴더 어디서든 실행할 수 있습니다.

### 처음 설정하기

```bash
bw login
envsync init      # 비밀값 파일을 찾아 .envsync.config를 만듭니다
envsync push      # 올릴 키 이름을 보여 주고 확인을 받은 뒤 Bitwarden에 올립니다
git add .envsync.config .gitignore
git commit -m "chore: envsync"
```

> [!IMPORTANT]
> `.envsync.config`는 반드시 커밋하세요. 이 파일(비밀값 없음)이 있어야 다른 PC에서 `pull`이 무엇을 받을지 압니다.

`init`은 다음을 해 줍니다.

- `.envsync.config`를 만듭니다.
- 관리하는 파일과 `*.envsync-backup*`, `*.enc.tmp`를 `.gitignore`에 추가합니다.
- 관리할 파일이 이미 git에 추적 중이면 `git rm --cached <파일>`을 실행하라고 알려 줍니다.
- 마지막에 커밋할 파일 목록을 알려 줍니다.

### 새 PC에서 복원하기

```bash
git clone <레포 주소> && cd <레포>
bw login
envsync pull
```

보관함이 잠겨 있으면 마스터 비밀번호를 묻습니다(화면에 표시되지 않음). 받을 파일의 폴더가 없으면 만들어 줍니다.

### 평소 작업 흐름

```bash
envsync status    # 로컬과 Bitwarden 중 어디가 바뀌었는지 확인
envsync push      # 이 PC에서 고친 내용을 올리기
envsync pull      # 다른 PC에서 고친 내용을 받기
```

`pull`은 이 PC에서 고치지 않은 파일만 갱신합니다. 이 PC에서도 고친 파일은 덮어쓰지 않고 건너뛰니, 출력을 확인한 뒤 원격으로 덮어써도 되면 `envsync pull --force`를 쓰세요(기존 파일은 백업됩니다).

### 파일 추가·제거

```bash
envsync add backend/.env.local     # .env 계열이나 .yml/.yaml만 추가할 수 있습니다
envsync remove backend/.env.local  # 관리 목록에서만 빼고, Bitwarden 항목은 남깁니다
```

## 저장 방식 고르기

대부분은 기본값인 `vault` 모드로 충분합니다. 변경 이력을 git에 남기고 싶거나 Bitwarden 프리미엄 없이 큰 파일을 다뤄야 하면 `sops` 모드를 쓰세요.

| | **vault** (기본) | **sops** (`init --encrypt`) |
|---|---|---|
| 값이 저장되는 곳 | Bitwarden 보안 노트 | 레포의 `<파일>.enc` (암호문), 개인키만 Bitwarden |
| 레포에 커밋하는 것 | `.envsync.config` | `.envsync.config` + `*.enc` |
| 변경 이력 | Bitwarden 항목 이력뿐 | git 이력 (키 이름 단위 diff) |
| 파일 크기 | 7000바이트까지 노트, 넘으면 첨부파일 (Bitwarden 프리미엄 필요, 최대 500MB) | 사실상 제한 없음 |
| 필요한 프로그램 | `bw` | `bw` + `sops` 3.9 이상 |

<details>
<summary>sops 모드로 설정하기</summary>

```bash
envsync init --encrypt
envsync push
git add .envsync.config "*.enc" .gitignore .gitattributes
git commit -m "chore: envsync"
```

- `init --encrypt`는 age 키를 만들어 Bitwarden에 저장하고(이미 있으면 재사용), `.gitattributes`에 `*.enc -text`를 추가합니다.
- push하면 원본 옆에 `<파일>.enc`가 생깁니다. 이 파일을 커밋하세요.
- SOPS가 그대로 복원하지 못하는 파일(여러 줄 dotenv 값, YAML 주석·앵커)은 자동으로 `binary` 형식으로 암호화되고 `.envsync.config`의 `formats`에 기록됩니다. 이때는 `.envsync.config`도 함께 커밋해야 하고(push가 알려 줍니다), git diff에 키 이름이 보이지 않습니다.
- envsync는 레포의 `.sops.yaml`과 격리된 자체 설정으로 sops를 실행하므로, 레포의 creation rule이 envsync 파일에 영향을 주지 않습니다.

</details>

## 명령어

```
envsync [옵션] <명령>
```

| 명령 | 설명 |
|---|---|
| `init` | 레포에서 envsync를 시작합니다. `--encrypt`는 sops 모드, `--repo <owner/repo>`는 origin remote가 없을 때 레포 이름을 직접 지정합니다. |
| `push` | 로컬 파일을 Bitwarden(sops 모드는 `.enc`)에 올립니다. 올리기 전에 바뀐 키 이름을 보여 주고 확인을 받습니다. |
| `pull` | Bitwarden에서 파일을 받습니다. 이 PC에서 고친 파일은 건너뜁니다. |
| `status` | 파일별 동기화 상태를 보여 줍니다. |
| `add <file>` | 관리할 파일을 추가합니다. |
| `remove <file>` | 관리 목록에서 파일을 뺍니다. Bitwarden 항목과 `.gitignore`는 그대로 둡니다. |
| `doctor [--no-attachment] [--no-clipboard]` | 실제 계정과 도구로 bw 로그인·동기화, 프리미엄 첨부(7000바이트 초과 파일), Secrets Manager(bws), 클립보드가 되는지 한 번에 점검하고, 실패하면 원인과 해결 방법을 보여 줍니다. 첨부 점검은 `envsync` 폴더에 임시 항목을 만들었다가 바로 영구 삭제하고, Windows·macOS 클립보드 점검은 클립보드를 잠깐 바꿨다가 원래 텍스트로 되돌립니다. |
| `run [-e NAME=<참조>]... [--env-file <file>]... -- <명령>` | `envsync:<프로젝트>:<키>` 참조를 값으로 바꿔 명령을 실행하고, 출력에 나온 값은 `***`로 가립니다. [비밀값 참조](#비밀값-참조-envsync프로젝트키)를 보세요. |
| `secret set <참조> [--clipboard \| --placeholder]` | 비밀값을 프로젝트의 `@secrets` 항목에 저장합니다. 기본은 화면에 표시하지 않고 입력받습니다. |
| `secret ls [프로젝트]` | 프로젝트별 키 이름을 봅니다(값은 보여 주지 않음). `BWS_ACCESS_TOKEN`이 있으면 Secrets Manager의 프로젝트를 봅니다. |
| `secret import <프로젝트> <file>` | `KEY=값` 파일의 값을 `@secrets` 항목으로 옮깁니다. 원본은 지우지 않습니다. |
| `secret rm <참조>` | `@secrets` 항목에서 키를 지웁니다. 확인을 받고, 비대화형이면 `--yes`가 필요합니다. 레포 파일(`.env` 등)에 있는 키는 지우지 않습니다. |
| `unlock [--ttl 8h] [--export [--no-store]] [--shell ...]` | 마스터 비밀번호를 한 번 묻고, 세션을 OS 보안 저장소에 만료 시각(기본 8시간, 최대 7일)과 함께 저장합니다. 그동안 이 PC의 다른 터미널과 이미 실행 중인 Claude Code에서도 비밀번호를 묻지 않습니다. 터미널에서 입력을 받을 수 없으면(Claude Code의 `! envsync unlock` 등) 비밀번호 입력 창을 띄웁니다. `--export`를 붙여 출력을 셸이 실행하면(`eval "$(envsync unlock --export)"`, PowerShell: `envsync unlock --export \| Invoke-Expression`) 그 셸에 `BW_SESSION`도 설정하고, `--no-store`를 더하면 저장하지 않고 그 셸에만 둡니다. [세션 저장](#세션-저장-envsync-unlock)을 보세요. |
| `lock [--shell ...]` | 저장된 세션을 지우고 `bw lock`으로 세션 토큰을 무효로 만듭니다(이 PC의 모든 터미널에 적용). `BW_SESSION`을 지우는 줄도 출력합니다(`eval "$(envsync lock)"`). |

| 옵션 | 설명 |
|---|---|
| `--yes` | 확인 없이 진행합니다. |
| `--json` | stdout에 JSON 한 줄만 출력합니다(사람용 메시지는 stderr). 비밀번호나 확인을 묻지 않습니다. |
| `--force` | `push`: 충돌 검사 없이 덮어씁니다. `pull`: 로컬 파일을 `<파일>.envsync-backup`으로 백업한 뒤 덮어씁니다. |

<details>
<summary><code>status</code> 결과 읽는 법</summary>

| 상태 | 뜻 |
|---|---|
| `synced` | 로컬과 원격이 같습니다. |
| `local-changed` | 이 PC에서만 바뀌었습니다. `push`하세요. |
| `remote-changed` | 원격에서만 바뀌었습니다. `pull`하세요. |
| `conflict` | 양쪽 다 바뀌었습니다. [문제 해결](#conflict--pull_skipped)을 보세요. |
| `differs` | 동기화 기록이 없는데 내용이 다릅니다. |
| `local-only` | 아직 한 번도 push하지 않았습니다. |
| `remote-only` | 로컬 파일이 없습니다. `pull`하세요. |
| `missing` | 로컬과 원격 모두 없습니다. |

</details>

<details>
<summary><code>--force</code> 상세 동작</summary>

- `pull --force`에서 이전 백업과 내용이 다르면 `<파일>.envsync-backup-<YYYYMMDDHHmmss>`로 새 백업을 남깁니다.
- 마지막 동기화 이후 로컬을 고치지 않은 파일은 `--force` 없이도, 또 `--force`여도 백업 없이 그대로 갱신됩니다(잃을 로컬 변경이 없으므로).

</details>

## 문제 해결

오류가 나면 envsync는 `오류:`와 `힌트:` 줄로 원인과 해결 방법을 알려 줍니다. 자세한 정보가 필요하면 `ENVSYNC_DEBUG=1`을 설정하고 다시 실행하세요.

무엇이 문제인지 모르겠으면 먼저 `envsync doctor`를 실행하세요. 항목별로 ✓(통과), !(경고), ✗(실패), -(건너뜀)과 함께 오류 코드와 해결 방법을 보여 줍니다. 실패가 있으면 첫 실패의 오류 코드에 맞는 종료 코드로 끝납니다.

#### 보관함이 잠겨 있음 (`VAULT_LOCKED`, `NOT_LOGGED_IN`)

`NOT_LOGGED_IN`이면 먼저 `bw login`을 하세요. 잠겨 있다면 아무 터미널에서나 한 번 잠금을 풀어 두세요. 다른 창에서 실행해도 되고, 이미 실행 중인 Claude Code를 다시 시작할 필요도 없습니다.

```bash
envsync unlock          # 비밀번호를 한 번 묻고 8시간 동안 이 PC의 모든 터미널에서 사용
! envsync unlock        # Claude Code 안에서: 비밀번호 입력 창이 뜹니다
envsync lock            # 끝나면 잠금
```

#### 세션 저장 (`envsync unlock`)

`envsync unlock`은 Bitwarden 세션 토큰을 아래 위치에 만료 시각과 함께 저장합니다. `BW_SESSION`이 없거나 오래된 envsync 명령은 여기서 세션을 읽습니다.

| OS | 저장 위치 |
|---|---|
| Windows | DPAPI(현재 사용자)로 암호화한 `%LOCALAPPDATA%\envsync\bw-session.dpapi` |
| macOS | 로그인 키체인의 `envsync` / `bw-session` 항목 |
| Linux | `$XDG_RUNTIME_DIR/envsync/bw-session` (권한 0600, 로그아웃하면 사라짐). `XDG_RUNTIME_DIR`이 없으면 저장하지 않으니 `eval "$(envsync unlock --export --no-store)"`를 쓰세요. |

알아 둘 점:

- **같은 사용자 계정으로 도는 프로그램은 만료 전까지 이 토큰으로 보관함 전체를 열 수 있습니다.** DPAPI와 키체인은 다른 사용자 계정과 디스크 도난은 막지만, 내 계정으로 도는 프로그램은 막지 못합니다. 이것이 싫으면 `eval "$(envsync unlock --export --no-store)"`로 그 셸에만 두세요.
- 기간은 `--ttl 30m`처럼 줄일 수 있습니다. `envsync lock`(또는 `bw lock`)을 하면 저장된 토큰도 바로 쓸 수 없게 됩니다.
- `envsync run`으로 실행한 명령과 그 자식은 저장된 세션을 쓰지 않습니다(`ENVSYNC_NO_STORED_SESSION=1`).
- envsync는 저장된 토큰을 출력하지 않습니다. `envsync unlock`은 `--export`를 붙였을 때만 토큰을 출력하고, 그때도 비밀번호를 새로 받았거나 그 셸에 이미 유효한 `BW_SESSION`이 있을 때만 출력합니다. `! envsync unlock`처럼 출력이 대화에 남는 곳에서는 `--export`를 쓰지 마세요.
- 비밀번호 입력 창: Windows는 Windows PowerShell의 창, macOS는 시스템 대화상자, Linux는 `zenity`나 `kdialog`(화면이 있을 때)를 씁니다. 비밀번호는 창 프로그램의 출력 파이프로만 받아 `bw`에 환경변수로 넘깁니다(명령 인자, 파일, 로그에 남지 않음). 5분이 지나거나 취소하면 `VAULT_LOCKED`로 끝납니다. SSH 접속이거나 화면이 없거나 `ENVSYNC_NO_GUI=1`이면 창을 띄우지 않습니다. 창은 `envsync unlock`만 띄웁니다(`push`, `run` 등은 띄우지 않음).
- Windows는 envsync 명령마다 저장된 세션을 풀려고 PowerShell을 한 번 실행합니다(1초 미만).

#### `CONFLICT` / `PULL_SKIPPED`

- **`CONFLICT`** (push): 마지막 동기화 이후 다른 PC에서 원격을 바꿨습니다. `envsync pull`로 먼저 받아 확인한 뒤 다시 push하세요. 로컬이 맞다고 확신할 때만 `envsync push --force`를 쓰세요.
- **`PULL_SKIPPED`** (pull): 이 PC에서 고친 파일(또는 새 클론처럼 동기화 기록이 없는 파일)이 원격과 달라 건너뛰었습니다. 출력에서 어떤 키가 다른지 확인하고, 원격으로 덮어써도 되면 `envsync pull --force`를 실행하세요.

#### `PREMIUM_REQUIRED`

vault 모드는 7000바이트를 넘는 파일을 Bitwarden 첨부파일로 저장하는데, 개인 보관함의 첨부파일은 프리미엄 전용입니다. 프리미엄이 없으면 sops 모드를 쓰세요(`.envsync.config`를 지우고 `envsync init --encrypt`).

오래된 계정은 `bw`가 "You must update your encryption key"로 실패할 수 있습니다(`BW_ERROR`). 웹 보관함에서 암호화 키를 업데이트한 뒤 다시 시도하세요.

#### UTF-8이 아닌 파일 (`UNSUPPORTED_FILE`)

vault 모드는 UTF-8 텍스트만 저장합니다. Windows PowerShell 5.1의 `>` 리디렉션은 UTF-16으로 저장하니, 편집기에서 UTF-8로 다시 저장하거나 sops 모드를 쓰세요.

#### `.enc` 복호화 실패 (`SOPS_ERROR`)

다른 PC에서 push가 `binary` 형식으로 바꾼 `.envsync.config`를 커밋하지 않았을 수 있습니다. pull은 `binary`로 한 번 더 시도하고 경고합니다. 그래도 실패하면 `.envsync.config`가 `.enc`와 함께 커밋되었는지, Bitwarden의 age 키가 이 레포의 키인지 확인하세요.

#### 이미 git에 커밋된 `.env`

`init`/`add`가 경고하면 추적만 해제하세요(파일은 남습니다). 이미 git 이력에 들어간 비밀값은 키를 교체해야 안전합니다.

```bash
git rm --cached backend/.env
```

## AI 에이전트에서 쓰기

Claude Code용 스킬이 [`skills/`](skills)에 들어 있습니다.

```bash
npx skills add gys316/env-manager --skill 'envsync*' -a claude-code -g
```

| 스킬 | 언제 쓰나 |
|---|---|
| `envsync` | `.env`/YAML 파일 동기화(설치, init, push, pull) |
| `envsync-secret-ref` | 채팅에 `envsync:<프로젝트>:<키>` 참조가 나오거나 작업에 키가 필요할 때 `envsync run`으로 씀 |
| `envsync-secret-new` | 아직 없는 키를 사용자가 채팅을 거치지 않고 직접 등록하게 함 |
| `envsync-migrate` | 기존 `.env`나 따로 모아 둔 키 파일을 envsync로 옮김 |

- `-g`는 사용자 전체(`~/.claude/skills`)에 설치하고, 빼면 현재 프로젝트의 `.claude/skills`에 설치합니다.
- 업데이트는 `npx skills update`, 제거는 `npx skills remove 'envsync*'`입니다.
- `npx skills`를 쓸 수 없으면 `skills/<이름>` 폴더를 `~/.claude/skills/<이름>`로 복사해도 됩니다.

에이전트는 마스터 비밀번호나 세션 토큰을 받지 않습니다. 에이전트가 잠겨 있다고 하면 Claude Code 입력창에서 `! envsync unlock`을 실행하거나(비밀번호 입력 창이 뜹니다) 다른 터미널에서 `envsync unlock`을 실행한 뒤 다시 시켜 주세요. Claude Code를 다시 시작할 필요는 없습니다.

스킬은 항상 `--json`으로 실행하고, 비밀값 파일 내용은 읽거나 출력하지 않으며, `push` / `pull --force` / `--yes`는 변경 요약(키 이름)을 보여 주고 승인을 받은 뒤에만 실행합니다.

### 비밀값 참조 (envsync:프로젝트:키)

에이전트에게 비밀번호나 API 키가 필요할 때 값을 채팅에 붙여넣지 말고 참조만 알려 주세요.

```
envsync:myapp:OPENAI_API_KEY               # 프로젝트 myapp의 OPENAI_API_KEY
envsync:gys316/app:backend/.env:DB_URL     # 파일까지 지정
```

- 프로젝트는 레포 이름(`owner/repo`), `/` 뒤의 짧은 이름, 또는 레포와 상관없는 이름(`openai` 등)입니다.
- 키는 그 프로젝트의 Bitwarden 항목들에서 찾습니다. envsync로 올린 레포의 `.env` 파일(KEY=값 형식만, YAML 제외)과 `secret set`/`secret import`로 저장한 `@secrets` 항목입니다. 같은 키가 여러 파일에 서로 다른 값으로 있으면 `AMBIGUOUS_REF`로 멈추니 파일까지 적으세요.

**쓰기**: 에이전트는 값을 읽지 않고 `envsync run`으로 명령에만 넣습니다.

```bash
envsync run -e OPENAI_API_KEY=envsync:myapp:OPENAI_API_KEY -- npm test
envsync run -e envsync:myapp:OPENAI_API_KEY -- python script.py   # 변수 이름 = 키 이름
envsync run --env-file .env.refs -- npm run dev                     # 참조만 담은 파일(커밋 가능)
envsync run -- curl -H "Authorization: Bearer envsync:myapp:TOKEN" https://api.example.com
```

명령의 옵션이 envsync 옵션으로 읽히지 않도록 명령은 `--` 뒤에 씁니다. 자식 프로세스의 stdout/stderr에 값이 그대로 나오면 `***`로 가립니다(4자 미만 값은 가리지 않음). 자식에게는 `BW_SESSION`을 넘기지 않습니다. 가리기는 실수로 값이 출력되는 것을 막을 뿐, 값을 변형해 출력하는 명령까지 막지는 못합니다. 에이전트 쪽 규칙은 `envsync-secret-ref` 스킬에 있습니다. `run`은 실행한 명령의 종료 코드를 그대로 돌려주고, envsync 자체 오류이면 stderr에 `[envsync] 오류(<코드>)` 줄이 나옵니다.

**새 키 등록**: 값은 사용자가 직접 넣습니다.

```bash
envsync secret set envsync:myapp:OPENAI_API_KEY               # 화면에 표시하지 않고 입력
envsync secret set envsync:myapp:OPENAI_API_KEY --clipboard   # 클립보드에서 읽기(에이전트가 실행해도 값이 보이지 않음)
envsync secret set envsync:myapp:OPENAI_API_KEY --placeholder # 빈 자리만 만들고 Bitwarden 앱에서 붙여넣기
envsync secret ls myapp                                       # 키 이름 확인
envsync secret rm envsync:myapp:OPENAI_API_KEY                # 키 지우기(확인 후)
```

이미 다른 값이 있으면 덮어쓰기 전에 확인합니다(`--json`에서는 `CONFIRMATION_REQUIRED`, 승인 후 `--yes`).

**기존 키 파일 옮기기**: `envsync secret import myapp ./keys.env`는 `KEY=값` 파일의 키를 `@secrets`로 옮깁니다. 키 이름을 보여 주고 확인받으며, 원본 파일은 직접 지우세요.

참조를 개인 보관함에서 풀려면 Bitwarden 잠금이 풀려 있어야 하므로(`BW_SESSION`), 기본으로는 사용자 PC에서 도는 세션에서만 동작합니다. 클라우드 세션이나 CI에서는 아래의 Secrets Manager를 쓰세요.

### 클라우드·CI에서 쓰기 (Bitwarden Secrets Manager)

Claude Code 클라우드 세션처럼 사용자 PC가 아닌 곳에서는 개인 보관함을 열 수 없습니다(마스터 비밀번호를 그곳에 둘 수도 없고요). 이럴 때는 [Bitwarden Secrets Manager](https://bitwarden.com/products/secrets-manager/)의 **머신 계정** 토큰 하나만 환경변수 `BWS_ACCESS_TOKEN`으로 두면, 같은 `envsync:<프로젝트>:<키>` 참조를 공식 CLI `bws`로 풉니다.

- 토큰은 머신 계정에 권한을 준 프로젝트만 읽을 수 있습니다. 새어 나가도 그 프로젝트의 키만 노출되고, 웹 앱에서 바로 폐기할 수 있습니다.
- envsync는 토큰을 명령줄이 아닌 환경변수로만 `bws`에 넘기고, `envsync run`의 자식 프로세스에는 `BWS_ACCESS_TOKEN`을 넘기지 않습니다.
- `secret set`/`secret import`/`secret rm`도 Secrets Manager에 씁니다. 머신 계정에 그 프로젝트의 *읽기, 쓰기* 권한이 있어야 하고(읽기 권한만 있으면 `BW_ERROR`), 프로젝트는 웹 앱에서 미리 만들어 둬야 합니다(envsync가 만들지 않음).
- `bws`는 값을 명령줄 인자로만 받습니다. 그래서 `secret set`/`import`가 `bws`를 실행하는 짧은 동안 같은 PC의 다른 사용자가 프로세스 목록에서 값을 볼 수 있습니다. 혼자 쓰는 클라우드 컨테이너나 CI에서는 문제가 되지 않지만, 여러 사람이 쓰는 서버에서는 웹 앱에서 등록하세요.

**1. Secrets Manager 준비** (Bitwarden 웹 앱, 한 번만)

1. Bitwarden 조직을 만들고 Secrets Manager를 켭니다(개인용 무료 플랜이 있습니다).
2. **프로젝트**를 만듭니다. 이름이 참조의 프로젝트 자리입니다. 예: `myapp`이면 `envsync:myapp:<키>`. 레포 이름(`gys316/app`)으로 만들면 `envsync:app:<키>`처럼 짧은 이름으로도 찾습니다.
3. 그 프로젝트에 **비밀값**을 추가합니다. 비밀값 이름(Name)이 키입니다. 예: `OPENAI_API_KEY`.
4. **머신 계정**을 만들고 그 프로젝트에 *읽기* 권한(값도 envsync로 등록하려면 *읽기, 쓰기*)을 준 뒤 **액세스 토큰**을 발급합니다. 토큰은 한 번만 보이니 바로 다음 단계에 넣으세요.

**2. 클라우드 환경 설정** (Claude Code on the web의 환경 설정)

- 환경 변수: `BWS_ACCESS_TOKEN=<발급한 토큰>`. EU 서버를 쓰면 `BWS_SERVER_URL=https://vault.bitwarden.eu`도 넣습니다. 토큰을 채팅에 붙여넣지 마세요.
- 네트워크: 허용 도메인에 `identity.bitwarden.com`, `api.bitwarden.com`을 추가합니다(EU: `identity.bitwarden.eu`, `api.bitwarden.eu`). 빠지면 `BW_ERROR`(서버에 연결하지 못함)가 납니다.
- 설정 스크립트로 `bws`와 envsync를 설치합니다. `github.com`과 npm은 기본 허용 목록에 있습니다.

```bash
BWS_VERSION=2.1.0   # https://github.com/bitwarden/sdk-sm/releases
curl -fsSL -o /tmp/bws.zip "https://github.com/bitwarden/sdk-sm/releases/download/bws-v${BWS_VERSION}/bws-x86_64-unknown-linux-gnu-${BWS_VERSION}.zip"
unzip -o /tmp/bws.zip bws -d /usr/local/bin && chmod +x /usr/local/bin/bws
npm i -g https://github.com/gys316/env-manager/archive/refs/heads/main.tar.gz
```

**3. 쓰기**: PC에서와 똑같습니다.

```bash
envsync secret ls --json                              # 토큰으로 읽을 수 있는 프로젝트와 키 이름
envsync run -e envsync:myapp:OPENAI_API_KEY -- npm test
envsync secret set envsync:myapp:NEW_KEY --placeholder --json   # 빈 비밀값을 만들고 웹 앱에서 값 붙여넣기
```

- 백엔드 선택: `ENVSYNC_SECRETS_BACKEND`(`bw` 또는 `bws`)가 있으면 그대로, 없으면 `BWS_ACCESS_TOKEN`이 있을 때 `bws`, 아니면 개인 보관함(`bw`)을 씁니다. PC에 둘 다 있으면서 개인 보관함을 쓰려면 `ENVSYNC_SECRETS_BACKEND=bw`.
- Secrets Manager에는 파일이 없으므로 `envsync:<프로젝트>:<파일>:<키>`의 파일 자리는 무시합니다. 같은 프로젝트에 같은 이름의 비밀값이 여럿이고 값이 다르면 `AMBIGUOUS_REF`입니다.
- 프로젝트 이름 찾기 순서: 정확히 같은 이름 → 참조가 `owner/repo`이면 `repo`와 같은 이름 → `/<이름>`으로 끝나는 이름.
- 토큰이 틀렸거나 폐기되었으면 `NOT_LOGGED_IN`(exit 3), `bws`가 없으면 `MISSING_DEPENDENCY`(exit 7)입니다.

## 레퍼런스

<details>
<summary>종료 코드</summary>

스크립트나 CI에서 결과를 판단할 때 씁니다. `--json` 출력의 `error.code`에도 같은 코드가 들어갑니다.

| exit | code | 의미 |
|---|---|---|
| 0 | | 성공 |
| 1 | `UNEXPECTED` | 예상하지 못한 오류 |
| 2 | `NOT_INITIALIZED` / `USAGE` / `NOT_GIT_REPO` / `ALREADY_INITIALIZED` / `UNSUPPORTED_FILE` | 설정 없음, 사용법 오류 |
| 3 | `NOT_LOGGED_IN` | `bw login` 필요(bws: 토큰이 없거나 틀림) |
| 4 | `VAULT_LOCKED` | 잠겨 있고 비대화형이라 잠금을 풀 수 없음 |
| 5 | `CONFLICT` | 원격이 마지막 동기화 이후 바뀌었거나, 기준 없이 내용이 다름 |
| 6 | `PULL_SKIPPED` | 로컬에서 고친(또는 동기화 기록이 없는) 파일이 원격과 달라 건너뜀 |
| 7 | `MISSING_DEPENDENCY` | `bw`/`bws`/`sops`가 없거나 sops 버전이 3.9 미만 |
| 8 | `CONFIRMATION_REQUIRED` | 비대화형인데 `--yes` 없이 확인이 필요한 작업 |
| 9 | `PREMIUM_REQUIRED` / `DUPLICATE_ITEM` / `BW_ERROR` / `SOPS_ERROR` | 저장소 쪽 오류 (`NOTE_TOO_LARGE`는 이전 버전에서만 나옴) |
| 10 | `SECRET_NOT_FOUND` / `SECRET_EMPTY` / `AMBIGUOUS_REF` | 참조한 비밀값이 없음, 값이 비어 있음, 참조가 여러 값과 맞음 |

</details>

<details>
<summary>Bitwarden 저장 구조</summary>

- `envsync` 폴더 아래에 보안 노트(Secure Note)로 저장합니다.
- 항목 이름: `envsync:<owner>/<repo>:<파일경로>` (예: `envsync:me/app:backend/.env`)
- sops 모드의 개인키: `envsync:<owner>/<repo>:age-key`
- `secret set`/`secret import`로 저장한 비밀값: `envsync:<프로젝트>:@secrets` (`KEY="값"` 줄). 프로젝트가 이미 Bitwarden에 있는 레포와 맞으면 그 레포 이름(`owner/repo`)을 씁니다.
- 7000바이트(UTF-8)를 넘는 파일은 같은 항목의 첨부파일로 올리고, 노트 본문에는 `envsync:attachment {"v":1,"id":…,"sha256":…,"size":…}` 한 줄만 둡니다. 받을 때 해시를 확인하며, 파일이 다시 작아지면 노트 본문으로 돌아가고 첨부는 지웁니다.
- 이름이 완전히 일치하는 항목만 찾고, 같은 이름이 둘 이상이면 `DUPLICATE_ITEM`으로 멈춥니다.
- 동기화 상태(해시와 원격 버전만, 값은 없음)는 `<git-dir>/envsync/state.json`에 저장합니다.

</details>

## 개발

```bash
git clone https://github.com/gys316/env-manager && cd env-manager
npm install
npm test
npm run build
```

- `src/`를 고친 뒤에는 `npm run build`로 `dist/`를 다시 만들어 함께 커밋하세요. GitHub tarball로 설치할 때는 빌드하지 않고 커밋된 `dist/`를 그대로 씁니다(CI가 `dist/`가 최신인지 검사합니다).
- 커밋 제목은 `feat:` `fix:` 같은 [Conventional Commits](https://www.conventionalcommits.org/ko/) 형식으로 씁니다. `main`의 CI가 통과하면 CI가 이 제목으로 버전을 올리고 태그와 GitHub Release를 만듭니다. 자세한 규칙은 [CONTRIBUTING.md](CONTRIBUTING.md)를 보세요.
