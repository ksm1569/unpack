---
name: visual
description: 개념 · 저장소 · 코드 · 설계 문서 · 프로토타입을 설명하는 HTML 파일 하나를 만든다. 정적 그림(다이어그램 · 흐름도)과, 단계 넘기기 · 클릭해 펼치기 · 값 바꾸기가 되는 interactive HTML 둘 다. '이 개념 그림으로 보여줘', '이 저장소 구조 시각화해줘', '이 코드 흐름 다이어그램으로', '이 ERD 관계 그림으로', '이 코드 실행을 interactive로 한 단계씩 보여줘' 같은 부탁에 쓴다. 작업이 끝난 뒤 바뀐 화면 스크린샷과 사람이 확인할 곳을 정리하는 일은 look 스킬을 쓰고, 데이터 차트나 서비스 화면 · UI를 만드는 일에는 쓰지 않는다.
---

# visual — 설명을 HTML 한 장으로

## 순서

1. **내용 먼저.** [설명하는 방식](${CLAUDE_PLUGIN_ROOT}/shared/explain.md)을 따른다. 이 대화에 잡아 둔 설명이 없으면 대상에 맞는 스킬의 다룰 거리로 먼저 잡는다: [개념](${CLAUDE_PLUGIN_ROOT}/skills/concept/SKILL.md) · [저장소](${CLAUDE_PLUGIN_ROOT}/skills/repo/SKILL.md) · [코드](${CLAUDE_PLUGIN_ROOT}/skills/code/SKILL.md) · [설계 문서](${CLAUDE_PLUGIN_ROOT}/skills/design/SKILL.md) · [프로토타입](${CLAUDE_PLUGIN_ROOT}/skills/proto/SKILL.md). 채팅에 긴 글로 다시 쓰지는 않는다.
2. **모양 고르기.** 'interactive', '클릭', '단계별로 넘겨', '직접 만져' 중 하나라도 있으면 [interactive](${CLAUDE_SKILL_DIR}/interactive.md), 없으면 [정적](${CLAUDE_SKILL_DIR}/static.md).
3. **기본 틀 채우기.** [기본 틀](${CLAUDE_SKILL_DIR}/assets/base.html)을 복사해 DATA(JSON)와 `renderView`를, 조작이 있으면 `setupControls`도 채운다.
4. **저장 → 글꼴 넣기 → 검사 → 열기.** 아래 규칙대로.
5. **알리기.** 채팅에는 파일 경로, 무엇부터 보면 되는지 한두 줄, 확인하지 못한 것만 쓴다.

## DATA와 이스케이프

- DATA는 `<script type="application/json" id="data">` 안의 JSON이다. JS 객체나 템플릿 리터럴로 바꾸지 않는다.
- JSON 문자열 안의 `<`는 모두 `\u003c`로 쓴다. 그래야 코드나 HTML을 담아도 페이지가 깨지지 않는다.
- DATA에는 원문을 넣는다. HTML 문자열을 만드는 자리에서는 출처와 상관없이 모든 문자열에 `esc()`를 건다.
- sections · steps · questions는 일반 텍스트만 쓴다. 줄바꿈은 `\n`.
- 링크는 `https:` 주소만 만든다.
- 색은 틀의 CSS 변수만 쓴다. 그래야 라이트 · 다크가 함께 맞는다.
- 외부 CDN · 웹 글꼴 · 외부 이미지를 쓰지 않는다. 본문 글꼴 SUIT는 저장한 뒤 `embed-font.mjs`가 파일 안에 넣는다.
- 인라인 SVG는 줄이거나 늘리지 않는다. `viewBox` 폭은 960 이하로 잡고 `width` · `height`에 viewBox와 같은 값을 적는다. CSS로 `width: 100%`를 주지 않는다. 그림이 줄어들면 작은 글자가 흐려진다.
- 그림 안 글자는 12px 이상으로 쓴다. 보조 글자도 12 아래로 내리지 않는다.

## 저장 · 검사 · 열기

- 위치 · 이름: 사용자가 정하지 않으면 [설명하는 방식](${CLAUDE_PLUGIN_ROOT}/shared/explain.md)의 '남기기'를 따른다. 폴더는 `unpack/visual/`, 확장자는 `.html`이다. HTML을 남겼으면 같은 설명의 `.md`는 따로 남기지 않는다.
- 저장은 파일 쓰기 도구로 한다(UTF-8). 셸 리다이렉션(`>`, `Set-Content`)으로 쓰지 않는다.
- 글꼴 넣기: `node "${CLAUDE_SKILL_DIR}/assets/embed-font.mjs" "<파일>"`. 플러그인에 든 SUIT를 맨 끝 `<style id="font">`에 넣는다(약 0.8MB). 여러 번 돌려도 하나만 남는다. 글꼴 데이터가 긴 한 줄이라, 고칠 때 그 줄은 읽거나 건드리지 않는다.
- 검사: `node "${CLAUDE_SKILL_DIR}/assets/check.mjs" "<파일>"`. JSON · 스크립트 문법 · 외부 자원을 본다. 실패하면 고치고 다시 돌린다.
- 열기(경로는 따옴표로): PowerShell `Start-Process "<파일>"`, cmd · Git Bash `start "" "<파일>"`, macOS `open "<파일>"`, Linux `xdg-open "<파일>"`.

## 화면 확인

- 브라우저 도구(Playwright MCP 등)가 있으면 열어서 콘솔 에러가 없는지 보고, 조작을 하나씩 눌러 본다. `file://`이 막히면 저장 폴더에서 `python -m http.server`나 `npx http-server`로 띄워 `http://localhost`로 열고, 다 보면 서버를 끈다.
- 브라우저 도구가 없으면 화면 동작은 확인하지 못했다고 알린다.
