---
name: exerd
description: 검수한 DDL(MariaDB · MySQL · PostgreSQL)과 eXERD 사전(공통표준도메인.xdmn · 공통표준용어.xdic)으로 eXERD에서 바로 여는 ERD 파일(.exerd)을 쓴다. 컬럼마다 표준 용어의 도메인을 붙이고, 지난 .exerd의 테이블 배치 · 메모를 이어받는다. '/unpack:exerd', 'ERD 만들어줘', 'exerd 만들어줘', 'eXERD 파일 만들어줘', 'DDL로 ERD 그려줘' 같은 부탁에 쓴다. DDL · 테이블정의서 · eXERD 사전은 ddl, 데이터표준문서는 dict, ERD를 읽고 설명하는 일은 design 스킬을 쓴다.
---

# exerd — 검수한 DDL로 eXERD 파일(.exerd) 쓰기

DDL을 개발 DB에 실행해 eXERD로 역공학하고 도메인을 붙인 것과 같은 모델을 파일로 바로 쓴다. 테이블 배치는 지난 .exerd에서 이어받고, 새 테이블만 FK로 이어진 테이블 가까이에 겹치지 않게 놓는다. 그림(논리 · 물리) 내보내기는 사람이 eXERD에서 한다.

아래 `exerd`는 `node "${CLAUDE_SKILL_DIR}/assets/exerd.mjs"`다. 명령 전체는 `exerd help`.

## 파일

- **설정**: `<저장소>/unpack/db.json`(dict · ddl과 같이 쓴다). 대상은 `dbs`(name · dbms, 있으면 schema), 폴더는 `ddl.dir`(기본 `unpack/ddl`). 읽기만 한다.
- **입력**(대상마다 `<ddl.dir>` 안, ddl write가 쓰는 이름 그대로): `<대상>_DDL.sql`, 도메인 `공통표준도메인_<대상>.xdmn` → `공통표준도메인_<DBMS>.xdmn` → `공통표준도메인.xdmn` 가운데 먼저 있는 것, 용어 `공통표준용어.xdic`.
- **출력**: `<ddl.dir>/<대상>.exerd`. 이미 있으면 덮어쓰기 전에 `<출력 폴더>/backup/<출력 이름>_<시각>.exerd`로 남긴다(`--out`을 다른 폴더로 주면 그 폴더의 backup/에 생긴다). 새로 쓸 내용이 지난 파일과 바이트까지 같으면 쓰지 않는다.
- db.json이 없거나 다른 DDL을 쓰려면 `--ddl`(여러 번 주면 한 ERD로 합친다) · `--dbms` · `--xdmn` · `--xdic` · `--out`으로 바로 준다.
- 대상 DB는 MariaDB · MySQL · PostgreSQL이다. 그 밖은 check가 오류로 멈춘다.

## 순서

0. **입력 확인.** `exerd info`로 대상마다 DDL · 도메인 · 용어 · 출력 파일과, 배치를 어디서 이어받는지 본다. DDL이나 사전이 없으면 ddl 스킬로 먼저 쓴다.
1. **검사.** `exerd check`(`--json`이면 `{ok, targets[{errors, warnings, counts, unmapped, overrides, termBy}]}`).
   - 오류(읽지 못한 문장, 없는 테이블 · 컬럼을 가리키는 FK · 키, 이름 겹침, 지원하지 않는 DB, 입력 파일 없음)는 쓰기를 막으니 고친다. ddl이 쓴 DDL이면 model.json을 고쳐 ddl write로 다시 쓰고, 사람이 준 DDL이면 고칠 곳과 고친 안을 보이고 허락을 받은 뒤 고친다.
   - 경고는 사용자에게 알린다: 도메인 형식과 DDL 형식이 다른 컬럼(도메인은 붙이고 형식은 DDL 값), 주석이 표준 용어명과 달라 물리명 · 이음동의어로 용어를 찾은 컬럼(감리에서 걸릴 수 있다), 도메인을 붙이지 못한 컬럼, ERD에 넣지 않은 것(아래).
   - 가운뎃점(·) 같은 U+0080~U+00FF 글자가 U+00FF를 넘는 글자(한글 등)보다 앞에 있거나, 그런 글자가 없는 글은 이 파일에서는 바르게 보이지만, eXERD가 한 번 저장하면 다음에 열 때 깨진다. 경고만 하고 쓴다. 사용자에게 DDL 주석에서 그 글자를 빼거나 'ㆍ'(U+318D)로 바꾸자고 권한다(ddl이 쓴 DDL이면 model.json에서 고친다).
2. **이어받을 파일.** 출력 파일이 이미 있으면 그 배치를 이어받는다. 처음 만들 때(info의 배치가 '새로 놓음')는 사용자에게 지금 쓰는 .exerd(역공학으로 그린 것 등)가 있는지 묻고, 있으면 `--from <그 파일>`로 테이블 위치 · 메모 · 다이어그램 · 스키마 이름 · 보기 설정을 이어받는다. 없으면 FK로 이어진 테이블끼리 모아 한 장 비율(가로 : 세로 ≈ 1.4)로 새로 놓는다.
3. **쓰기.** `exerd write`(`--db`로 대상 하나만, `--relayout`이면 위치를 이어받지 않고 새로 놓는다). 쓴 파일을 다시 풀어 이진 · XML이 같은지 스스로 확인하고, 다르면 쓰지 않고 멈춘다. 끝나면 짧게 알린다: 대상별 테이블 · 컬럼(도메인) · PK · FK · UK · 인덱스 수, 배치(이어받은 수 · 새로 놓은 수), 파일 경로, 지난 파일 백업 경로, 경고.
4. **사용자 할 일.** eXERD에서 .exerd를 열어 배치를 손보고 같은 파일에 저장한 뒤 논리 · 물리 그림을 내보낸다. DDL이 바뀌어 다시 만들면 그 배치(사람이 옮긴 위치 · 메모)를 이어받고 새 테이블만 가까이에 놓는다.

## 무엇을 넣나

- 넣는 것: 테이블 · 컬럼 · 논리명(DDL 주석) · 형식 · NOT NULL · 기본값(DDL 글자 그대로) · PK · UK · 인덱스(FULLTEXT 포함) · FK(규칙 · 식별 관계) · AUTO_INCREMENT · 엔진 · 문자집합 · 정렬, PostgreSQL의 CHECK · 시퀀스(SERIAL · IDENTITY가 만드는 것 포함) · 부분 인덱스 조건. 이름 대소문자는 DDL 그대로다.
- FK 규칙을 DDL에 적지 않았으면 역공학과 같게 MariaDB · MySQL은 RESTRICT, PostgreSQL은 NO ACTION이다. MariaDB · MySQL에서 FK 컬럼과 꼭 같은 인덱스가 있으면 역공학처럼 FK가 그 인덱스 이름을 쓴다.
- 넣지 않고 경고하는 것: MariaDB · MySQL의 CHECK, 뷰 · 함수 · 프로시저 · 트리거, AUTO_INCREMENT 시작값, 파티션, ON UPDATE CURRENT_TIMESTAMP, 계산 컬럼 식, MariaDB · MySQL 컬럼의 문자집합 · 정렬. 식 인덱스나 eXERD에 없는 인덱스 방식(hnsw 등)은 그 인덱스 설명에 원문을 남긴다.
- 도메인: 컬럼 주석 = 용어명 → 물리명이 같은 용어가 하나뿐 → 이음동의어 차례로 용어를 찾아 그 도메인을 붙인다. NUMERIC과 DECIMAL처럼 이름만 다른 같은 형식은 다르다고 보지 않는다.
- 같은 입력이면 같은 파일 바이트다.

## 하지 않는 것

- DDL · 사전을 만들거나 고치지 않는다(ddl). 그림 파일을 내보내지 않는다.
- 다이어그램을 여러 장으로 나누지 않는다. 지난 파일에 다이어그램이 둘 이상이면 테이블이 가장 많은 것만 이어받고 경고한다.
- Oracle · Tibero · SQL Server 등은 아직 하지 않는다.
