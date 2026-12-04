<div align="center">

# oh-my-agentmemory

**opencode 에이전트가 [agentmemory](https://github.com/rohitg00/agentmemory)를 실제로 쓰게 만드세요.**

`agentmemory-capture.ts`의 동반 플러그인. 캡처는 이미 잘 됩니다 —
이 플러그인은 에이전트가 **능동적으로 메모리에 쓰게** 강제합니다.

[![license](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![npm](https://img.shields.io/npm/v/oh-my-agentmemory?color=CB3837)](https://www.npmjs.com/package/oh-my-agentmemory)
[![CI](https://github.com/dev-hann/oh-my-agentmemory/actions/workflows/ci.yml/badge.svg)](https://github.com/dev-hann/oh-my-agentmemory/actions/workflows/ci.yml)
[![opencode](https://img.shields.io/badge/opencode-%E2%89%A51.14-6E56CF.svg)](https://opencode.ai)
[![agentmemory](https://img.shields.io/badge/agentmemory-%E2%89%A50.9.28-FF6B35.svg)](https://github.com/rohitg00/agentmemory)
[![hooks](https://img.shields.io/badge/hooks-6-9333EA.svg)](#어떻게-동작하나)

[English](./README.md) · 한국어

</div>

---

## 왜 필요한가

agentmemory는 **54개의 MCP 도구**와 튼튼한 자동 캡처 플러그인
(`agentmemory-capture.ts`)을 제공합니다. 세션이 기록되고, 시맨틱 메모리가
생성되고, 인사이트가 추출됩니다. **읽기 쪽은 잘 작동합니다.**

하지만 **쓰기 쪽이 멈춰 있습니다**:

- 에이전트가 스스로 `memory_save`를 거의 부르지 않습니다
- pinned slots(`persona`, `project_context`, `user_preferences`, `tool_guidelines`)이
  몇 주 동안 비어 있습니다
- `memory_lesson_save`는 거의 호출되지 않습니다
- `memory_crystallize`는 한 번도 발동하지 않습니다
- 사용자가 "이거 기억해"라고 말해도 에이전트는 "네"라고만 하고 저장하지 않습니다

`rules/memory.md` 정책 파일을 작성할 수 있지만 LLM이 무시할 수 있습니다.
이 플러그인은 그 정책을 모델이 절대 놓칠 수 없는 **매 턴 directive**로
바꿉니다 — caveman 모드 강화와 동일한 패턴을 메모리 위생에 적용합니다.

### 사용 전 / 후

| 지표 (세션당) | oh-my-agentmemory 없음 | oh-my-agentmemory 있음 |
|---|---|---|
| 채워진 pinned slots | 4개 중 0개 | **4개 중 4개** (session.created에서 자동 부트스트램) |
| `memory_save` 호출 | 0 | **1–3** (매 턴 directive 강화) |
| `memory_lesson_save` 호출 | 0 | **2–5** (파일 히스토리에서 자동 캡처) |
| `memory_crystallize` 호출 | 0 | **가끔** (done 액션 ≥3일 때 제안) |
| "이거 기억해" 실제 저장 | ~30% | **~90%** (키워드 감지 → directive) |

수치는 예시입니다 — 실제 향상은 세션 형태에 따라 다릅니다. `learning` hook
(자동 lesson)이 가장 큰 기여자이며, `enforcement` directive가 명시적
`memory_save` 호출의 가장 큰 매개자입니다.

---

## 어떻게 동작하나

여섯 개의 훅이 쓰기 쪽의 한 조각씩을 담당합니다. 각각 짧은 **목적 이름**을
가지며 `OH_AM_DISABLE`에서 사용됩니다. 모두 `agentmemory-capture.ts`와
공존합니다 (capture.ts는 passive 관측을 계속 수행).

```mermaid
flowchart LR
    subgraph OC[opencode 이벤트]
        SC[session.created]
        CM[chat.message]
        ST[system.transform<br/>매 LLM 턴]
        SI[session.status idle]
        FE[file.edited]
        TU[todo.updated]
    end

    subgraph OH[oh-my-agentmemory]
        INIT[init<br/>빈 slots 부트스트랩]
        INTENT[intent<br/>키워드 감지]
        ENF[enforcement<br/>매 턴 directive]
        ARCH[archive<br/>crystal 제안]
        LEARN[learning<br/>히스토리 기반 자동 lesson]
        BRIDGE[bridge<br/>todo → action]
    end

    subgraph AM[agentmemory HTTP API]
        SLOTS[slot / replace]
        OBSERVE[observe]
        LESSON[lesson / save]
        ACT[action / create]
    end

    SC --> INIT --> SLOTS
    CM --> INTENT --> OBSERVE
    ST --> ENF
    SI --> ARCH --> OBSERVE
    FE --> LEARN --> LESSON
    TU --> BRIDGE --> ACT
    INTENT -.대기 중인 의도.-> ENF
    ARCH -.플래그.-> ENF
    INIT -.캐시 무효화.-> ENF
    BRIDGE -.done 액션 수.-> ARCH
```

| 훅 (opencode 이벤트) | 목적 | 하는 일 |
|---|---|---|
| `experimental.chat.system.transform` | **enforcement** | 매 턴 `output.system[]`에 정책 directive push. 헤더 + recall 규칙 + write 규칙 + crystal 규칙 + 상태 플래그(빈 slot, 대기 키워드, done 액션 수). 핫 패스는 HTTP-free를 위해 세션 단위로 캐싱. |
| `event: session.created` | **init** | slot 목록을 조회해 네 개 핵심 pinned slot 중 빈 것을 찾고, cwd 기반 프로젝트 매핑으로 템플릿을 채웁니다. `oh_am_bootstrap` observation 기록. |
| `chat.message` | **intent** | 사용자 텍스트를 이중 언어 패턴으로 매칭: "remember", "save this", "don't forget", "기억해", "저장해", "잊어". 매칭을 다음 directive에 큐잉. |
| `event: session.status` (idle) | **archive** | done 액션이 ≥3개면 `oh_am_crystal_candidate` observation 기록. 다음 directive가 후보 ID를 LLM에 노출. |
| `event: file.edited` | **learning** | 파일 히스토리를 가져와 에러 신호(`error`, `fail`, `bug`, `에러`, `실패`, …)를 찾습니다. 편집이 너무 작거나 에러 패턴이 없으면 스킵, `lesson_recall`로 중복 확인 후 `lesson/save` 호출. 파일당 5분 히스토리 캐시 + 60초 디바운스. |
| `event: todo.updated` | **bridge** | 우선순위 높은(`priority ≥ 7`) `todowrite` 항목을 agentmemory action으로 브리지 (tags: `from-todo`). medium/low는 세션 로컬에 유지. 완료된 고우선순위 action은 archive 훅의 crystal 임계값에 반영. |

### directive 예시 (LLM이 매 턴 보는 것)

```text
AGENTMEMORY POLICY ACTIVE. Use agentmemory MCP tools proactively.
Rules below override default behavior.
---
## Recall
• 과거 맥락이 필요하면 (최근 작업, 결정, 이전 버그)? memory_recall이나
  memory_smart_search를 파일 탐색보다 먼저 호출.
• Pinned slots(persona, project_context, user_preferences, tool_guidelines,
  pending_items, guidance)은 매 턴 자동 주입됨 — 다시 recall하지 말 것.
• 단순 작업(단일 파일 읽기, 산술, grep)은 memory 호출 스킵.
## Write
• 아키텍처 또는 자명하지 않은 기술 결정 후 memory_save 호출 (결정과 concepts 포함).
• 효과적/비효과적 접근 방식을 발견하면 memory_lesson_save 호출.
• 프로젝트 구조 / 빌드 파이프라인 / 새 모듈 추가? project_context에 memory_slot_replace.
• 미완료 작업이나 후속 작업을 약속? pending_items에 memory_slot_replace.
• 세션이 끝나는데 미련이 남음? guidance slot에 다음 세션 조언 작성.
• 이번 턴에 실제 memory_* 도구 호출 없이 "메모리 갱신했다"고 보고하지 말 것.
## Crystal
• done 상태 액션이 3개 이상? memory_recall로 기존 crystal 확인 후 memory_crystallize.
• done이 3개 미만이거나 순수 탐색 세션이면 crystalize 스킵.

[STATE] Pinned slots empty: project_context, user_preferences. session.created
부트스트랩이 놓쳤다면, 세션 종료 전에 memory_slot_replace로 채울 것.

[USER INTENT] User said: save:"remember this". 이번 턴에 매칭되는 memory_* 도구로
실행할 것.
---
Pinned slots은 이미 컨텍스트에 있음 — 다시 recall 금지. 이번 턴에 실제 도구 호출 없이
memory_*를 불렀다고 보고하면 거짓 보고 (금지).
```

규칙을 조정하려면 `src/core/policy.ts`를 편집하세요. directive는 데이터에서
자동으로 재구성됩니다 — 문자열 수작업 불필요.

---

## 설치

### 1. 사전 요구사항

- [opencode](https://opencode.ai) `≥1.14` (`experimental.chat.system.transform` 훅 제공)
- `http://localhost:3111`에서 실행 중인 [agentmemory](https://github.com/rohitg00/agentmemory) 서버:
  ```bash
  npx @agentmemory/agentmemory
  ```
- [Bun](https://bun.sh)은 소스 설치 시에만 필요 (npm 플러그인은 opencode가 런타임 내장)

### 2. 플러그인 등록 (capture.ts와 병존)

`~/.config/opencode/opencode.json`의 `plugin` 배열에 `oh-my-agentmemory` 추가 —
opencode가 시작 시 npm에서 자동 설치합니다:

```json
{
  "plugin": [
    "./plugins/agentmemory-capture.ts",
    "oh-my-agentmemory"
  ]
}
```

`agentmemory-capture.ts`는 제거하지 마세요 — 이 플러그인은 **쓰기 전용**이며
capture.ts의 관측이 계속되어야 합니다.

### 3. (선택) 슬래시 명령 설치

```bash
mkdir -p ~/.config/opencode/commands
for f in am-recall am-save am-bootstrap am-status; do
  curl -fsSL "https://raw.githubusercontent.com/dev-hann/oh-my-agentmemory/main/src/adapters/opencode/commands/${f}.md" \
       -o ~/.config/opencode/commands/${f}.md
done
```

### 4. (선택) 설정 파일 생성

기본값으로 바로 동작합니다 (localhost agentmemory, auto 모드). 영구 설정을
원하면 — 원격 서버, 커스텀 프로젝트 맵, 헬스체크 튜닝 —
`~/.config/opencode/oh-am.jsonc`를 생성:

```jsonc
// 전체 주석 달린 레퍼런스에서 시작:
// https://github.com/dev-hann/oh-my-agentmemory/blob/main/examples/oh-am.full.jsonc
```

전체 스키마는 [설정](#설정) 섹션 참고.

### 5. opencode 재시작

`/am-status`로 확인 — pinned slots이 채워져 있어야 합니다.

<details>
<summary><b>소스에서 설치 (개발용)</b></summary>

```bash
git clone https://github.com/dev-hann/oh-my-agentmemory.git ~/Documents/oh-my-agentmemory
cd ~/Documents/oh-my-agentmemory && bun install
ln -sfn ~/Documents/oh-my-agentmemory/src/adapters/opencode \
        ~/.config/opencode/plugins/oh-my-agentmemory
```

이후 `opencode.json`에 npm 패키지명 대신
`"./plugins/oh-my-agentmemory/plugin.ts"`를 등록하세요.

</details>

---

## jcode 지원

동일한 쓰기 측 강제 기능이 [jcode](https://github.com/1jehuang/jcode)의 라이프사이클 훅으로 동작합니다 — opencode 불필요.

### 사전 요구사항

- [설정 가능한 오버레이 파일](https://github.com/1jehuang/jcode/pull/1802)이 병합된 [jcode](https://github.com/1jehuang/jcode) (v0.96+, `jcode version`으로 확인)
- [Bun](https://bun.sh)
- `npm i -g oh-my-agentmemory @agentmemory/mcp` (어댑터 스크립트 + agentmemory MCP 바이너리)
- 실행 중인 agentmemory 서버 (기본 `http://localhost:3111`)

### 설치

```bash
npm i -g oh-my-agentmemory          # 또는: bun i -g oh-my-agentmemory
scripts/install-jcode.sh            # 설치 / 업데이트 (멱등)
scripts/install-jcode.sh --remove   # 제거
```

설치 스크립트는 전역 설치된 npm 패키지를 우선 사용하고, 없으면 레포 로컬 소스로 폴백합니다 (개발 모드).

설치 스크립트는 기존 `[hooks]` / `[prompt]` 설정을 **덮어쓰지 않고 배열에 병합**합니다. 다른 도구의 scalar 값은 값 보존하며 배열로 승격됩니다.

설치되는 것:

- `~/.jcode/plugins/oh-am/`의 훅 entry + feedback 스크립트
- `~/.jcode/config.toml` 라이프사이클 훅 (`[hooks]` 배열 값): `session_start` → init, `post_tool` → learning + bridge, `turn_end` → archive, `session_end` → cleanup, `post_tool_feedback` → 스로틀 리마인더
- `~/.jcode/overlays/oh-am.md` 정책 오버레이, `[prompt] overlay_files`에 등록
- `~/.jcode/mcp.json`의 agentmemory MCP 서버 (전역 `agentmemory-mcp` 바이너리 — 세션 시작 시 npx 없음)
- 없으면 기본값의 `~/.jcode/oh-am.jsonc` (없을 시 opencode 설정으로 폴백)

### 확인

원샷 세션을 실행하고 agentmemory( jcode 내장 메모리가 아님)에 기록되는지 확인:

```bash
jcode run "테스트: 'oh-am-verify-marker' 결정을 agentmemory에 저장해줘."
curl -s localhost:3111/agentmemory/search -X POST \
  -H 'Content-Type: application/json' \
  -d '{"query":"oh-am-verify-marker"}' | grep oh-am-verify-marker
```

훅을 직접 실행해 볼 수도 있습니다:

```bash
OH_AM_DEBUG=1 \
JCODE_HOOK_EVENT=session_start \
JCODE_HOOK_SESSION_ID=manual-check \
JCODE_HOOK_CWD="$PWD" \
bun ~/.jcode/plugins/oh-am/src/adapters/jcode/jcode-entry.ts
```

### 문제 해결

- **훅이 안 돌아가나요?** `~/.jcode/config.toml` `[hooks]`에 oh-am 5개 항목이 있는지 확인 후, 위 수동 명령으로 stderr를 확인하세요.
- **잘못된 메모리에 저장되나요?** 오버레이 정책이 agentmemory MCP 서버를 명시합니다. `~/.jcode/mcp.json`에 등록돼 있는지, 서버가 응답하는지 확인하세요 (`curl localhost:3111/agentmemory/health`).
- **서버가 죽어있나요?** 훅은 fail-open 설계라 세션을 절대 느리게 하거나 망가뜨리지 않습니다. `OH_AM_DEBUG=1`로 스킵 로그를 볼 수 있습니다.
- **기존 훅이 덮어써졌나요?** 덮어쓰지 않습니다 — 배열에 병합됩니다. 한 파일에 `[hooks]` 섹션이 중복되어 있으면 마지막 섹션에 병합됨에 유의하세요.

### opencode 어댑터와의 차이

`intent` (사용자 프롬프트 키워드 감지)는 jcode에 메시지별 훅이 없어 오버레이 정책에 위임되고, `enforcement`는 매 턴 system-prompt transform 대신 오버레이 + 스로틀된 `post_tool_feedback` 리마인더로 처리됩니다.

---

## 슬래시 명령

| 명령 | 동작 |
|---|---|
| `/am-recall <쿼리>` | `memory_recall`로 과거 관측 + lessons 검색 |
| `/am-save <텍스트>` | `memory_save`로 통찰을 장기 메모리에 저장 |
| `/am-bootstrap` | 지금 당장 빈 slots 재부트스트랩 (cwd 프로젝트 감지가 틀렸을 때 사용) |
| `/am-status` | slot 채움 상태 + 최근 세션 + 최신 lessons + crystal 후보 표시 |

---

## 설정

세 계층, 우선순위 높은 순:

1. **프로세스 환경 변수** (일회성 실행 / CI에서 모든 것을 오버라이드)
2. **`~/.config/opencode/oh-am.jsonc`** (영구 설정, JSONC = 주석 허용)
3. **빌트인 기본값** (`src/core/config-types.ts` 참고)

### 환경 변수 (일회성 오버라이드)

| 변수 | 기본값 | 효과 |
|---|---|---|
| `AGENTMEMORY_URL` | `http://localhost:3111` | agentmemory 서버 기본 URL |
| `AGENTMEMORY_SECRET` | `""` | 서버 인증 활성화 시 Bearer 토큰 |
| `OH_AM_MODE` | `auto` | `auto` \| `full` \| `mcp-only` |
| `OH_AM_DISABLE` | `""` | 비활성화할 목적 이름들: `enforcement`, `init`, `intent`, `archive`, `learning` |
| `OH_AM_COMPACTION` | `0` | `1`로 설정하면 해당 실행만 관찰 컴팩션 강제 켜기 (아래 "관찰 컴팩션" 참고) |
| `OH_AM_COMPACTION_DELETE` | — | `off`면 삭제만 멈추는 비상 정지 (리포트는 계속 기록). 아래 "관찰 컴팩션" 참고 |
| `OH_AM_DEBUG` | `0` | `1`로 설정하면 stderr 상세 로깅 |

예: `OH_AM_DEBUG=1 OH_AM_DISABLE=learning opencode`

### 설정 파일 (영구)

`~/.config/opencode/oh-am.jsonc` 작성:

```jsonc
{
  // agentmemory 서버
  "url": "http://localhost:3111",
  "secret": "",

  // 운영 모드: "auto" | "full" | "mcp-only"
  "mode": "auto",

  // 비활성화할 목적 이름
  "disabled": ["learning"],

  // 빌트인 프로젝트 맵을 코드 수정 없이 확장 (항상 앞에 추가)
  "projectMap": [
    {
      "match": "my-new-project",
      "projectId": "mnp",
      "displayName": "My New Project",
      "stack": ["Go", "Postgres"]
    }
  ],

  // 플러그인 init 시 헬스체크
  "healthCheckOnBoot": true,
  "healthCheckTimeoutMs": 2000,
  "healthCheckFatal": false,

  // 스테일 세션 GC (agentmemory 기록만; 아래 "스테일 세션 GC" 참고)
  "sessionGc": {
    "enabled": true,
    "maxAgeDays": 7
  },

  // 관찰 컴팩션 (아래 "관찰 컴팩션" 참고)
  "compaction": {
    "enabled": false,
    "importanceGuard": 2,
    "timeoutMs": 60000,
    "llm": {
      "baseUrl": "https://api.z.ai/api/coding/paas/v4",
      "model": "glm-5.3-flash",
      "apiKey": ""
    }
  },

  // stderr 상세 로깅
  "debug": false
}
```

모든 필드가 문서화된 전체 참조: [`examples/oh-am.full.jsonc`](./examples/oh-am.full.jsonc).

### MCP-only 모드

`"mode": "mcp-only"` 설정 (또는 `OH_AM_MODE=mcp-only`) — `agentmemory-capture.ts`
없이 실행할 때. 예: Cursor, Claude Desktop, 또는 공유 agentmemory 인스턴스를
조회만 하는 두 번째 머신.

이 모드에서는:

- **`learning`**과 **`archive`** 훅이 완전히 스킵 (capture.ts가 없으면 데이터
  소스 — file history, done actions — 가 비어있으므로)
- **`enforcement`** directive에 자동 캡처가 안 된다는 강화 배너 추가, 쓰기
  책임이 전적으로 LLM으로 이동

자동 감지 (`"mode": "auto"`)는 첫 session.created 시 agentmemory 서버를
probe; 최근 세션들이 평균 5개 미만의 observation을 가지면 `mcp-only`로
전환. probe를 건너뛰려면 명시적으로 설정.

### 헬스체크

기본적으로 플러그인 init 시 `${url}/agentmemory/health`로 GET 핑.

- 기본 (`healthCheckFatal: false`): 경고 로그 후 계속 실행 (훅들은
  HTTP 호출을 조용히 실패)
- `healthCheckFatal: true`: 훅을 반환하지 않아 사실상 비활성

### 스테일 세션 GC

`"sessionGc": { "enabled": true, "maxAgeDays": 7 }` — 플러그인 부팅 시
1회 스윕으로, `maxAgeDays`일 이상 업데이트 없이 `active`로 남아 있는
agentmemory 세션을 종료 처리한다. agentmemory 장부 정리일 뿐 — 디스크의
opencode 채팅 세션은 전혀 건드리지 않는다. 이후 종료된 세션으로 프롬프트가
도착하면(오래된 대화를 재개한 경우) 다음 프롬프트에서 기록이 자동으로
재활성화된다. 스윕이 세션을 종료한 경우 TUI 토스트로 개수를 표시한다
(headless 실행 등 TUI가 없으면 조용히 건너뛴다).

### 관찰 컴팩션

`"compaction": { "enabled": true }` — 세션이 idle이 되면 2층 필터로 관찰을
정리한다.

**1층 — 구조 룰 (모델 미사용).** 빈 관찰(title·narrative 모두 없음,
5분 인리치먼트 그레이스 경과분)과 라이프사이클 텔레메트리 타입
(`config_loaded`, `llm_params`, `step_finish`)은 판정 LLM 호출 없이 즉시
드랍. 3,274관찰 벤치마크에서 노이즈의 ~85%가 여기서 식별됐다.

**2층 — LLM 판정.** 나머지는 `compaction.llm`에 설정한
OpenAI-compatible chat completions 엔드포인트로 keep/drop 판정.
40관찰씩 배치로, 동시성 2로 호출한다:

- **keep** 조건: 판정 LLM이 keep **또는** `importance >= 2`
- 판정 에러·파싱 실패·모르는 id는 전부 keep 처리(fail-open).
  429/5xx/네트워크 에러는 1회 재시도한다
- 기본 타깃은 z.ai 코딩 플랜(`glm-5.3-flash`). 요청에는
  `thinking: {type: "disabled"}`을 고정 — GLM-5.x는 기본이 thinking이라
  분류 작업치고 지연·토큰이 크게 늘어난다
- 이 판정기가 대체한 로컬
  [jevos](https://github.com/feder-cr/jev) 서버는 상시 ~4GB를 잡아먹어
  0.4.0에서 제거됐다

**삭제 실행.** 드랍 판정은 감사로그가 남는 agentmemory forget 라우트로
실제 삭제되고, 리포트에 `deletedAt`이 찍히며, 세션 요약이 재생성돼
삭제된 노이즈를 더 참조하지 않는다. 드랍 판정에는 내용 스냅샷
(title + ~500자 발췌)이 함께 저장돼 사후 감사·수동 재주입이 가능하다.
가드(`importance >= 2`) 판정은 절대 삭제되지 않고, 삭제 실패 시
다음 실행(idle 또는 GC 스윕)에서 재시도된다.

**스테일 세션 GC 연동.** 부팅 시 스윕이 idle 훅이 놓친 세션(크래시·
방치)에 같은 파이프라인을 돌린다(리포트 있는 세션은 스킵) — 과거
노이즈가 시간이 지나며 자동 정리된다.

**제어:**

- 삭제는 컴팩션 활성 시 항상 실행 — 별도 설정 토글 없음
- `OH_AM_COMPACTION_DELETE=off` — 삭제만 멈추는 비상 정지 (리포트는 계속
  기록). 판정까지 끄려면 `compaction.enabled: false`
- `OH_AM_COMPACTION=1` — 설정 수정 없이 한 번만 켜기
- `OH_AM_LLM_API_KEY` env가 `compaction.llm.apiKey`보다 우선
- 판정 LLM에 전혀 접근할 수 없으면 컴팩션 단계를 건너뛰어(1층 포함)
  기존 파이프라인에 영향 없음 — 기존과 동일한 스킵 동작
- 리포트 위치: `~/.local/share/oh-am/compaction/<sessionId>.json`

---

## 아키텍처

헥사고날 (ports & adapters). `core/` 계층은 I/O가 전혀 없는 순수 TypeScript로,
단위 테스트가 쉽고 다른 에이전트로의 포팅도 쉽습니다.

```
oh-my-agentmemory/
├── src/
│   ├── core/                       # agent 무관, 순수 TS, I/O 없음
│   │   ├── directives.ts           # buildDirective(ctx) → string
│   │   ├── bootstrap.ts            # SLOT_TEMPLATES + detectProject(cwd)
│   │   ├── keywords.ts             # 패턴 로더 + matchKeywords()
│   │   ├── lessons.ts              # buildLessonFromFileHistory() → LessonCandidate
│   │   ├── policy.ts               # rules/memory.md를 데이터로 인코딩
│   │   ├── config-types.ts         # OhAmConfig + ResolvedConfig 타입
│   │   └── types.ts                # 공유 타입
│   │
│   ├── data/                       # locale별 키워드 / 신호 데이터
│   │   ├── keywords.ts             # save / forget / recall 패턴 (locale별)
│   │   └── error-signals.ts        # 에러 키워드 (locale별, lessons 필터)
│   │
│   └── adapters/
│       └── opencode/               # 현재; claude-code/codex는 추후
│           ├── plugin.ts           # 단일 진입점, 모든 훅 등록
│           ├── client.ts           # agentmemory HTTP 래퍼
│           ├── hooks/
│           │   ├── system-transform.ts   # enforcement
│           │   ├── session-created.ts    # init
│           │   ├── chat-message.ts       # intent
│           │   ├── session-idle.ts       # archive
│           │   └── file-edited.ts        # learning
│           └── commands/
│               ├── am-recall.md
│               ├── am-save.md
│               ├── am-bootstrap.md
│               └── am-status.md
│
└── tests/
    └── core/                       # 35 단위 테스트 (네트워크 없음)
        ├── directives.test.ts
        ├── keywords.test.ts
        └── bootstrap.test.ts
```

### 향후 다른 에이전트

`adapters/claude-code/`와 `adapters/codex/`는 `core/`를 수정 없이 재사용합니다 —
훅 glue만 다릅니다. 헥사고널 분리가 포팅 비용을 "에이전트당 어댑터 파일 하나"로
줄여줍니다.

---

## 테스트

```bash
bun install
bun run test            # vitest, 72 테스트, ~350ms
bun run typecheck       # tsc --noEmit, strict 모드
```

모든 테스트는 `core/`와 JSONC config 계층을 대상으로 합니다 — 순수 함수,
결정론적, 네트워크 없음. 어댑터 동작은 실행 중인 agentmemory 서버 대상으로
수동 검증합니다.

---

## 비교

| | 내장 (CLAUDE.md / rules/) | `agentmemory-capture.ts` | **oh-my-agentmemory** |
|---|---|---|---|
| 계층 | 정적 정책 파일 | 플러그인 (읽기 쪽) | **플러그인 (쓰기 쪽)** |
| 관측 캡처 | 아니오 | 예 (22+ 훅) | 아니오 (capture.ts가 수행) |
| LLM이 `memory_save` 부르게 강제 | 명예 시스템 | 아니오 | **예 (매 턴 directive)** |
| 빈 slots 채움 | 아니오 | 아니오 | **예 (cwd 기반 부트스트랩)** |
| "이거 기억해" / "remember"에 반응 | 아니오 | 아니오 | **예 (키워드 감지)** |
| 버그 히스토리에서 자동 lesson 저장 | 아니오 | 아니오 | **예 (file.edited 훅)** |
| `memory_crystallize` 제안 | 아니오 | 아니오 | **예 (idle + done ≥3)** |
| 설정 파일 | 해당 없음 | 환경변수만 | **`oh-am.jsonc` (JSONC) + 환경변수** |
| 프로필 (다중 인스턴스 전환) | 해당 없음 | 아니오 | 아니오 |
| MCP-only 모드 분기 | 해당 없음 | 아니오 | **예 (자동 감지 또는 명시)** |
| init 시 헬스체크 | 해당 없음 | 아니오 | **예 (선택적 자가 비활성)** |
| 클라우드 의존성 | 없음 | 없음 | 없음 |
| 비용 | $0 | $0 | $0 |

이 플러그인은 capture.ts와 **보완적**이지 경쟁적이지 않습니다. 둘 중 하나를
끄면 루프의 절반을 잃습니다.

### vs opencode-supermemory

[opencode-supermemory](https://github.com/supermemoryai/opencode-supermemory)는
클라우드 호스팅 메모리, Notion/Drive 연동, 자동 사용자 프로필, 원라인 설치를
원할 때 올바른 선택입니다.

oh-my-agentmemory는 다음 경우에 올바른 선택입니다:

- 이미 agentmemory를 로컬에서 실행 중이고 50+ 세션의 데이터에 투자했음
- 모두 자체 호스팅으로 유지하고 싶음 (클라우드 없음, API 키 없음)
- supermemory의 3개 대신 agentmemory의 54-MCP-도구 표면(slots, lessons, crystals,
  actions, insights, 통합 파이프라인)이 필요함
- "자동 API 추출"보다 "directive 강화"를 선호

두 플러그인은 다른 메모리 시스템에 push하므로 공존할 수 있습니다.

---

## 문제 해결

<details>
<summary><b>directive가 시스템 프롬프트에 나타나지 않음</b></summary>

1. 플러그인 로드 확인: `OH_AM_DEBUG=1` (또는 config의 `debug: true`)로 opencode 로그에서 `[oh-am] plugin loaded` 확인
2. `opencode.json`에 두 항목(capture.ts AND oh-my-am/plugin.ts)이 모두 있는지 확인
3. 심볼릭 링크 대상 존재 확인: `ls -la ~/.config/opencode/plugins/oh-my-agentmemory/plugin.ts`
4. agentmemory 서버 동작 확인: `curl http://localhost:3111/agentmemory/health`
   — 또는 config에 `"healthCheckOnBoot": true, "healthCheckFatal": false` 설정 시 init 경고 확인
5. `enforcement`가 비활성화되어 있지 않은지 확인 — env `OH_AM_DISABLE=enforcement` 또는
   config의 `"disabled": ["enforcement"]`

</details>

<details>
<summary><b>session.created 이후에도 slots이 비어 있음</b></summary>

1. `/am-bootstrap`을 실행해 강제 재부트스트랩 및 제안 내용 확인
2. `OH_AM_DEBUG=1` (또는 config의 `debug: true`)로 `[oh-am] bootstrap filled N/N slots` 로그 확인
3. 감지가 잘못된 프로젝트를 고르면:
   - `src/core/bootstrap.ts`의 `PROJECT_MAP`에 cwd 추가, 또는
   - `~/.config/opencode/oh-am.jsonc`의 `projectMap`에 항목 추가 (코드 수정 불필요)
4. `init` hook이 비활성화되어 있을 수 있음 — env `OH_AM_DISABLE=init` 또는
   config의 `"disabled": ["init"]`

</details>

<details>
<summary><b>lesson이 너무 많이 저장됨 (learning 잡음)</b></summary>

`learning` hook은 기본적으로 보수적입니다 — 파일 히스토리의 에러 신호 AND 의미 있는
편집 크기가 모두 필요합니다. 그래도 시끄러우면:

1. 일시 비활성화:
   - 환경변수: `OH_AM_DISABLE=learning opencode`
   - config: `oh-am.jsonc`에 `"disabled": ["learning"]`
2. `src/core/lessons.ts`에서 필터 조정:
   - `MIN_EDIT_LINES` 올리기 (기본 5)
   - 테스트 파일이나 생성 코드를 스킵하는 제외 패턴 추가
   - `src/data/error-signals.ts`에서 에러 키워드 확장/축소

</details>

<details>
<summary><b>directive가 너무 장황 / 토큰 예산에 악영향</b></summary>

directive 본문은 약 600 토큰입니다. 줄이려면:

1. `src/core/policy.ts` 편집 — 규칙 텍스트 단축 (또는 `RECALL_POLICY` /
   `WRITE_POLICY` / `CRYSTAL_POLICY`에서 항목 제거로 섹션 통째로 드롭)
2. 또는 `system-transform.ts`에서 `buildDirective(ctx, { compact: true })` 호출 —
   규칙 본문을 드롭하고 상태/키워드 라인만 유지

</details>

<details>
<summary><b>caveman 또는 다른 플러그인과 충돌</b></summary>

opencode는 모든 플러그인의 훅을 순차적으로 실행합니다. 여러 플러그인이
`output.system[]`에 push할 수 있으며 충돌 없음 — caveman은 자신의 강화 라인을,
oh-my-am은 자신의 directive를 push하며 둘 다 LLM에 도달합니다.

</details>

---

## 개발

```bash
git clone https://github.com/dev-hann/oh-my-agentmemory.git
cd oh-my-agentmemory
bun install
bun run test         # 35 단위 테스트
bun run typecheck    # strict TS
```

`core/` 계층은 I/O가 없어 모든 함수를 격리해서 테스트할 수 있습니다.
어댑터 테스트는 agentmemory 서버가 실행 중이어야 합니다.

### 로드맵

- **Skill 계층** — `using-agentmemory` opencode Skill (관련 있을 때 opencode가 자동
  로드, directive보다 강제성 큼)
- **Claude Code 어댑터** — `adapters/claude-code/` (`.claude/settings.json` 훅 스크립트가
  `core/`를 호출)
- **Codex 어댑터** — `adapters/codex/` (Codex 훅 포맷)

기여 환영. 범위 논의를 위해 먼저 이슈를 여세요.

## 릴리즈

npm 배포는 **오직 GitHub Actions**(`.github/workflows/publish.yml`)로만
이루어진다 — 로컬에서 `npm publish` 금지. OIDC 트러스티드 퍼블리싱이라
npm 토큰은 어디에도 필요 없다.

워크플로 트리거는 **태그 푸시뿐**(`v*`). `main`에 푸시하는 것만으로는
아무 일도 일어나지 않는다 — CI(테스트)만 돌 뿐 배포는 없다.

```bash
# 1. package.json의 "version"을 올린다
# 2. CHANGELOG.md에 릴리스 섹션을 추가한다
# 3. 둘 다 main에 커밋하고 푸시
git checkout main
git add package.json CHANGELOG.md
git commit -m "chore(release): vX.Y.Z"
git push origin main

# 4. 태그 생성 및 푸시 — 이게 Publish 워크플로를 트리거한다
git tag vX.Y.Z main
git push origin vX.Y.Z
```

검증: Actions에서 **Publish** 워크플로가 성공했는지 확인 후
`npm view oh-my-agentmemory version`으로 새 버전 확인.

---

## 제거

```bash
# opencode.json의 plugin[]에서 "oh-my-agentmemory" 제거
rm -rf ~/.cache/opencode/node_modules/oh-my-agentmemory
rm ~/.config/opencode/commands/am-{recall,save,bootstrap,status}.md
```

agentmemory 데이터는 그대로 유지 — directive 플러그인만 제거됩니다.

---

## 라이선스

[MIT](./LICENSE) © dev-hann

## 감사

- [agentmemory](https://github.com/rohitg00/agentmemory) — 이 플러그인이 구동하는 메모리 엔진
- [agentmemory-capture.ts](https://github.com/rohitg00/agentmemory/blob/main/plugin/opencode/agentmemory-capture.ts) — 이 플러그인이 보완하는 정규 관측 플러그인
- [opencode-supermemory](https://github.com/supermemoryai/opencode-supermemory) — 키워드 감지 및 reasoned-recall directive 패턴의 참고 구현
- [caveman](https://github.com/JuliusBrussee/caveman) — 매 턴 system.transform 강화의 참고 구현
