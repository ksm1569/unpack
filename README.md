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

결과는 모두 HTML 파일 한 장이고, 인터넷 없이 열린다.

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

슬래시 명령 없이 'X가 뭐야', '이 코드 설명해줘', '그림으로 보여줘', 'interactive로 만들어줘', '작업 결과 정리해줘', '볼 것 뽑아줘'처럼 말해도 켜진다.

설명 방식은 [shared/explain.md](shared/explain.md)에 있다. 두괄식, 낱말 먼저, 실제 한 건으로, 목록보다 움직임, 확인한 것과 짐작한 것 구분.

## 설치

Claude Code 안에서:

```
/plugin marketplace add ksm1569/unpack
/plugin install unpack@unpack
```
