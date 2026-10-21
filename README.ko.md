# n8n-to-agent-conversion

[English](README.md) | **한국어**

n8n에서 내보낸 워크플로우를 n8n 서버 없이 돌아가는 **Hermes 스킬**로 바꿔 줍니다.

```bash
n8n-to-agent convert my-workflow.json
# → ~/.hermes/skills/my-workflow/SKILL.md + scripts/run.js
```

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

## 왜 만들었나

Hermes 같은 에이전트를 이미 쓰고 있다면, n8n 자동화는 에이전트가 읽고 호출하고 고칠 수 있는 스킬로 두는 편이 낫습니다. 실행 환경이 하나로 줄고, 따로 켜 둘 서버도 없어지기 때문입니다. 하지만 손으로 옮기면 느리고 실수가 잦습니다. 이 CLI는 기계적으로 옮길 수 있는 부분을 처리하고, 옮기지 못한 부분은 빠짐없이 알려 줍니다.

## 동작 방식

```mermaid
flowchart LR
  A[n8n 워크플로우 JSON<br/>파일 또는 n8n API] --> B[파싱 → IR]
  B --> C{결정론 템플릿에<br/>맞는가?}
  C -- 예 --> D[순수 JS, LLM 없음]
  C -- 아니오 --> E[OAuth CLI로 LLM 호출<br/>hermes / claude]
  E --> F[tsc 검사<br/>오류 시 1회 재시도]
  D --> G[스킬 패키징]
  F --> G
  G --> H[~/.hermes/skills/&lt;name&gt;/]
```

- **결정론 우선.** 알림 체인(트리거 → set/IF → Slack/Telegram/HTTP), 직선형 HTTP 체인, `={{ }}` 표현식은 모델이 아니라 코드가 변환합니다. 결과가 매번 같고 비용도 들지 않습니다.
- **나머지만 LLM.** 템플릿으로 처리할 수 없는 부분만 LLM이 맡습니다. 생성된 코드는 `tsc`를 통과해야 합니다. 실패하면 컴파일 오류를 모델에 돌려줘서 한 번 더 시도하고, 그래도 실패하면 `draft/`에 저장합니다.
- **하위 워크플로우.** Execute Workflow 노드는 `workflows/<slug>/run.js`라는 별도 스크립트가 되고, 표준 입출력 JSON으로 호출됩니다. 부모 → 자식 → 손자처럼 몇 단이든 동작하며, 서로를 순환 호출하는 경우는 실행하면 바로 오류를 내는 스텁으로 만듭니다.
- **숨기지 않음.** 스텁으로 남았거나 기능이 축소된 노드는 모두 `warnings.json`에 기록됩니다.

## 빠른 시작

```bash
git clone https://github.com/kims6305-bjk/n8n-to-agent-conversion.git
cd n8n-to-agent-conversion
npm install && npm run build
npm install -g .            # 선택: n8n-to-agent 명령을 PATH에 등록

export LLM_PROVIDER=hermes  # 템플릿이 안 맞을 때만 필요
n8n-to-agent check-llm      # Hermes 로그인으로 짧은 요청 한 번 보내 확인
n8n-to-agent convert workflow.json
```

변환이 끝나면 Hermes 세션을 새로 시작해야 새 스킬이 잡힙니다.

## LLM 연결: API 키 대신 OAuth

이 변환기는 **이미 로그인돼 있는** 에이전트 CLI를 호출합니다. 그래서 쓰고 있는 구독으로 비용이 처리되고, API 키를 어디에도 붙여 넣을 필요가 없습니다.

| `LLM_PROVIDER` | 실행하는 것 | 쓰는 로그인 |
|---|---|---|
| `hermes` (권장) | `hermes --safe-mode chat --oneshot -t todo` | `~/.hermes/config.yaml`의 공급자·모델 |
| `claude` | `claude -p --tools ""` | Claude Code 로그인 |
| `openai` (기존 방식) | OpenAI 호환 HTTP | `LLM_BASE_URL` + `LLM_API_KEY` + `LLM_MODEL` |

**도구 없이 실행합니다.** 프롬프트에는 내가 직접 작성하지 않았을 수도 있는 워크플로우 JSON이 들어갑니다. 그래서 에이전트를 터미널·파일·MCP 도구 없이 실행합니다. 이렇게 하면 프롬프트 인젝션이 숨은 워크플로우가 내 컴퓨터에서 명령을 실행할 수 없습니다. 두 방식 모두 인젝션 시험으로 확인했습니다.

`LLM_MODEL`은 선택이며, 지정하면 `-m` / `--model`로 전달됩니다. `hermes`는 `LLM_HERMES_PROVIDER`로 설정 파일의 공급자를 바꿀 수 있습니다. OAuth 호출은 API를 직접 부르는 것보다 오래 걸려서(실측: 노드 6개짜리 워크플로우 약 90초) 제한 시간을 최소 300초로 잡습니다. 설정 예시는 [`.env.example`](.env.example)에 있습니다.

## 출력

```
~/.hermes/skills/<워크플로우 이름>/
├── SKILL.md                  # name·description 머리말 + 사용법
├── scripts/run.js            # Node.js 20 이상, 외부 의존성 없음
├── workflows/<slug>/run.js   # 하위 워크플로우마다 1개 (있을 때)
├── credentials.example.env   # 인증정보 환경변수 자리표시 (쓸 때)
├── warnings.json             # 스텁·축소된 노드 전부
└── skill-meta.json           # 도구 버전, 워크플로우 지문, 상태
```

| `--target` | 구성 | 기본 위치 |
|---|---|---|
| `hermes` (기본) | `SKILL.md` + `scripts/run.js` | `~/.hermes/skills` |
| `claude-code` | hermes와 같음 | `~/.openclaw/workspace/skills` — `--output-dir`로 지정(예: `.claude/skills`) |
| `openclaw` | `SKILL.md` + `skill.ts` | `~/.openclaw/workspace/skills` |

## CLI

```bash
n8n-to-agent convert <file.json>                  # 내보낸 파일로
n8n-to-agent convert --n8n-url <url> --api-key <key> --workflow-id <id>
n8n-to-agent check-llm                            # LLM 연결 확인
```

| 옵션 | 하는 일 |
|---|---|
| `--workflows-dir <dir>` | Execute Workflow가 참조하는 워크플로우 JSON 폴더 |
| `--target <t>` | `hermes`(기본), `claude-code`, `openclaw` |
| `--output-dir <dir>` | 출력 위치 변경 |
| `--force` | 기존 스킬 덮어쓰기 |
| `--dry-run` | 파싱만: 노드 요약과 경고, LLM 없음 |
| `--inspect` | IR과 실제 LLM 프롬프트를 출력하고 종료 |
| `--debug-bundle` | IR·프롬프트·LLM 원문·tsc 결과를 `debug-bundle/`에 저장 |
| `--verbose` | 프롬프트·응답·tsc 출력을 stderr로 |

환경변수: `N8N_TO_AGENT_FORCE_LLM=1`이면 템플릿을 건너뜁니다. `DEBUG=n8n-to-agent`이면 구조화 로그를 남깁니다.

## 한계

- **실행 전에 검토하세요.** LLM이 만든 코드는 컴파일되더라도 논리가 틀릴 수 있습니다. `warnings.json`을 점검 목록으로 쓰세요.
- **표현식.** 자주 쓰는 `={{ }}` 표현식(`$json`, `$node`, `$('Name')`, `$now`, `$env`)은 해석합니다. 그 밖의 것은 추측하지 않고 경고로 보고합니다.
- **인증정보.** 자리표시만 만듭니다. 실제 값은 직접 `credentials.env`에 넣어야 합니다.
- **노드 지원 범위.** 노드 타입 479개를 매핑했습니다([docs/node-coverage.md](docs/node-coverage.md)). 모르는 커뮤니티 노드는 스텁이 됩니다.
- **공유 상태.** 여러 워크플로우가 상태를 공유해야 하는 하위 워크플로우는 지원하지 않습니다.
- **워크플로우 크기.** 노드가 50개를 넘는 큰 워크플로우는 모델 컨텍스트를 넘을 수 있습니다.
- **웹 UI와 OAuth.** 선택형 UI([`web/`](web/))에서 OAuth 방식은 서버와 같은 컴퓨터에서 페이지를 열 때만 됩니다. 다른 곳에서 호출하면 서버 주인의 로그인을 대신 쓰게 되므로 `403`으로 거부합니다. API 키 방식은 어디서든 쓸 수 있습니다.

## 개발

```bash
npm run typecheck
npm test                  # 289개, 부모 → 중간 → 손자 실제 실행 포함
```

구조 설명은 [docs/architecture.md](docs/architecture.md), 변경 이력은 [CHANGELOG.md](CHANGELOG.md)에 있습니다.

## 출처와 라이선스

[just-claw-it/n8n-to-claw](https://github.com/just-claw-it/n8n-to-claw)(MIT)를 바탕으로 했습니다. 이 포크에서 추가한 것은 다음과 같습니다.

- 결정론 템플릿과 표현식 해석기
- 여러 단으로 중첩되는 하위 워크플로우 패키징
- Hermes 타깃
- OAuth 기반 LLM 연결

[MIT](LICENSE) 라이선스로 배포합니다.
