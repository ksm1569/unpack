---
name: look
description: 작업이 끝난 뒤 사람이 눈으로 확인하고 판단할 곳(전·후 스크린샷 비교, 디테일 확대 크롭, 상태별 캡처 갤러리, 완료 기준과 검증 근거, 미확인 항목, 확인 체크 및 피드백 복사)을 오프라인 HTML 파일 한 장으로 뽑아 준다. '/unpack:look', '작업 결과 정리해줘', '볼 것 뽑아줘', '내가 확인할 곳 스크린샷으로 보여줘', '마무리 리포트 HTML로 만들어줘' 같은 부탁에 쓴다. 개념 · 저장소 · 코드의 원리를 다이어그램이나 단계별 그림으로 풀어 설명하는 일은 visual, 코드 자체의 동작 설명은 code 스킬을 쓴다.
---

# look — 작업 뒤 사람이 볼 것을 HTML 한 장으로

작업 과정이 아니라 **끝난 결과를 검수하고 다음 판단을 내릴 사람**에게 보여 주는 한 장이다.
사람이 눈으로 보고 결정할 것만 맨 위에 두고, 실행 로그와 코드 근거는 아래에 접어 둔다.
글과 풀어 쓴 코드의 원칙은 [설명하는 방식](${CLAUDE_PLUGIN_ROOT}/shared/explain.md)을 따른다.

## 순서

1. **바뀐 것과 검증 사실 모으기.**
   - 이 대화에서 고친 내역, `git status --short`, `git diff HEAD`(비어 있으면 `git show HEAD`), 또는 사용자가 지정한 커밋 · PR을 읽는다.
   - 실제로 돌린 검사(테스트 · 타입 검사 · 빌드 · 실행 확인)와 아직 돌리지 못한 것을 가른다. 밖에 닿지 않는 빠른 단위 테스트나 정적 검사를 아직 안 돌렸으면 먼저 돌려 실제 결과를 얻는다. 돌려 보지 않은 것을 통과(`pass`)로 적지 않는다.
2. **스크린샷 모으기 · 찍기.** 아래 '스크린샷 규칙'을 따른다.
3. **기본 틀 채우기.** [기본 틀](${CLAUDE_SKILL_DIR}/assets/base.html)을 복사해 `<script type="application/json" id="data">` 안의 JSON만 채운다. 틀의 스타일과 실행 스크립트는 건드리지 않는다.
4. **저장 → 임베드 → 검사 → 열기.** 아래 규칙대로 이미지와 SUIT 글꼴을 파일 안에 박아 넣고 검사한 뒤 연다.
5. **알리기.** 채팅에 리포트 본문을 길게 되풀이하지 않는다. 저장 경로, 먼저 봐야 할 항목 한두 줄, 확인하지 못한 것, 그리고 페이지 하단 **'에이전트에게 보낼 피드백 복사'** 버튼으로 체크 결과와 수정 메모를 바로 붙여넣을 수 있다는 안내 한 줄만 적는다.

## 스크린샷 규칙

- **기존 캡처가 있을 때:** 이 대화나 작업 폴더에 이미 찍어 둔 스크린샷(전 · 후 캡처, 테스트 결과 이미지)이 있으면 함께 쓴다.
- **화면을 바꿨고 브라우저 도구가 있을 때:** Playwright MCP · `playwright-cli` · 내장 브라우저 도구 등으로 실제 화면을 열어 찍는다.
  - 이미 떠 있는 로컬 서버나 HTML 파일이 있으면 그 주소를 쓴다. 없으면 `127.0.0.1`에만 로컬 서버를 잠시 띄워 찍고, 다 찍으면 바로 끈다. 외부 서버로 쓰기 요청을 보내는 버튼은 누르지 않는다.
  - 임시 캡처는 `unpack/look/.tmp-shots/` 아래에 저장한다. 사용자 이름 · 호스트 이름 · 다른 프로젝트 탭이 드러나지 않게 **대상 화면이나 바뀐 패널만 크롭**해서 찍는다.
  - 변경 성격에 맞춰 세 가지 모양 가운데 고른다:
    1. **전 · 후 대조(`compare`):** 고치기 전 이미지가 있거나 이전 상태와 나란히 재현할 수 있을 때. 같은 화면 폭 · 테마 · 데이터 상태로 맞춘다.
    2. **디테일 확대 크롭(`crop`):** 간격 · 테두리 · 배지 · 줄바꿈처럼 전체 화면에서는 작아서 잘 안 보이는 변경일 때. 바뀐 요소만 요소 단위로 잘라(`2x` · `3x` 등) 나란히 놓는다.
    3. **단일 캡처(`shot`) + 추가 갤러리(`gallery`):** 대표 화면은 `looks` 카드로 두고, 빈 목록 · 오류 · 다크 모드 · 좁은 폭 같은 상태별 보조 캡처는 `gallery`(16:10 썸네일)에 넣는다.
- **화면이 없는 작업이거나 브라우저 도구가 없을 때:**
  - 조용히 비워 두지 않고 **`DATA.noScreenshot`에 구체적인 사유를 한 줄로 적는다**(예: `"CLI 출력 변경이라 화면이 없고 아래 입출력 비교로 확인합니다"`, `"브라우저 캡처 도구가 없어 테스트와 코드로만 정리했습니다"`).
  - 비-UI 작업이면 `looks`를 실제 실행 전·후 문자열 대조(`"kind": "io"`, `beforeText` · `afterText`)나 사람이 정할 선택지(`"kind": "decision"`, `options`)로 채운다.
- **base64 직접 작성 금지:** JSON 안의 이미지 자리(`src`, `beforeSrc`, `afterSrc`, `items[].src`, `gallery[].src`)에는 base64 문자열을 직접 쓰지 말고 **로컬 이미지 파일 경로**를 적는다. `embed.mjs`가 읽어서 `data:image/...;base64,...`로 바꾼다.

## DATA 구조

`<script type="application/json" id="data">` 안에 아래 모양으로 채운다. 비어 있는 선택 섹션(`gallery`, `notVerified`, `hardToUndo`, `agentDecided`, `files`)은 빈 배열 `[]`로 두면 화면에서 자동으로 숨겨진다.

```json
{
  "title": "검색어 초기화 시 선택 행 유지",
  "conclusion": "검색어를 지울 때 선택 상태까지 함께 지우던 분기를 제거해 고른 줄과 스크롤 위치가 유지됩니다.",
  "meta": {
    "scope": "화면 · 상태",
    "branch": "fix/search-selection",
    "base": "main",
    "commit": "4f1c9a2",
    "at": "2026-12-09 12:20"
  },
  "stats": { "files": 2, "added": 19, "removed": 7 },
  "brief": {
    "changed": "검색어 변경 효과(useEffect)에서 선택 행 초기화 코드를 빼고, '필터 전체 초기화' 버튼에서만 선택을 비우도록 분리했습니다.",
    "checks": [
      "검색어를 지운 뒤에도 이전에 고른 행의 강조 테두리가 남는지",
      "결과가 0건일 때 빈 목록 안내 문구가 깨지지 않는지"
    ],
    "good": "검색창의 ✕를 눌렀을 때 선택한 행과 스크롤 위치가 그대로 유지되면 정상입니다."
  },
  "noScreenshot": "",
  "looks": [
    {
      "id": "selection-keep",
      "title": "검색어 삭제 전·후 선택 행 유지",
      "look": "3번째 행을 고른 뒤 검색창의 ✕ 버튼을 눌렀을 때 화면입니다.",
      "good": "고친 뒤 화면에서 3번째 행의 파란 선택 표시가 그대로 남아 있어야 합니다.",
      "kind": "compare",
      "beforeLabel": "고치기 전",
      "beforeSrc": "unpack/look/.tmp-shots/before-clear.png",
      "afterLabel": "고친 뒤",
      "afterSrc": "unpack/look/.tmp-shots/after-clear.png",
      "options": []
    }
  ],
  "gallery": [
    {
      "label": "검색 결과 0건 빈 화면",
      "attempt": "",
      "note": "다크 모드 · 390px 폭",
      "src": "unpack/look/.tmp-shots/empty-dark.png"
    }
  ],
  "criteria": [
    {
      "tag": "볼 것",
      "state": "open",
      "text": "검색어 초기화 뒤 선택 행 및 스크롤 유지 화면 확인",
      "summary": "위 전·후 캡처에서 선택 행이 유지되는 것을 찍어 두었습니다.",
      "evidence": ""
    },
    {
      "tag": "검사",
      "state": "pass",
      "text": "단위 테스트 및 타입 검사 통과",
      "summary": "SearchList 테스트 14건 모두 통과했습니다.",
      "evidence": "pnpm test SearchList.test.tsx -> 14 passed\npnpm typecheck -> exit 0"
    }
  ],
  "notVerified": [
    {
      "what": "iOS Safari 실기기 키보드 닫힘 시 스크롤 복원",
      "why": "데스크톱 Chromium 모바일 뷰포트까지만 확인했고 실기기는 연결되어 있지 않습니다."
    }
  ],
  "hardToUndo": [],
  "agentDecided": [
    {
      "what": "선택 행 식별자를 배열 순번에서 항목 id로 변경",
      "why": "검색 전후 목록 길이가 달라져도 같은 항목을 가리키려면 고유 id가 필요합니다."
    }
  ],
  "files": [
    {
      "path": "src/components/SearchList.tsx:84-95",
      "role": "검색어 변경 시 선택 초기화 제거",
      "why": "필터 전체 리셋과 검색어 삭제의 동작 경계가 갈리는 곳이라 의도와 맞는지 봐 둘 파일입니다.",
      "lang": "ts",
      "code": "// 풀어 씀 · src/components/SearchList.tsx:84-95\nfunction handleClearQuery() {\n  setQuery(\"\"); // 검색어만 비우고 선택 행(selectedId)은 그대로 둔다\n}",
      "orig": "const handleClearQuery = () => { setQuery(''); };"
    }
  ]
}
```

### 항목별 작성 기준

- **`brief`(첫머리 3줄 브리핑):** 세 줄을 빠짐없이 채운다 — ① `changed`(무엇이 바뀌었는지), ② `checks`(사람이 눈으로 확인할 2~3가지 배열), ③ `good`(어떻게 보이면 정상인지).
- **`looks`(사람이 볼 것):** 사람이 눈으로 확인하거나 결정을 내려야 하는 항목만 1~4개로 추린다.
  - `kind`는 `"compare"`(`beforeSrc` + `afterSrc`), `"crop"`(`items: [{ label, scale, src, hit }]`), `"shot"`(`src`, `caption`), `"io"`(`beforeText`, `afterText`, `lang`), `"decision"`(`options`) 중 하나다.
  - 사람의 선택이 필요한 항목에는 `options: [{ "label": "선택지", "why": "얻는 것과 대가 한 줄", "recommended": true }]`를 붙인다.
- **`criteria`(완료 기준):**
  - `state`는 `"pass"`(✓ 통과) · `"skipped"`(⤳ 넘김) · `"fail"`(✕ 실패) · `"open"`(○ 사람 확인 대기) 중 하나다.
  - `tag`는 `"볼 것"`(사람 확인) · `"검사"`(테스트 · 빌드 · 린트) · `"검증"`(실제 앱 · 브라우저 실행) · `"리뷰"` · `"CI"` · `"일"` 가운데 고른다.
  - `summary`는 실행 결과의 의미를 쉬운 한국어 한 줄로 적고, 실제 명령과 출력은 `evidence`에 넣어 접어 둔다.
- **`notVerified` · `hardToUndo` · `agentDecided`:**
  - `notVerified`는 확인하지 못한 환경 · 경로와 그 이유다. 접지 않고 바로 보이므로 솔직하게 적는다.
  - `hardToUndo`는 DB 스키마 · 저장 포맷 · 외부 계약 변경처럼 배포 뒤 되돌리기 어려운 것이 있을 때만 채운다.
  - `agentDecided`는 사람에게 묻지 않고 에이전트가 스스로 정하거나 넘어간 세부 결정과 이유다.
- **`files`(주의해서 볼 파일):** 바뀐 모든 파일을 나열하지 않는다. 사람이 코드를 열어 본다면 가장 먼저 봐야 할 핵심 · 위험 지점 1~3개만 골라 [설명하는 방식](${CLAUDE_PLUGIN_ROOT}/shared/explain.md)의 **풀어 쓴 코드**(`code`, 5~15줄, 한국어 주석)와 원본(`orig`)을 담는다.

## 저장 · 임베드 · 검사 · 열기

- **위치 · 이름:** 작업 중인 프로젝트 루트(git 저장소면 최상위, 아니면 현재 폴더)의 `unpack/look/YYYYMMDD-HHmm-<짧은-영문-이름>.html`. 날짜 · 시각은 셸로 확인하고, 같은 이름이 있으면 끝에 `-2`, `-3`을 붙인다.
- **`unpack/.gitignore`:** 없으면 `*` 한 줄로 만든다. 이미 있으면 건드리지 않는다. HTML을 남겼으므로 같은 내용의 `.md`는 따로 만들지 않는다.
- **저장:** 파일 쓰기 도구(UTF-8)로 쓴다. 셸 리다이렉션(`>`, `Set-Content`)으로 쓰지 않는다.
- **이미지 · 글꼴 임베드 및 임시 캡처 정리:**
  ```sh
  node "${CLAUDE_SKILL_DIR}/assets/embed.mjs" "<파일.html>" --clean "unpack/look/.tmp-shots"
  ```
  `DATA` 안의 로컬 이미지 경로를 모두 base64 `data:image/...`로 바꾸고 `<`를 `\u003c`로 이스케이프하며, SUIT 글꼴을 `<style id="font">`에 넣은 뒤 `--clean`으로 지정한 임시 캡처 폴더를 지운다. 임베드 뒤에는 파일이 커지므로 다시 통째로 읽지 않는다.
- **검사:**
  ```sh
  node "${CLAUDE_SKILL_DIR}/assets/check.mjs" "<파일.html>"
  ```
  첫머리 3줄 브리핑, 스크린샷 임베드 및 `noScreenshot` 선언 여부, JSON · 스크립트 문법, 외부 자원 없음, 글꼴 내장을 검사한다. 실패하면 고치고 다시 돌린다.
- **열기(경로는 따옴표로):**
  - Hide 관리 패널 안(`hide checkout show`가 `"ok":true`를 답하는 환경)이면 시스템 오프너 대신 `hide browser open "<파일.html>"`로 연다.
  - 일반 환경이면 PowerShell `Start-Process "<파일.html>"`, cmd · Git Bash `start "" "<파일.html>"`, macOS `open "<파일.html>"`, Linux `xdg-open "<파일.html>"`.
