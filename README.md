# unpack

개념 · 저장소 · 설계문서 · 프로토타입 · AI가 짠 코드를 쉬운 말로 풀어 이해하게 돕는 Claude Code 플러그인.

## 스킬

| 스킬 | 이렇게 부른다 | 하는 일 |
|---|---|---|
| concept | `/unpack:concept 트랜잭션 격리 수준` | 개념 하나를 풀어 설명 |
| repo | `/unpack:repo <경로나 GitHub 주소>` | 저장소가 어떻게 돌아가는지 |
| code | `/unpack:code <파일 · 커밋 · PR>` | 코드가 무엇을 왜 하는지, 방금 AI가 바꾼 것까지 |
| design | `/unpack:design <설계서 · ERD · RFC>` | 설계문서가 무엇을 왜 정했는지, 판 비교 · 코드 대조까지 |
| proto | `/unpack:proto <프로토타입 경로 · 화면 · 흐름>` | 프로토타입 화면 · 버튼 · 업무 흐름이 무엇을 왜 하는지 |
| visual | `/unpack:visual` | 위 설명을 정적 그림이나 interactive HTML로 |

슬래시 명령 없이 'X가 뭐야', '이 코드 설명해줘', '그림으로 보여줘', 'interactive로 만들어줘'처럼 말해도 켜진다.

설명 방식은 [shared/explain.md](shared/explain.md)에 있다. 두괄식, 낱말 먼저, 실제 한 건으로, 목록보다 움직임, 확인한 것과 짐작한 것 구분.

## 설치

Claude Code 안에서:

```
/plugin marketplace add ksm1569/unpack
/plugin install unpack@unpack
```
