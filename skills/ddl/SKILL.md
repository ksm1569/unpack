---
name: ddl
description: dict가 만든 데이터표준문서와 화면설계서 · 프로토타입으로 테이블 · 컬럼 · 키 · 인덱스를 설계하고, 대상 DB별 DDL(MariaDB · MySQL · PostgreSQL · Oracle · Tibero), 정해진 양식의 테이블정의서.xlsx, eXERD 사전(공통표준용어.xdic · 공통표준도메인.xdmn)을 낸다. '/unpack:ddl', 'DDL 만들어줘', '테이블 설계해줘', '테이블정의서 만들어줘', 'eXERD 용어사전 만들어줘' 같은 부탁에 쓴다. 데이터표준문서(표준 용어 · 단어 · 도메인)는 dict, 설계 문서를 읽고 설명하는 일은 design 스킬을 쓴다. ERD 파일(.exerd)은 exerd 스킬을 쓴다.
---

# ddl — 데이터표준문서로 테이블을 설계하고 DDL · 테이블정의서 · eXERD 사전 쓰기

화면이 저장하는 값을 업무 대상(엔터티)별 테이블로 나누고, 컬럼은 데이터표준문서의 용어로만 쓴다. 설계(무엇을 테이블로 나누고 어떤 컬럼 · 키를 둘지)는 AI가 `model.json`에 적고, ddl.mjs는 검사 · 변환 · 문서 쓰기만 한다. 형식보다 실무가 먼저다.

아래 `ddl`은 `node "${CLAUDE_SKILL_DIR}/assets/ddl.mjs"`, `dict`는 `node "${CLAUDE_SKILL_DIR}/../dict/assets/dict.mjs"`다. 모든 명령에 `--data "${CLAUDE_PLUGIN_DATA}"`를 붙인다(dict와 같은 사전을 쓴다). 명령 전체는 `ddl help`.

## 파일

- **설정**: `<저장소>/unpack/db.json`(dict와 같이 쓴다). 대상 DB는 `dbs`(name · dbms · version), ddl 규칙은 `ddl` 절이다. AI가 쓰고 ddl.mjs는 읽기만 한다.
- **설계 원본**: `<ddl.dir>/model.json`(기본 `unpack/ddl/`). 테이블정의서의 테이블목록 · 테이블명세서는 쓸 때마다 모델에서 다시 만드니, 고칠 것은 엑셀이 아니라 model.json에서 고친다.
- **산출물**(같은 폴더): `<대상이름>_DDL.sql`(대상마다) · `테이블정의서.xlsx` · `공통표준용어.xdic` · `공통표준도메인.xdmn`(DB 종류가 여럿이면 `공통표준도메인_<DBMS>.xdmn`, 같은 종류인데 판이 다른 대상이 있으면 `공통표준도메인_<대상>.xdmn`) · `model.written.json`(마지막으로 쓴 모델과 정해 둔 제약 이름) · `draft.json` · `backup/`(덮어쓰기 전 테이블정의서).
- **테이블정의서 다시 쓰기**: 늘 양식에서 새로 만든다. 지난 파일에서는 표지(사업명 · 프로젝트명 · 프로젝트ID · 프로젝트 관리자 · 작성자), 테이블목록 시스템명과 담당자(TABLE ID로 잇는다), 테이블명세서 시스템명 · 서브시스템, 제.개정이력 · 변경이력 행의 값만 옮긴다. 다른 칸에 적은 것과 서식은 옮기지 않는다(원본은 `backup/`).
- **model.json과 model.written.json을 같이 보관한다**(저장소에 같이 넣고, 다른 PC로 옮길 때도 둘을 함께). model.written.json 없이 지난 산출물만 있으면 write가 멈춘다.

## 순서

0. **문서 확인.** `ddl info`로 db.json · 대상 · 문서 판을 본다. 데이터표준문서가 없으면 dict부터 돌린다(사전 update도 dict가 한다).
1. **설정(처음 한 번).** db.json의 `dbs`를 확인하고 `ddl` 절이 없으면 한 번에 쉬운 말로 묻는다. 빠진 값은 기본값으로 읽고 경고 한 줄이 나온다.
   - 테이블 이름 앞에 붙일 접두어가 있나요? (`prefix`, 기본 `"T_"`)
   - 모든 테이블 끝에 붙일 등록 · 수정 감사 컬럼은 무엇인가요? (`audit`의 `insert` · `update`. 용어명이나 `{ "term": "최초등록일시", "default": "now" }`, 개인정보면 `{ "term": "등록회원번호", "personal": true }`) — 후보는 `dict find`로 표준 용어인지 보고 고른다.
   - 삭제여부 컬럼을 둘까요? (`del`, 두지 않으면 `null`. 두면 NOT NULL DEFAULT 'N')
   - 제약 이름 방식은? (`naming`. 기본 `PK_{table}` · `FK_{table}_{nn}` · `UK_{table}_{nn}` · `IX_{table}_{nn}` · `CK_{table}_{nn}` · `SQ_{table}`. `FK_{parent}_TO_{child}`처럼 적어도 된다. MariaDB · MySQL의 PK는 이름 없이 PRIMARY)
   - Oracle · Tibero면 문자 길이를 글자로 셀까요, 바이트로 셀까요? (`lenUnit`: `"CHAR"` · `"BYTE"`)
   - MariaDB · MySQL이면 테이블마다 문자집합을 적을까요? (`charset`, 기본 `null`이면 서버 · DB 기본값을 따르고 DDL 머리에 utf8mb4인지 확인하라는 주석이 붙는다. `"utf8mb4"`처럼 적으면 `DEFAULT CHARSET=utf8mb4`)
   - 그 밖: `ynCheck`(여부 도메인에 `IN ('Y','N')` CHECK, 기본 true) · `fkIndex`(FK 컬럼 인덱스, 기본 true) · `maxLen`(사업이 정한 물리명 최대 길이) · `author`(테이블정의서 작성자) · `dir`.
2. **초안.** `ddl draft`가 dict 추가 파일(additions.json · additions-2.json … 모두)의 terms · official과 items.json에서 화면 위치(라벨 + 쪽 묶음 / HTML 파일)마다 표준 용어를 한 줄씩 찍고 draft.json에 남긴다. model.json이 있으면 아직 어느 테이블에도 없는 용어와, ddl이 문서에 더했지만 모델에서 쓰지 않는 용어(답 때문에 테이블이 빠지면 생긴다)를 따로 보인다.
3. **설계.** model.json을 쓴다(`ddl help`의 model.json 절). 원칙:
   - 테이블은 화면이 아니라 업무 대상(엔터티)으로 나눈다. 여러 화면이 같은 대상을 보면 한 테이블이다. 다대다는 매핑 테이블로 둔다.
   - 목록에서 고르는 값은 공통코드(코드유형 · 코드상세)로 둔다. 첨부는 `rules.fileRef`대로(파일 테이블 + 파일그룹번호) 둔다.
   - 이력 · 로그 · 통계는 `"audit": "insert"`(등록 감사 컬럼만, 삭제여부 없음)다. 감사 컬럼 · 삭제여부는 ddl이 붙이니 columns에 적지 않는다.
   - 키는 `rules.key`를 따른다(`"seq"`면 한 컬럼 수 PK가 자동 증가, 자릿수면 앱이 만드는 문자 키). 화면에 없어도 업무에 필요한 컬럼(상태코드 · 정렬순서 등)을 넣는다. 한 대상 안에서 같은 뜻은 같은 용어를 쓴다.
   - 문서에 맞는 도메인이 없는 값(예: pgvector 벡터)도 컬럼으로 둔다. 그 도메인을 dict 추가 파일에 더할지 등을 `questions`로 묻고 답대로 넣는다(빼면 산출물에서 말없이 사라진다).
   - 테이블 물리명은 ddl이 접두어 + 단어 약어로 만든다(`ddl name <논리명…>`으로 미리 본다). 나누지 못하거나 후보가 둘이면 `physical`을 적는다.
   - `term`은 문서의 용어명 그대로다. 개인정보 · 암호화 여부는 dict 기준으로 정해지고, 다르면 컬럼에 `personal` · `encrypt`를 적는다.
   - 복합 PK의 순서가 컬럼 순서와 다르면 `"pk": 1`, `"pk": 2`처럼 번호를 적는다(`true`는 컬럼 순서). MariaDB · MySQL의 자동 증가 컬럼은 PK나 인덱스의 첫 컬럼이어야 한다.
   - `default`는 작은따옴표 글자(`"'Y'"`) · 수 · `NULL` · 함수(CURRENT_TIMESTAMP 등)로 적는다. `"now"`는 날짜 · 일시 도메인 컬럼만 된다.
   - fks · uniques · indexes · checks 항목에 `name`을 적으면 그 이름을 그대로 쓴다. 전문 검색 인덱스는 `"type": "fulltext"`(MariaDB · MySQL만), 벡터 인덱스는 `"type": "hnsw"`와 `ops`(연산자 클래스) · `with`(`{"m": 16, "ef_construction": 64}`) · `where`(checks처럼 `{용어}`)다(PostgreSQL VECTOR 컬럼 하나만).
4. **물어볼 것.** 규칙으로 못 정하는 모델링 선택(예: 두 화면이 같은 대상인지, 이력을 따로 둘지)만 `questions`에 `{ "id", "items", "text", "options" }`로 적는다(id에 'q-'를 붙이지 않는다 — 페이지가 붙인다). `ddl shot <이름…>`으로 화면 그림을 보고 분명한 것은 스스로 정해 `decided`에 남기고, 남은 것은 `ddl ask --open`으로 그림과 함께 묻는다(dict shot · ask와 같다. 페이지는 기본 `<ddl.dir>/물어볼것-<시각>.html`에 생기고 `--out`은 html 파일이나 폴더다. PowerPoint를 여느라 1~3분 걸릴 수 있으니 셸 명령 한도를 넉넉히(10분) 둔다). 답을 model.json에 반영하고 `questions`에서 지운다.
5. **검사.** `ddl check`가 오류 없이 통과할 때까지 고친다(`--json`이면 `{ok, errors, warnings, missing, tables, columns, targets}`).
   - 문서에 없는 용어(감사 컬럼 포함)는 dict find의 첫 후보가 함께 나온다. dict 규칙대로(공식 → 표준 단어 조합 → 새 단어, rules 맞추기) 이번에 더할 것만 새 파일 `<저장소>/unpack/dict/additions-N.json`(N은 비어 있는 다음 번호 — dict draft와 같은 이름 규칙. 모양은 dict additions와 같은 words · domains · terms · official)에 적고 `reason`에 'ddl 설계에서 더함(테이블 X)'을 적는다 → `dict check <그 파일>` → `dict write --add <그 파일>`(문서 판이 오른다) → `ddl check`를 다시 돈다. 이미 문서에 쓴 additions 파일에 덧붙이면 dict check가 '이미 있다'로 막으니 그러지 않는다.
   - `dict write --add`는 questions를 다 푼 뒤(4단계 답 반영 뒤)에 한다. 답 때문에 테이블이 빠지면 그 전에 더한 용어가 문서에 남으니(check 경고) 사용자에게 알린다. 지우려면 사람이 문서에서 그 행을 지운다.
   - 공식 용어를 사업 규칙(rules.key 길이 등)에 맞춰 바꾸는 것(override)은 AI가 정하지 않는다. dict처럼 사용자에게 묻는다(questions에 넣어 그림과 함께).
   - 그 밖의 오류: 논리명을 표준 단어로 못 나눔(조사처럼 쓰인 '별'을 단어로 읽은 것 포함), 이름 겹침, 같은 키 · CHECK · FK가 두 번, FK 자식 · 부모의 수 · 날짜 타입이 다름, onDelete SET NULL인데 NOT NULL · PK 컬럼, 키에 넣지 못하는 타입(MariaDB · MySQL TEXT · BLOB · JSON과 3072바이트 넘는 키 — MariaDB 10.4 이상의 UK는 해시 UNIQUE로 만들어 경고이고 그 UK를 FK가 참조하면 오류, Oracle · Tibero CLOB · BLOB), MariaDB · MySQL 행 크기 65,535바이트 넘음, Oracle · Tibero에서 PK · UK와 같은 UK · 인덱스, 따옴표 없는 글자 기본값, PK 없음, 자동 증가가 둘 이상이거나 수 도메인이 아님, FK 부모 · 컬럼이 없거나 부모 PK · UK가 아님, 대상 DB 타입으로 못 바꾸는 도메인, 이름 길이(MariaDB · MySQL 64, PostgreSQL 63, Oracle 128(12.2 미만 30), Tibero 30, maxLen), 예약어(PostgreSQL · Oracle · Tibero), 지원하지 않는 DB 종류(SQL Server · CUBRID · Altibase), 남은 questions.
   - 경고는 읽고 판단한다(FK와 부모의 타입이 다름, 겹치는 인덱스, desc 없음, Oracle · Tibero VARCHAR2 4000바이트, 자동 증가 키의 정수 타입 변환 등).
6. **쓰기.** `ddl write`(판을 정하려면 `--version vX.Y`, 날짜는 `--date`). 검사 오류가 있으면 쓰지 않는다. model.written.json이 없는데 지난 산출물(테이블정의서 · DDL)이 있으면 멈춘다 — 그 산출물을 쓴 PC의 model.written.json을 가져오거나, 이름을 새로 매겨도 되면 `--renumber`를 붙인다(사용자에게 묻는다). 이름 겹침 오류를 `--renumber`로 풀 때도 지난 이름을 모두 버리니 먼저 묻는다. DDL · xdic · xdmn은 늘 다시 쓰고, 테이블정의서는 모델이 지난번과 다르거나 `--force`일 때만 판을 올려 쓴다(없으면 v1.0). 쓰기 전에 엑셀 잠금 파일이 있으면 멈추니 엑셀을 닫게 한다. 끝나면 짧게 알린다.
   - 대상별 테이블 · 컬럼 · FK · 인덱스 수(출력 그대로), 이번에 dict에 새로 더한 용어 수, 파일 경로.
   - eXERD: 도구 > 용어사전 · 도메인에서 xdic · xdmn을 가져온다. ERD 파일(.exerd)은 exerd 스킬이 이 DDL · xdic · xdmn으로 쓴다.
   - DDL은 목표 스키마다. 운영 DB에 다시 돌리는 변경 SQL(ALTER)이 아니다.

## 다시 돌릴 때

model.json을 고치고 `ddl check` → `ddl write`를 하면 테이블정의서 판이 오르고, 제.개정이력에 한 줄, 변경이력(발생시)에 지난 모델과 다른 곳(테이블 · 컬럼 추가 · 삭제 · 이름 변경, 타입 · NULL · PK · 기본값 · 자동 증가 · 개인정보 · 암호화 여부 변경, 컬럼 순서 · PK 순서 변경, FK · 인덱스 · UK · CHECK 추가 · 삭제)이 'AS → TO-BE'로 붙는다. 이름을 바꿀 때는 테이블 · 컬럼에 `was`(옛 논리명 · 용어명)를 적어야 '이름 변경'으로 남는다. 한 번 정한 제약 · 인덱스 이름은 model.written.json에 남아 다음 판에도 같고(`was`를 적은 컬럼은 옛 키의 이름을 물려받는다), 새것은 그 테이블 · 종류에서 쓰지 않은 다음 번호다. 테이블정의서를 손으로 고치지 말고 model.json을 고친다.

## 하지 않는 것

- 설계를 대신 정하지 않는다: ddl.mjs는 model.json에 적힌 대로만 쓴다.
- 기존 DDL 가져오기, 인덱스정의서.xlsx, 변경 SQL(ALTER), SQL Server · CUBRID · Altibase 대상은 아직 하지 않는다. ERD 파일(.exerd)은 exerd 스킬이 쓴다.
- DB에 직접 실행하지 않는다. 개발 DB에 돌려 보는 것은 사용자가 정한다.
