#!/usr/bin/env node
// DDL 명령 — dict가 만든 데이터표준문서와 AI가 쓴 설계(model.json)로 대상 DB별 DDL · 테이블정의서.xlsx · eXERD 사전(xdic · xdmn)을 쓴다.
// 설계(무엇을 테이블로 나누고 어떤 컬럼 · 키를 둘지)는 AI가 model.json에 적는다. 이 명령은 검사 · 변환 · 문서 쓰기만 하고 설계를 정하지 않는다.
// 사전 · 문서 읽기 · xlsx 쓰기 · 그림으로 묻기는 dict.mjs를 그대로 쓴다(플러그인 안에서 두 스킬 폴더는 늘 나란히 있다).
// Node 18 이상이면 따로 설치할 것 없이 돈다(내장 모듈만 쓴다). 사용법: node ddl.mjs help

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import * as dict from "../../dict/assets/dict.mjs";

const SCRIPT = fileURLToPath(import.meta.url);
const HERE = path.dirname(SCRIPT);
const TEMPLATE = path.join(HERE, "template.xlsx");
const CMD = 'node "' + SCRIPT.replace(/\\/g, "/") + '"';
const BOOL = new Set(["json", "force", "open", "renumber"]);
const BT = "\x60";   // MariaDB · MySQL 이름 따옴표(백틱)
const { stop, warn, str, nkey, josa } = dict;
const TDEF = "테이블정의서.xlsx", XDIC = "공통표준용어.xdic", WRITTEN = "model.written.json";
const SHEET = { cover: "표지", revs: "제.개정이력", list: "테이블목록", spec: "테이블명세서", changes: "변경이력(발생시)" };

// ── 작은 도구 ─────────────────────────────────────────
const readJson = p => JSON.parse(fs.readFileSync(p, "utf8").replace(/^﻿/, ""));
const one = (opt, k) => opt[k] ? opt[k][opt[k].length - 1] : undefined;
// 인자: 앞은 위치 인자, --이름 값, --json · --force · --open은 켜기 옵션(dict와 같은 모양)
function parseArgs(list) {
  const pos = [], opt = {};
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (!a.startsWith("--") || a === "--") { pos.push(a); continue; }
    let key = a.slice(2), val;
    const eq = key.indexOf("=");
    if (eq >= 0) { val = key.slice(eq + 1); key = key.slice(0, eq); }
    else if (BOOL.has(key)) val = true;
    else if (i + 1 < list.length) val = list[++i];
    else stop("--" + key + " 뒤에 값을 적습니다");
    (opt[key] = opt[key] || []).push(val);
  }
  return { pos, opt };
}
const isObj = v => !!v && typeof v === "object" && !Array.isArray(v);
const uniq = list => [...new Set(list)];
// HNSW(pgvector) 인덱스: 쓸 수 있는 연산자 클래스 · 같은 인덱스를 가리는 키 · DDL 뒤쪽(WITH · WHERE, alt는 이름을 바꾸기 전 컬럼으로 쓴 WHERE)
const HNSW_OPS = ["vector_l2_ops", "vector_ip_ops", "vector_cosine_ops", "vector_l1_ops"];
const ixKind = x => x.fulltext ? "|fulltext" : x.hnsw ? "|hnsw|" + x.hnsw.ops : "";
const hnswTail = (h, alt) => (h.with ? " WITH (" + h.with + ")" : "") + (h.where ? " WHERE " + (alt && h.alt ? h.alt : h.where) : "");
const n2 = n => String(n).padStart(2, "0");
// 파일 이름에 쓸 수 없는 글자는 '_'로
const fileSafe = s => str(s).trim().replace(/[\\/:*?"<>|\x00-\x1F]/g, "_") || "DB";
// SQL 문자열(작은따옴표 안): '는 ''로, 백슬래시는 MariaDB · MySQL에서 이스케이프라 두 번
const sqlStr = (s, my) => "'" + (my ? str(s).replace(/\\/g, "\\\\") : str(s)).replace(/'/g, "''") + "'";
// 주석 한 줄: 줄바꿈 · 제어문자를 빼고 앞뒤 공백을 지운다
const oneLine = s => str(s).replace(/[\x00-\x1F]+/g, " ").replace(/\s+/g, " ").trim();
// eXERD XML: 속성 · 글자 이스케이프(쓸 수 없는 제어문자는 뺀다)
const XML_BAD = /[\x00-\x08\x0B\x0C\x0E-\x1F￾￿]/g;
const xt = s => str(s).replace(XML_BAD, "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const xa = s => xt(s).replace(/"/g, "&quot;").replace(/\r\n?|\n/g, "&#10;").replace(/\t/g, "&#9;");
const dateSerial = ymd => { const [y, m, d] = ymd.split("-").map(Number); return dict.excelDate(new Date(y, m - 1, d)); };

// ── 설정(db.json의 ddl 절) ───────────────────────────
// 처음 설정 때 한 번 묻고 AI가 적는다. 이 명령은 읽기만 한다. 빠졌거나 틀린 값은 기본값으로 읽고 한 줄로 알린다(dict rulesOf처럼)
const DEFAULT_CONF = {
  dir: "unpack/ddl", prefix: "T_",
  audit: { insert: ["등록자아이디", "최초등록일시"], update: ["수정자아이디", "최종수정일시"] },
  del: "삭제여부",
  naming: { pk: "PK_{table}", fk: "FK_{table}_{nn}", uk: "UK_{table}_{nn}", ix: "IX_{table}_{nn}", ck: "CK_{table}_{nn}", seq: "SQ_{table}" },
  ynCheck: true, fkIndex: true, lenUnit: "CHAR", maxLen: null, author: "", charset: null,
};
// 대상 DB 종류에 따라서만 쓰이는 값: 그 종류가 대상에 있을 때만 빠졌다고 알리고 info에 보인다
const CONF_ONLY = { lenUnit: k => isOra(k), charset: k => isMy(k) };
// 감사 컬럼 한 항목: "용어명" 또는 { "term": "최초등록일시", "default": "now" }
// 개인정보 · 암호화 여부도 적을 수 있다: { "term": "등록회원번호", "personal": true }
const auditItem = v => typeof v === "string" && v.trim() ? { term: v.trim() } : isObj(v) && str(v.term).trim() ? { term: str(v.term).trim(), default: v.default == null ? undefined : String(v.default), personal: typeof v.personal === "boolean" ? v.personal : undefined, encrypt: typeof v.encrypt === "boolean" ? v.encrypt : undefined } : null;
function confOf(db) {
  const raw = db && db.data ? db.data.ddl : undefined;
  const c = JSON.parse(JSON.stringify(DEFAULT_CONF)), fixed = [];
  c.given = isObj(raw);
  if (raw === undefined || raw === null) { warn("db.json에 ddl 절이 없어 기본값으로 읽습니다 — 처음 설정 때 묻고 db.json의 ddl에 적는다(" + CMD + " help)"); return c; }
  if (!isObj(raw)) { warn("db.json의 ddl은 { } 객체로 적습니다 — 기본값으로 읽습니다: " + JSON.stringify(raw)); return c; }
  const bad = (k, v, to) => fixed.push(k + " " + JSON.stringify(v) + " → " + JSON.stringify(to));
  const kinds = targetsOf(db).map(tg => tg.kind);
  const miss = k => { if (!CONF_ONLY[k] || kinds.some(CONF_ONLY[k])) fixed.push(k + " 없음 → " + JSON.stringify(c[k])); };
  if (raw.dir === undefined) miss("dir"); else if (typeof raw.dir === "string" && raw.dir.trim()) c.dir = raw.dir.trim(); else bad("dir", raw.dir, c.dir);
  if (raw.prefix === undefined) miss("prefix");
  else if (typeof raw.prefix === "string" && /^[A-Za-z0-9_]*$/.test(raw.prefix.trim())) { c.prefix = raw.prefix.trim().toUpperCase(); if (c.prefix !== raw.prefix) bad("prefix", raw.prefix, c.prefix); }
  else bad("prefix", raw.prefix, c.prefix);
  if (raw.audit === undefined) miss("audit");
  else if (isObj(raw.audit) && ["insert", "update"].every(k => raw.audit[k] === undefined || Array.isArray(raw.audit[k]))) {
    for (const k of ["insert", "update"]) {
      const list = (raw.audit[k] || []).map(auditItem);
      if (list.some(x => !x)) bad("audit." + k, raw.audit[k], "읽을 수 있는 항목만");
      c.audit[k] = list.filter(Boolean);
    }
  } else bad("audit", raw.audit, c.audit);
  if (raw.del === undefined) miss("del"); else if (raw.del === null || (typeof raw.del === "string" && raw.del.trim())) c.del = raw.del === null ? null : raw.del.trim(); else bad("del", raw.del, c.del);
  if (raw.naming === undefined) miss("naming");
  else if (isObj(raw.naming)) for (const [k, v] of Object.entries(raw.naming)) {
    if (!Object.hasOwn(c.naming, k)) bad("naming." + k, v, "(모르는 이름 — 넘어감)");
    else if (typeof v === "string" && v.trim()) c.naming[k] = v.trim();
    else bad("naming." + k, v, c.naming[k]);
  } else bad("naming", raw.naming, c.naming);
  for (const k of ["ynCheck", "fkIndex"]) {
    if (raw[k] === undefined) { miss(k); continue; }
    const s = str(raw[k]).trim(), v = typeof raw[k] === "boolean" ? raw[k] : /^(true|y|yes)$/i.test(s) ? true : /^(false|n|no)$/i.test(s) ? false : null;
    if (v === null) bad(k, raw[k], c[k]); else { if (v !== raw[k]) bad(k, raw[k], v); c[k] = v; }
  }
  if (raw.lenUnit === undefined) miss("lenUnit");
  else { const u = str(raw.lenUnit).trim().toUpperCase(); if (u === "CHAR" || u === "BYTE") { if (u !== raw.lenUnit) bad("lenUnit", raw.lenUnit, u); c.lenUnit = u; } else bad("lenUnit", raw.lenUnit, c.lenUnit); }
  if (raw.maxLen !== undefined && raw.maxLen !== null) { const n = Number(raw.maxLen); if (Number.isInteger(n) && n > 0) { c.maxLen = n; if (n !== raw.maxLen) bad("maxLen", raw.maxLen, n); } else bad("maxLen", raw.maxLen, null); }
  if (raw.author !== undefined && raw.author !== null) { if (typeof raw.author === "string") c.author = raw.author.trim(); else bad("author", raw.author, ""); }
  // 문자집합(MariaDB · MySQL): 비면 서버 · DB 기본값을 따르고 DDL 머리 주석에 확인할 것을 적는다
  if (raw.charset !== undefined && raw.charset !== null) { if (typeof raw.charset === "string" && /^[A-Za-z0-9_]+$/.test(raw.charset.trim())) c.charset = raw.charset.trim(); else bad("charset", raw.charset, null); }
  if (fixed.length) warn("db.json의 ddl 값을 고쳐 읽습니다 — " + fixed.join(" · ") + " (" + CMD + " help의 설정 참고)");
  return c;
}
function confText(c, targets) {
  const terms = list => list.map(a => a.term + (a.default !== undefined ? "(기본값 " + a.default + ")" : "")).join(" · ") || "없음";
  const has = k => targets.some(tg => CONF_ONLY[k](tg.kind));
  return [
    "접두어 " + (c.prefix ? c.prefix : "없음"),
    "감사 등록 " + terms(c.audit.insert) + " / 수정 " + terms(c.audit.update),
    "삭제 표시 컬럼 " + (c.del || "없음"),
    "이름 " + ["pk", "fk", "uk", "ix", "ck", "seq"].map(k => c.naming[k]).join(" "),
    "여부 CHECK " + (c.ynCheck ? "붙임" : "안 붙임"),
    "FK 인덱스 " + (c.fkIndex ? "더함" : "안 더함"),
  ].concat(has("lenUnit") ? ["Oracle · Tibero 길이 " + c.lenUnit] : [], has("charset") ? ["문자집합 " + (c.charset || "서버 기본값")] : [], c.maxLen ? ["물리명 " + c.maxLen + "자 이내"] : []).join(" · ");
}

// ── 대상 DB ─────────────────────────────────────────
const SUPPORTED = new Set(["mariadb", "mysql", "postgresql", "oracle", "tibero"]);
const KIND_LABEL = { mariadb: "MariaDB", mysql: "MySQL", postgresql: "PostgreSQL", oracle: "Oracle", tibero: "Tibero", sqlserver: "SQL Server", cubrid: "CUBRID", altibase: "Altibase" };
const PRODUCT = { mariadb: "com.tomato.db.mysql", mysql: "com.tomato.db.mysql", postgresql: "com.tomato.db.postgresql", oracle: "com.tomato.db.oracle_10g", tibero: "com.tomato.db.tibero" };
const isMy = k => k === "mariadb" || k === "mysql", isOra = k => k === "oracle" || k === "tibero";
function targetsOf(db) {
  const list = db && db.data && Array.isArray(db.data.dbs) ? db.data.dbs : [];
  return list.filter(isObj).map((x, i) => {
    const { kind, ver } = dict.dbKind(x);
    const name = str(x.name).trim() || str(x.dbms).trim() || "DB" + (i + 1);
    return { name, dbms: str(x.dbms).trim(), version: str(x.version).trim(), kind, ver, ok: SUPPORTED.has(kind), label: (KIND_LABEL[kind] || str(x.dbms).trim()) };
  });
}
const targetText = tg => tg.name + " " + tg.dbms + (tg.version ? " " + tg.version : "");
// 이름 길이 한도: MariaDB · MySQL 64, PostgreSQL 63, Oracle 12.2 이상 128(미만 30), Tibero 30
const nameLimit = tg => isMy(tg.kind) ? 64 : tg.kind === "postgresql" ? 63 : tg.kind === "oracle" ? (!tg.ver || dict.verGe(tg.ver, "12.2") ? 128 : 30) : 30;
// 예약어(이름으로 쓰면 PostgreSQL · Oracle · Tibero는 오류, MariaDB · MySQL은 백틱으로 감싸 경고)
const RESERVED = {
  my: "ACCESSIBLE ADD ALL ALTER ANALYZE AND AS ASC ASENSITIVE BEFORE BETWEEN BIGINT BINARY BLOB BOTH BY CALL CASCADE CASE CHANGE CHAR CHARACTER CHECK COLLATE COLUMN CONDITION CONSTRAINT CONTINUE CONVERT CREATE CROSS CURRENT_DATE CURRENT_ROLE CURRENT_TIME CURRENT_TIMESTAMP CURRENT_USER CURSOR DATABASE DATABASES DAY_HOUR DAY_MICROSECOND DAY_MINUTE DAY_SECOND DEC DECIMAL DECLARE DEFAULT DELAYED DELETE DESC DESCRIBE DETERMINISTIC DISTINCT DISTINCTROW DIV DOUBLE DROP DUAL EACH ELSE ELSEIF ENCLOSED ESCAPED EXCEPT EXISTS EXIT EXPLAIN FALSE FETCH FLOAT FLOAT4 FLOAT8 FOR FORCE FOREIGN FROM FULLTEXT GENERAL GRANT GROUP GROUPS HAVING HIGH_PRIORITY HOUR_MICROSECOND HOUR_MINUTE HOUR_SECOND IF IGNORE IN INDEX INFILE INNER INOUT INSENSITIVE INSERT INT INT1 INT2 INT3 INT4 INT8 INTEGER INTERSECT INTERVAL INTO IS ITERATE JOIN KEY KEYS KILL LATERAL LEADING LEAVE LEFT LIKE LIMIT LINEAR LINES LOAD LOCALTIME LOCALTIMESTAMP LOCK LONG LONGBLOB LONGTEXT LOOP LOW_PRIORITY MATCH MAXVALUE MEDIUMBLOB MEDIUMINT MEDIUMTEXT MIDDLEINT MINUTE_MICROSECOND MINUTE_SECOND MOD MODIFIES NATURAL NOT NO_WRITE_TO_BINLOG NULL NUMERIC OFFSET ON OPTIMIZE OPTION OPTIONALLY OR ORDER OUT OUTER OUTFILE OVER PARTITION PRECISION PRIMARY PROCEDURE PURGE RANGE READ READS READ_WRITE REAL RECURSIVE REFERENCES REGEXP RELEASE RENAME REPEAT REPLACE REQUIRE RESIGNAL RESTRICT RETURN RETURNING REVOKE RIGHT RLIKE ROW ROWS ROW_NUMBER SCHEMA SCHEMAS SECOND_MICROSECOND SELECT SENSITIVE SEPARATOR SET SHOW SIGNAL SMALLINT SPATIAL SPECIFIC SQL SQLEXCEPTION SQLSTATE SQLWARNING SQL_BIG_RESULT SQL_CALC_FOUND_ROWS SQL_SMALL_RESULT SSL STARTING STRAIGHT_JOIN TABLE TERMINATED THEN TINYBLOB TINYINT TINYTEXT TO TRAILING TRIGGER TRUE UNDO UNION UNIQUE UNLOCK UNSIGNED UPDATE USAGE USE USING UTC_DATE UTC_TIME UTC_TIMESTAMP VALUES VARBINARY VARCHAR VARCHARACTER VARYING WHEN WHERE WHILE WINDOW WITH WRITE XOR YEAR_MONTH ZEROFILL",
  postgresql: "ALL ANALYSE ANALYZE AND ANY ARRAY AS ASC ASYMMETRIC AUTHORIZATION BINARY BOTH CASE CAST CHECK COLLATE COLLATION COLUMN CONCURRENTLY CONSTRAINT CREATE CROSS CURRENT_CATALOG CURRENT_DATE CURRENT_ROLE CURRENT_SCHEMA CURRENT_TIME CURRENT_TIMESTAMP CURRENT_USER DEFAULT DEFERRABLE DESC DISTINCT DO ELSE END EXCEPT FALSE FETCH FOR FOREIGN FREEZE FROM FULL GRANT GROUP HAVING ILIKE IN INITIALLY INNER INTERSECT INTO IS ISNULL JOIN LATERAL LEADING LEFT LIKE LIMIT LOCALTIME LOCALTIMESTAMP NATURAL NOT NOTNULL NULL OFFSET ON ONLY OR ORDER OUTER OVERLAPS PLACING PRIMARY REFERENCES RETURNING RIGHT SELECT SESSION_USER SIMILAR SOME SYMMETRIC SYSTEM_USER TABLE TABLESAMPLE THEN TO TRAILING TRUE UNION UNIQUE USER USING VARIADIC VERBOSE WHEN WHERE WINDOW WITH",
  oracle: "ACCESS ADD ALL ALTER AND ANY AS ASC AUDIT BETWEEN BY CHAR CHECK CLUSTER COLUMN COMMENT COMPRESS CONNECT CREATE CURRENT DATE DECIMAL DEFAULT DELETE DESC DISTINCT DROP ELSE EXCLUSIVE EXISTS FILE FLOAT FOR FROM GRANT GROUP HAVING IDENTIFIED IMMEDIATE IN INCREMENT INDEX INITIAL INSERT INTEGER INTERSECT INTO IS LEVEL LIKE LOCK LONG MAXEXTENTS MINUS MLSLABEL MODE MODIFY NOAUDIT NOCOMPRESS NOT NOWAIT NULL NUMBER OF OFFLINE ON ONLINE OPTION OR ORDER PCTFREE PRIOR PRIVILEGES PUBLIC RAW RENAME RESOURCE REVOKE ROW ROWID ROWNUM ROWS SELECT SESSION SET SHARE SIZE SMALLINT START SUCCESSFUL SYNONYM SYSDATE TABLE THEN TO TRIGGER UID UNION UNIQUE UPDATE USER VALIDATE VALUES VARCHAR VARCHAR2 VIEW WHENEVER WHERE WITH",
};
const RESERVED_SET = Object.fromEntries(Object.entries(RESERVED).map(([k, v]) => [k, new Set(v.split(" "))]));
const reservedIn = (tg, name) => RESERVED_SET[isMy(tg.kind) ? "my" : tg.kind === "postgresql" ? "postgresql" : "oracle"].has(str(name).toUpperCase());
// 이름 쓰기: MariaDB · MySQL은 백틱, 나머지는 따옴표 없이(대문자 그대로)
const q = (tg, name) => isMy(tg.kind) ? BT + name + BT : name;
const qList = (tg, names) => names.map(n => q(tg, n)).join(isMy(tg.kind) ? "," : ", ");

/// ── 타입 ────────────────────────────────────────────
// 도메인(데이터타입 T · 길이 L · 소수점 S) → 대상 DB 타입. 못 바꾸면 err(check 오류), 바꾸며 알릴 것은 warn
const NUMERIC_T = new Set(["NUMERIC", "DECIMAL", "DEC", "NUMBER"]);
const INT_DIGITS = { TINYINT: 3, SMALLINT: 5, MEDIUMINT: 7, INT: 10, INTEGER: 10, BIGINT: 19 };
const SERIAL_T = { SMALLSERIAL: "SMALLINT", SERIAL: "INT", BIGSERIAL: "BIGINT" };
const TEXT_T = new Set(["TEXT", "TINYTEXT", "MEDIUMTEXT", "LONGTEXT", "CLOB", "NCLOB"]);
const BLOB_T = new Set(["BLOB", "BYTEA", "LONGBLOB", "MEDIUMBLOB", "TINYBLOB"]);
const CHAR_T = new Set(["CHAR", "CHARACTER", "NCHAR", "VARCHAR", "VARCHAR2", "NVARCHAR", "NVARCHAR2", "CHARACTER VARYING"]);
function domParts(dom) {
  const T = str(dom && dom.type).trim().toUpperCase().replace(/\s+/g, " ");
  const m = T.match(/^([A-Z_][A-Z0-9_ ]*?)\s*(?:\(([^)]*)\))?$/);
  const base = m ? m[1].trim() : T, inner = m && m[2] ? m[2].split(",").map(s => s.trim()) : [];
  return { base, L: str(dom && dom.len).trim() || inner[0] || "", S: str(dom && dom.scale).trim() || inner[1] || "" };
}
const isNumBase = b => NUMERIC_T.has(b) || Object.hasOwn(INT_DIGITS, b) || Object.hasOwn(SERIAL_T, b);
function typeFor(dom, tg, conf) {
  const { base, L, S } = domParts(dom), k = tg.kind, my = isMy(k), pg = k === "postgresql", ora = isOra(k);
  const r = { type: "", base, warn: [], err: "" }, n = parseInt(L, 10);
  const since = t => { const v = dict.DB_SINCE[k] && dict.DB_SINCE[k][t]; return !v || !tg.ver || dict.verGe(tg.ver, v); };
  const where = tg.label + (tg.version ? " " + tg.version : "");
  const fail = why => { r.err = "도메인 '" + dom.name + "'(" + str(dom.type).trim() + (L ? " " + L : "") + ")" + why; return r; };
  if (["VARCHAR", "VARCHAR2", "NVARCHAR", "NVARCHAR2", "CHARACTER VARYING"].includes(base)) {
    if (!n) return fail("의 길이가 없다");
    r.type = ora ? "VARCHAR2(" + n + " " + conf.lenUnit + ")" : "VARCHAR(" + n + ")";
    if (ora && ((conf.lenUnit === "CHAR" && n > 1333) || n > 4000)) r.warn.push("VARCHAR2(" + n + " " + conf.lenUnit + ")는 4000바이트를 넘을 수 있다(" + (conf.lenUnit === "CHAR" ? "한글 3바이트 기준 1333자" : "4000바이트") + "까지 — 넘으면 CLOB 도메인을 쓴다)");
  } else if (["CHAR", "CHARACTER", "NCHAR"].includes(base)) {
    if (!n) return fail("의 길이가 없다");
    r.type = ora ? "CHAR(" + n + " " + conf.lenUnit + ")" : "CHAR(" + n + ")";
  } else if (NUMERIC_T.has(base)) {
    // Oracle · Tibero는 소수 없는 수를 NUMBER(p)로 쓴다(NUMBER(p,0)과 같은 뜻 — 표기를 하나로)
    if (ora && n > 38) return fail("의 자릿수 " + n + " — Oracle · Tibero NUMBER는 38자리까지다");
    const ps = L ? "(" + L + (S !== "" && !(ora && +S === 0) ? "," + S : "") + ")" : "";
    r.type = (my ? "DECIMAL" : pg ? "NUMERIC" : "NUMBER") + ps;
  } else if (base === "DATETIME") r.type = my ? "DATETIME" : pg ? "TIMESTAMP" : "DATE";
  else if (base === "DATE") r.type = "DATE";
  else if (base === "TIMESTAMP") r.type = my ? "DATETIME" : "TIMESTAMP";
  else if (base === "TIME") { if (k === "oracle") return fail(" — Oracle에는 TIME 타입이 없다(DATE · TIMESTAMP 도메인을 쓴다)"); r.type = "TIME"; }
  else if (TEXT_T.has(base)) r.type = my ? (base === "CLOB" || base === "NCLOB" ? "LONGTEXT" : base) : pg ? "TEXT" : "CLOB";
  else if (BLOB_T.has(base)) r.type = my ? (base === "MEDIUMBLOB" || base === "TINYBLOB" ? base : "LONGBLOB") : pg ? "BYTEA" : "BLOB";
  else if (Object.hasOwn(INT_DIGITS, base)) r.type = my ? (base === "INTEGER" ? "INT" : base) : pg ? (base === "TINYINT" ? "SMALLINT" : base === "MEDIUMINT" || base === "INT" ? "INTEGER" : base) : "NUMBER(" + INT_DIGITS[base] + ")";
  else if (Object.hasOwn(SERIAL_T, base)) { const it = SERIAL_T[base]; r.type = my ? it : pg ? (it === "INT" ? "INTEGER" : it) : "NUMBER(" + INT_DIGITS[it] + ")"; r.serial = true; }
  else if (base === "BOOL" || base === "BOOLEAN") {
    if (k === "tibero" || (k === "oracle" && !since("BOOLEAN"))) return fail(" — " + where + "에 BOOLEAN이 없다(여부C1 같은 CHAR(1) Y/N 도메인을 쓴다)");
    r.type = "BOOLEAN";
  } else if (base === "JSON" || base === "JSONB") {
    if (my) { if (!since("JSON")) return fail(" — " + where + "에 JSON이 없다"); r.type = "JSON"; }
    else if (pg) r.type = base;
    else if (k === "oracle" && since("JSON")) r.type = "JSON";
    else { r.type = "CLOB"; if (k === "oracle") { r.jsonCheck = true; r.warn.push("JSON을 CLOB + CHECK (IS JSON)으로 바꿨다(" + where + "에는 JSON 타입이 없다)"); } else r.warn.push("JSON을 CLOB으로 바꿨다(" + where + "에는 JSON 타입이 없다)"); }
  } else if (base === "UUID") {
    if (pg || (k === "mariadb" && since("UUID"))) r.type = "UUID";
    else { r.type = "CHAR(36)"; r.warn.push("UUID를 CHAR(36)으로 바꿨다(" + where + "에는 UUID 타입이 없다)"); }
  } else if (base === "VECTOR") {
    if (!n) return fail("의 차원(길이)이 없다");
    const ok = k === "postgresql" || ((k === "mariadb" || k === "mysql" || k === "oracle") && since("VECTOR"));
    if (!ok) return fail(" — " + where + "에 VECTOR가 없다(MariaDB 11.7 · MySQL 9 · Oracle 23부터, PostgreSQL은 pgvector)");
    r.type = "VECTOR(" + n + ")";
    if (pg) r.vector = true;
  } else if (["FLOAT", "DOUBLE", "REAL", "DOUBLE PRECISION", "BINARY_DOUBLE"].includes(base)) r.type = my ? (base === "DOUBLE PRECISION" || base === "BINARY_DOUBLE" ? "DOUBLE" : base) : pg ? "DOUBLE PRECISION" : "BINARY_DOUBLE";
  else return fail("을 " + where + " 타입으로 바꾸지 못한다");
  return r;
}
// 자동 증가: MariaDB · MySQL은 AUTO_INCREMENT, PostgreSQL 10 이상은 IDENTITY(수 도메인은 정수 타입으로 — p ≤ 9 INT, 그 위는 BIGINT),
// Oracle 12 이상은 NUMBER(p) IDENTITY, Tibero · Oracle 12 미만은 시퀀스. 18자리를 넘는 수 도메인은 MariaDB · MySQL · PostgreSQL에서 BIGINT(big)
function autoFor(dom, tg) {
  const { base, L, S } = domParts(dom), k = tg.kind;
  let it, big = false;
  if (Object.hasOwn(SERIAL_T, base)) it = SERIAL_T[base];
  else if (Object.hasOwn(INT_DIGITS, base)) it = base === "INTEGER" ? "INT" : base;
  else if (NUMERIC_T.has(base)) {
    if (S && +S > 0) return { err: "소수가 있는 도메인이다(" + dom.name + ")" };
    const p = parseInt(L, 10) || 0;
    big = p > 18;
    it = !p || p > 9 ? "BIGINT" : "INT";
  } else return { err: "수 도메인이 아니다(" + dom.name + ")" };
  const changed = NUMERIC_T.has(base);
  if (isMy(k)) return { type: it, auto: "AUTO_INCREMENT", changed, big };
  if (k === "postgresql") {
    const pt = it === "TINYINT" ? "SMALLINT" : it === "INT" || it === "MEDIUMINT" ? "INTEGER" : it;
    const identity = !tg.ver || dict.verGe(tg.ver, "10");
    if (identity) return { type: pt, auto: "GENERATED BY DEFAULT AS IDENTITY", changed, big };
    return { type: pt === "BIGINT" ? "BIGSERIAL" : pt === "SMALLINT" ? "SMALLSERIAL" : "SERIAL", auto: "", changed, big };
  }
  const p = NUMERIC_T.has(base) && parseInt(L, 10) ? parseInt(L, 10) : INT_DIGITS[it] || 19;
  if (k === "oracle" && (!tg.ver || dict.verGe(tg.ver, "12"))) return { type: "NUMBER(" + p + ")", auto: "GENERATED BY DEFAULT AS IDENTITY", changed: false };
  return { type: "NUMBER(" + p + ")", auto: "", seq: true, changed: false };
}
// 기본값: 따옴표 문자열 · 수 · NULL · TRUE/FALSE · 알려진 함수만. "now"는 날짜(DATE) · 일시(DATETIME · TIMESTAMP) 도메인만
const KNOWN_DEFAULT = /^(CURRENT_TIMESTAMP|CURRENT_DATE|CURRENT_TIME|LOCALTIMESTAMP|LOCALTIME|SYSDATE|SYSTIMESTAMP)(\(\d*\))?$|^(NOW|UUID|GEN_RANDOM_UUID|SYS_GUID)\(\)$|^\((CURRENT_DATE|CURRENT_TIMESTAMP)\)$/i;
function defaultOf(c, tg) {
  const v = c.default, k = tg.kind;
  if (/^now$/i.test(v)) {
    if (c.base === "DATE") return { sql: k === "mysql" ? "(CURRENT_DATE)" : isOra(k) ? "TRUNC(SYSDATE)" : "CURRENT_DATE" };
    if (c.base === "DATETIME" || c.base === "TIMESTAMP") return { sql: isOra(k) ? (/^TIMESTAMP/.test(c.type) ? "SYSTIMESTAMP" : "SYSDATE") : "CURRENT_TIMESTAMP" };
    return { err: "default \"now\"는 날짜 · 일시 도메인(DATE · DATETIME · TIMESTAMP) 컬럼에만 쓴다(" + c.domain + " " + c.type + ")" };
  }
  if (/^'(?:[^']|'')*'$/.test(v) || /^[-+]?\d+(\.\d+)?$/.test(v) || /^(NULL|TRUE|FALSE)$/i.test(v) || KNOWN_DEFAULT.test(v)) return { sql: v };
  return { err: "기본값 " + v + "는 따옴표 없는 글자다 — 글자 값은 \"'" + v + "'\"처럼 작은따옴표로 감싸고, 현재 시각은 \"now\"를 쓴다" };
}
// 타입 갈래 · 크기(MariaDB · MySQL 행 크기와 키 길이, utf8mb4 한 글자 4바이트)
const baseOf = ty => str(ty).toUpperCase().replace(/\s*\(.*$/, "").trim();
const INT_T = /^(TINYINT|SMALLINT|MEDIUMINT|INT|INTEGER|BIGINT)$/;
const familyOf = ty => { const b = baseOf(ty); return INT_T.test(b) || /^(DECIMAL|NUMERIC|NUMBER)$/.test(b) ? "num" : CHAR_T.has(b) ? "char" : b; };
const LOB_MY = /^(TINYTEXT|TEXT|MEDIUMTEXT|LONGTEXT|TINYBLOB|BLOB|MEDIUMBLOB|LONGBLOB|JSON)$/, LOB_ORA = /^(CLOB|NCLOB|BLOB)$/;
function myBytes(ty) {
  const m = str(ty).toUpperCase().match(/^([A-Z_ ]+?)\s*(?:\((\d+)(?:,(\d+))?\))?$/), b = m ? m[1].trim() : baseOf(ty), n = m && m[2] ? +m[2] : 0, s = m && m[3] ? +m[3] : 0;
  if (b === "VARCHAR") return n * 4 + (n * 4 > 255 ? 2 : 1);
  if (b === "CHAR") return n * 4;
  if (b === "DECIMAL") { const d = x => Math.floor(x / 9) * 4 + [0, 1, 1, 2, 2, 3, 3, 4, 4][x % 9]; return d((n || 10) - s) + d(s); }
  if (b === "VECTOR") return n * 4 + 2;
  const fixed = { TINYINT: 1, SMALLINT: 2, MEDIUMINT: 3, INT: 4, BIGINT: 8, FLOAT: 4, DOUBLE: 8, DATE: 3, TIME: 3, DATETIME: 8, TIMESTAMP: 4, BOOLEAN: 1, UUID: 16 };
  return Object.hasOwn(fixed, b) ? fixed[b] : 12;   // TEXT · BLOB · JSON은 행에 포인터만 둔다
}
const keyBytes = ty => { const b = baseOf(ty), m = str(ty).match(/\((\d+)/); return (b === "VARCHAR" || b === "CHAR") && m ? +m[1] * 4 : myBytes(ty); };

// ── 설계(model.json) ─────────────────────────────────
function readModel(file) {
  if (!fs.existsSync(file)) stop("model.json이 없습니다 — " + file + " (AI가 SKILL.md의 설계 순서대로 쓴다. 화면 위치별 용어는 " + CMD + " draft)");
  let m;
  try { m = readJson(file); } catch (e) { stop("model.json을 읽지 못했습니다 — " + file + " · " + e.message); }
  if (!isObj(m)) stop("model.json은 { \"tables\": [...] } 객체로 적습니다 — " + file);
  if (m.tables !== undefined && !Array.isArray(m.tables)) stop("model.json의 tables는 배열로 적습니다");
  for (const k of ["questions", "decided"]) if (m[k] !== undefined && !Array.isArray(m[k])) stop("model.json의 " + josa(k, "은", "는") + " 배열로 적습니다");
  if (m.docs !== undefined && !isObj(m.docs)) stop("model.json의 docs는 { \"문서 라벨\": \"저장소 기준 경로\" } 객체로 적습니다");
  m.tables = m.tables || [];
  m.tables.forEach((t, i) => {
    const at = "model.json의 tables " + (i + 1) + "번째";
    if (!isObj(t)) stop(at + "가 { } 객체가 아닙니다");
    if (!str(t.name).trim()) stop(at + "에 name(테이블 논리명)이 없습니다");
    if (!Array.isArray(t.columns)) stop("테이블 '" + t.name + "'의 columns는 배열로 적습니다");
    t.columns.forEach((c, j) => { if (!isObj(c) || !str(c.term).trim()) stop("테이블 '" + t.name + "'의 columns " + (j + 1) + "번째에 term(용어명)이 없습니다"); });
    for (const k of ["fks", "uniques", "indexes", "checks", "notes"]) if (t[k] !== undefined && !Array.isArray(t[k])) stop("테이블 '" + t.name + "'의 " + josa(k, "은", "는") + " 배열로 적습니다");
  });
  return m;
}
// 문서에 있는 용어(공식 · 추가)만 쓴다. 새 판에만 있는 공식 용어는 아직 문서에 없다
const docTerm = (X, name) => (X.termByName.get(nkey(name)) || []).find(t => t.src === "doc" || t.src === "add") || null;
// 없는 용어의 첫 후보 한 줄(dict find와 같은 순서: 용어 → 형식단어를 붙인 용어 → 조합)
function findHint(X, name) {
  const r = dict.ruleFind(X, dict.findOne(X, name)), c = dict.candsOf(r)[0];
  if (!c) return "후보 없음";
  const o = c.o;
  if (c.isTerm) return (o.src === "edition" ? "새 판에만 있는 공식 용어 " : r.term && o === r.term && (r.match === "official" || r.match === "add") ? "용어 " : "이름 바뀜 후보 ") + o.name + " " + o.abbr + " " + o.domain;
  if (o.missing && o.missing.length) return "새 단어 필요: " + o.missing.join(", ") + " (" + o.words.map(w => w.missing !== undefined ? "[" + w.missing + "?]" : w.name).join("+") + ")";
  const d = o.domains && o.domains[0];
  return "조합 후보 " + o.name + " " + o.abbr + " " + (d ? d.name + (d.new ? "(새 도메인)" : "") : "-");
}
// 논리명 안에서 조사처럼 읽힐 낱말(단어로 맞으면 오류로 알린다)
const PARTICLE_WORDS = ["별"];
const wordsText = c => c.words.map(w => w.missing !== undefined ? "[" + w.missing + "?]" : w.name + " " + w.abbr).join(" · ");
const viaCount = c => c.words.filter(w => w.via === "synonym" || w.via === "forbidden").length;
// 테이블 논리명 → 물리명: physical이 있으면 그것(조각이 단어 약어인지 본다), 없으면 prefix + 단어 조합(dict compose)의 첫 후보
function tableName(X, name, physical, conf) {
  const out = { physical: "", errors: [], warnings: [], cands: [] };
  const given = str(physical).trim();
  if (given) {
    out.physical = given;
    if (!/^[A-Z][A-Z0-9_]*$/.test(given)) { out.errors.push("physical " + josa("'" + given + "'", "은", "는") + " 영문 대문자로 시작해 대문자 · 숫자 · '_'로만 적는다"); return out; }
    const body = conf.prefix && given.startsWith(conf.prefix) ? given.slice(conf.prefix.length) : given;
    const bad = body.split("_").filter(p => p && !X.wordByAbbr.has(p));
    if (bad.length) out.warnings.push("physical " + given + "의 조각 " + josa(bad.join(" · "), "은", "는") + " 단어 약어가 아니다");
    return out;
  }
  const cands = dict.compose(X, nkey(name), name).filter(c => !c.words.some(w => w.via === "classword"));
  out.cands = cands;
  const c = cands[0], c2 = cands[1];
  if (!c || c.missing.length) {
    out.errors.push("논리명을 표준 단어로 나누지 못한다" + (c ? " — 새 단어 필요: " + c.missing.join(", ") + " (" + wordsText(c) + ")" : "") + ". 새 dict 추가 파일(<저장소>/unpack/dict/additions-N.json, 비어 있는 다음 번호)의 words에 더하거나(→ dict check <그 파일> → dict write --add <그 파일>) physical을 적는다");
    return out;
  }
  // 조사처럼 쓰인 낱말(메뉴별 → 별 STAR)을 단어로 읽었으면 물리명이 어색하다: physical을 적게 한다
  const part = c.words.find(w => w.missing === undefined && PARTICLE_WORDS.includes(w.name));
  if (part) { out.errors.push("논리명의 " + josa("'" + part.name + "'", "을", "를") + " 단어 " + part.name + "(" + part.abbr + ")로 읽었다(" + conf.prefix + c.abbr + ") — " + josa("'…" + part.name + "'", "은", "는") + " 조사처럼 쓰였을 수 있어 physical을 적는다"); return out; }
  out.physical = conf.prefix + c.abbr;
  if (c2 && !c2.missing.length && c2.abbr !== c.abbr && c2.words.length === c.words.length && viaCount(c2) === viaCount(c))
    out.errors.push("물리명 후보가 둘이다 — " + conf.prefix + c.abbr + " (" + wordsText(c) + ") · " + conf.prefix + c2.abbr + " (" + wordsText(c2) + "). physical에 하나를 적는다");
  else if (viaCount(c)) out.warnings.push("논리명에 단어의 이음동의어 · 금칙어가 있다 — 표준 단어로 쓰면 '" + c.name + "'");
  return out;
}

// ── 검사 · 풀기(plan) ────────────────────────────────
// model.json + 문서 + db.json → 대상마다 테이블 · 컬럼(감사 컬럼 포함) · 타입 · 키 · 이름. 오류 · 경고 · 없는 용어를 함께 모은다
const prefixOf = (a, b) => a.length > 0 && a.length <= b.length && a.every((x, i) => x === b[i]);
const sameList = (a, b) => a.length === b.length && prefixOf(a, b);
const sameSet = (a, b) => a.length === b.length && a.slice().sort().join(",") === b.slice().sort().join(",");
const escRe = s => s.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");
const normExpr = s => str(s).replace(/\s+/g, "").replace(/\x60/g, "").toUpperCase();
// HNSW where 비교 키: 따옴표 밖만 normExpr처럼(공백 · 대소문자 무시), 작은따옴표 글자 값('ko' · 'KO')은 그대로 둔다
const normWhere = s => str(s).split(/('(?:[^']|'')*')/).map((p, i) => i % 2 ? p : normExpr(p)).join("");
// 작은따옴표 글자 값을 비운다(MariaDB · MySQL은 백슬래시 이스케이프도 본다): 글자 값 밖의 ; · -- · /* · #만 보려고
const noLit = (s, my) => str(s).replace(my ? /'(?:[^'\\]|\\.|'')*'/g : /'(?:[^']|'')*'/g, "''");
const fillName = (tpl, v) => tpl.replace(/\{(table|base|parent|child|nn)\}/g, (m, k) => v[k] !== undefined ? v[k] : m);
const NAME_RE = /^[A-Z][A-Z0-9_]*$/;
// 뜻이 같은 타입은 같게 본다(Oracle · Tibero NUMBER(p,0) = NUMBER(p))
// PostgreSQL 10 미만의 자동 증가 SERIAL은 그 정수 타입과 같게 본다(FK 자식은 정수 타입으로 받는다)
const SERIAL_INT = { SMALLSERIAL: "SMALLINT", SERIAL: "INTEGER", BIGSERIAL: "BIGINT" };
const typeKey = ty => { const k = str(ty).toUpperCase().replace(/\s+/g, "").replace(/^NUMBER\((\d+),0\)$/, "NUMBER($1)"); return SERIAL_INT[k] || k; };
// FK 자식 · 부모 타입이 다를 때 DB마다 실제로 FK가 걸리는지: "warn"(걸린다) · "err"(걸리지 않는다)
//   MariaDB · MySQL: 정수 · DECIMAL은 타입 · 자릿수 · 소수점이, 날짜 · 시각은 타입이 같아야 한다
//   PostgreSQL: 정수 계열끼리 · NUMERIC끼리는 걸리고, 정수와 NUMERIC이 섞이거나 날짜 · 시각 타입이 다르면 안 된다
//   Oracle · Tibero: NUMBER끼리는 자릿수가 달라도 걸리고, DATE와 TIMESTAMP가 섞이면 안 된다
const PG_INT = /^(SMALLINT|INTEGER|INT|BIGINT|SMALLSERIAL|SERIAL|BIGSERIAL)$/;
function fkTypeLevel(kind, a, b) {
  const ba = baseOf(a), bb = baseOf(b);
  if (familyOf(a) === "char" && familyOf(b) === "char") return "warn";
  if (kind === "postgresql") return (PG_INT.test(ba) && PG_INT.test(bb)) || (ba === "NUMERIC" && bb === "NUMERIC") ? "warn" : "err";
  if (isOra(kind)) return ba === "NUMBER" && bb === "NUMBER" ? "warn" : "err";
  return "err";
}
const FK_TYPE_RULE = {
  my: "정수 · DECIMAL의 타입 · 자릿수 · 소수점과 날짜 · 시각 타입이 같아야 FK가 걸린다",
  pg: "정수 계열끼리 · NUMERIC끼리만 FK가 걸리고 날짜 · 시각은 같은 타입이어야 한다",
  ora: "NUMBER끼리 · 같은 날짜 타입끼리만 FK가 걸린다(DATE와 TIMESTAMP를 섞지 않는다)",
};
function planOf(ctx, X, model, written) {
  const { conf, rules } = ctx;
  const P = { errors: [], warnings: [], missing: new Map(), tables: [], targets: ctx.targets, names: {} };
  const E = (what, msg) => P.errors.push(what + ": " + msg), W = (what, msg) => P.warnings.push(what + ": " + msg);
  const miss = (name, where) => { const k = nkey(name); if (!P.missing.has(k)) P.missing.set(k, { name, where: [] }); const m = P.missing.get(k); if (!m.where.includes(where)) m.where.push(where); };
  for (const tg of P.targets) if (!tg.ok) E("대상 '" + tg.name + "'", (tg.kind ? tg.label : "모르는 DB 종류 '" + tg.dbms + "'") + " — 이번 판은 지원하지 않음(MariaDB · MySQL · PostgreSQL · Oracle · Tibero)");
  if (!P.targets.length) E("db.json", "dbs(대상 DB)가 없다 — dict 설정 때 적는다");
  const tgSeen = new Set();
  for (const tg of P.targets) { if (tgSeen.has(nkey(tg.name))) E("db.json", josa("dbs의 이름 '" + tg.name + "'", "이", "가") + " 두 번 나온다 — 대상마다 다른 이름을 적는다"); tgSeen.add(nkey(tg.name)); }
  if (model.questions && model.questions.length) E("questions " + model.questions.map((x, i) => str(x && x.id).trim() || "#" + (i + 1)).join(" · "), "사용자에게 물을 것(questions)이 남았다 — ddl ask로 묻고 답을 model.json에 반영한 뒤 지운다");
  if (conf.del) { const dt = docTerm(X, conf.del); if (dt && !/^여부/.test(str(dt.domain).trim())) E("db.json ddl.del", josa("삭제 여부 용어 '" + dt.name + "'의 도메인 " + str(dt.domain).trim(), "이", "가") + " 여부 도메인이 아니다 — 'Y' · 'N'으로 쓰는 여부 도메인 용어를 적는다"); }
  const tgBy = new Map(P.targets.map(tg => [nkey(tg.name), tg]));
  const byLogical = new Map();
  // 이름(name)을 적었으면 그대로 쓴다(길이 · 겹침은 뒤에서 본다)
  const givenName = (item, what) => {
    if (!isObj(item) || item.name == null || item.name === "") return "";
    const n = str(item.name).trim();
    if (!NAME_RE.test(n)) { E(what, "name " + josa("'" + n + "'", "은", "는") + " 영문 대문자로 시작해 대문자 · 숫자 · '_'로만 적는다"); return ""; }
    return n;
  };
  // 1) 테이블: 대상 · 물리명
  for (const mt of model.tables) {
    const name = str(mt.name).trim(), what = "테이블 '" + name + "'";
    const t = { m: mt, name, what, desc: str(mt.desc).trim(), notes: (mt.notes || []).map(oneLine).filter(Boolean), was: str(mt.was).trim(), audit: mt.audit == null ? "all" : str(mt.audit).trim(), cols: [], fks: [], uks: [], ixs: [], cks: [], pk: [], lost: new Set(), ren: new Map() };
    if (byLogical.has(nkey(name))) E(what, "논리명이 두 번 나온다");
    else byLogical.set(nkey(name), t);
    if (str(mt.db).trim()) { t.tg = tgBy.get(nkey(mt.db)); if (!t.tg) E(what, josa("db '" + str(mt.db).trim() + "'", "이", "가") + " db.json의 dbs에 없다(" + P.targets.map(x => x.name).join(" · ") + ")"); }
    else if (P.targets.length === 1) t.tg = P.targets[0];
    else if (P.targets.length > 1) E(what, "대상이 여럿이라 db를 적는다(" + P.targets.map(x => x.name).join(" · ") + ")");
    if (!["all", "insert", "none"].includes(t.audit)) { E(what, "audit는 \"all\" · \"insert\" · \"none\"으로 적는다"); t.audit = "all"; }
    const tn = tableName(X, name, mt.physical, conf);
    t.physical = tn.physical;
    for (const e of tn.errors) E(what, e);
    for (const w of tn.warnings) W(what, w);
    if (!t.desc) W(what, "desc(테이블 설명)가 없다");
    P.tables.push(t);
  }
  // 2) 컬럼: 문서 용어 → 물리명 · 도메인. 감사 컬럼(삭제여부 → 등록 → 수정)을 뒤에 붙인다(모델에 이미 있으면 그 자리)
  const prevSnap = written && Array.isArray(written.snapshot) ? written.snapshot : [];
  for (const t of P.tables) {
    const add = (spec, from) => {
      const term = str(spec.term).trim(), k = nkey(term);
      if (t.cols.some(c => nkey(c.term) === k) || t.lost.has(k)) { if (from === "model") E(t.what, josa("컬럼 '" + term + "'", "이", "가") + " 두 번 나온다"); return; }
      const dt = docTerm(X, term);
      if (!dt) { t.lost.add(k); miss(term, from === "model" ? t.name : "감사 컬럼"); return; }
      const dom = X.domainByName.get(nkey(dt.domain)) || null;
      // pk: true는 컬럼 순서대로, 1부터의 번호는 그 순서로 PK를 묶는다
      const pkv = spec.pk, pkOk = pkv === true || (Number.isInteger(pkv) && pkv >= 1);
      if (pkv != null && pkv !== false && !pkOk) E(t.what + " 컬럼 '" + term + "'", "pk는 true나 1부터의 순서 번호로 적는다");
      const c = { term: dt.name, phys: str(dt.abbr).trim().toUpperCase(), domain: str(dt.domain).trim(), dom, from, pk: pkOk, pkOrder: pkOk && pkv !== true ? pkv : null, nn: pkOk || spec.nn === true,
        default: spec.default == null ? "" : String(spec.default).trim(), autoSpec: spec.auto, note: oneLine(spec.note), was: str(spec.was).trim(), fkSpec: spec.fk,
        personal: typeof spec.personal === "boolean" ? spec.personal : dict.isPersonal(nkey(dt.name)) };
      c.encrypt = typeof spec.encrypt === "boolean" ? spec.encrypt : (!!rules && rules.encrypt === true && c.personal) || /비밀번호$/.test(nkey(dt.name));
      if (!dom) E(t.what + " 컬럼 '" + c.term + "'", josa("도메인 '" + c.domain + "'", "이", "가") + " 문서에 없다");
      t.cols.push(c);
    };
    for (const c of t.m.columns) add(c, "model");
    if (t.audit === "all" && conf.del) add({ term: conf.del, nn: true, default: "'N'" }, "del");
    if (t.audit !== "none") for (const a of conf.audit.insert) add({ term: a.term, nn: true, default: a.default, personal: a.personal, encrypt: a.encrypt }, "insert");
    if (t.audit === "all") for (const a of conf.audit.update) add({ term: a.term, default: a.default, personal: a.personal, encrypt: a.encrypt }, "update");
    const pks = t.cols.filter(c => c.pk), nums = pks.filter(c => c.pkOrder != null);
    if (nums.length && nums.length < pks.length) E(t.what, "pk 순서 번호를 쓰면 PK 컬럼 모두에 적는다(번호 없음: " + pks.filter(c => c.pkOrder == null).map(c => c.term).join(" · ") + ")");
    else if (new Set(nums.map(c => c.pkOrder)).size < nums.length) E(t.what, "pk 순서 번호가 겹친다");
    t.pk = (nums.length && nums.length === pks.length ? pks.slice().sort((a, b) => a.pkOrder - b.pkOrder) : pks).map(c => c.phys);
    if (!t.pk.length && !t.m.columns.some(c => c.pk != null && c.pk !== false && t.lost.has(nkey(c.term)))) E(t.what, "PK가 없다 — 컬럼에 \"pk\": true를 적는다");
    // 이름을 바꾼 컬럼(was): 지난번 물리명 → 그 키의 제약 · 인덱스 이름을 물려받는 데 쓴다
    const pt = prevSnap.find(x => nkey(x.name) === nkey(t.name)) || (t.was ? prevSnap.find(x => nkey(x.name) === nkey(t.was)) : null);
    if (pt && Array.isArray(pt.cols)) for (const c of t.cols) if (c.was) { const o = pt.cols.find(x => nkey(x.term) === nkey(c.was)); if (o && o.phys && o.phys !== c.phys) t.ren.set(c.phys, o.phys); }
  }
  // 3) 타입 · 자동 증가 · 기본값(대상 DB마다)
  const fkTerms = t => new Set(t.cols.filter(c => c.fkSpec != null && c.fkSpec !== false).map(c => nkey(c.term)).concat((t.m.fks || []).flatMap(f => isObj(f) && Array.isArray(f.columns) ? f.columns.map(nkey) : [])));
  let intWarned = false, bigWarned = false;
  for (const t of P.tables) {
    if (!t.tg || !t.tg.ok) continue;
    const tg = t.tg, fkt = fkTerms(t);
    for (const c of t.cols) {
      if (!c.dom) continue;
      const ty = typeFor(c.dom, tg, conf), what = t.what + " 컬럼 '" + c.term + "'";
      if (ty.err) { E(what, ty.err); continue; }
      for (const w of ty.warn) W(what, w);
      Object.assign(c, { type: ty.type, base: ty.base, jsonCheck: !!ty.jsonCheck, vector: !!ty.vector });
      c.auto = c.autoSpec === true || (c.autoSpec === undefined && (!!ty.serial || (!!rules && rules.key === "seq" && c.pk && t.pk.length === 1 && isNumBase(ty.base) && !fkt.has(nkey(c.term)))));
    }
    const autos = t.cols.filter(c => c.auto);
    if (autos.length > 1) E(t.what, "자동 증가(auto) 컬럼이 둘 이상이다: " + autos.map(c => c.term).join(" · "));
    for (const c of autos) {
      const a = autoFor(c.dom, tg), what = t.what + " 컬럼 '" + c.term + "'";
      if (a.err) { E(what, "auto인데 " + a.err); c.auto = false; continue; }
      Object.assign(c, { type: a.type, autoSql: a.auto, nn: true, intAuto: a.changed });
      if (a.seq) t.seqCol = c;
      if (a.changed && !intWarned) { intWarned = true; W("자동 증가", "수 도메인을 정수 타입으로 바꿨다(예: " + t.name + "." + c.phys + " " + c.domain + " → " + a.type + "). 이 키를 가리키는 FK 컬럼도 FK를 따라 끝까지 같은 타입을 따른다"); }
      if (a.big && !bigWarned) { bigWarned = true; W("자동 증가", "18자리를 넘는 수 도메인을 BIGINT로 바꿨다(예: " + t.name + "." + c.phys + " " + c.domain + " → " + a.type + ") — BIGINT는 9,223,372,036,854,775,807(19자리)까지 담는다"); }
      if (c.default) E(what, "자동 증가 컬럼에는 기본값을 두지 않는다");
    }
    for (const c of t.cols) {
      if (!c.default || !c.type || c.auto) continue;
      const what = t.what + " 컬럼 '" + c.term + "'", d = defaultOf(c, tg);
      if (d.err) { E(what, d.err); continue; }
      c.defaultSql = d.sql;
      if (isOra(tg.kind) && c.default === "''") W(what, tg.label + "에서 기본값 ''는 NULL과 같다");
    }
  }
  // dict 추가 파일(additions*.json, 저장소 기준): 키 번호가 아니라고 답한 용어(official의 key: false)와 ddl이 더한 용어를 본다. 읽지 못하면 경고만 한다
  const addFiles = addFilesOf(ctx.repo);
  let adds = null;
  if (addFiles.length) try { adds = mergeAdds(addFiles); } catch (e) { P.warnings.push(e.message); }
  const notKey = new Set((adds && Array.isArray(adds.official) ? adds.official : []).filter(o => isObj(o) && o.key === false).map(o => nkey(o.name)));
  // 키 규칙(rules.key가 자릿수 N — 앱이 만드는 문자 키): 한 컬럼 PK인 문자 번호 키(자동 증가 아님)의 길이가 N이 아니면 알린다. 도메인 분류를 모르면 도메인 이름 앞부분으로 본다
  if (rules && typeof rules.key === "number") for (const t of P.tables) {
    const c = t.pk.length === 1 ? t.cols.find(x => x.phys === t.pk[0]) : null, len = c && c.type ? +(c.type.match(/\((\d+)/) || [])[1] || 0 : 0;
    const cls = c && c.dom ? nkey(c.dom.class) : "", keyClass = cls ? cls === "번호" || cls === "일련번호" : !!c && /^(번호|일련번호)/.test(c.domain);
    if (!c || c.auto || c.autoSpec === true || notKey.has(nkey(c.term)) || familyOf(c.type) !== "char" || !keyClass || !len || len === rules.key) continue;
    W(t.what + " 컬럼 '" + c.term + "'", "PK가 " + c.domain + " " + c.type + "인데 사업 키 규칙(rules.key)은 " + rules.key + "자리 문자다 — 공식 용어를 규칙에 맞춰 바꿀지(override)는 AI가 정하지 않고 사용자에게 묻는다(questions에 넣어 그림과 함께)");
  }
  // 4) UK · 인덱스 · CHECK(용어명 → 물리명)
  const colsOf = (t, terms, what) => {
    if (!Array.isArray(terms) || !terms.length) { E(what, "columns(용어명 배열)가 비었다"); return null; }
    const out = [];
    for (const x of terms) {
      const c = t.cols.find(c => nkey(c.term) === nkey(x));
      if (c) { out.push(c); continue; }
      if (!t.lost.has(nkey(x))) E(what, josa("컬럼 '" + x + "'", "이", "가") + " 테이블 '" + t.name + "'에 없다");
      return null;
    }
    return out;
  };
  // HNSW(pgvector) 인덱스: PostgreSQL의 VECTOR 컬럼 하나 · 연산자 클래스(ops) · WITH(m, ef_construction) · WHERE(checks처럼 {용어})
  const hnswOf = (t, tg, x, cs, w) => {
    if (!tg || !tg.ok) return null;
    if (tg.kind !== "postgresql") { E(w, "HNSW 인덱스는 PostgreSQL(pgvector)에만 있다(" + tg.label + ")"); return null; }
    if (cs.length > 1) { E(w, "HNSW 인덱스는 컬럼 하나만 적는다(" + cs.map(c => c.term).join(", ") + ")"); return null; }
    if (cs[0].type && baseOf(cs[0].type) !== "VECTOR") { E(w, "HNSW 인덱스 컬럼은 VECTOR여야 한다(" + cs[0].phys + " " + cs[0].type + ")"); return null; }
    if (+(str(cs[0].type).match(/\((\d+)\)/) || [])[1] > 2000) { E(w, "HNSW 인덱스는 VECTOR 2000차원까지다(" + cs[0].phys + " " + cs[0].type + ") — 차원을 줄인다(halfvec은 4000차원까지다)"); return null; }
    const ops = str(x.ops).trim(), wi = x.with == null ? {} : x.with;
    if (!HNSW_OPS.includes(ops)) { E(w, "ops(연산자 클래스)는 " + HNSW_OPS.join(" · ") + " 가운데 하나다" + (ops ? "('" + ops + "')" : "")); return null; }
    if (!isObj(wi) || Object.keys(wi).some(k => !["m", "ef_construction"].includes(k) || !Number.isInteger(wi[k]) || wi[k] < 1)) { E(w, "with는 {\"m\": 16, \"ef_construction\": 64}처럼 양의 정수로 적는다"); return null; }
    const hm = wi.m == null ? 16 : wi.m, he = wi.ef_construction == null ? 64 : wi.ef_construction;
    if (hm < 2 || hm > 100 || he < 4 || he > 1000 || he < 2 * hm) { E(w, "with는 m 2~100 · ef_construction 4~1000이고 ef_construction이 m의 2배 이상이다(m = " + hm + ", ef_construction = " + he + ", 적지 않으면 16 · 64)"); return null; }
    const expr = str(x.where).trim(), bad = [];
    if (/;|--|\/\*/.test(noLit(expr))) { E(w, "where에 ; · -- · /*를 적지 않는다(DDL 문장이 끊기거나 뒤가 주석이 된다)"); return null; }
    const fill = f => expr.replace(/\{([^{}]+)\}/g, (m, name) => { const c = t.cols.find(y => nkey(y.term) === nkey(name)); if (!c) { bad.push(name); return m; } return q(tg, f(c.phys)); });
    const where = fill(p => p), alt = fill(p => t.ren.get(p) || p);
    if (bad.length) { if (!bad.every(b => t.lost.has(nkey(b)))) E(w, "where의 {" + uniq(bad).join("} · {") + "}를 풀지 못한다(그 용어의 컬럼이 테이블에 없다)"); return null; }
    return { ops, with: ["m", "ef_construction"].filter(k => wi[k] != null).map(k => k + " = " + wi[k]).join(", "), where, alt: alt !== where ? alt : "" };
  };
  for (const t of P.tables) {
    const tg = t.tg;
    (t.m.uniques || []).forEach((u, i) => { const w = t.what + " uniques " + (i + 1), cs = colsOf(t, isObj(u) ? u.columns : null, w); if (cs) t.uks.push({ cols: cs.map(c => c.phys), given: givenName(u, w) }); });
    (t.m.indexes || []).forEach((x, i) => {
      const w = t.what + " indexes " + (i + 1), cs = colsOf(t, isObj(x) ? x.columns : null, w);
      if (!cs) return;
      const type = isObj(x) && x.type != null ? str(x.type).trim().toLowerCase() : "";
      if (type && type !== "fulltext" && type !== "hnsw") { E(w, "type은 \"fulltext\" · \"hnsw\"만 적는다(보통 인덱스는 type을 적지 않는다)"); return; }
      if (type === "fulltext" && tg && tg.ok && !isMy(tg.kind)) { E(w, "FULLTEXT 인덱스는 MariaDB · MySQL에만 있다(" + tg.label + ") — type을 빼거나 그 DB의 전문 검색을 따로 만든다"); return; }
      if (type !== "hnsw" && ["ops", "with", "where"].some(k => x[k] != null)) { E(w, "ops · with · where는 type \"hnsw\"에만 적는다"); return; }
      const hnsw = type === "hnsw" ? hnswOf(t, tg, x, cs, w) : null;
      if (type === "hnsw" && !hnsw) return;
      t.ixs.push({ cols: cs.map(c => c.phys), auto: false, fulltext: type === "fulltext", hnsw, given: givenName(x, w) });
    });
    if (!tg || !tg.ok) continue;
    const old = p => t.ren.get(p) || p;
    (t.m.checks || []).forEach((ck, i) => {
      const expr = str(isObj(ck) ? ck.expr : ck).trim(), bad = [];
      if (!expr) { E(t.what, "checks " + (i + 1) + "에 expr이 없다"); return; }
      const myq = isMy(tg.kind);
      if ((myq ? /;|--|\/\*|#/ : /;|--|\/\*/).test(noLit(expr, myq))) { E(t.what, "checks " + (i + 1) + "의 expr에 " + (myq ? "; · -- · /* · #" : "; · -- · /*") + "를 적지 않는다(DDL 문장이 끊기거나 뒤가 주석이 된다)"); return; }
      const fill = f => expr.replace(/\{([^{}]+)\}/g, (m, name) => { const c = t.cols.find(x => nkey(x.term) === nkey(name)); if (!c) { bad.push(name); return m; } return q(tg, f(c.phys)); });
      const sql = fill(p => p), alt = fill(old);
      if (bad.length) { if (!bad.every(b => t.lost.has(nkey(b)))) E(t.what, "checks의 {" + uniq(bad).join("} · {") + "}를 풀지 못한다(그 용어의 컬럼이 테이블에 없다)"); return; }
      t.cks.push({ expr: sql, alt, given: givenName(ck, t.what + " checks " + (i + 1)) });
    });
    const has = expr => t.cks.some(k => normExpr(k.expr) === normExpr(expr));
    for (const c of t.cols) {
      if (!c.type) continue;
      if (c.jsonCheck && !has(q(tg, c.phys) + " IS JSON")) t.cks.push({ expr: q(tg, c.phys) + " IS JSON", alt: q(tg, old(c.phys)) + " IS JSON" });
      if (conf.ynCheck && /^여부/.test(c.domain) && CHAR_T.has(c.base) && !has(q(tg, c.phys) + " IN ('Y','N')")) t.cks.push({ expr: q(tg, c.phys) + " IN ('Y','N')", alt: q(tg, old(c.phys)) + " IN ('Y','N')" });
    }
  }
  // 5) FK: 모든 테이블의 컬럼 · UK를 정한 뒤 푼다(부모가 뒤에 와도 되고, 순환 참조도 된다)
  const ON_DELETE = ["CASCADE", "SET NULL", "RESTRICT", "NO ACTION"];
  const addFk = (t, terms, parentName, refTerms, onDelete, where, given) => {
    const what = t.what + " FK(" + where + ")";
    const pn = str(parentName).trim(), p = byLogical.get(nkey(pn)) || P.tables.find(x => x.physical && x.physical === pn.toUpperCase());
    if (!p) { E(what, josa("부모 테이블 '" + pn + "'", "이", "가") + " 모델에 없다"); return; }
    if (p.tg !== t.tg) { E(what, "부모 '" + p.name + "'의 대상 DB가 다르다(" + (p.tg ? p.tg.name : "?") + " · " + (t.tg ? t.tg.name : "?") + ")"); return; }
    let child = colsOf(t, terms, what), parent;
    if (!child) return;
    if (Array.isArray(refTerms) && refTerms.length) { parent = colsOf(p, refTerms, what); if (!parent) return; }
    else {
      // 줄임: 부모의 같은 용어명 PK, 없으면 부모 PK가 컬럼 수와 같을 때 그 PK(PK 순서대로)
      const same = child.map(c => p.cols.find(x => x.pk && nkey(x.term) === nkey(c.term)));
      const pk = p.pk.map(ph => p.cols.find(x => x.phys === ph)).filter(Boolean);
      if (same.every(Boolean)) parent = same;
      else if (pk.length === child.length) parent = pk;
      else { if (pk.length) E(what, "부모 '" + p.name + "'의 PK가 " + pk.length + "개 컬럼이라 가리킬 컬럼을 정하지 못한다 — fks에 columns · refColumns를 적는다"); return; }
    }
    if (parent.length !== child.length) { E(what, "컬럼 수가 다르다(자식 " + child.length + " · 부모 " + parent.length + ")"); return; }
    // 부모 PK · UK와 컬럼 묶음이 같고 순서만 다르면 (자식, 부모) 짝을 부모 키 순서로 맞춘다. 묶음이 다르면 오류
    const pcols = parent.map(c => c.phys), key = [p.pk].concat(p.uks.map(u => u.cols)).find(k => sameSet(k, pcols));
    if (!key) E(what, "부모 컬럼(" + pcols.join(", ") + ")이 부모 '" + p.name + "'의 PK · UK가 아니다");
    else if (!sameList(key, pcols)) { const pairs = key.map(k => pcols.indexOf(k)); child = pairs.map(i => child[i]); parent = pairs.map(i => parent[i]); }
    const od = str(onDelete).trim().toUpperCase().replace(/\s+/g, " ");
    if (od && !ON_DELETE.includes(od)) E(what, "onDelete는 " + ON_DELETE.join(" · ") + " 중 하나로 적는다");
    if (od === "SET NULL") { const bad = child.filter(c => c.nn || c.pk); if (bad.length) E(what, "onDelete \"SET NULL\"인데 " + josa("자식 컬럼 " + bad.map(c => c.phys).join(", "), "이", "가") + " NOT NULL · PK다 — NULL로 바꾸지 못하니 nn을 빼거나 onDelete를 바꾼다"); }
    t.fks.push({ cols: child.map(c => c.phys), parent: p, refCols: parent.map(c => c.phys), childCols: child, parentCols: parent, where, given: given || "",
      onDelete: isOra(t.tg.kind) && (od === "RESTRICT" || od === "NO ACTION") ? "" : ON_DELETE.includes(od) ? od : "" });
    for (const c of child) c.fk = true;
  };
  for (const t of P.tables) {
    if (!t.tg || !t.tg.ok) continue;
    for (const c of t.cols) {
      if (c.fkSpec == null || c.fkSpec === false) continue;
      const s = typeof c.fkSpec === "string" ? { table: c.fkSpec } : isObj(c.fkSpec) ? c.fkSpec : null, what = t.what + " 컬럼 '" + c.term + "'";
      if (!s || !str(s.table).trim()) { E(what, "fk는 \"부모 논리명\"이나 { \"table\", \"column\", \"onDelete\", \"name\" }으로 적는다"); continue; }
      addFk(t, [c.term], s.table, s.column != null ? [s.column] : null, s.onDelete, "컬럼 " + c.term, givenName(s, what + " fk"));
    }
    (t.m.fks || []).forEach((f, i) => {
      const what = t.what + " fks " + (i + 1);
      if (!isObj(f) || !str(f.table).trim()) { E(what, "{ \"columns\", \"table\", \"refColumns\", \"onDelete\", \"name\" }으로 적는다"); return; }
      addFk(t, f.columns, f.table, f.refColumns, f.onDelete, "fks " + (i + 1), givenName(f, what));
    });
  }
  // FK 타입: 자동 증가로 정수 타입이 된 수 도메인 키는 FK를 따라 끝(손자 · 증손)까지 같은 타입을 넘긴다. 그다음 자식 · 부모 타입을 견준다
  const links = P.tables.flatMap(t => t.fks.flatMap(f => f.childCols.map((c, i) => ({ t, f, c, pc: f.parentCols[i] }))));
  for (let moved = true; moved;) {
    moved = false;
    for (const { t, c, pc } of links) {
      if (!pc.intAuto || c.intAuto || !c.type || !pc.type || isOra(t.tg.kind) || !c.dom || !NUMERIC_T.has(domParts(c.dom).base)) continue;
      Object.assign(c, { type: SERIAL_INT[pc.type] || pc.type, intAuto: true });
      moved = true;
    }
  }
  for (const { t, f, c, pc } of links) {
    if (!c.type || !pc.type || typeKey(c.type) === typeKey(pc.type)) continue;
    const what = t.what + " FK(" + f.where + ")", msg = c.phys + "(" + c.domain + " " + c.type + ")과 부모 " + f.parent.physical + "." + pc.phys + "(" + pc.domain + " " + pc.type + ")의 타입이 다르다";
    const k = t.tg.kind, rule = FK_TYPE_RULE[isMy(k) ? "my" : k === "postgresql" ? "pg" : "ora"];
    if (fkTypeLevel(k, c.type, pc.type) === "warn") W(what, msg + " — " + t.tg.label + "에서 FK는 걸리지만 같은 도메인으로 맞추는 게 좋다");
    else E(what, msg + " — " + t.tg.label + "에서는 " + rule + "(같은 도메인을 쓴다)");
  }
  // 6) 같은 키 두 번(오류) · 겹치는 키 · FK 인덱스 · 키 컬럼 타입 · 행 크기
  for (const t of P.tables) {
    const tg = t.tg, ok = tg && tg.ok, ora = ok && isOra(tg.kind), my = ok && isMy(tg.kind), EW = ora ? E : W;
    // 같은 키가 둘이면 이름 하나에 둘이 걸린다: 오류로 알리고 하나만 남긴다
    const once = (list, keyOf, word, label) => list.filter((x, i) => {
      if (list.findIndex(y => keyOf(y) === keyOf(x)) === i) return true;
      E(t.what, "같은 " + word + "가 두 번 나온다 — " + label(x));
      return false;
    });
    t.uks = once(t.uks, u => u.cols.join(","), "UK", u => "(" + u.cols.join(", ") + ")");
    t.ixs = once(t.ixs, x => x.cols.join(",") + ixKind(x) + (x.hnsw && x.hnsw.where ? "|" + normWhere(x.hnsw.where) : ""), "인덱스", x => (x.fulltext ? "FULLTEXT " : x.hnsw ? "HNSW " : "") + "(" + x.cols.join(", ") + ")" + (x.hnsw && x.hnsw.where ? " WHERE " + x.hnsw.where : ""));
    // 같은 컬럼 · ops에 WHERE만 다른 HNSW(부분 인덱스) 묶음은 이름 키가 같다(WHERE만 고쳐도 이름을 지키려고): 각각 name을 적게 하고,
    // 그 이름은 WHERE까지 넣은 키에 적는다(7) — 묶음이 풀려 name을 빼도 남은 인덱스가 제 이름을 찾게
    const hnswBy = new Map(), oldNames = written && isObj(written.names) ? written.names : {};
    for (const x of t.ixs) if (x.hnsw) { const k = "ix|" + t.physical + "|" + x.cols.join(",") + ixKind(x); hnswBy.set(k, (hnswBy.get(k) || []).concat([x])); }
    for (const [k, g] of hnswBy) {
      if (g.length < 2) continue;
      for (const x of g) x.group = true;
      if (g.every(x => x.given)) continue;
      const olds = uniq(g.filter(x => !x.given).map(x => str(oldNames[k + "|" + normWhere(x.hnsw.where)]).trim() || str(oldNames[k]).trim()).filter(Boolean));
      E(t.what, "HNSW 인덱스 " + g.length + "개가 컬럼 · ops가 같고 WHERE만 다르다(" + g[0].cols.join(", ") + " " + g[0].hnsw.ops + ") — 이름이 지난번과 섞이지 않게 각각 name을 적는다" + (olds.length ? " — 지난 이름(" + olds.join(" · ") + ")은 그대로 name에 적는다" : ""));
      t.ixs = t.ixs.filter(x => !g.includes(x) || x === g[0]);
    }
    t.cks = once(t.cks, k => normExpr(k.expr), "CHECK", k => k.expr);
    t.fks = once(t.fks, f => f.cols.join(",") + "|" + f.parent.physical + "(" + f.refCols.join(",") + ")", "FK", f => "(" + f.cols.join(", ") + ") → " + f.parent.physical + "(" + f.refCols.join(", ") + ") — 컬럼 fk와 fks에 같은 것을 적었는지 본다");
    // MariaDB 10.4 이상은 긴 UK(키 3072바이트 넘음 · TEXT · BLOB)를 해시 UNIQUE로 만든다: 경고만 하고, FK가 참조하거나 FK 인덱스로 쓰지 못한다
    if (ok && tg.kind === "mariadb" && (!tg.ver || dict.verGe(tg.ver, "10.4"))) for (const u of t.uks) {
      const cs = u.cols.map(p => t.cols.find(c => c.phys === p)).filter(c => c && c.type), lob = cs.filter(c => LOB_MY.test(baseOf(c.type))), n = cs.reduce((s, c) => s + keyBytes(c.type), 0);
      if (!lob.length && n <= 3072) continue;
      u.hash = true;
      W(t.what, "UK (" + u.cols.join(", ") + ")" + (lob.length ? "에 " + lob.map(c => c.phys + " " + c.type).join(" · ") + " 컬럼이 있다" : "의 키 길이가 " + n + "바이트다") + " — MariaDB가 해시 UNIQUE로 만든다 — 이 UK는 FK가 참조할 수 없다");
    }
    for (const u of t.uks) {
      if (sameList(u.cols, t.pk)) EW(t.what, "UK (" + u.cols.join(", ") + ")가 PK와 같다" + (ora ? " — " + tg.label + "에서는 같은 컬럼 목록의 키를 둘 만들지 못한다" : " — 겹치는 키다"));
      else if (sameSet(u.cols, t.pk)) W(t.what, "UK (" + u.cols.join(", ") + ")가 PK와 컬럼이 같다(순서만 다름)");
    }
    const plain = t.ixs.filter(x => !x.fulltext && !x.hnsw);
    for (const ix of plain) {
      const eq = [t.pk].concat(t.uks.map(u => u.cols)).find(o => sameList(ix.cols, o));
      if (eq) EW(t.what, "인덱스 (" + ix.cols.join(", ") + ")가 " + (eq === t.pk ? "PK" : "UK") + "와 같다" + (ora ? " — " + tg.label + "에서는 같은 컬럼 목록에 인덱스를 둘 만들지 못한다" : " — 겹치는 인덱스다"));
      else if ([t.pk].concat(t.uks.map(u => u.cols), plain.filter(x => x !== ix).map(x => x.cols)).some(o => prefixOf(ix.cols, o))) W(t.what, "인덱스 (" + ix.cols.join(", ") + ")가 PK · UK · 다른 인덱스의 앞부분이다");
    }
    if (conf.fkIndex) for (const f of t.fks) {
      if (![t.pk].concat(t.uks.filter(u => !u.hash).map(u => u.cols), t.ixs.filter(x => !x.fulltext && !x.hnsw).map(x => x.cols)).some(o => prefixOf(f.cols, o))) t.ixs.push({ cols: f.cols.slice(), auto: true, fulltext: false, given: "" });
    }
    if (!ok) continue;
    // 키에 넣지 못하는 타입 · 키 길이(MariaDB · MySQL utf8mb4 한 글자 4바이트, 3072바이트까지)
    const keyCheck = (cols, word) => {
      const cs = cols.map(p => t.cols.find(c => c.phys === p)).filter(c => c && c.type), at = word + " (" + cols.join(", ") + ")";
      const lob = cs.filter(c => (my ? LOB_MY : ora ? LOB_ORA : /^$/).test(baseOf(c.type))), vec = tg.kind === "postgresql" ? cs.filter(c => baseOf(c.type) === "VECTOR") : [];
      if (vec.length) W(t.what, at + "에 VECTOR 컬럼이 있다(" + vec.map(c => c.phys + " " + c.type).join(" · ") + ") — btree 키 한 줄은 2704바이트까지라(VECTOR(n) 한 값은 4×n+8바이트) 넘으면 INSERT가 실패한다 — 벡터 검색은 \"type\": \"hnsw\" 인덱스로 한다");
      if (lob.length) { E(t.what, at + "에 " + lob.map(c => c.phys + " " + c.type).join(" · ") + " — " + (my ? "TEXT · BLOB · JSON" : "CLOB · BLOB") + " 컬럼은 PK · UK · 인덱스에 넣지 못한다"); return; }
      if (my) { const n = cs.reduce((s, c) => s + keyBytes(c.type), 0); if (n > 3072) E(t.what, at + "의 키 길이가 " + n + "바이트다(" + tg.label + " 3072바이트까지, utf8mb4 한 글자 4바이트) — 컬럼을 줄이거나 짧은 도메인을 쓴다"); }
    };
    keyCheck(t.pk, "PK");
    for (const u of t.uks) if (!u.hash) keyCheck(u.cols, "UK");
    for (const x of t.ixs) {
      if (x.hnsw) continue;
      if (!x.fulltext) { keyCheck(x.cols, x.auto ? "FK 인덱스" : "인덱스"); continue; }
      const bad = x.cols.map(p => t.cols.find(c => c.phys === p)).filter(c => c && c.type && familyOf(c.type) !== "char" && !/TEXT$/.test(baseOf(c.type)));
      if (bad.length) E(t.what, "FULLTEXT 인덱스 (" + x.cols.join(", ") + ")에 글자 아닌 컬럼이 있다: " + bad.map(c => c.phys + " " + c.type).join(" · "));
    }
    if (my) {
      // AUTO_INCREMENT 컬럼은 PK나 인덱스의 첫 컬럼이어야 한다
      const firsts = [t.pk].concat(t.uks.map(u => u.cols), t.ixs.filter(x => !x.fulltext).map(x => x.cols)).map(k => k[0]);
      for (const c of t.cols.filter(c => c.auto && c.type)) if (!firsts.includes(c.phys)) E(t.what + " 컬럼 '" + c.term + "'", "AUTO_INCREMENT 컬럼은 PK나 인덱스의 첫 컬럼이어야 한다(" + tg.label + ") — pk 순서 번호(\"pk\": 1)로 앞에 두거나 이 컬럼으로 시작하는 indexes를 더한다");
      // 행 크기: 컬럼 최대 바이트 합이 65,535를 넘으면 테이블을 만들지 못한다
      const n = t.cols.reduce((s, c) => s + (c.type ? myBytes(c.type) : 0), 0);
      if (n > 65535) E(t.what, "컬럼 최대 크기 합이 " + n + "바이트다(" + tg.label + " 행 한도 65,535바이트, utf8mb4 한 글자 4바이트) — 긴 글자 컬럼은 내용 도메인을 TEXT · CLOB 쪽으로 바꾼다");
    }
  }
  // 해시 UNIQUE가 된 UK는 FK가 참조할 수 없다(부모 PK가 같은 컬럼이면 PK를 가리킨다)
  for (const t of P.tables) for (const f of t.fks) {
    const u = f.parent.uks.find(x => x.hash && sameSet(x.cols, f.refCols));
    if (u && !sameSet(f.parent.pk, f.refCols)) E(t.what + " FK(" + f.where + ")", "부모 '" + f.parent.name + "'의 UK (" + u.cols.join(", ") + ")는 MariaDB가 해시 UNIQUE로 만드는 키라 FK가 참조할 수 없다 — 부모 PK나 짧은 UK를 가리킨다");
  }
  // 7) 제약 · 인덱스 이름: name을 적었으면 그것, 지난번에 쓴 이름(model.written.json의 names)은 그대로, 새것은 그 테이블 · 종류에서 쓴 적 없는 다음 번호.
  //    컬럼 이름을 바꿨으면(was) 지난 물리명으로 만든 키의 이름을 물려받는다
  const old = written && isObj(written.names) ? written.names : {};
  // name으로 준 이름은 자동 번호가 피한다(겹치면 다음 번호)
  const givenAll = new Set(P.tables.flatMap(t => [].concat(t.uks, t.cks, t.ixs, t.fks).map(x => x.given)).filter(Boolean));
  // {nn}이 없는 틀(FK_{parent}_TO_{child} 등)로 만든 이름이 겹치면 _02, _03 …을 붙인다: 같은 대상에서 이번에 정한 이름 · 지난 이름(아래) · name으로 준 이름을 피한다
  const takenBy = new Map(), plans = [];
  for (const t of P.tables) {
    if (!t.tg || !t.tg.ok || !t.physical) continue;
    const my = isMy(t.tg.kind), base = conf.prefix && t.physical.startsWith(conf.prefix) ? t.physical.slice(conf.prefix.length) : t.physical;
    const v0 = { table: t.physical, base, child: t.physical }, T = t.physical, oc = (tt, cols) => cols.map(p => tt.ren.get(p) || p);
    const items = [];
    if (!my) items.push({ kind: "pk", key: "pk|" + T + "|" + t.pk.join(","), alt: "pk|" + T + "|" + oc(t, t.pk).join(","), set: n => { t.pkName = n; } });
    for (const u of t.uks) items.push({ kind: "uk", key: "uk|" + T + "|" + u.cols.join(","), alt: "uk|" + T + "|" + oc(t, u.cols).join(","), given: u.given, set: n => { u.name = n; } });
    for (const c of t.cks) items.push({ kind: "ck", key: "ck|" + T + "||" + normExpr(c.expr), alt: "ck|" + T + "||" + normExpr(c.alt || c.expr), given: c.given, set: n => { c.name = n; } });
    // HNSW는 WHERE까지 넣은 키(wkey)도 둔다: 묶음(group)의 이름은 그 키에만 적고, name 없는 HNSW는 그 키를 먼저 찾는다
    for (const x of t.ixs) { const ft = ixKind(x), key = "ix|" + T + "|" + x.cols.join(",") + ft; items.push({ kind: "ix", key, alt: "ix|" + T + "|" + oc(t, x.cols).join(",") + ft, wkey: x.hnsw ? key + "|" + normWhere(x.hnsw.where) : "", group: !!x.group, given: x.given, set: n => { x.name = n; } }); }
    for (const f of t.fks) items.push({ kind: "fk", key: "fk|" + T + "|" + f.cols.join(",") + "|" + f.parent.physical + "(" + f.refCols.join(",") + ")", alt: "fk|" + T + "|" + oc(t, f.cols).join(",") + "|" + f.parent.physical + "(" + oc(f.parent, f.refCols).join(",") + ")", given: f.given, v: { parent: f.parent.physical }, set: n => { f.name = n; } });
    if (t.seqCol) items.push({ kind: "seq", key: "seq|" + T, alt: "seq|" + T, set: n => { t.seqName = n; } });
    plans.push({ t, v0, T, items });
  }
  // 지난번 이름 가운데 이번 모델에 남는 키의 이름만 피한다. 없어진 제약 · 키의 이름은 다시 써도 된다(PK 컬럼을 바꿔도 PK_{table}이 그대로)
  const oldLive = new Set(plans.flatMap(p => p.items.map(it => it.given ? "" : (it.wkey && str(old[it.wkey]).trim()) || str(old[it.key]).trim() || str(old[it.alt]).trim())).filter(Boolean));
  // 한 테이블에 여럿인 종류(fk · uk · ix · ck)는 지난 이름을 모두 피한다(지운 키를 되돌리면 지난 이름을 다시 받으니 다른 키가 그 이름을 쓰지 않게)
  const oldAll = new Set(Object.values(old).map(n => str(n).trim()).filter(Boolean));
  for (const { t, v0, T, items } of plans) {
    if (!takenBy.has(t.tg)) takenBy.set(t.tg, new Set());
    const taken = takenBy.get(t.tg);
    for (const kind of ["pk", "uk", "ck", "ix", "fk", "seq"]) {
      const tpl = conf.naming[kind], mine = items.filter(i => i.kind === kind);
      if (!mine.length) continue;
      const re = new RegExp("^" + escRe(fillName(tpl, Object.assign({}, v0, { parent: "\u0001", nn: "\u0002" }))).replace(/\u0001/g, "[A-Z0-9_]+").replace("\u0002", "(\\d+)") + "$");
      const nums = Object.entries(old).filter(([k]) => k.startsWith(kind + "|" + T + "|")).map(([, n]) => (re.exec(str(n)) || [])[1]).filter(Boolean).map(Number);
      let next = Math.max(0, ...nums) + 1;
      for (const it of mine) {
        let name = it.given || (it.wkey && str(old[it.wkey]).trim()) || str(old[it.key]).trim() || str(old[it.alt]).trim();
        if (!name) {
          const make = () => fillName(tpl, Object.assign({}, v0, it.v || {}, { nn: n2(next) }));
          name = make();
          if (tpl.includes("{nn}")) { while (givenAll.has(name)) { next++; name = make(); } next++; }
          else { const avoid = kind === "pk" || kind === "seq" ? oldLive : oldAll; for (let i = 2, b = name; taken.has(name) || avoid.has(name) || givenAll.has(name); i++) name = b + "_" + n2(i); }
        }
        taken.add(name);
        it.set(name);
        P.names[it.group ? it.wkey : it.key] = name;
      }
    }
  }
  // 8) 이름 검사: 겹침(대상 안) · 길이(DB 한도와 maxLen) · 예약어
  for (const tg of P.targets) {
    if (!tg.ok) continue;
    const lim = Math.min(nameLimit(tg), conf.maxLen || Infinity), limWhy = conf.maxLen && conf.maxLen < nameLimit(tg) ? "maxLen " + conf.maxLen + "자" : tg.label + " 한도 " + nameLimit(tg) + "자";
    const check = (name, what, word) => {
      if (name.length > lim) E(what, josa(word + " " + name, "이", "가") + " " + name.length + "자다(" + limWhy + ")");
      if (reservedIn(tg, name)) (isMy(tg.kind) ? W : E)(what, josa(word + " " + name, "은", "는") + " " + tg.label + " 예약어다" + (isMy(tg.kind) ? "(백틱으로 감싸 쓴다)" : ""));
    };
    // 이름 겹침: 인덱스 쪽(PK · UK · 인덱스)과 제약 쪽(PK · UK · CHECK · FK)을 따로 본다(FK와 같은 이름의 인덱스는 MariaDB가 FK에 붙이는 꼴이라 괜찮다)
    const tables = new Map(), ixNames = new Map(), conNames = new Map();
    for (const t of P.tables.filter(x => x.tg === tg && x.physical)) {
      if (tables.has(t.physical)) E(t.what, josa("테이블 물리명 " + t.physical, "이", "가") + " '" + tables.get(t.physical) + "'과 겹친다");
      else tables.set(t.physical, t.name);
      check(t.physical, t.what, "물리명");
      const cn = new Map();
      for (const c of t.cols) {
        if (cn.has(c.phys)) E(t.what, josa("컬럼 물리명 " + c.phys, "이", "가") + " 겹친다('" + cn.get(c.phys) + "' · '" + c.term + "')");
        else cn.set(c.phys, c.term);
        check(c.phys, t.what + " 컬럼 '" + c.term + "'", "물리명");
      }
      const dup = (map, list, word) => { for (const n of list.filter(Boolean)) { if (map.has(n)) E(t.what, josa(word + " 이름 " + n, "이", "가") + " 겹친다(" + map.get(n) + ") — name을 적거나 write --renumber로 새로 매긴다"); else map.set(n, t.name); } };
      dup(ixNames, [t.pkName].concat(t.uks.map(x => x.name), t.ixs.map(x => x.name)), "인덱스");
      dup(conNames, [t.pkName].concat(t.uks.map(x => x.name), t.cks.map(x => x.name), t.fks.map(x => x.name)), "제약");
      for (const n of uniq([t.pkName, t.seqName].concat(t.uks.map(x => x.name), t.cks.map(x => x.name), t.ixs.map(x => x.name), t.fks.map(x => x.name)).filter(Boolean))) check(n, t.what, "이름");
    }
  }
  // ddl이 dict 추가 파일에 더했지만 모델에서 쓰지 않는 용어(답 때문에 테이블이 빠지면 남는다). 추가 파일이 없으면 넘어간다
  if (adds) {
    // 문서에 실제로 있는 용어만(아직 dict write --add 하지 않은 것은 문서에 없다)
    const un = unusedAdded(adds, usedTerms(model, conf)).filter(n => docTerm(X, n));
    if (un.length) W("dict 추가 파일", "ddl이 문서에 더했지만 모델에서 쓰지 않는 용어 " + un.length + "개 · " + un.join(", "));
  }
  // 없는 용어: 한 번씩, 쓰는 곳과 dict find의 첫 후보를 붙인다
  for (const m of P.missing.values()) {
    m.find = findHint(X, m.name);
    E("용어 '" + m.name + "'", "문서에 없다(" + m.where.join(" · ") + ") — " + m.find);
  }
  P.columns = P.tables.reduce((n, t) => n + t.cols.length, 0);
  return P;
}

// ── DDL 쓰기 ─────────────────────────────────────────
// 대상 하나의 DDL(UTF-8, LF). 순서: (Oracle · Tibero SET DEFINE OFF) → 머리 주석 → SET NAMES · 확장 → 시퀀스 → 테이블(주석 · CREATE TABLE · COMMENT ON) → 인덱스 → FK(ALTER TABLE)
function ddlText(P, tg, conf, meta) {
  const my = isMy(tg.kind), ts = P.tables.filter(t => t.tg === tg), L = [];
  const auditOf = list => list.map(a => { const t = P.tables.flatMap(x => x.cols).find(c => nkey(c.term) === nkey(a.term)); return a.term + (t ? "(" + t.phys + ")" : ""); });
  // SQL*Plus가 '&'를 치환 변수로 읽지 않게 맨 앞에 둔다
  if (isOra(tg.kind)) L.push("SET DEFINE OFF;");
  L.push("-- " + tg.name + " DDL (" + tg.label + (tg.version ? " " + tg.version : "") + ")");
  L.push("-- unpack ddl로 만듦 · 데이터표준문서 " + (meta.docVersion || "?") + " · 테이블정의서 " + meta.tdefVersion + " · " + meta.date);
  L.push("-- 목표 스키마이며 운영 DB에 다시 돌리는 변경 SQL이 아니다");
  L.push("-- 이름 규칙: 테이블 " + (conf.prefix || "") + "<단어 약어> · 컬럼 표준용어 약어 · " + (my ? "PK 이름 없음(PRIMARY)" : "PK " + conf.naming.pk) + " · FK " + conf.naming.fk + " · UK " + conf.naming.uk + " · IX " + conf.naming.ix + " · CK " + conf.naming.ck + (ts.some(t => t.seqName) ? " · 시퀀스 " + conf.naming.seq : ""));
  L.push("-- 감사 컬럼: " + [].concat(conf.del ? [conf.del + "(" + ((P.tables.flatMap(x => x.cols).find(c => nkey(c.term) === nkey(conf.del)) || {}).phys || "?") + ")"] : [], auditOf(conf.audit.insert), auditOf(conf.audit.update)).join(" · ") + " — audit \"insert\" 테이블은 등록 컬럼만, \"none\"은 없음");
  if (my && !conf.charset) L.push("-- 문자집합: 테이블에 적지 않았다 — 서버 · DB 기본 문자집합이 utf8mb4인지 확인한다(아니면 db.json ddl.charset에 utf8mb4를 적는다)");
  L.push("");
  if (my) L.push("SET NAMES utf8mb4;", "");
  if (tg.kind === "postgresql" && ts.some(t => t.cols.some(c => c.vector))) L.push("CREATE EXTENSION IF NOT EXISTS vector;", "");
  const seqs = ts.filter(t => t.seqName);
  for (const t of seqs) L.push("CREATE SEQUENCE " + t.seqName + " START WITH 1 INCREMENT BY 1 NOCACHE;");
  if (seqs.length) L.push("");
  for (const t of ts) {
    L.push("-- " + oneLine(t.name), "-- " + t.physical);
    for (const s of t.desc.split(/\r?\n/).map(oneLine).filter(Boolean)) L.push("-- " + s);
    for (const s of t.notes) L.push("-- " + s);
    if (t.seqName) L.push("-- " + t.seqCol.phys + ": " + t.seqName + ".NEXTVAL로 채운다");
    for (const c of t.cols) if (c.note) L.push("-- " + c.phys + ": " + c.note);
    L.push("CREATE TABLE " + q(tg, t.physical) + " (");
    const body = [];
    for (const c of t.cols) {
      const parts = [q(tg, c.phys), c.type];
      if (c.autoSql) parts.push(c.autoSql);
      if (c.defaultSql) parts.push("DEFAULT " + c.defaultSql);
      if (c.nn) parts.push("NOT NULL");
      if (my) parts.push("COMMENT " + sqlStr(c.term, true));
      body.push({ text: "  " + parts.join(" "), note: " -- " + c.term + " (" + c.domain + ")" });
    }
    body.push({ text: "  " + (my ? "" : "CONSTRAINT " + t.pkName + " ") + "PRIMARY KEY (" + qList(tg, t.pk) + ")" });
    for (const u of t.uks) body.push({ text: "  CONSTRAINT " + q(tg, u.name) + " UNIQUE (" + qList(tg, u.cols) + ")" });
    for (const c of t.cks) body.push({ text: "  CONSTRAINT " + q(tg, c.name) + " CHECK (" + c.expr + ")" });
    body.forEach((b, i) => L.push(b.text + (i < body.length - 1 ? "," : "") + (b.note || "")));
    L.push(my ? ")" + (conf.charset ? " DEFAULT CHARSET=" + conf.charset : "") + " COMMENT=" + sqlStr(t.name, true) + ";" : ");");
    if (!my) {
      L.push("COMMENT ON TABLE " + t.physical + " IS " + sqlStr(t.name) + ";");
      for (const c of t.cols) L.push("COMMENT ON COLUMN " + t.physical + "." + c.phys + " IS " + sqlStr(c.term) + ";");
    }
    L.push("");
  }
  const ixs = ts.flatMap(t => t.ixs.map(x => ({ t, x })));
  for (const { t, x } of ixs) L.push("CREATE " + (x.fulltext ? "FULLTEXT " : "") + "INDEX " + q(tg, x.name) + " ON " + q(tg, t.physical) + (x.hnsw ? " USING hnsw (" + q(tg, x.cols[0]) + " " + x.hnsw.ops + ")" + hnswTail(x.hnsw) : " (" + qList(tg, x.cols) + ")") + ";");
  if (ixs.length) L.push("");
  const fks = ts.flatMap(t => t.fks.map(f => ({ t, f })));
  for (const { t, f } of fks) L.push("ALTER TABLE " + q(tg, t.physical) + " ADD CONSTRAINT " + q(tg, f.name) + " FOREIGN KEY (" + qList(tg, f.cols) + ") REFERENCES " + q(tg, f.parent.physical) + " (" + qList(tg, f.refCols) + ")" + (f.onDelete ? " ON DELETE " + f.onDelete : "") + ";");
  if (fks.length) L.push("");
  return L.join("\n");
}

// ── 지난번과 비교(변경이력) ───────────────────────────
// 테이블정의서에 쓰는 것만 담는다(설명 · 메모는 DDL 주석에만 있어 판을 올리지 않는다)
function snapshotOf(P) {
  return P.tables.map(t => ({
    name: t.name, physical: t.physical, db: t.tg ? t.tg.name : "", pk: t.pk.slice(),
    cols: t.cols.map(c => ({ term: c.term, phys: c.phys, type: c.type || "", nn: !!c.nn, pk: !!c.pk, fk: !!c.fk, default: c.defaultSql || "", auto: !!c.auto, personal: !!c.personal, encrypt: !!c.encrypt })),
    uks: t.uks.map(u => ({ name: u.name, cols: u.cols })), ixs: t.ixs.map(x => Object.assign({ name: x.name, cols: x.cols }, x.fulltext ? { fulltext: true } : {}, x.hnsw ? { hnsw: { ops: x.hnsw.ops, with: x.hnsw.with, where: x.hnsw.where } } : {})),
    cks: t.cks.map(c => ({ name: c.name, expr: c.expr })),
    fks: t.fks.map(f => ({ name: f.name, cols: f.cols, parent: f.parent.physical, refCols: f.refCols, onDelete: f.onDelete })),
  }));
}
const nullText = c => c.nn ? "NOT NULL" : "NULL 허용";
const colText = c => c.type + " / " + nullText(c) + (c.pk ? " / PK" : "") + (c.default ? " / 기본값 " + c.default : "");
const ynText = v => v ? "Y" : "N";
// 지난 모델(prev)과 이번 모델(cur)의 다른 곳: 변경이력(발생시) 행과 제.개정이력 개요의 개수
function diffOf(prev, cur, P) {
  const rows = [], n = { tAdd: 0, tDel: 0, tRen: 0, cAdd: 0, cDel: 0, cChg: 0, cOrd: 0, pkOrd: 0, kAdd: 0, kDel: 0, kChg: 0 };
  const was = new Map(P.tables.filter(t => t.was).map(t => [nkey(t.name), t.was]));
  const used = new Set();
  const find = t => { let p = prev.find(x => nkey(x.name) === nkey(t.name)); if (!p && was.has(nkey(t.name))) p = prev.find(x => nkey(x.name) === nkey(was.get(nkey(t.name)))); return p; };
  for (const t of cur) {
    const p = find(t), mt = P.tables.find(x => nkey(x.name) === nkey(t.name));
    if (!p) { n.tAdd++; rows.push({ table: t.physical, col: "", kind: "테이블 추가", detail: "없음 → " + t.name + "(" + t.physical + ") · 컬럼 " + t.cols.length + "개" }); continue; }
    used.add(p);
    if (p.name !== t.name || p.physical !== t.physical) { n.tRen++; rows.push({ table: t.physical, col: "", kind: "이름 변경", detail: p.name + "(" + p.physical + ") → " + t.name + "(" + t.physical + ")" }); }
    const cwas = new Map(mt ? mt.cols.filter(c => c.was).map(c => [nkey(c.term), c.was]) : []), cused = new Set(), pairs = [];
    for (const c of t.cols) {
      let o = p.cols.find(x => nkey(x.term) === nkey(c.term));
      if (!o && cwas.has(nkey(c.term))) o = p.cols.find(x => nkey(x.term) === nkey(cwas.get(nkey(c.term))));
      if (!o) { n.cAdd++; rows.push({ table: t.physical, col: c.phys, kind: "컬럼 추가", detail: "없음 → " + c.term + "(" + c.phys + ") " + colText(c) }); continue; }
      cused.add(o);
      pairs.push([o, c]);
      const ch = [];
      if (o.term !== c.term || o.phys !== c.phys) ch.push(["이름 변경", o.term + "(" + o.phys + ") → " + c.term + "(" + c.phys + ")"]);
      if (o.type !== c.type) ch.push(["타입 변경", o.type + " → " + c.type]);
      if (o.nn !== c.nn) ch.push(["NULL 변경", nullText(o) + " → " + nullText(c)]);
      if (o.pk !== c.pk) ch.push(["PK 변경", (o.pk ? "PK" : "PK 아님") + " → " + (c.pk ? "PK" : "PK 아님")]);
      if (o.default !== c.default) ch.push(["기본값 변경", (o.default || "없음") + " → " + (c.default || "없음")]);
      if (o.auto !== undefined && o.auto !== c.auto) ch.push(["자동 증가 변경", ynText(o.auto) + " → " + ynText(c.auto)]);
      if (o.personal !== undefined && o.personal !== c.personal) ch.push(["개인정보 여부 변경", ynText(o.personal) + " → " + ynText(c.personal)]);
      if (o.encrypt !== undefined && o.encrypt !== c.encrypt) ch.push(["암호화 여부 변경", ynText(o.encrypt) + " → " + ynText(c.encrypt)]);
      if (ch.length) { n.cChg++; for (const [kind, detail] of ch) rows.push({ table: t.physical, col: c.phys, kind, detail }); }
    }
    for (const o of p.cols) if (!cused.has(o)) { n.cDel++; rows.push({ table: t.physical, col: o.phys, kind: "컬럼 삭제", detail: o.term + "(" + o.phys + ") " + colText(o) + " → 없음" }); }
    // 남아 있는 컬럼끼리의 순서가 바뀌었으면 한 줄
    const before = p.cols.filter(o => cused.has(o)), after = pairs.map(x => x[0]);
    if (before.some((o, i) => o !== after[i])) { n.cOrd++; rows.push({ table: t.physical, col: "", kind: "컬럼 순서 변경", detail: before.map(o => o.phys).join(", ") + " → " + pairs.map(x => x[1].phys).join(", ") }); }
    if (Array.isArray(p.pk) && p.pk.join(",") !== t.pk.join(",") && sameSet(p.pk, t.pk)) { n.pkOrd++; rows.push({ table: t.physical, col: "", kind: "PK 순서 변경", detail: "(" + p.pk.join(", ") + ") → (" + t.pk.join(", ") + ")" }); }
    // 같은 이름의 키는 한 키로 본다: 컬럼 이름만 바뀌었으면(was) 줄을 쓰지 않고(컬럼 이름 변경 줄이 있다), 컬럼 묶음 · 뜻이 바뀌었으면 '변경' 한 줄
    const back = (tbl, cols) => cols.map(c => (tbl && tbl.ren && tbl.ren.get(c)) || c), mtOf = phys => P.tables.find(x => x.physical === phys);
    const keyRows = (label, list, olist, text, oldText, colsOf) => {
      for (const x of list) {
        const o = olist.find(y => y.name === x.name);
        if (o && (text(o) === text(x) || text(o) === oldText(x))) continue;
        if (o) { n.kChg++; rows.push({ table: t.physical, col: "", kind: label + (colsOf(o) !== colsOf(x, true) ? " 컬럼 변경" : " 변경"), detail: o.name + " " + text(o) + " → " + text(x) }); continue; }
        n.kAdd++; rows.push({ table: t.physical, col: "", kind: label + " 추가", detail: "없음 → " + x.name + " " + text(x) });
      }
      for (const o of olist) if (!list.some(x => x.name === o.name)) { n.kDel++; rows.push({ table: t.physical, col: "", kind: label + " 삭제", detail: o.name + " " + text(o) + " → 없음" }); }
    };
    const fkText = (f, cols, ref) => "(" + cols.join(", ") + ") → " + f.parent + "(" + ref.join(", ") + ")" + (f.onDelete ? " ON DELETE " + f.onDelete : "");
    const ixText = (x, cols, alt) => "(" + cols.join(", ") + ")" + (x.fulltext ? " FULLTEXT" : "") + (x.hnsw ? " HNSW " + x.hnsw.ops + hnswTail(x.hnsw, alt) : "");
    const colsKey = (x, now) => (now ? back(mt, x.cols || []) : x.cols || []).join(",");
    keyRows("FK", t.fks, p.fks || [], f => fkText(f, f.cols, f.refCols), f => fkText(f, back(mt, f.cols), back(mtOf(f.parent), f.refCols)), colsKey);
    // 인덱스 · CHECK의 지난 글은 모델 쪽에서 alt(이름을 바꾸기 전 컬럼으로 쓴 WHERE · expr)를 찾는다(스냅숏에는 없다)
    keyRows("인덱스", t.ixs, p.ixs || [], x => ixText(x, x.cols), x => { const k = mt && mt.ixs.find(y => y.name === x.name); return ixText(k || x, back(mt, x.cols), true); }, colsKey);
    keyRows("UK", t.uks, p.uks || [], x => "(" + x.cols.join(", ") + ")", x => "(" + back(mt, x.cols).join(", ") + ")", colsKey);
    keyRows("CHECK", t.cks, p.cks || [], x => "(" + x.expr + ")", x => { const k = mt && mt.cks.find(y => y.name === x.name); return "(" + (k && k.alt ? k.alt : x.expr) + ")"; }, x => "");
  }
  for (const p of prev) if (!used.has(p)) { n.tDel++; rows.push({ table: p.physical, col: "", kind: "테이블 삭제", detail: p.name + "(" + p.physical + ") → 없음" }); }
  const parts = [];
  if (n.tAdd) parts.push("테이블 " + n.tAdd + "개 추가");
  if (n.tDel) parts.push("테이블 " + n.tDel + "개 삭제");
  if (n.tRen) parts.push("테이블 " + n.tRen + "개 이름 변경");
  if (n.cAdd) parts.push("컬럼 " + n.cAdd + "개 추가");
  if (n.cDel) parts.push("컬럼 " + n.cDel + "개 삭제");
  if (n.cChg) parts.push("컬럼 " + n.cChg + "개 변경(" + uniq(rows.filter(r => r.col && !/추가$|삭제$/.test(r.kind)).map(r => r.kind)).join(" · ") + ")");
  if (n.cOrd) parts.push("테이블 " + n.cOrd + "개 컬럼 순서 변경");
  if (n.pkOrd) parts.push("테이블 " + n.pkOrd + "개 PK 순서 변경");
  if (n.kAdd) parts.push("키 · 인덱스 " + n.kAdd + "개 추가");
  if (n.kDel) parts.push("키 · 인덱스 " + n.kDel + "개 삭제");
  if (n.kChg) parts.push("키 · 인덱스 " + n.kChg + "개 변경");
  return { rows, counts: n, summary: parts.join(" · ") };
}

// ── eXERD 사전 ───────────────────────────────────────
// 문서의 행(공식 + 추가)만 문서 순서대로. 판에만 있는 공식 행(edition)은 문서에 없으니 넣지 않는다
const docRows = (X, kind) => X[kind].filter(r => r.src === "doc" || r.src === "add");
// eXERD가 쓰는 꼴: 2칸 들여쓰기, CRLF
function xdicText(X) {
  const terms = docRows(X, "terms"), tags = [], tagAt = new Map();
  for (const t of terms) { const d = str(t.domain).trim(); if (d && !tagAt.has(d)) { tagAt.set(d, tags.length); tags.push(d); } }
  const L = ['<?xml version="1.0" encoding="utf-8"?>', '<tm:TermDictionary xmlns:tm="http://exerd.com/term-model" version="1.1">'];
  for (const t of terms) {
    const d = str(t.domain).trim(), abbr = str(t.abbr).trim(), syn = str(t.synonyms).split(/[,，]/).map(s => s.trim()).filter(s => s && s !== "-");
    const head = '  <term name="' + xa(str(t.name).trim()) + '" description="' + xa(str(t.desc).trim()) + '" physicalName="' + xa(abbr) + '" physicalDescription="' + xa(abbr) + '"' + (d ? ' tag="//@tag.' + tagAt.get(d) + '"' : "");
    if (!syn.length) { L.push(head + "/>"); continue; }
    L.push(head + ">");
    for (const s of syn) L.push("    <synonyms>" + xt(s) + "</synonyms>");
    L.push("  </term>");
  }
  for (const d of tags) L.push('  <tag name="' + xa(d) + '"/>');
  L.push("</tm:TermDictionary>");
  return { text: L.join("\r\n") + "\r\n", terms: terms.length, tags: tags.length };
}
// UUID: 16바이트를 base64url(패딩 없이 22자)로. 다시 만들어도 같게 sha1(productId | 이름)의 앞 16바이트
const b64u = buf => buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const uuidOf = (head, s) => head + "_" + b64u(crypto.createHash("sha1").update(s, "utf8").digest().subarray(0, 16));
// 도메인 사전: 대상 DB 종류 하나에 하나. 그 DB 타입으로 바꾸지 못하는 도메인은 빼고 센다
function xdmnText(X, tg, conf) {
  const product = PRODUCT[tg.kind], skipped = [];
  const L = ['<?xml version="1.0" encoding="UTF-8"?>', '<e:DomainDefinition xmlns:xmi="http://www.omg.org/XMI" xmlns:e="http://exerd.tomato.com/model" xmi:version="2.0" UUID="' + uuidOf("DDefinition", product + "|") + '" productId="' + product + '" version="3.3.10.20210202-0941">'];
  let n = 0;
  for (const d of docRows(X, "domains")) {
    const name = str(d.name).trim(), ty = typeFor(d, tg, conf);
    if (!name) continue;
    if (ty.err) { skipped.push(name); continue; }
    const store = str(d.store).trim(), comment = store ? "저장:" + store : str(d.desc).trim();
    // Oracle · Tibero는 길이 단위 없이(VARCHAR2(100)) — DDL만 CHAR · BYTE를 적는다
    const type = isOra(tg.kind) ? ty.type.replace(/\s+(CHAR|BYTE)\)$/, ")") : ty.type;
    L.push('  <domain UUID="' + uuidOf("Domain", product + "|" + name) + '"' + (comment ? ' comment="' + xa(comment) + '"' : "") + ' name="' + xa(name) + '" suggestedDataType="' + xa(type) + '"/>');
    n++;
  }
  L.push("</e:DomainDefinition>");
  return { text: L.join("\r\n") + "\r\n", domains: n, skipped };
}

// ── 테이블정의서.xlsx ─────────────────────────────────
// 표지 판 · 날짜, 제.개정이력 한 줄, 테이블목록 · 테이블명세서는 모델에서 다시, 변경이력(발생시)은 지난 모델과 다른 곳을 붙인다.
// 칸 서식은 그 시트의 견본 행(목록 7행, 명세 7~12행, 개정 8행, 변경 5행)의 s 값을 열마다 그대로 쓴다
const mergeRefs = xml => (xml.match(/<mergeCell\b[^>]*\/>/g) || []).map(m => (m.match(/\sref="([^"]+)"/) || [])[1]).filter(Boolean);
const refSpan = ref => { const m = str(ref).match(/^([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/); return m ? { c1: m[1], r1: +m[2], c2: m[3] || m[1], r2: +(m[4] || m[2]) } : null; };
const shiftRef = (ref, d) => { const x = refSpan(ref); return x.c1 + (x.r1 + d) + ":" + x.c2 + (x.r2 + d); };
function setMerges(xml, refs) {
  const body = refs.length ? '<mergeCells count="' + refs.length + '">' + refs.map(r => '<mergeCell ref="' + r + '"/>').join("") + "</mergeCells>" : "";
  if (/<mergeCells\b/.test(xml)) return xml.replace(/<mergeCells\b[^>]*?(?:\/>|>[\s\S]*?<\/mergeCells>)/, () => body);
  return body ? xml.replace("</sheetData>", () => "</sheetData>" + body) : xml;
}
// 견본 행을 r행으로 옮겨 쓴다. vals: 열 번호 → 값(글자) 또는 { num }. 이름표 칸(견본의 글자)은 그대로 둔다
function cloneRow(sample, r, vals, sst, attrs) {
  let x = dict.rowOpen(r, attrs !== undefined ? attrs : sample.attrs);
  for (const c of sample.cells) {
    const ref = dict.colName(c.col) + r, v = vals[c.col];
    if (v === undefined) x += dict.cellXml(ref, c.s, dict.cellText(c, sst));
    else if (isObj(v)) x += dict.cellXml(ref, c.s, String(v.num), true);
    else x += dict.cellXml(ref, c.s, v);
  }
  return x + "</row>";
}
const hasValue = (row, sst, from) => row.cells.some(c => c.col >= (from || 0) && dict.cellText(c, sst).trim());
function sheetOf(book, key, file) {
  const sh = book.sheet(SHEET[key]);
  if (!sh) stop(file + "에 '" + SHEET[key] + "' 시트가 없습니다 — 테이블정의서 양식이 아닙니다(지우거나 옮기고 다시 쓰면 양식에서 새로 만든다)");
  return sh;
}
const ynOf = b => b ? "Y" : "N";
const sysOf = tg => tg ? tg.name + " / " + tg.label : "";
// 사람이 적는 칸: 테이블정의서는 늘 양식(template.xlsx)에서 새로 만들고(엑셀이 저장하며 서식 번호를 바꿔도 양식 서식을 쓴다),
// 지난 파일에서는 이 칸들과 제.개정이력 · 변경이력 행, 테이블목록 담당자(TABLE ID로)의 값만 옮긴다
const KEEP_CELLS = {
  cover: ["B9", "F13", "H14", "F15", "F17"],   // 사업명 · 프로젝트명 · 프로젝트ID · 프로젝트 관리자 · 작성자(H15 문서버전 · H17 작성일자는 ddl이 쓴다)
  list: ["E4"],                                 // 시스템명
  spec: ["E4", "F4", "I4"],                     // 시스템명(E4 · F4) · 서브시스템
};
// 지난 파일 칸 값: 수(날짜 일련번호 포함)는 {num}으로 — 양식 칸의 날짜 서식으로 다시 날짜가 된다. 나머지는 글자
function valueOf(c, sst) {
  if (!c) return "";
  const v = dict.cellText(c, sst);
  return (!c.t || c.t === "n") && /^-?\d+(\.\d+)?(E[-+]?\d+)?$/i.test(v.trim()) ? { num: Number(v) } : v;
}
function writeTdef(book, old, file, P, meta) {
  const sst = book.sst, ver = meta.version, serial = { num: dateSerial(meta.date) };
  const rowsOf = sh => parseRowsOf(book, sh);
  const noSample = (key, rows) => stop(TEMPLATE + "의 '" + SHEET[key] + "' 시트 " + rows + "행(견본)이 없습니다 — 스킬의 양식 파일이 깨졌습니다");
  const blank = row => Object.fromEntries(row.cells.map(c => [c.col, ""]));
  // 지난 파일 읽기(시트가 없으면 옮길 것 없음)
  const oldRows = key => { const sh = old && old.sheet(SHEET[key]); return sh ? parseRowsOf(old, sh) : []; };
  const oldVals = row => Object.fromEntries(row.cells.map(c => [c.col, valueOf(c, old.sst)]));
  const oldCells = (key, refs) => {
    const rows = oldRows(key), out = {};
    for (const ref of refs) {
      const m = ref.match(/^([A-Z]+)(\d+)$/), row = rows.find(r => r.r === +m[2]), v = valueOf(row && row.cells.find(c => dict.colName(c.col) === m[1]), old && old.sst);
      if (isObj(v)) out[ref] = v; else if (v.trim()) out[ref] = { text: v };
    }
    return out;
  };
  // 표지
  const cover = sheetOf(book, "cover", file);
  book.put(cover.path, dict.setCells(book.get(cover.path), Object.assign(oldCells("cover", KEEP_CELLS.cover), { H15: { text: ver }, H17: serial })));
  // 제.개정이력: 지난 행 전부 + 이번 행(8행부터, 병합은 견본 8행과 같게)
  {
    const sh = sheetOf(book, "revs", file), rows = rowsOf(sh), sample = rows.find(r => r.r === 8);
    if (!sample) noSample("revs", 8);
    const all = oldRows("revs").filter(r => r.r >= 8 && hasValue(r, old.sst)).map(oldVals).concat([{ 0: ver, 2: serial, 4: meta.author, 6: meta.summary }]);
    const body = rows.filter(r => r.r < 8).map(r => r.raw).concat(all.map((v, i) => cloneRow(sample, 8 + i, Object.assign(blank(sample), v), sst)));
    let xml = dict.replaceSheetData(book.get(sh.path), body.join(""));
    const ms = mergeRefs(xml), rowM = ms.filter(m => { const s = refSpan(m); return s && s.r1 === 8 && s.r2 === 8; }), last = 7 + all.length;
    xml = setMerges(xml, ms.concat(all.slice(1).flatMap((v, i) => rowM.map(m => shiftRef(m, i + 1)))));
    xml = dict.setDimension(xml, "A1:L" + last);
    book.put(sh.path, xml);
    dict.fixNames(book, sh, last, ["_xlnm.Print_Area"], true);
  }
  // 테이블목록: 6행 머리글 아래를 모델 순서대로. 담당자(F열)는 지난 파일에서 TABLE ID(C열)로 잇는다
  {
    const sh = sheetOf(book, "list", file), rows = rowsOf(sh), sample = rows.find(r => r.r === 7);
    if (!sample) noSample("list", 7);
    const owner = new Map(oldRows("list").filter(r => r.r >= 7).map(oldVals).filter(v => typeof v[2] === "string" && v[2].trim() && v[5] !== undefined && v[5] !== "").map(v => [v[2].trim(), v[5]]));
    const body = rows.filter(r => r.r < 7).map(r => r.raw);
    P.tables.forEach((t, i) => body.push(cloneRow(sample, 7 + i, { 1: { num: i + 1 }, 2: t.physical, 3: t.name, 4: sysOf(t.tg), 5: owner.has(t.physical) ? owner.get(t.physical) : "" }, sst)));
    if (!P.tables.length) body.push(cloneRow(sample, 7, blank(sample), sst));
    const last = 6 + Math.max(1, P.tables.length);
    let xml = dict.replaceSheetData(book.get(sh.path), body.join(""));
    xml = dict.setDimension(xml, "B1:F" + last);
    xml = dict.setCells(xml, Object.assign(oldCells("list", KEEP_CELLS.list), { E2: { text: "Version #:" + ver } }));
    book.put(sh.path, xml);
    dict.fixNames(book, sh, last, ["_xlnm.Print_Area"]);
  }
  // 테이블명세서: 테이블마다 머리 5행(7~11행 견본) + 컬럼 행(12행 견본) + 빈 행 3개(모든 칸 빈 값)
  {
    const sh = sheetOf(book, "spec", file), rows = rowsOf(sh), at = n => rows.find(r => r.r === n);
    const head = [7, 8, 9, 10, 11].map(at), colRow = at(12);
    if (head.some(x => !x) || !colRow) noSample("spec", "7~12");
    let xml = book.get(sh.path);
    const ms = mergeRefs(xml), keep = ms.filter(m => { const s = refSpan(m); return s && s.r2 < 7; });
    const blockM = ms.filter(m => { const s = refSpan(m); return s && s.r1 >= 7 && s.r2 <= 11; });
    const body = rows.filter(r => r.r < 7).map(r => r.raw), M = keep.slice();
    let r = 7;
    for (const t of P.tables) {
      const d = r - 7;
      body.push(cloneRow(head[0], r, {}, sst), cloneRow(head[1], r + 1, { 2: sysOf(t.tg), 4: serial, 8: meta.author }, sst),
        cloneRow(head[2], r + 2, { 2: t.physical }, sst), cloneRow(head[3], r + 3, { 2: t.name }, sst), cloneRow(head[4], r + 4, {}, sst));
      for (const m of blockM) M.push(shiftRef(m, d));
      r += 5;
      t.cols.forEach((c, i) => {
        // 자동 증가는 기본값 칸에 그 방식을 적는다(AUTO_INCREMENT · IDENTITY · 시퀀스)
        const def = c.autoSql ? c.autoSql : t.seqCol === c ? t.seqName + ".NEXTVAL" : c.defaultSql ? c.defaultSql : c.nn ? "" : "NULL";
        body.push(cloneRow(colRow, r++, { 1: { num: i + 1 }, 2: c.phys, 3: c.type || "", 4: c.nn ? "N" : "Y", 5: ynOf(c.pk), 6: ynOf(c.fk), 7: def, 8: c.term, 9: ynOf(c.personal), 10: ynOf(c.encrypt) }, sst));
      });
      for (let k = 0; k < 3; k++) body.push(cloneRow(colRow, r++, blank(colRow), sst));
    }
    if (!P.tables.length) { head.forEach((h, i) => body.push(cloneRow(h, 7 + i, {}, sst))); body.push(cloneRow(colRow, 12, blank(colRow), sst)); r = 13; for (const m of blockM) M.push(m); }
    xml = dict.replaceSheetData(xml, body.join(""));
    xml = setMerges(xml, M).replace(/<rowBreaks\b[^>]*?(?:\/>|>[\s\S]*?<\/rowBreaks>)/, "");
    xml = dict.setDimension(xml, "A1:K" + (r - 1));
    xml = dict.setCells(xml, Object.assign(oldCells("spec", KEEP_CELLS.spec), { F2: { text: "Version #:" + ver } }));
    book.put(sh.path, xml);
    dict.fixNames(book, sh, r - 1, ["_xlnm.Print_Area"]);
  }
  // 변경이력(발생시): 지난 행 전부 + 이번 행(5행부터). 첫 판은 이번 행이 없다
  {
    const kept = oldRows("changes").filter(r => r.r >= 5 && hasValue(r, old.sst, 2)).map(oldVals);
    const all = kept.concat(meta.changes.map((c, i) => ({ 1: { num: kept.length + i + 1 }, 2: c.table, 3: c.col, 4: c.kind, 5: serial, 6: c.detail })));
    if (all.length) {
      const sh = sheetOf(book, "changes", file), rows = rowsOf(sh), sample = rows.find(r => r.r === 5);
      if (!sample) noSample("changes", 5);
      const last = 4 + all.length;
      let xml = dict.replaceSheetData(book.get(sh.path), rows.filter(r => r.r < 5).map(r => r.raw).concat(all.map((v, i) => cloneRow(sample, 5 + i, Object.assign(blank(sample), v), sst))).join(""));
      xml = dict.setDimension(xml, "B2:G" + last);
      book.put(sh.path, xml);
      dict.fixNames(book, sh, last, ["_xlnm.Print_Area"]);
    }
  }
  // 수식(테이블명세서 H2의 작성일자)은 엑셀이 열 때 다시 계산한다
  const wb = book.get(book.wbPath);
  const wb2 = /<calcPr\b[^>]*fullCalcOnLoad=/.test(wb) ? wb : /<calcPr\b/.test(wb) ? wb.replace(/<calcPr\b/, '<calcPr fullCalcOnLoad="1"') : wb.replace("</workbook>", '<calcPr fullCalcOnLoad="1"/></workbook>');
  if (wb2 !== wb) book.put(book.wbPath, wb2);
  dict.dropCalcChain(book);
  dict.touchCore(book);
}
const parseRowsOf = (book, sh) => dict.parseRows(book.get(sh.path));
// 덮어쓰기 전 원본: <ddl.dir>/backup/<이름>_<시각>.xlsx (같은 초에 또 쓰면 -2, -3)
function backupTdef(file, dir) {
  const bdir = path.join(dir, "backup"), ext = path.extname(file), name = path.basename(file, ext) + "_" + dict.stamp();
  fs.mkdirSync(bdir, { recursive: true });
  for (let i = 1; i <= 100; i++) {
    const dest = path.join(bdir, name + (i > 1 ? "-" + i : "") + ext);
    try { fs.copyFileSync(file, dest, fs.constants.COPYFILE_EXCL); return dest; }
    catch (e) { if (e.code !== "EEXIST") throw e; }
  }
  throw new Error("백업 이름을 정하지 못했습니다 — " + bdir);
}

// ── 명령 ────────────────────────────────────────────
// 저장소 · 설정 · 대상 · 산출물 폴더 · model.json 위치를 한 번에 모은다
function contextOf(opt, need) {
  const db = dict.readDbJson();
  if (!db && need) stop("저장소의 unpack/db.json이 없습니다 — dict 설정(대상 DB · 사업 규칙)부터 한다(dict SKILL.md)");
  const conf = confOf(db), rules = db ? dict.rulesOf(db) : null, targets = targetsOf(db);
  const t = dict.findTop(process.cwd()), repo = db ? db.top : t ? t.top : process.cwd();
  const dir = path.isAbsolute(conf.dir) ? conf.dir : path.resolve(repo, conf.dir);
  const m = one(opt, "model"), modelFile = m ? path.resolve(String(m)) : path.join(dir, "model.json");
  return { db, conf, rules, targets, repo, dir, modelFile, doc: dict.docTarget(opt) };
}
function loadDoc(ctx, opt) {
  if (!ctx.doc || !fs.existsSync(ctx.doc.file)) stop("데이터표준문서가 없습니다" + (ctx.doc ? " — " + ctx.doc.file : "") + ". dict로 문서를 먼저 쓴다(dict write --add <저장소>/unpack/dict/additions.json)");
  return dict.loadDict(opt);
}
function readWritten(dir) {
  const f = path.join(dir, WRITTEN);
  if (!fs.existsSync(f)) return null;
  try { const j = readJson(f); return isObj(j) ? j : null; }
  catch (e) { stop(WRITTEN + "을 읽지 못했습니다 — " + f + " · " + e.message + ". 정해 둔 제약 이름이 이 파일에 있어 고쳐서 다시 한다"); }
}
const rel = (ctx, p) => path.relative(ctx.repo, p).replace(/\\/g, "/") || ".";

function cmdInfo(args) {
  const ctx = contextOf(args.opt, false);
  console.log("db.json: " + (ctx.db ? ctx.db.file : "(없음 — dict 설정부터 한다)"));
  console.log("대상: " + (ctx.targets.length ? ctx.targets.map(tg => targetText(tg) + (tg.ok ? "" : "(이번 판은 지원하지 않음)")).join(" · ") : "(없음)"));
  console.log("ddl 규칙: " + confText(ctx.conf, ctx.targets));
  const X = dict.loadDict(args.opt);
  console.log("문서: " + (ctx.doc ? ctx.doc.file + (X.doc ? " (" + (X.doc.version || "판 없음") + ")" : " (아직 없음 — dict write로 만든다)") : "(정하지 않음)"));
  if (fs.existsSync(ctx.modelFile)) {
    const m = readModel(ctx.modelFile), by = new Map();
    for (const t of m.tables) { const k = str(t.db).trim() || (ctx.targets.length === 1 ? ctx.targets[0].name : "(db 없음)"); by.set(k, (by.get(k) || 0) + 1); }
    console.log("model.json: " + ctx.modelFile + " — 테이블 " + m.tables.length + "개" + (by.size ? "(" + [...by].map(([k, n]) => k + " " + n).join(" · ") + ")" : "") + (m.questions && m.questions.length ? " · 물을 것 " + m.questions.length + "개" : ""));
  } else console.log("model.json: " + ctx.modelFile + " (아직 없음)");
  console.log("산출물: " + ctx.dir);
  const w = readWritten(ctx.dir);
  console.log("마지막으로 쓴 판: " + (w ? "테이블정의서 " + (w.version || "?") + " · " + (w.written || "?") + " · 데이터표준문서 " + (w.docVersion || "?") : "(아직 쓰지 않음)"));
  return 0;
}

function cmdName(args) {
  if (!args.pos.length) stop("테이블 논리명을 적습니다: name <한글…>");
  const ctx = contextOf(args.opt, false), X = dict.loadDict(args.opt);
  for (const raw of args.pos) {
    const name = str(raw).trim(), r = tableName(X, name, null, ctx.conf), c = r.cands[0];
    if (!r.errors.length) { console.log(name + " → " + r.physical + " (" + wordsText(c) + ")" + (r.warnings.length ? " — " + r.warnings.join(" · ") : "")); continue; }
    console.log(name + " → " + r.errors.join(" · "));
  }
  return 0;
}

// dict 추가 파일: unpack/dict의 additions.json과 additions-2.json · additions-3.json …(dict draft가 있던 파일을 덮지 않고 번호를 붙인 것).
// 저장소(top · main)마다 모으고 같은 파일 이름은 앞 저장소 것을 쓴다. additions.json이 맨 앞, 그다음 번호 순
function addFilesOf(start) {
  const t = dict.findTop(start || process.cwd()), roots = t ? uniq([t.top, t.main]) : [start || process.cwd()], by = new Map();
  for (const r of roots) {
    const d = path.join(r, "unpack", "dict");
    for (const f of fs.existsSync(d) ? fs.readdirSync(d) : []) if (/^additions(-\d+)?\.json$/i.test(f) && !by.has(f.toLowerCase())) by.set(f.toLowerCase(), path.join(d, f));
  }
  const num = f => +((path.basename(f).match(/-(\d+)\.json$/i) || [])[1] || 0);
  return [...by.values()].sort((a, b) => num(a) - num(b));
}
// 추가 파일 여럿을 하나로: 배열(terms · official …)은 잇고 객체(docs)는 합친다(뒤 파일이 이긴다)
function mergeAdds(files) {
  const out = {};
  for (const f of files) {
    let a;
    try { a = readJson(f); } catch (e) { stop("dict 추가 파일을 읽지 못했습니다 — " + f + " · " + e.message); }
    if (isObj(a)) for (const [k, v] of Object.entries(a)) out[k] = Array.isArray(v) && Array.isArray(out[k]) ? out[k].concat(v) : isObj(v) && isObj(out[k]) ? Object.assign({}, out[k], v) : v;
  }
  return out;
}
// ddl 설계에서 더한 용어(reason에 'ddl 설계에서 더함'이 든 것)는 화면 항목이 아니다
const ddlAdded = e => str(e.reason).includes("ddl 설계에서 더함");
// 모델이 쓰는 용어: 테이블 컬럼과 db.json ddl의 감사 컬럼 · 삭제여부(ddl이 붙인다)
const usedTerms = (model, conf) => new Set(model.tables.flatMap(t => t.columns.map(c => nkey(c.term))).concat(conf.audit.insert.concat(conf.audit.update).map(a => nkey(a.term)), conf.del ? [nkey(conf.del)] : []));
// ddl이 추가 파일에 더했지만 모델이 쓰지 않는 용어(답 때문에 테이블이 빠지면 남는다)
const unusedAdded = (adds, used) => uniq([].concat(Array.isArray(adds.terms) ? adds.terms : [], Array.isArray(adds.official) ? adds.official : [])
  .filter(e => isObj(e) && str(e.name).trim() && ddlAdded(e) && !used.has(nkey(e.name))).map(e => str(e.name).trim()));

// 화면 위치(라벨 + 쪽 묶음 / HTML 파일)마다 표준 용어를 모은다: dict 추가 파일(additions*.json)의 terms · official(source), items.json(reason)
function cmdDraft(args) {
  const ctx = contextOf(args.opt, false);
  const t = dict.findTop(process.cwd()), roots = t ? uniq([t.top, t.main]) : [process.cwd()];
  const pick = n => roots.map(r => path.join(r, "unpack", "dict", n)).find(f => fs.existsSync(f));
  const addFiles = addFilesOf(), itemsFile = pick("items.json");
  if (!addFiles.length && !itemsFile) stop("unpack/dict/additions.json · items.json이 없습니다 — dict draft · write부터 한다");
  const adds = mergeAdds(addFiles), itemsRaw = itemsFile ? readJson(itemsFile) : [];
  const items = Array.isArray(itemsRaw) ? itemsRaw : isObj(itemsRaw) && Array.isArray(itemsRaw.items) ? itemsRaw.items : [];
  const entries = [], covered = new Set();
  for (const e of [].concat(Array.isArray(adds.terms) ? adds.terms : [], Array.isArray(adds.official) ? adds.official : [])) {
    if (!isObj(e) || !str(e.name).trim()) continue;
    const froms = str(e.from).split(",").map(s => s.trim()).filter(Boolean);
    // 화면 이름(from)과 정한 용어 이름(name)을 모두 덮은 것으로 본다(이미 정한 항목이 '정하지 않은 항목'으로 나오지 않게)
    for (const f of froms.concat(str(e.name).trim())) covered.add(nkey(f));
    // ddl 설계에서 더한 용어는 위치 없음 · 모델에 없는 용어에 넣지 않고 아래에서 따로 본다
    if (ddlAdded(e)) continue;
    entries.push({ name: str(e.name).trim(), source: str(e.source).trim() || froms.map(f => str(isObj(e.sourceOf) ? e.sourceOf[f] : "").trim()).filter(Boolean).join(" · ") });
  }
  const undecided = [];
  for (const it of items) {
    if (!isObj(it) || !str(it.name).trim() || covered.has(nkey(it.name))) continue;
    undecided.push({ name: str(it.name).trim(), where: str(it.reason).trim() });
  }
  // 위치 → 용어. 쪽은 같은 용어 묶음이 이어지면 한 줄(p.3-5)로 합친다
  const pages = new Map(), files = new Map(), unplaced = [];
  for (const e of entries) {
    const at = dict.parseSource(e.source);
    if (!at.length) { unplaced.push(e.name); continue; }
    for (const a of at) {
      if (a.pages) for (const p of a.pages) { const k = a.label + "\u0001" + p; if (!pages.has(k)) pages.set(k, { label: a.label, page: p, terms: [] }); pages.get(k).terms.push(e.name); }
      else { const k = a.label + "\u0001" + a.file; if (!files.has(k)) files.set(k, { where: (a.label ? a.label + " " : "") + a.file, terms: [] }); files.get(k).terms.push(e.name); }
    }
  }
  const places = [], byLabel = new Map();
  for (const p of pages.values()) { p.terms = uniq(p.terms); if (!byLabel.has(p.label)) byLabel.set(p.label, []); byLabel.get(p.label).push(p); }
  for (const [label, list] of byLabel) {
    list.sort((a, b) => a.page - b.page);
    for (let i = 0; i < list.length;) {
      let j = i;
      while (j + 1 < list.length && list[j + 1].page === list[j].page + 1 && list[j + 1].terms.join() === list[i].terms.join()) j++;
      places.push({ where: label + " p." + (j > i ? list[i].page + "-" + list[j].page : list[i].page), terms: list[i].terms });
      i = j + 1;
    }
  }
  for (const f of files.values()) places.push({ where: f.where, terms: uniq(f.terms) });
  let notInModel = null, ddlUnused = null;
  if (fs.existsSync(ctx.modelFile)) {
    const m = readModel(ctx.modelFile), used = usedTerms(m, ctx.conf), skip = new Set(used);
    // decided의 항목('이름=화면 글자'면 = 앞)은 따로 정한 것이라 모델 컬럼에 없어도 된다
    for (const d of m.decided || []) if (isObj(d)) for (const x of Array.isArray(d.items) ? d.items : str(d.items).split(/\s*[,·]\s*/)) skip.add(nkey(str(x).split("=")[0]));
    notInModel = uniq(entries.map(e => e.name)).filter(n => !skip.has(nkey(n)));
    // 같은 용어를 두 목록에 함께 보이지 않는다(화면 용어 쪽에 둔다)
    ddlUnused = unusedAdded(adds, used).filter(n => !notInModel.some(x => nkey(x) === nkey(n)));
  }
  const out = one(args.opt, "out") ? path.resolve(String(one(args.opt, "out"))) : path.join(ctx.dir, "draft.json");
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify({ made: dict.localDate(), from: addFiles.concat(itemsFile || []).map(f => rel(ctx, f)), places, unplaced: uniq(unplaced), undecided, notInModel, ddlUnused }, null, 2) + "\n");
  for (const p of places) console.log(p.where + " · " + p.terms.join(", "));
  if (unplaced.length) console.log("위치 없음 · " + uniq(unplaced).join(", "));
  if (undecided.length) console.log("용어를 정하지 않은 화면 항목 " + undecided.length + "개(dict additions에 없음) · " + undecided.map(u => u.name).join(", "));
  if (notInModel) console.log(notInModel.length ? "model.json의 어느 테이블에도 없는 용어 " + notInModel.length + "개 · " + notInModel.join(", ") : "model.json에 화면 용어가 모두 들어 있다");
  if (ddlUnused && ddlUnused.length) console.log("ddl이 문서에 더했지만 모델에서 쓰지 않는 용어 " + ddlUnused.length + "개 · " + ddlUnused.join(", "));
  console.log("위치 " + places.length + "곳 · 용어 " + uniq(entries.map(e => e.name)).length + "개 → " + out);
  return 0;
}

// 대상 하나의 테이블 · 컬럼 · 키 수(write 출력과 check --json의 targets가 같이 쓴다)
function countsOf(P, tg) {
  const ts = P.tables.filter(t => t.tg === tg), n = k => ts.reduce((s, t) => s + t[k].length, 0);
  return { tables: ts.length, columns: ts.reduce((s, t) => s + t.cols.length, 0), fks: n("fks"), uks: n("uks"), indexes: n("ixs"), checks: n("cks") };
}
function checkRun(args) {
  const ctx = contextOf(args.opt, true), X = loadDoc(ctx, args.opt), model = readModel(ctx.modelFile), written = readWritten(ctx.dir);
  // write --renumber: 지난 이름(model.written.json의 names)을 버리고 새로 매긴다
  return { ctx, X, model, written, P: planOf(ctx, X, model, args.opt.renumber && written ? Object.assign({}, written, { names: {} }) : written) };
}
const LIST_MAX = 40;
function printCheck(P) {
  const list = (head, xs) => { if (!xs.length) return; console.log(head + " " + xs.length + "건"); for (const x of xs.slice(0, LIST_MAX)) console.log("  - " + x); if (xs.length > LIST_MAX) console.log("  … 외 " + (xs.length - LIST_MAX) + "건(--json으로 전부 본다)"); };
  console.log("검사: 테이블 " + P.tables.length + "개 · 컬럼 " + P.columns + "개 · 대상 " + (P.targets.map(targetText).join(" · ") || "없음"));
  list("오류", P.errors);
  list("경고", P.warnings);
  if (P.missing.size) console.log("없는 용어는 새 dict 추가 파일 <저장소>/unpack/dict/additions-N.json(비어 있는 다음 번호. 이미 문서에 쓴 additions에는 덧붙이지 않는다)에 더하고(terms · words · domains, reason에 'ddl 설계에서 더함(테이블 X)') → dict check <그 파일> → questions를 다 푼 뒤 dict write --add <그 파일> → ddl check를 다시 돈다");
  if (!P.errors.length) console.log("오류 없음 — " + CMD + " write로 쓴다");
}
function cmdCheck(args) {
  const { P } = checkRun(args);
  if (args.opt.json) console.log(JSON.stringify({ ok: !P.errors.length, errors: P.errors, warnings: P.warnings, missing: [...P.missing.values()].map(m => ({ name: m.name, where: m.where, find: m.find })), tables: P.tables.length, columns: P.columns,
    targets: P.targets.map(tg => Object.assign({ name: tg.name, dbms: tg.dbms, version: tg.version }, countsOf(P, tg))) }, null, 2));
  else printCheck(P);
  return P.errors.length ? 1 : 0;
}

function cmdWrite(args) {
  const t0 = Date.now(), { ctx, X, written, P } = checkRun(args), conf = ctx.conf;
  if (P.errors.length) { printCheck(P); console.log("검사 오류가 있어 쓰지 않았습니다"); return 1; }
  const date = one(args.opt, "date") ? String(one(args.opt, "date")).trim() : dict.localDate();
  const ymd = date.split("-").map(Number), real = new Date(Date.UTC(ymd[0], ymd[1] - 1, ymd[2]));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || real.getUTCFullYear() !== ymd[0] || real.getUTCMonth() !== ymd[1] - 1 || real.getUTCDate() !== ymd[2]) stop("--date는 있는 날짜를 YYYY-MM-DD로 적습니다: " + date);
  let given = one(args.opt, "version");
  if (given !== undefined) { given = String(given).trim(); if (!/^v?\d+(\.\d+)*$/i.test(given)) stop("--version은 v1.2 꼴로 적습니다: " + given); given = "v" + given.replace(/^v/i, ""); }
  // 지난 산출물은 있는데 model.written.json이 없으면(다른 PC에서 썼다) 이름 번호 · 판 · 변경이력의 기준이 없다: 멈추고 길을 알린다
  if (!written && !args.opt.renumber) {
    const left = fs.existsSync(ctx.dir) ? fs.readdirSync(ctx.dir).filter(f => f === TDEF || /_DDL\.sql$/i.test(f)) : [];
    if (left.length) stop(WRITTEN + "이 없는데 지난 산출물(" + left.join(" · ") + ")이 " + rel(ctx, ctx.dir) + "에 있습니다.\n" +
      "  제약 · 인덱스 이름과 판 · 변경이력의 기준이 " + WRITTEN + "에 있어, 그대로 쓰면 이름 번호를 새로 매기고 지난번과 비교하지 못합니다.\n" +
      "  1) 그 산출물을 쓴 PC의 " + WRITTEN + "을 " + rel(ctx, ctx.dir) + "/에 가져와 다시 쓴다\n" +
      "  2) 이름을 새로 매겨도 되면 --renumber를 붙여 다시 쓴다(테이블정의서는 비교 없이 판을 올려 다시 쓰고 변경이력은 붙이지 않는다)");
  }
  fs.mkdirSync(ctx.dir, { recursive: true });
  const snap = snapshotOf(P), prev = written && Array.isArray(written.snapshot) ? written.snapshot : null;
  const tfile = path.join(ctx.dir, TDEF), exists = fs.existsSync(tfile);
  const changed = !prev || JSON.stringify(prev) !== JSON.stringify(snap);
  let ver = written && written.version ? String(written.version) : null, tdefNote = "그대로(모델이 지난번과 같다 — --force면 판을 올려 다시 쓴다)", backup = null;
  if (!exists || changed || args.opt.force) {
    dict.lockCheck(tfile);
    // 결과는 늘 양식에서 새로 만들고, 지난 파일(old)에서는 값만 옮긴다(writeTdef의 KEEP_CELLS)
    const before = exists ? fs.statSync(tfile) : null, book = dict.openBook(TEMPLATE), old = exists ? dict.openBook(tfile) : null;
    let cur = "";
    if (old) { const cv = old.sheet(SHEET.cover); if (cv) { const row = dict.parseRows(old.get(cv.path)).find(r => r.r === 15); cur = dict.cellText(row && row.cells.find(c => c.col === 7), old.sst).trim(); } }
    ver = given || (exists ? dict.bumpVersion(cur || ver || "v1.0") : "v1.0");
    const first = !exists, nocmp = exists && !prev, diff = first || nocmp ? null : diffOf(prev, snap, P);
    const size = "테이블 " + P.tables.length + "개 · 컬럼 " + P.columns + "개";
    const summary = first ? "최초 작성 — " + size : nocmp ? "다시 씀(지난 모델이 없어 비교하지 않음) — " + size : diff.summary || "다시 씀(바뀐 것 없음)";
    writeTdef(book, old, tfile, P, { version: ver, date, author: conf.author, summary, changes: diff ? diff.rows : [] });
    if (exists) backup = backupTdef(tfile, ctx.dir);
    dict.saveBook(book, tfile, false, before);
    tdefNote = ver + " — " + summary + (diff ? " · 변경이력 " + diff.rows.length + "줄" : "");
  }
  const lines = [];
  for (const tg of P.targets) {
    const cnt = countsOf(P, tg);
    if (!cnt.tables) { lines.push(targetText(tg) + ": 테이블 없음 — DDL을 쓰지 않음"); continue; }
    const f = path.join(ctx.dir, fileSafe(tg.name) + "_DDL.sql");
    fs.writeFileSync(f, ddlText(P, tg, conf, { docVersion: X.doc.version, tdefVersion: ver, date }) + "\n");
    lines.push(targetText(tg) + ": 테이블 " + cnt.tables + "개 · 컬럼 " + cnt.columns + "개 · FK " + cnt.fks + "개 · 인덱스 " + cnt.indexes + "개 · UK " + cnt.uks + "개 · CHECK " + cnt.checks + "개 → " + rel(ctx, f));
  }
  const xd = xdicText(X), xdFile = path.join(ctx.dir, XDIC);
  fs.writeFileSync(xdFile, xd.text);
  // 도메인 사전: DB 종류마다 하나. 같은 종류인데 판이 다른 대상이 있으면 그 종류는 대상마다(공통표준도메인_<대상>.xdmn)
  const oks = P.targets.filter(tg => tg.ok), units = [], dm = [];
  for (const k of uniq(oks.map(tg => tg.kind))) {
    const same = oks.filter(tg => tg.kind === k);
    if (uniq(same.map(tg => tg.ver || "")).length === 1) units.push({ tg: same[0], tail: KIND_LABEL[k] });
    else for (const tg of same) units.push({ tg, tail: fileSafe(tg.name) });
  }
  for (const { tg, tail } of units) {
    const r = xdmnText(X, tg, conf);
    const f = path.join(ctx.dir, units.length === 1 ? "공통표준도메인.xdmn" : "공통표준도메인_" + tail + ".xdmn");
    fs.writeFileSync(f, r.text);
    dm.push(rel(ctx, f) + " 도메인 " + r.domains + "개" + (r.skipped.length ? "(" + tg.label + " 타입으로 바꾸지 못해 뺀 것 " + r.skipped.length + "개: " + r.skipped.join(", ") + ")" : ""));
  }
  const names = Object.assign({}, written && isObj(written.names) && !args.opt.renumber ? written.names : {}, P.names);
  fs.writeFileSync(path.join(ctx.dir, WRITTEN), JSON.stringify({ written: date, version: ver, docVersion: X.doc.version || "", names, snapshot: snap }, null, 1) + "\n");
  console.log("썼습니다 — " + ctx.dir);
  for (const l of lines) console.log("  " + l);
  console.log("  " + rel(ctx, tfile) + " " + tdefNote + (backup ? " (원본: " + rel(ctx, backup) + ")" : ""));
  console.log("  " + rel(ctx, xdFile) + " 용어 " + xd.terms + "개 · " + dm.join(" · "));
  if (P.warnings.length) console.log("  경고 " + P.warnings.length + "건 — " + CMD + " check로 본다");
  console.log("  " + ((Date.now() - t0) / 1000).toFixed(1) + "초");
  return 0;
}

// 그림으로 묻기: 찾을 목록(terms · official)은 dict 추가 파일(additions.json · additions-2.json …을 합친 것)에서(items.json은 dict shot이 찾는다), docs · questions · decided는 model.json에서
// 모아 잠깐 쓰는 추가 파일로 dict shot · ask를 부르고 지운다. official은 dict에서 정할 것이라 keep으로 넘겨 여기서 묻지 않는다
const LOOKUP = ".ddl-lookup.tmp.json";
async function viaDict(args, run) {
  const ctx = contextOf(args.opt, false);
  if (!fs.existsSync(ctx.modelFile)) stop("model.json이 없습니다 — " + ctx.modelFile);
  const model = readJson(ctx.modelFile), a = mergeAdds(addFilesOf()), m = isObj(model) ? model : {};
  const merged = Object.assign({}, a, {
    official: (Array.isArray(a.official) ? a.official : []).map(o => isObj(o) ? Object.assign({}, o, { keep: true }) : o),
    docs: Object.assign({}, isObj(a.docs) ? a.docs : {}, isObj(m.docs) ? m.docs : {}),
    questions: Array.isArray(m.questions) ? m.questions : [], decided: Array.isArray(m.decided) ? m.decided : [],
  });
  fs.mkdirSync(ctx.dir, { recursive: true });
  const tmp = path.join(ctx.dir, LOOKUP);
  fs.writeFileSync(tmp, JSON.stringify(merged, null, 1) + "\n");
  try { return await run(tmp, ctx); }
  finally { try { fs.unlinkSync(tmp); } catch (_) { /* 이미 없다 */ } }
}
const cmdShot = args => viaDict(args, tmp => dict.cmdShot({ pos: args.pos, opt: Object.assign({}, args.opt, { add: [tmp] }) }));
// 페이지: --out이 .html · .htm 파일이면 그 파일, 있는 폴더이거나 확장자가 없으면 그 폴더 안에(다른 확장자는 멈춘다), 없으면 <ddl.dir> 안에 물어볼것-YYYYMMDD-HHmm.html(dict와 같은 이름 규칙, 있으면 -2, -3 …)
const cmdAsk = args => viaDict(args, (tmp, ctx) => {
  const given = one(args.opt, "out"), p = given ? path.resolve(String(given)) : "", isDir = !!p && fs.existsSync(p) && fs.statSync(p).isDirectory();
  if (p && !isDir && path.extname(p) && !/\.html?$/i.test(p)) stop("--out은 html 파일(.html · .htm)이나 폴더로 적습니다(확장자가 없으면 폴더): " + p);
  let out = p;
  if (!p || isDir || !/\.html?$/i.test(p)) {
    const base = path.join(p || ctx.dir, "물어볼것-" + dict.stamp().slice(0, 13));
    out = base + ".html";
    for (let i = 2; fs.existsSync(out); i++) out = base + "-" + i + ".html";
  }
  return dict.cmdAsk({ pos: [tmp], opt: Object.assign({}, args.opt, { out: [out] }) });
});

function cmdHelp() {
  console.log([
    "DDL 명령 — 데이터표준문서(dict)와 AI가 쓴 설계(model.json)로 대상 DB별 DDL · 테이블정의서.xlsx · eXERD 사전(xdic · xdmn)을 쓴다.",
    "설계는 정하지 않는다: 무엇을 테이블로 나누고 어떤 컬럼 · 키를 둘지는 model.json에 적는다. 이 명령은 검사 · 변환 · 문서 쓰기만 한다.",
    "",
    "명령",
    "  info                                     db.json · 대상 · ddl 규칙 · 문서 판 · model.json 테이블 수 · 산출물 폴더 · 마지막으로 쓴 판",
    "  name <한글…>                             테이블 논리명 → 물리명 후보(게시물댓글 → T_PST_CMNT (게시물 PST · 댓글 CMNT)). 없는 조각은 '새 단어 필요'",
    "  draft [--out <file>]                     dict additions*.json(additions-2.json …도) · items.json에서 화면 위치별 표준 용어를 모아 draft.json에 쓴다.",
    "                                           model.json이 있으면 어느 테이블에도 없는 용어와 ddl이 더했지만 모델에서 쓰지 않는 용어를 따로 보인다",
    "  check [--json]                           model.json을 문서 · db.json과 맞춰 본다. 오류가 있으면 종료 코드 1",
    "  write [--version vX.Y] [--date YYYY-MM-DD] [--force] [--renumber]",
    "                                           검사 오류가 없으면 DDL(대상마다) · xdic · xdmn을 다시 쓰고, 테이블정의서.xlsx는 모델이 지난번과",
    "                                           다르거나 --force일 때만 판을 올려 쓴다(변경이력을 붙인다). model.written.json 없이 지난 산출물이",
    "                                           있으면 멈춘다 — 그 PC의 model.written.json을 가져오거나 --renumber로 이름을 새로 매긴다(--renumber는 지난 이름을 모두 버린다 — 사용자에게 묻는다)",
    "  shot <이름[=화면 글자]…> [--out <dir>]   dict shot과 같다(찾을 목록은 dict additions*.json · items.json, 문서는 model.json의 docs도)",
    "  ask [--out <html 파일>] [--open]           dict ask와 같다(model.json의 questions · decided를 그림과 함께 묻는 페이지)",
    "                                           기본 <ddl.dir>/물어볼것-YYYYMMDD-HHmm.html. --out은 html 파일이나 폴더(확장자가 없으면 폴더)",
    "",
    "공통 옵션",
    "  --data <dir>     dict 사전 위치(dict와 같게 ${CLAUDE_PLUGIN_DATA}를 넘긴다)",
    "  --doc <xlsx>     데이터표준문서(기본: db.json의 doc)",
    "  --model <json>   설계 파일(기본: <ddl.dir>/model.json)",
    "",
    "설정(db.json의 ddl — 처음 한 번 묻고 AI가 적는다. 빠졌거나 틀린 값은 기본값으로 읽고 알린다)",
    "  dir \"unpack/ddl\" · prefix \"T_\" · audit { insert: [등록 감사 용어…], update: [수정 감사 용어…] } · del \"삭제여부\"(null이면 없음)",
    "  naming { pk, fk, uk, ix, ck, seq } — 자리표 {table} {base} {parent} {child} {nn}. MariaDB · MySQL의 PK는 이름 없이 PRIMARY",
    "  ynCheck true(여부 도메인에 IN ('Y','N')) · fkIndex true(FK 컬럼 인덱스) · lenUnit \"CHAR\"|\"BYTE\"(Oracle · Tibero) · maxLen · author",
    "  charset null(MariaDB · MySQL 테이블에 DEFAULT CHARSET을 적을 값, null이면 서버 기본값) · audit 항목은 {term, default, personal, encrypt}로도",
    "",
    "model.json",
    "  tables[]: name(논리명) · physical · db · desc · source · audit(\"all\"|\"insert\"|\"none\") · was · notes · columns · fks · uniques · indexes · checks",
    "  columns[]: term(문서 용어명) · pk(true | PK 안 순서 번호 1, 2…) · nn · default(작은따옴표 글자 · 수 · NULL · 함수, \"now\"는 날짜 · 일시 컬럼의 현재 시각)",
    "             · auto · fk(\"부모 논리명\" | {table, column, onDelete, name}) · personal · encrypt · note · was",
    "  fks · uniques · indexes · checks 항목의 name은 그대로 쓴다. indexes의 type \"fulltext\"는 MariaDB · MySQL만, \"hnsw\"(ops · with · where)는 PostgreSQL VECTOR 컬럼 하나만",
    "  docs · questions · decided: dict additions와 같은 모양(shot · ask가 쓴다). questions가 남으면 check 오류",
    "",
    "규칙",
    "  - 산출물: <ddl.dir>/<대상>_DDL.sql · 테이블정의서.xlsx · 공통표준용어.xdic · 공통표준도메인[_<DBMS>|_<대상>].xdmn · model.written.json · backup/",
    "  - model.json이 원본이다. 테이블목록 · 테이블명세서는 매번 모델에서 다시 쓰니 손으로 고친 것은 남지 않는다.",
    "  - 한 번 정한 제약 · 인덱스 이름은 model.written.json에 남아 다음 판에도 같다. 새것은 쓰지 않은 다음 번호다. {nn}이 없는 틀은 겹치면 _02 …을 붙인다.",
    "  - 쓰기 전에 엑셀 잠금 파일(~$<파일명>)이 있으면 멈춘다. 덮어쓰기 전 원본은 <ddl.dir>/backup/에 둔다.",
    "  - DDL은 목표 스키마다(운영 DB에 다시 돌리는 변경 SQL이 아니다). ERD 파일(.exerd)은 exerd 스킬이 이 DDL로 쓴다.",
  ].join("\n"));
  return 0;
}

const COMMANDS = {
  help: { run: cmdHelp, opts: ["data"] },
  info: { run: cmdInfo, opts: ["data", "doc", "model"] },
  name: { run: cmdName, opts: ["data", "doc"] },
  draft: { run: cmdDraft, opts: ["data", "model", "out"] },
  check: { run: cmdCheck, opts: ["data", "doc", "model", "json"] },
  write: { run: cmdWrite, opts: ["data", "doc", "model", "version", "date", "force", "renumber"] },
  shot: { run: cmdShot, opts: ["data", "model", "out"] },
  ask: { run: cmdAsk, opts: ["data", "doc", "model", "out", "open"] },
};

async function main() {
  const argv = process.argv.slice(2);
  const name = argv[0] === undefined || argv[0] === "-h" || argv[0] === "--help" ? "help" : argv[0];
  const cmd = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : null;
  if (!cmd) stop("모르는 명령입니다: " + name + "\n" + CMD + " help 로 명령을 확인합니다.");
  const args = parseArgs(argv.slice(1));
  for (const k of Object.keys(args.opt)) {
    if (!cmd.opts.includes(k)) stop(name + "에는 " + josa("--" + k, "을", "를") + " 쓸 수 없습니다. 쓸 수 있는 것: " + (cmd.opts.map(o => "--" + o).join(" ") || "(없음)"));
  }
  // 번들 판을 받은 판 폴더에 한 번 보관하고(dict와 같게), db.json이 git에 올라가게 unpack/.gitignore를 맞춘다
  if (["info", "name", "check", "write", "ask"].includes(name)) dict.keepBundle(dict.dataRoot(args.opt));
  if (["info", "write"].includes(name)) dict.shareDbJson();
  return (await cmd.run(args)) || 0;
}

main().then(code => { process.exitCode = code; }, e => {
  if (e instanceof dict.Stop) { console.error(e.message); process.exitCode = e.code; return; }
  console.error("DDL 명령이 실패했습니다 — " + ((e && e.stack) || e));
  process.exitCode = 1;
});
