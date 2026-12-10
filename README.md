# unpack

개념 · 저장소 · 설계문서 · 프로토타입 · AI가 짠 코드를 쉬운 말로 풀어 이해하게 돕는 Claude Code 플러그인.

## 이렇게 나온다

**정적 그림.** "저장 · 보관 관리에서 저장실 · 장비 · 랙 · 용기 · 칸이 어떻게 이루어져 있는지 그림으로 보여줘"

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/static-dark.png">
  <img src="docs/images/static-light.png" alt="보관 위치 다섯 층을 저장실에서 칸까지 왼쪽에서 오른쪽으로 확대해 들어가는 정적 그림">
</picture>

**interactive.** "… interactive로 만들어줘. 단계별로 넘기면서 한 자리를 따라가 보고 싶어"

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/interactive-dark.png">
  <img src="docs/images/interactive-light.png" alt="자원 하나의 자리를 8단계로 넘기며 따라가고, 칸 격자를 눌러 세로 · 가로 값을 확인하는 interactive 화면">
</picture>

실제 업무 시스템의 코드와 DDL을 읽혀서 뽑은 화면이다. 테이블 · 컬럼 · 코드 경로 · 데이터 이름은 보안상 가렸다.

**작업 뒤 볼 것.** "`/unpack:look`" 또는 "방금 고친 거 내가 확인할 곳만 스크린샷 찍어서 정리해줘"

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/look-dark.png">
  <img src="docs/images/look-light.png" alt="전·후 화면과 확대 크롭을 비교하며 확인함·고칠 점 메모를 남기고, 에이전트에게 보낼 피드백 문구를 복사한 화면">
</picture>

**작업판.** "`/unpack:board`" 또는 "이 WBS랑 프로토타입으로 내 작업판 만들어줘"

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/board-dark.png">
  <img src="docs/images/board-light.png" alt="할 일 · 진행 중 · 확인 대기 · 완료 네 칸에 WBS 작업 카드가 놓이고, AI가 맡은 카드 · 답 없는 질문 · 확인 기다림 · 커밋 허락 · 완료 후보가 표시된 작업판 화면">
</picture>

카드를 누르면 상세가 열린다. AI가 붙인 근거(look 리포트 · 검사 결과)와 완료 기준 · 단계를 보고 커밋을 허락하거나 반려한다.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/board-detail-dark.png">
  <img src="docs/images/board-detail-light.png" alt="확인 대기 카드를 연 상세 화면. 맨 위에 확인(커밋 허락) · 반려 버튼과 메모 칸, 아래로 맡은 AI의 가지 · 작업 폴더, WBS · 화면 · 프로토타입 짝, 완료 기준과 단계, look 리포트 · 검사 결과 근거, 이력이 이어진다">
</picture>

맡기기 전에는 [명세 쓰게 하기]로 AI에게 카드 명세를 쓰게 한다. 프로토타입 캡처 · 동작 규칙 · DB · 단계가 상세에 들어가고, 자료로 못 정한 것은 질문으로 올라온다. 아래는 가상 명세다.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/board-spec-dark.png">
  <img src="docs/images/board-spec-light.png" alt="카드 상세의 '명세' 칸에 가상 명세의 요약, 연계 설정 목록 화면 캡처, 파일:줄 근거가 붙은 동작 규칙, 읽기 · 저장 테이블을 적은 DB 표가 차례로 보이는 화면">
</picture>

실제 프로젝트의 WBS · 프로그램목록 · 프로토타입으로 만든 판이다. 프로젝트 이름과 화면 URL · 뷰 파일 경로는 보안상 가렸다. 사람은 이 화면에서 클릭하고, AI는 같은 카드를 명령(`board.mjs`)으로 바꾼다.

결과는 모두 HTML 파일 한 장이고, 인터넷 없이 열린다. 작업판만은 카드 파일(`tasks/*.json`)이 든 폴더와 함께 쓴다.

## 스킬

| 스킬 | 이렇게 부른다 | 하는 일 |
|---|---|---|
| concept | `/unpack:concept 트랜잭션 격리 수준` | 개념 하나를 풀어 설명 |
| repo | `/unpack:repo <경로나 GitHub 주소>` | 저장소가 어떻게 돌아가는지 |
| code | `/unpack:code <파일 · 커밋 · PR>` | 코드가 무엇을 왜 하는지, 방금 AI가 바꾼 것까지 |
| design | `/unpack:design <설계서 · ERD · RFC>` | 설계문서가 무엇을 왜 정했는지, 판 비교 · 코드 대조까지 |
| proto | `/unpack:proto <프로토타입 경로 · 화면 · 흐름>` | 프로토타입 화면 · 버튼 · 업무 흐름이 무엇을 왜 하는지 |
| visual | `/unpack:visual` | 위 설명을 정적 그림이나 interactive HTML로 |
| look | `/unpack:look` | 작업 뒤 사람이 볼 것(전·후 스크린샷 · 확대 크롭 · 확인 체크)을 HTML 한 장으로 |
| board | `/unpack:board <WBS · 배분 파일>` | WBS · 프로토타입으로 작업판(칸반)을 만들고, 사람은 클릭 · AI는 명령으로 같은 카드 상태를 바꾼다. 맡기 전에는 카드마다 명세(캡처 · 동작 규칙 · DB · 단계)를 쓴다 |

슬래시 명령 없이 'X가 뭐야', '이 코드 설명해줘', '그림으로 보여줘', 'interactive로 만들어줘', '작업 결과 정리해줘', '볼 것 뽑아줘', '작업판 만들어줘', 'C2-10 명세 써줘'처럼 말해도 켜진다.

설명 방식은 [shared/explain.md](shared/explain.md)에 있다. 두괄식, 낱말 먼저, 실제 한 건으로, 목록보다 움직임, 확인한 것과 짐작한 것 구분.

## 설치

Claude Code 안에서:

```
/plugin marketplace add ksm1569/unpack
/plugin install unpack@unpack
```

## 작업판 쓰는 법

WBS(없으면 작업 배분 파일)와 프로토타입 · 화면설계서를 주면 작업판을 만든다. 사람은 브라우저에서 클릭하고, AI는 명령으로 같은 카드를 바꾼다.

**1. 만들기.** 저장소를 연 Claude Code에서 부탁한다.

```
/unpack:board WBS는 D:\자료\WBS.xlsx, 프로토타입은 docs\프로토타입\V_27_01\index.html, DDL은 docs\db 폴더, 내 이름은 홍길동
```

- WBS는 공유 링크보다 내려받은 파일 경로가 확실하다. 프로그램목록이 있으면 같이 준다.
- 이름을 주면 WBS에서 그 사람이 맡은 작업만 카드로 올린다.
- 프로토타입은 판 폴더와 여는 HTML 파일까지 준다. 작업판은 이 경로를 그대로 기억하고, AI는 이 판만 연다.
- DDL · 요구사항정의서 · 표준코드 같은 자료(파일이나 폴더)를 주면 카드 명세를 쓸 때 AI가 이 파일들을 본다. 개발 DB는 구조를 읽는 방법(환경 변수 이름 등)만 알려 주고 비밀번호는 주지 않는다.
- 다 만들면 '짐작' · '짝 없음'으로 나온 화면 짝을 보여 준다. 틀린 짝을 말하면 고쳐서 다시 만든다.

저장소 안에 이렇게 생긴다. worktree에서 부탁해도 원래 저장소에 하나만 만들어서, 여러 AI가 같은 판을 쓴다.

```
<저장소>/unpack/
  .gitignore        '*' 한 줄 — unpack 폴더 전체를 git에서 뺀다
  board-spec.json   WBS · 프로토타입을 정리한 가져오기 파일
  board/            작업판 폴더 — 브라우저에서 이 폴더를 고른다
    board.html  board.mjs  board.json  tasks/  specs/
```

**2. 연결.** `board.html`을 Chrome이나 Edge로 열고 [폴더 연결] → `<저장소>/unpack/board`를 고른 뒤, Chrome이 파일 보기 · 수정 권한을 물으면 허용한다. 연결되면 맨 위 띠가 초록색 "연결됨 · <판 경로>"로 바뀐다. 연결하지 못하면 이유가 띠에 남는다. 예를 들어 한 단계 위인 `unpack`을 고르면 "작업판 폴더가 아닙니다"가 뜬다. 판마다 연결한 폴더를 기억해서 다음부터는 허용만 누른다. 다른 판의 폴더를 고르면 연결하기 전에 묻고, 연결한 뒤에도 띠의 [다른 폴더 연결]로 바꿀 수 있다. 연결하지 않으면 볼 수만 있다.

**3. 명세 쓰게 하기.** 맡기 직전에 할 일 카드를 열고 [명세 쓰게 하기]를 누르면 명세 쓰기 지시문이 복사된다. AI는 `board.mjs spec C2-10`이 알려 주는 순서대로 프로토타입을 띄워 눌러 보고 캡처하고, 동작 규칙의 근거(프로토타입 `파일:줄`)를 찾고, DDL · 개발 DB 구조로 화면 값을 담을 칼럼을 대조해 `specs/C2-10/spec.md`에 쓴다. 저장되면 상세에 '명세' 칸(캡처 · 동작 규칙 · DB · 정할 것 · 단계)이 생기고 단계 · 완료 기준이 채워진다. 자료로 정하지 못한 것은 '질문'으로 올라오니 답을 적은 뒤 맡긴다. 고칠 곳이 보이면 메모 칸에 적고 [명세 고치게 하기]를 누른다 — 메모가 '고칠 점'으로 지시문에 들어간다. 개발 DB는 구조(테이블 · 칼럼 정의)와 코드 표만 보고, 업무 데이터 행은 읽지 않는다.

**4. AI에게 맡기기.** 카드를 열고 [AI에게 맡기기]를 누르면 지시문이 복사된다. 명세가 있으면 지시문에 명세 경로와 요약이 들어가고, 맡은 AI는 명세를 끝까지 읽고 그대로 만든다. 아무 Claude Code 창(worktree 창 포함)에 붙여 넣는다. 지시문의 명령은 `node "<저장소>/unpack/board/board.mjs" start C2-10`처럼 판 폴더의 전체 경로를 쓰므로, 어느 worktree에서 돌려도 같은 판이 바뀐다. "작업판에서 다음 일 가져가"라고만 해도 된다.

**5. 확인 → 커밋 → 완료.**

1. AI가 look 리포트 · 검사 결과를 근거로 붙여 카드를 확인 대기로 올린다. AI는 카드를 완료로 옮길 수 없다.
2. 상세에서 근거를 보고 [확인 — 커밋 허락]을 누른다. 고칠 게 있으면 메모를 적고 [반려]한다.
3. 허락하면 AI가 커밋 메시지에 `(2-12)`처럼 WBS 번호를 넣어 커밋한다.
4. 그 커밋이 push되면 카드가 완료로 바뀐다. 커밋한 AI가 `wait`로 기다리며 30초마다 확인하고, 직접 확인하려면 `board.mjs sync`를 돌린다.

**6. WBS나 프로토타입이 바뀌면** 새 파일 · 새 판 폴더로 `/unpack:board`를 다시 부탁한다. 카드의 상태 · 이력 · 질문 · 근거는 그대로 두고 WBS · 화면 · 프로토타입 칸만 새것으로 바꾼다. 프로토타입 판이 바뀌면 진행 중 · 확인 대기 카드에 '프로토타입 새 판' 표시가 붙어, 옛 판을 보고 만든 것인지 다시 확인하게 한다. 명세를 쓴 뒤 프로토타입 판이나 DDL 같은 자료 파일이 바뀌면 그 카드에 '명세 낡음'이 붙고, [명세 고치게 하기]로 바뀐 곳만 고치게 한다.

AI가 쓰는 명령 전체는 `node <저장소>/unpack/board/board.mjs help`로 본다.
