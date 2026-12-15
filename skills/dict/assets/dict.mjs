#!/usr/bin/env node
// 데이터 사전 명령 — 행안부 공공데이터 공통표준(용어 · 단어 · 도메인)으로 데이터 항목의 이름 · 약어 · 도메인을 정하고
// 데이터표준문서.xlsx(정해진 양식)를 쓴다. AI가 SKILL.md 순서대로 부른다.
// 사전: 스킬에 든 판(data/<YYYYMMDD>)과 받은 판(<data>/dict/editions/<YYYYMMDD>) 중 가장 새 판을 쓴다.
// 상태(받은 판 · 확인 기록)는 --data 폴더(${CLAUDE_PLUGIN_DATA})에만 쓴다. 스킬 폴더는 버전마다 새로 생겨서다.
// Node 18 이상이면 따로 설치할 것 없이 돈다(내장 모듈만 쓴다). 사용법: node dict.mjs help

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(import.meta.url);
const HERE = path.dirname(SCRIPT);
const BUNDLE = path.join(HERE, "..", "data");
const TEMPLATE = path.join(HERE, "template.xlsx");
const CMD = 'node "' + SCRIPT.replace(/\\/g, "/") + '"';
const PORTAL = "https://www.data.go.kr";
const UA = "Mozilla/5.0 (compatible; unpack-dict)";
const TIMEOUT_MS = 8000;            // 포털 요청 하나의 시간 제한
const RETRY_MS = 60 * 60 * 1000;    // 확인에 실패하면 1시간 뒤에 다시 시도한다
const KINDS = ["terms", "words", "domains"];
const KIND_NAME = { terms: "용어", words: "단어", domains: "도메인" };
const DATASET = { terms: "15156379", words: "15156439", domains: "15156442" };
const BOOL = new Set(["json", "full", "open"]);

// 공공데이터포털 원본 CSV 머리글과, 프로그램 안에서 부르는 칸 이름
const CSV_HEADERS = {
  terms: ["공통표준용어명", "공통표준용어설명", "공통표준용어영문약어명", "공통표준도메인명", "허용값", "저장 형식", "표현 형식", "행정표준코드명", "소관기관명", "용어 이음동의어 목록", "제정차수", "개정구분명(폐기 또는 변경)", "개정항목", "개정사유"],
  words: ["공통표준단어명", "공통표준단어영문약어명", "공통표준단어 영문명", "공통표준단어 설명", "형식단어여부", "공통표준도메인분류명", "이음동의어 목록", "금칙어 목록", "제정차수", "개정구분명(폐기 또는 변경)", "개정항목", "개정사유"],
  domains: ["공통표준도메인그룹명", "공통표준도메인분류명", "공통표준도메인명", "공통표준도메인설명", "데이터타입", "데이터길이", "데이터소수점길이", "저장형식", "표현형식", "단위", "허용값", "제정차수", "개정구분명(폐기 또는 변경)", "개정항목", "개정사유"],
};
const CSV_FIELDS = {
  terms: ["name", "desc", "abbr", "domain", "allowed", "store", "display", "codeName", "org", "synonyms", "order", "revKind", "revItem", "revWhy"],
  words: ["name", "abbr", "english", "desc", "classWord", "domainClass", "synonyms", "forbidden", "order", "revKind", "revItem", "revWhy"],
  domains: ["group", "class", "name", "desc", "type", "len", "scale", "store", "display", "unit", "allowed", "order", "revKind", "revItem", "revWhy"],
};
// 데이터표준문서 양식의 시트 · 칸. 개정구분 · 개정항목 · 개정사유는 문서에 없다
const DOC = {
  terms: {
    sheet: "표준용어", memo: 4,
    fields: ["no", "order", "name", "desc", "abbr", "domain", "allowed", "store", "display", "codeName", "org", "synonyms"],
    header: ["번호", "제정차수", "표준용어명", "표준용어설명", "표준용어영문약어명", "표준도메인명", "허용값", "저장 형식", "표현 형식", "행정표준코드명", "소관기관명", "용어 이음동의어 목록"],
  },
  words: {
    sheet: "표준단어", memo: 3, dash: ["domainClass", "synonyms", "forbidden"],
    fields: ["no", "order", "name", "abbr", "english", "desc", "classWord", "domainClass", "synonyms", "forbidden"],
    header: ["번호", "제정차수", "표준단어명", "표준단어영문약어명", "표준단어 영문명", "표준단어 설명", "형식단어 여부", "표준도메인분류명", "이음동의어 목록", "금칙어 목록"],
  },
  domains: {
    sheet: "표준도메인", memo: 4, numeric: ["len", "scale"],
    fields: ["no", "order", "group", "class", "name", "desc", "type", "len", "scale", "store", "display", "unit", "allowed"],
    header: ["번호", "제정차수", "표준도메인그룹명", "표준도메인분류명", "표준도메인명", "표준도메인설명", "데이터타입", "데이터길이", "데이터소수점길이", "저장 형식", "표현 형식", "단위", "허용값"],
  },
};
// 공식 행을 '고쳤다'고 볼 칸(DB 구조에 닿는 칸만 본다)
const KEY_FIELDS = { terms: ["abbr", "domain"], words: ["abbr"], domains: ["type", "len", "scale"] };
const HISTORY_SHEET = "변경이력";
const COVER_SHEET = "표지";

// ── 작은 도구 ─────────────────────────────────────────
class Stop extends Error {
  constructor(message, code) { super(message); this.code = code === undefined ? 1 : code; }
}
const stop = (message, code) => { throw new Stop(message, code); };
// 경고는 stderr로 낸다. JSON을 내는 명령(--json · check)에서는 모아 두었다가 JSON의 warnings에 넣는다(stdout을 깨끗하게)
const WARNINGS = [];
let warnQuiet = false;
const warn = message => { if (WARNINGS.includes(message)) return; WARNINGS.push(message); if (!warnQuiet) console.error("주의: " + message); };   // 같은 경고는 한 번만
const readText = p => fs.readFileSync(p, "utf8").replace(/^﻿/, "");
const readJsonFile = p => JSON.parse(readText(p));
const p2 = n => String(n).padStart(2, "0");
const localDate = d => { d = d || new Date(); return d.getFullYear() + "-" + p2(d.getMonth() + 1) + "-" + p2(d.getDate()); };
const stamp = d => { d = d || new Date(); return localDate(d).replace(/-/g, "") + "-" + p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds()); };
function fmtAt(at) {
  const d = new Date(at);
  return !at || isNaN(d) ? String(at || "") : localDate(d) + " " + p2(d.getHours()) + ":" + p2(d.getMinutes());
}
// 엑셀 날짜 값(1900 날짜 체계): 1899-12-30부터 센 날 수
const excelDate = d => { d = d || new Date(); return Math.round((Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) - Date.UTC(1899, 11, 30)) / 86400000); };
// 이름 비교용 열쇠: 공백 · 기호를 빼고 영문은 대문자로
const nkey = s => String(s == null ? "" : s).replace(/[^\p{L}\p{N}]/gu, "").toUpperCase();
const listOf = s => String(s == null ? "" : s).split(/[,，]/).map(x => x.trim()).filter(x => x && x !== "-");
const str = v => v == null ? "" : String(v);
const isDead = order => /\(폐기\)/.test(str(order)) && !/폐기후제정/.test(str(order));
// 지우기. 이 PC(Node 24 · 코드페이지 949)에서는 경로에 한글이 있으면 fs.rmSync · fs.cpSync가 예외 없이 프로세스를 끝낸다.
// 그래서 unlink · rmdir를 재귀로 부른다. 없는 경로는 조용히 넘어간다
function removePath(p) {
  let st;
  try { st = fs.lstatSync(p); } catch (_) { return; }
  if (st.isDirectory()) {
    for (const n of fs.readdirSync(p)) removePath(path.join(p, n));
    fs.rmdirSync(p);
  } else fs.unlinkSync(p);
}

// 받침이 있으면 a(을 · 은 · 이), 없으면 b(를 · 는 · 가). 숫자 · 영문은 읽는 소리로 가른다
function pick(word, a, b) {
  const ch = String(word).replace(/['"’)\]\s]+$/, "").slice(-1);
  const code = ch.charCodeAt(0) - 0xac00;
  // '으로/로'는 ㄹ 받침(연결로 · C1로 · URL로)이면 '로'다
  if (a === "으로" && ((code >= 0 && code <= 11171 && code % 28 === 8) || /[178LR]/i.test(ch))) return b;
  if (code >= 0 && code <= 11171) return code % 28 ? a : b;
  if (/[013678LMNR]/i.test(ch)) return a;
  if (/[2459]/.test(ch) || /[A-Z]/i.test(ch)) return b;
  return a + "(" + b + ")";
}
const josa = (w, a, b) => w + pick(w, a, b);

// 'N차(YYYY-MM)' 읽기
function roundOf(order) {
  const m = str(order).match(/(\d+)\s*차\s*\(\s*(\d{4})-(\d{2})\s*\)/);
  return m ? { n: +m[1], ym: m[2] + "-" + m[3], label: m[1] + "차(" + m[2] + "-" + m[3] + ")" } : null;
}
function maxRound(recs) {
  let best = null;
  for (const r of recs) {
    const x = roundOf(r.order);
    if (x && (!best || x.n > best.n || (x.n === best.n && x.ym > best.ym))) best = x;
  }
  return best;
}

// 인자: 앞은 위치 인자, --이름 값(여러 번 쓰면 여러 개), --json 같은 켜기 옵션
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
const one = (opt, k) => opt[k] ? opt[k][opt[k].length - 1] : undefined;

// ── 저장소 · 프로젝트 설정(db.json) ─────────────────────
// .git이 있는 가장 가까운 폴더(top)와, worktree면 원래 저장소(main)
function findTop(start) {
  let d = path.resolve(start);
  for (;;) {
    const g = path.join(d, ".git");
    if (fs.existsSync(g)) {
      let main = d;
      try {
        if (fs.statSync(g).isFile()) {
          const m = readText(g).match(/gitdir:\s*(.+)/);
          const w = m ? path.resolve(d, m[1].trim()) : "";
          const at = w.replace(/\\/g, "/").search(/\/\.git\/worktrees\//);
          if (at > 0) main = w.slice(0, at);
        }
      } catch (_) { /* 읽지 못하면 top을 쓴다 */ }
      return { top: d, main };
    }
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
}
// <저장소>/unpack/db.json: {"dbs":[{"name","dbms","version"}],"doc":"문서 경로","rules":{사업 규칙}} — AI가 쓰고 이 명령은 읽기만 한다.
// git에 올라가므로 worktree에는 그 브랜치의 db.json이 있다: 지금 worktree 것을 먼저 보고, 없으면 main 저장소 것
function readDbJson(start) {
  const t = findTop(start || process.cwd());
  if (!t) return null;
  for (const repo of [...new Set([t.top, t.main])]) {
    const file = path.join(repo, "unpack", "db.json");
    if (!fs.existsSync(file)) continue;
    try { return { file, repo, top: t.top, main: t.main, data: readJsonFile(file) }; }
    catch (e) { warn("db.json을 읽지 못했습니다 — " + file + " · " + e.message); return null; }
  }
  return null;
}
// 사업 규칙(db.json의 rules): 에디터 본문 큰 글자 타입(editorText) · 첨부 저장 방식(fileRef: fileGroup | path) · IPv6(ipv6) ·
// 개인정보 암호화 저장(encrypt) · 공통코드 길이(codeLen) · 행을 가리키는 키 번호 형식(key: "seq" 숫자 자동 증가 | 문자 키 자릿수).
// 처음 설정 때 한 번 묻고 AI가 적는다. 없으면 null.
// 잘못 적은 값은 고쳐 읽고 한 번 알린다("true" · "Y" → true, "10" → 10, "SEQ" → "seq", "FileGroup" → "fileGroup").
// 적었는데 읽지 못하는 값([] · "" · "maybe")은 null(안 정함)로 읽고 그것도 알린다(--json이면 warnings에 든다). rules가 객체가 아니면 없음.
// info · check · write · find --json이 모두 고친 값을 쓴다(AI와 check가 같은 규칙을 본다)
const codeLenOf = r => { const v = r && r.codeLen, n = typeof v === "number" || (typeof v === "string" && /^\s*\d+\s*$/.test(v)) ? Number(v) : NaN; return Number.isInteger(n) && n > 0 ? n : null; };   // 수 · 숫자 글자만 읽는다(true는 1이 아니다)
function rulesOf(db) {
  const raw = db && db.data ? db.data.rules : null;
  if (raw == null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) { warn("db.json의 rules는 { } 객체로 적습니다 — 없는 것으로 봅니다: " + JSON.stringify(raw)); return null; }
  const r = Object.assign({}, raw), fixed = [];
  // 적은 값(undefined · null이 아닌 것)이 읽으며 바뀌면 모두 알린다
  const fix = (k, to) => {
    if (r[k] === undefined || r[k] === null || to === r[k]) return;
    fixed.push(k + " " + JSON.stringify(r[k]) + " → " + (to === null ? "null(안 정함)" : JSON.stringify(to)));
    r[k] = to;
  };
  for (const k of ["editorText", "ipv6", "encrypt"]) {
    const s = str(r[k]).trim();
    fix(k, typeof r[k] === "boolean" ? r[k] : /^(true|y|yes)$/i.test(s) ? true : /^(false|n|no)$/i.test(s) ? false : null);
  }
  fix("codeLen", codeLenOf(r));
  const f = str(r.fileRef).trim(), k = str(r.key).trim();
  fix("fileRef", /^filegroup$/i.test(f) ? "fileGroup" : /^path$/i.test(f) ? "path" : null);
  fix("key", /^seq$/i.test(k) ? "seq" : /^\d+$/.test(k) && +k > 0 ? +k : null);
  if (fixed.length) warn("db.json의 rules 값을 고쳐 읽습니다 — " + fixed.join(" · ") + " (editorText · ipv6 · encrypt는 true · false, codeLen은 수, fileRef는 \"fileGroup\" · \"path\", key는 \"seq\"나 수로 적고, 정하지 않은 것은 null로 둔다)");
  return r;
}
function rulesText(r) {
  if (!r) return "(없음 — 처음 설정 때 묻고 db.json의 rules에 적는다)";
  const yn = (v, a, b, none) => v === true ? a : v === false ? b : none;
  return [
    yn(r.editorText, "에디터 본문은 큰 글자 타입(TEXT · CLOB)", "에디터 본문은 VARCHAR", "에디터 본문 안 정함"),
    r.fileRef === "fileGroup" ? "첨부 · 썸네일은 파일 테이블 참조(파일그룹번호)" : r.fileRef === "path" ? "첨부 · 썸네일은 경로 저장" : "첨부 저장 방식 안 정함",
    yn(r.ipv6, "IPv6 씀", "IPv4만", "IPv6 안 정함"),
    yn(r.encrypt, "개인정보 암호화 저장", "개인정보 암호화 안 함", "암호화 안 정함"),
    codeLenOf(r) ? "공통코드 " + codeLenOf(r) + "자리" : "공통코드 길이 안 정함",
    r.key === "seq" ? "키 번호는 숫자 자동 증가" : typeof r.key === "number" ? "키 번호는 " + r.key + "자리 문자" : "키 형식 안 정함",
  ].join(" · ");
}
// db.json은 팀이 같이 쓰게 git에 올린다: unpack/.gitignore('*')에 '!db.json' 줄이 없으면 더한다.
// look · board가 '*' 한 줄로 먼저 만들었어도 맞추고, .gitignore가 없으면 두 줄로 만든다. 찾는 순서는 readDbJson과 같다
function shareDbJson() {
  const t = findTop(process.cwd());
  if (!t) return;
  const repo = [...new Set([t.top, t.main])].find(r => fs.existsSync(path.join(r, "unpack", "db.json")));
  if (!repo) return;
  const gi = path.join(repo, "unpack", ".gitignore");
  try {
    // 없으면 두 줄로 만든다. 그 사이 다른 명령이 만들었으면(EEXIST) 아래에서 한 줄만 붙인다
    try { fs.writeFileSync(gi, "*\n!db.json\n", { flag: "wx" }); return; }
    catch (e) { if (e.code !== "EEXIST") throw e; }
    // 있던 내용은 다시 쓰지 않고 끝에 붙이기만 한다(CP949로 저장된 주석도 그대로 남고, 비워 둔 파일에 '*'를 넣지 않는다).
    // git은 줄 앞 공백도 패턴으로 본다: 맨 앞이 '!'인 줄만 인정한다(끝 공백은 git도 무시한다)
    // git은 뒤에 나온 줄이 이긴다: '!db.json'이 마지막 '*'보다 뒤에 있어야 된 것으로 본다
    const buf = fs.readFileSync(gi);
    const lines = buf.toString("latin1").split("\n").map(l => l.replace(/\r$/, ""));
    const lastNeg = lines.map(l => /^!\/?db\.json *$/.test(l)).lastIndexOf(true);
    const lastStar = lines.map(l => /^\/?\* *$/.test(l)).lastIndexOf(true);
    if (lastNeg > lastStar) return;
    fs.appendFileSync(gi, (buf.length && buf[buf.length - 1] !== 0x0a ? "\n" : "") + "!db.json\n");
  } catch (e) { warn("db.json이 git에 올라가게 " + gi + "를 맞추지 못했습니다 — " + e.message); }
}
// 문서 경로: --doc이 먼저다. 없으면 db.json의 doc(비었으면 기본 위치 DEFAULT_DOC) — 지금 worktree 최상위 기준 파일이 있으면 그것, 없으면 main 저장소 기준
const DEFAULT_DOC = "unpack/dict/데이터표준문서.xlsx";
function docTarget(opt) {
  const d = one(opt, "doc");
  if (d && String(d).trim()) return { file: path.resolve(String(d)), from: "--doc" };
  const db = readDbJson();
  if (!db || !db.data) return null;
  const given = str(db.data.doc).trim(), rel = given || DEFAULT_DOC, tag = given ? "db.json" : "db.json 기본 위치";
  if (path.isAbsolute(rel)) return { file: path.resolve(rel), from: tag };
  const here = path.resolve(db.top, rel);
  if (db.top !== db.main && fs.existsSync(here)) return { file: here, from: tag + " · 지금 worktree 기준" };
  return { file: path.resolve(db.main, rel), from: db.top !== db.main ? tag + " · main 저장소 기준" : tag };
}
const docPathOf = opt => { const t = docTarget(opt); return t ? t.file : null; };

// ── 사전 판 ─────────────────────────────────────────
function dataRoot(opt) {
  const d = one(opt, "data");
  return d && String(d).trim() ? path.resolve(String(d).trim()) : path.join(os.homedir(), ".claude", "plugins", "data", "unpack-unpack");
}
const editionsDir = root => path.join(root, "dict", "editions");
const historyFile = root => path.join(root, "dict", "history.json");

function listEditions(root) {
  const out = [];
  for (const [where, base] of [["번들", BUNDLE], ["받은 판", editionsDir(root)]]) {
    let names = [];
    try { names = fs.readdirSync(base); } catch (_) { continue; }
    for (const n of names) {
      const dir = path.join(base, n);
      if (!/^\d{8}$/.test(n) || !fs.existsSync(path.join(dir, "manifest.json"))) continue;
      try { out.push({ edition: n, where, dir, manifest: readJsonFile(path.join(dir, "manifest.json")) }); }
      catch (e) { warn(dir + "/manifest.json을 읽지 못해 건너뜁니다 — " + e.message); }
    }
  }
  // 같은 판이면 번들을 뒤에 둔다(뒤의 것을 고른다). 받은 판 폴더의 같은 판은 번들 보관본이다(keepBundle)
  return out.sort((a, b) => a.edition.localeCompare(b.edition) || (a.where === "번들" ? 1 : -1));
}
function pickEdition(root, want) {
  const all = listEditions(root);
  if (!all.length) stop("사전 데이터가 없습니다 — " + BUNDLE);
  if (want) {
    const hit = all.filter(e => e.edition === String(want)).pop();
    if (!hit) stop(josa("판 " + want, "이", "가") + " 없습니다. 있는 판: " + [...new Set(all.map(e => e.edition))].join(" · "));
    return hit;
  }
  return all[all.length - 1];
}
// '8차(20251101)'
function edLabel(e) {
  const m = str(e && e.manifest && e.manifest.round).match(/^(\d+)차/);
  return (m ? m[1] + "차" : "") + "(" + e.edition + ")";
}
const edRoundN = e => { const m = str(e && e.manifest && e.manifest.round).match(/^(\d+)차/); return m ? +m[1] : 0; };

function loadEdition(e) {
  const out = { edition: e.edition, where: e.where, dir: e.dir, manifest: e.manifest, label: edLabel(e) };
  for (const kind of KINDS) {
    const tab = readJsonFile(path.join(e.dir, kind + ".json"));
    const at = CSV_HEADERS[kind].map(h => tab.columns.indexOf(h));
    if (at.some(i => i < 0)) stop(path.join(e.dir, kind + ".json") + "의 머리글이 원본 양식과 다릅니다");
    out[kind] = tab.rows.map((row, seq) => {
      const rec = { seq };
      CSV_FIELDS[kind].forEach((f, j) => { rec[f] = str(row[at[j]]); });
      rec.dead = isDead(rec.order);
      return rec;
    });
  }
  out.round = maxRound(KINDS.flatMap(k => out[k]));
  return out;
}
// 문서가 어느 판에서 왔는지: docProps/custom.xml의 dictEdition. 없으면 문서 기준 차수와 같은 차수 중 가장 오래된 판
function baseEditionOf(root, doc) {
  const all = listEditions(root);
  if (doc.dictEdition) {
    const hit = all.filter(e => e.edition === doc.dictEdition).pop();
    if (hit) return { entry: hit, why: "문서의 dictEdition" };
    warn("문서의 기준 " + josa("판 " + doc.dictEdition, "이", "가") + " 사전에 없어 같은 차수의 가장 오래된 판으로 봅니다");
  }
  const same = doc.round ? all.filter(e => edRoundN(e) === doc.round.n) : [];
  return same.length ? { entry: same[0], why: "같은 차수의 가장 오래된 판" } : null;
}
// 번들 판을 <data>/dict/editions/<판>/에 한 번 복사해 둔다. 다음 플러그인이 번들을 새 판으로 바꿔도
// 옛 판으로 만든 문서의 비교 기준(--edition의 옛 판)이 남는다. 실패해도 명령은 이어 간다
function keepBundle(root) {
  let names = [];
  try { names = fs.readdirSync(BUNDLE); } catch (_) { return; }
  for (const n of names) {
    const from = path.join(BUNDLE, n), dest = path.join(editionsDir(root), n);
    if (!/^\d{8}$/.test(n) || !fs.existsSync(path.join(from, "manifest.json")) || fs.existsSync(path.join(dest, "manifest.json"))) continue;
    const tmp = dest + ".tmp-" + process.pid;
    try {
      removePath(tmp);
      fs.mkdirSync(tmp, { recursive: true });
      for (const f of fs.readdirSync(from)) fs.copyFileSync(path.join(from, f), path.join(tmp, f));
      if (!fs.existsSync(path.join(dest, "manifest.json"))) removePath(dest);   // manifest 없이 남은 반쪽 폴더
      fs.renameSync(tmp, dest);
    } catch (e) {
      try { removePath(tmp); } catch (_) { /* 다음에 다시 한다 */ }
      // 같은 때 돌던 다른 명령이 먼저 보관을 마쳤으면 실패가 아니다
      if (!fs.existsSync(path.join(dest, "manifest.json"))) warn("번들 " + josa("판 " + n, "을", "를") + " 보관하지 못했습니다 — " + dest + " · " + e.message);
    }
  }
}

// ── CSV ─────────────────────────────────────────────
function decodeCsv(buf) {
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return new TextDecoder("utf-8").decode(buf.subarray(3));
  try { return new TextDecoder("utf-8", { fatal: true }).decode(buf); }
  catch (_) { return new TextDecoder("euc-kr").decode(buf); }   // BOM이 없고 UTF-8이 깨지면 EUC-KR로 다시 읽는다
}
function parseCsv(text) {
  const rows = [];
  let row = [], field = "", q = false;
  for (let i = 0, n = text.length; i < n; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else q = false;
      } else field += ch;
      continue;
    }
    if (ch === '"') q = true;
    else if (ch === ",") { row.push(field); field = ""; }
    else if (ch === "\r" || ch === "\n") {
      row.push(field); field = ""; rows.push(row); row = [];
      if (ch === "\r" && text[i + 1] === "\n") i++;
    } else field += ch;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  return rows.filter(r => !(r.length === 1 && r[0] === ""));
}
// 사전 파일: 한 줄에 한 행 — git diff로 바뀐 용어가 보인다
function writeTable(file, edition, columns, rows) {
  const body = rows.map(r => JSON.stringify(r)).join(",\n");
  fs.writeFileSync(file, '{"edition":' + JSON.stringify(edition) + ',"columns":' + JSON.stringify(columns) + ',"rows":[\n' + body + "\n]}\n");
}

// ── 공공데이터포털 ───────────────────────────────────
function keepCookies(jar, res) {
  const list = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie()
    : str(res.headers.get("set-cookie")).split(/,(?=\s*[^;=\s]+=)/).filter(Boolean);
  for (const c of list) {
    const m = String(c).match(/^\s*([^=;\s]+)=([^;]*)/);
    if (m) jar.set(m[1], m[2]);
  }
}
function whyFailed(e) {
  if (e && (e.name === "TimeoutError" || e.name === "AbortError")) return "시간 초과(" + TIMEOUT_MS / 1000 + "초)";
  const c = e && e.cause;
  return str((c && (c.code || c.message)) || (e && e.message) || e);
}
async function call(url, o) {
  o = o || {};
  const headers = { "User-Agent": UA, "Accept-Language": "ko-KR,ko;q=0.9" };
  if (o.jar && o.jar.size) headers.Cookie = [...o.jar].map(([k, v]) => k + "=" + v).join("; ");
  if (o.referer) headers.Referer = o.referer;
  if (o.xhr) { headers["X-Requested-With"] = "XMLHttpRequest"; headers.Accept = "application/json, text/javascript, */*; q=0.01"; }
  if (o.form) headers["Content-Type"] = "application/x-www-form-urlencoded; charset=UTF-8";
  const where = url.replace(/^https?:\/\/[^/]+/, "").split("?")[0];
  let res, body;
  try {
    res = await fetch(url, {
      method: o.form ? "POST" : "GET", headers, redirect: "follow",
      body: o.form ? new URLSearchParams(o.form).toString() : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (o.jar) keepCookies(o.jar, res);
    if (!res.ok) throw new Error("HTTP " + res.status);
    body = o.bytes ? Buffer.from(await res.arrayBuffer()) : await res.text();
  } catch (e) { throw new Error(whyFailed(e) + " — " + where); }
  return body;
}
// 데이터셋 페이지에서 판 날짜 · 내려받기 키 · 전체 행 · 수정일 · 차기 등록 예정일을 읽는다
async function readPage(base, id, jar) {
  const url = base + "/data/" + id + "/fileData.do";
  const html = await call(url, { jar });
  const title = unesc((html.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || "").replace(/\s*\|.*$/, "").trim();
  const edition = (title.match(/_(\d{8})\s*$/) || title.match(/_(\d{8})\b/) || [])[1];
  const input = (html.match(/<input\b[^>]*\bid="publicDataDetailPk"[^>]*>/) || [""])[0];
  const uddi = (input.match(/\bvalue="([^"]+)"/) || [])[1];
  const text = html.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " | ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ");
  const rows = +((text.match(/전체 행[\s|]*([\d,]+)/) || [])[1] || "").replace(/,/g, "") || 0;
  const date = k => (text.match(new RegExp(k + "[\\s|]*(\\d{4}-\\d{2}-\\d{2})")) || [])[1] || "";
  if (!edition || !uddi) throw new Error("페이지 모양이 예전과 다릅니다(판 날짜 · 내려받기 키를 못 찾음) — " + url);
  return { id, url, title, edition, uddi, rows, modified: date("수정일"), nextPlanned: date("차기 등록 예정일") };
}
async function download(base, page, jar) {
  const asJson = (t, what) => { try { return JSON.parse(t); } catch (_) { throw new Error(what + " 응답이 JSON이 아닙니다"); } };
  const info = asJson(await call(base + "/tcs/dss/selectFileDataDownload.do", {
    jar, referer: page.url, xhr: true,
    form: { publicDataDetailPk: page.uddi, publicDataPk: page.id, atchFileId: "", fileDetailSn: "1", publicDataTyCode: "PR0051" },
  }), "내려받기 정보");
  if (!info.status || !info.atchFileId) throw new Error("내려받기 정보를 받지 못했습니다 — " + page.id);
  const sn = str(info.fileDetailSn || 1);
  const limit = asJson(await call(base + "/cmm/cmm/check-limit.json", { jar, referer: page.url, xhr: true, form: { atchFileId: info.atchFileId, fileDetailSn: sn } }), "내려받기 제한 확인");
  if (limit.needCaptcha) throw new Error("캡차 필요 — " + page.id);
  const dataNm = str(info.dataSetFileDetailInfo && info.dataSetFileDetailInfo.dataNm);
  const q = new URLSearchParams({ atchFileId: info.atchFileId, fileDetailSn: sn, dataNm }).toString();
  return call(base + "/cmm/cmm/fileDownload.do?" + q, { jar, referer: page.url, bytes: true });
}
// 원본 CSV 세 개와 pages.json을 outDir에 받는다
async function fetchRaw(base, outDir, pages, jar) {
  jar = jar || new Map();
  if (!pages) {
    pages = {};
    for (const kind of KINDS) pages[kind] = await readPage(base, DATASET[kind], jar);
  }
  fs.mkdirSync(outDir, { recursive: true });
  for (const kind of KINDS) fs.writeFileSync(path.join(outDir, kind + ".csv"), await download(base, pages[kind], jar));
  pages.fetchedAt = new Date().toISOString();
  fs.writeFileSync(path.join(outDir, "pages.json"), JSON.stringify(pages, null, 2) + "\n");
  return pages;
}
// 원본 CSV를 사전 파일로 다듬는다. 머리글과 행 수(포털의 '전체 행')가 맞을 때만 만든다
function buildEdition(rawDir, outDir, wantEdition) {
  const pagesFile = path.join(rawDir, "pages.json");
  const pages = fs.existsSync(pagesFile) ? readJsonFile(pagesFile) : null;
  const tables = {};
  for (const kind of KINDS) {
    const file = path.join(rawDir, kind + ".csv");
    if (!fs.existsSync(file)) throw new Error(kind + ".csv가 없습니다 — " + file);
    const rows = parseCsv(decodeCsv(fs.readFileSync(file)));
    const header = (rows.shift() || []).map(h => h.trim());
    if (header.join("|") !== CSV_HEADERS[kind].join("|")) throw new Error(KIND_NAME[kind] + " 머리글이 예전과 다릅니다: " + header.join(", "));
    const bad = rows.findIndex(r => r.length !== header.length);
    if (bad >= 0) throw new Error(KIND_NAME[kind] + " " + (bad + 2) + "번째 줄의 칸 수가 " + rows[bad].length + "입니다(머리글 " + header.length + ")");
    const want = pages && pages[kind] && pages[kind].rows;
    if (pages && !want) throw new Error(KIND_NAME[kind] + " 페이지의 전체 행을 읽지 못해 행 수를 확인할 수 없습니다");
    if (want && rows.length !== want) throw new Error(KIND_NAME[kind] + " 행 수 " + josa(String(rows.length), "이", "가") + " 포털의 전체 행 " + josa(String(want), "과", "와") + " 다릅니다");
    tables[kind] = { header, rows };
  }
  const edition = wantEdition || (pages ? KINDS.map(k => pages[k] && pages[k].edition).filter(Boolean).sort().pop() : "");
  if (!/^\d{8}$/.test(edition || "")) throw new Error("판 날짜를 알 수 없습니다 — --edition YYYYMMDD를 적습니다");
  fs.mkdirSync(outDir, { recursive: true });
  const counts = {}, active = {};
  let round = null;
  for (const kind of KINDS) {
    const t = tables[kind], oi = t.header.indexOf("제정차수");
    writeTable(path.join(outDir, kind + ".json"), edition, t.header, t.rows);
    counts[kind] = t.rows.length;
    active[kind] = t.rows.filter(r => !isDead(r[oi])).length;
    const r = maxRound(t.rows.map(x => ({ order: x[oi] })));
    if (r && (!round || r.n > round.n)) round = r;
  }
  const manifest = { edition, round: round ? round.label : "", fetchedAt: (pages && pages.fetchedAt) || new Date().toISOString(), counts, active, pages: {} };
  if (pages) for (const kind of KINDS) {
    const p = pages[kind];
    if (p) manifest.pages[p.id] = { uddi: p.uddi, title: p.title, nextPlanned: p.nextPlanned };
  }
  fs.writeFileSync(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  return manifest;
}

// ── zip(xlsx) 읽고 쓰기 ──────────────────────────────
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
// 끝의 EOCD → 중앙 디렉터리 → 각 파일. 압축된 그대로 들고 있다가 필요한 것만 푼다.
// 오프셋은 모두 파일 안인지 본다(깨진 파일 · .xls면 여기서 멈춘다)
function readZip(buf) {
  const need = (at, len, what) => { if (!(at >= 0 && at + len <= buf.length)) throw new Error("zip " + what + " 위치가 파일 밖입니다"); };
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("xlsx(zip) 파일이 아닙니다");
  const count = buf.readUInt16LE(eocd + 10), cdOff = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdOff === 0xffffffff) throw new Error("ZIP64 파일은 읽지 못합니다");
  const entries = [];
  let p = cdOff;
  for (let i = 0; i < count; i++) {
    need(p, 46, "중앙 디렉터리");
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("zip 중앙 디렉터리가 깨졌습니다");
    const flags = buf.readUInt16LE(p + 8), method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16), csize = buf.readUInt32LE(p + 20), size = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28), xlen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32), loff = buf.readUInt32LE(p + 42);
    need(p + 46, nlen + xlen + clen, "파일 이름");
    const name = buf.toString(flags & 0x800 ? "utf8" : "latin1", p + 46, p + 46 + nlen);
    need(loff, 30, "파일 머리");
    if (buf.readUInt32LE(loff) !== 0x04034b50) throw new Error("zip 파일 머리가 깨졌습니다: " + name);
    const start = loff + 30 + buf.readUInt16LE(loff + 26) + buf.readUInt16LE(loff + 28);
    need(start, csize, "압축 데이터");
    entries.push({ name, method, crc, size, raw: buf.subarray(start, start + csize) });
    p += 46 + nlen + xlen + clen;
  }
  return entries;
}
function entryData(e) {
  if (e.data) return e.data;
  if (e.method === 0) return e.raw;
  if (e.method === 8) return zlib.inflateRawSync(e.raw);
  throw new Error(e.name + ": 모르는 압축 방식 " + e.method);
}
function writeZip(entries) {
  const parts = [], central = [];
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  let off = 0;
  for (const e of entries) {
    let method = e.method, crc = e.crc, size = e.size, raw = e.raw;
    if (e.data) { method = 8; crc = crc32(e.data); size = e.data.length; raw = zlib.deflateRawSync(e.data, { level: 6 }); }
    const name = Buffer.from(e.name, "utf8");
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x800, 6); lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(dosTime, 10); lh.writeUInt16LE(dosDate, 12); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(raw.length, 18); lh.writeUInt32LE(size, 22); lh.writeUInt16LE(name.length, 26); lh.writeUInt16LE(0, 28);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x800, 8); ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(dosTime, 12); ch.writeUInt16LE(dosDate, 14); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(raw.length, 20);
    ch.writeUInt32LE(size, 24); ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(off, 42);
    parts.push(lh, name, raw);
    central.push(ch, name);
    off += 30 + name.length + raw.length;
  }
  const cdSize = central.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cdSize, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat(parts.concat(central, [end]));
}

// ── XML ─────────────────────────────────────────────
const XML_BAD = /[\x00-\x08\x0B\x0C\x0E-\x1F￾￿]/g;   // XML에 쓸 수 없는 제어문자
// 글자 그대로의 '_xHHHH_'는 '_x005F_xHHHH_'로 적는다(ECMA-376 ST_Xstring). 읽을 때(unesc) 거꾸로 푼다
const esc = s => str(s).replace(/\r\n?/g, "\n").replace(XML_BAD, "").replace(/_x([0-9A-Fa-f]{4})_/g, "_x005F_x$1_").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
function unesc(s) {
  return str(s)
    .replace(/_x([0-9A-Fa-f]{4})_/g, (m, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (m, k) =>
      k === "lt" ? "<" : k === "gt" ? ">" : k === "amp" ? "&" : k === "quot" ? '"' : k === "apos" ? "'"
        : String.fromCodePoint(k[1] === "x" ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10)));
}
const attr = (s, name) => { const m = str(s).match(new RegExp("(?:^|\\s)" + name + '="([^"]*)"')); return m ? unesc(m[1]) : undefined; };
// <si> · <is> · 메모 <text> 안의 글자(읽는 법 rPh는 뺀다)
function richText(xml) {
  const s = str(xml).replace(/<rPh\b[\s\S]*?<\/rPh>/g, "");
  let out = "";
  for (const m of s.matchAll(/<t\b[^>]*?(?:\/>|>([\s\S]*?)<\/t>)/g)) out += m[1] ? unesc(m[1]) : "";
  return out;
}
function colName(i) {
  let s = "";
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}
const colIndex = s => { let n = 0; for (const ch of s) n = n * 26 + ch.charCodeAt(0) - 64; return n - 1; };
const dirOf = p => p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "";
function resolvePart(from, target) {
  if (target.startsWith("/")) return target.slice(1);
  const out = [];
  for (const seg of (dirOf(from) ? dirOf(from) + "/" : "").concat(target).split("/")) {
    if (seg === "..") out.pop();
    else if (seg && seg !== ".") out.push(seg);
  }
  return out.join("/");
}
const relsOf = part => (dirOf(part) ? dirOf(part) + "/" : "") + "_rels/" + part.slice(part.lastIndexOf("/") + 1) + ".rels";

// <sheetData>를 줄 · 칸으로 나눈다. 고치지 않는 칸은 raw를 그대로 다시 쓴다
function parseRows(xml) {
  const m = xml.match(/<sheetData\b[^>]*?(?:\/>|>([\s\S]*?)<\/sheetData>)/);
  const rows = [];
  for (const r of str(m && m[1]).matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const rn = +(attr(r[1], "r") || 0) || (rows.length ? rows[rows.length - 1].r + 1 : 1);
    const cells = [];
    for (const c of str(r[2]).matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const ref = attr(c[1], "r");
      const col = ref ? colIndex(ref.replace(/\d+$/, "")) : (cells.length ? cells[cells.length - 1].col + 1 : 0);
      cells.push({ col, s: attr(c[1], "s"), t: attr(c[1], "t"), inner: c[2] || "", raw: c[0] });
    }
    rows.push({ r: rn, attrs: r[1].replace(/\s*(?:^|\s)r="\d+"/, ""), cells, raw: r[0] });
  }
  return rows;
}
function cellText(c, sst) {
  if (!c) return "";
  if (c.t === "inlineStr") { const m = c.inner.match(/<is\b[^>]*>([\s\S]*?)<\/is>/); return m ? richText(m[1]) : ""; }
  const m = c.inner.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
  if (!m) return "";
  if (c.t === "s") return str(sst[+m[1]]);
  if (c.t === "b") return m[1] === "1" ? "TRUE" : "FALSE";
  return unesc(m[1]);
}
// 칸 하나. 글자는 inlineStr, 숫자 칸은 숫자로
function cellXml(ref, s, v, numeric) {
  const st = s !== undefined && s !== null && s !== "" ? ' s="' + s + '"' : "";
  v = str(v);
  if (v === "") return '<c r="' + ref + '"' + st + "/>";
  if (numeric && /^-?\d+(\.\d+)?$/.test(v.trim())) return '<c r="' + ref + '"' + st + "><v>" + v.trim() + "</v></c>";
  const keep = /^\s|\s$|\n/.test(v) ? ' xml:space="preserve"' : "";
  return '<c r="' + ref + '"' + st + ' t="inlineStr"><is><t' + keep + ">" + esc(v) + "</t></is></c>";
}
const rowOpen = (r, attrs) => '<row r="' + r + '"' + (str(attrs).trim() ? " " + str(attrs).trim() : "") + ">";
const rowXml = row => row.raw && !row.dirty ? row.raw : rowOpen(row.r, row.attrs) + row.cells.map(c => c.raw).join("") + "</row>";
// 새 줄의 속성: 견본 행에서 높이(ht · customHeight)와 숨김 · 개요(hidden · outlineLevel · collapsed)는 뺀다
const freshRowAttrs = attrs => str(attrs).replace(/\s*(?:^|\s)(?:ht|customHeight|hidden|outlineLevel|collapsed)="[^"]*"/g, "");
function replaceSheetData(xml, body) {
  return xml.replace(/<sheetData\b[^>]*?(?:\/>|>[\s\S]*<\/sheetData>)/, () => "<sheetData>" + body + "</sheetData>");
}
function setDimension(xml, ref) {
  return /<dimension\b/.test(xml) ? xml.replace(/<dimension\b[^>]*\/>/, '<dimension ref="' + ref + '"/>')
    : xml.replace(/<sheetViews\b|<sheetFormatPr\b|<cols\b|<sheetData\b/, m => '<dimension ref="' + ref + '"/>' + m);
}
// 칸 몇 개를 바꾼다(표지 문서버전 · 작성일자). 없는 줄 · 칸은 만든다
function setCells(xml, updates) {
  const rows = parseRows(xml);
  for (const [ref, val] of Object.entries(updates)) {
    const m = ref.match(/^([A-Z]+)(\d+)$/), rn = +m[2], col = colIndex(m[1]);
    let row = rows.find(r => r.r === rn);
    if (!row) { row = { r: rn, attrs: "", cells: [] }; rows.push(row); rows.sort((a, b) => a.r - b.r); }
    let cell = row.cells.find(c => c.col === col);
    if (!cell) { cell = { col }; row.cells.push(cell); row.cells.sort((a, b) => a.col - b.col); }
    cell.raw = cellXml(ref, cell.s, val.num !== undefined ? val.num : val.text, val.num !== undefined);
    row.dirty = true;
  }
  return replaceSheetData(xml, rows.map(rowXml).join(""));
}

// ── 통합 문서 ───────────────────────────────────────
function openBook(file) {
  const buf = fs.readFileSync(file);
  const broken = () => stop("xlsx가 아니거나 깨진 파일입니다 — " + file);
  let entries;
  try { entries = readZip(buf); } catch (_) { broken(); }
  const book = { file, entries, cache: new Map() };
  book.get = name => {
    if (book.cache.has(name)) return book.cache.get(name);
    const e = entries.find(x => x.name === name);
    let s = null;
    if (e) { try { s = entryData(e).toString("utf8"); } catch (_) { broken(); } }
    book.cache.set(name, s);
    return s;
  };
  book.put = (name, text) => {
    book.cache.set(name, text);
    const data = Buffer.from(text, "utf8");
    const e = entries.find(x => x.name === name);
    if (e) e.data = data;
    else entries.push({ name, data });
  };
  book.remove = name => { const i = entries.findIndex(x => x.name === name); if (i >= 0) entries.splice(i, 1); book.cache.delete(name); };
  book.rels = part => {
    const name = relsOf(part), xml = book.get(name);
    const list = xml ? [...xml.matchAll(/<Relationship\b([^>]*?)\/?>/g)].map(m => ({ id: attr(m[1], "Id"), type: str(attr(m[1], "Type")), target: str(attr(m[1], "Target")), external: attr(m[1], "TargetMode") === "External" })) : [];
    return { name, xml, list };
  };
  const root = book.rels("").list.find(r => /\/officeDocument$/.test(r.type));
  book.wbPath = root ? resolvePart("", root.target) : "xl/workbook.xml";
  const wb = book.get(book.wbPath);
  if (!wb) broken();
  const wbRels = book.rels(book.wbPath).list;
  book.sheets = [...wb.replace(/<definedNames\b[\s\S]*?<\/definedNames>/, "").matchAll(/<sheet\b([^>]*?)\/?>/g)].map((m, idx) => {
    const rid = attr(m[1], "r:id"), rel = wbRels.find(r => r.id === rid);
    return { name: str(attr(m[1], "name")), idx, path: rel ? resolvePart(book.wbPath, rel.target) : "" };
  });
  const sstRel = wbRels.find(r => /\/sharedStrings$/.test(r.type));
  const sstXml = sstRel ? book.get(resolvePart(book.wbPath, sstRel.target)) : null;
  book.sst = [];
  if (sstXml) for (const m of sstXml.matchAll(/<si\b[^>]*?(?:\/>|>([\s\S]*?)<\/si>)/g)) book.sst.push(m[1] ? richText(m[1]) : "");
  book.sheet = test => book.sheets.find(s => (typeof test === "string" ? s.name === test : test(s.name)));
  return book;
}
// 패키지 관계 하나를 더하고 Id를 돌려준다. rels가 없거나 <Relationships …/>(자체 닫힘)여도 된다
function addRel(book, part, type, target) {
  const rels = book.rels(part);
  let xml = rels.xml || '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>';
  xml = xml.replace(/<Relationships\b([^>]*?)\s*\/>/, "<Relationships$1></Relationships>");
  const ids = new Set(rels.list.map(r => r.id));
  let i = 1;
  while (ids.has("rId" + i)) i++;
  book.put(rels.name, xml.replace("</Relationships>", '<Relationship Id="rId' + i + '" Type="' + type + '" Target="' + esc(target) + '"/></Relationships>'));
  return "rId" + i;
}
function dropRel(book, part, id) {
  const rels = book.rels(part);
  if (rels.xml) book.put(rels.name, rels.xml.replace(new RegExp('<Relationship\\b[^>]*\\sId="' + id + '"[^>]*/>'), ""));
}
function setOverride(book, partName, type) {
  const ct = book.get("[Content_Types].xml");
  if (type && !ct.includes('PartName="/' + partName + '"')) book.put("[Content_Types].xml", ct.replace("</Types>", '<Override PartName="/' + partName + '" ContentType="' + type + '"/></Types>'));
  if (!type) book.put("[Content_Types].xml", ct.replace(new RegExp('<Override\\b[^>]*PartName="/' + partName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + '"[^>]*/>'), ""));
}
// 사용자 지정 속성(docProps/custom.xml): dictEdition = 문서가 기준으로 삼은 판(YYYYMMDD)
const CUSTOM_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/custom-properties";
function customProp(book, name) {
  const rel = book.rels("").list.find(r => r.type === CUSTOM_REL);
  const xml = rel ? book.get(resolvePart("", rel.target)) : null;
  for (const m of str(xml).matchAll(/<property\b([^>]*)>([\s\S]*?)<\/property>/g))
    if (attr(m[1], "name") === name) return unesc((m[2].match(/<vt:\w+>([\s\S]*?)<\/vt:\w+>/) || [])[1] || "").trim();
  return "";
}
function setCustomProp(book, name, value) {
  const rel = book.rels("").list.find(r => r.type === CUSTOM_REL);
  const part = rel ? resolvePart("", rel.target) : "docProps/custom.xml";
  let xml = book.get(part) || '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"></Properties>';
  xml = xml.replace(/<Properties\b([^>]*?)\s*\/>/, "<Properties$1></Properties>");
  if (!/<Properties\b[^>]*\sxmlns:vt=/.test(xml)) xml = xml.replace(/<Properties\b/, '<Properties xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"');
  const prop = pid => '<property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="' + pid + '" name="' + esc(name) + '"><vt:lpwstr>' + esc(value) + "</vt:lpwstr></property>";
  let found = false;
  xml = xml.replace(/<property\b([^>]*)>[\s\S]*?<\/property>/g, (m, a) => attr(a, "name") === name ? (found = true, prop(attr(a, "pid") || "2")) : m);
  if (!found) xml = xml.replace("</Properties>", prop(1 + Math.max(1, ...[...xml.matchAll(/<property\b[^>]*\spid="(\d+)"/g)].map(m => +m[1]))) + "</Properties>");
  book.put(part, xml);
  if (!rel) addRel(book, "", CUSTOM_REL, part);
  setOverride(book, part, "application/vnd.openxmlformats-officedocument.custom-properties+xml");
}
const normHead = s => str(s).replace(/\s+/g, "");
// 문서(또는 양식) 읽기: 세 시트의 행을 공식 · 추가로 가르고, 서식 견본 · 메모 · 표지 · 변경이력을 함께 든다
function readDoc(file) {
  const book = openBook(file);
  const doc = { file, book };
  for (const kind of KINDS) {
    const spec = DOC[kind], sheet = book.sheet(spec.sheet);
    if (!sheet) stop(file + "에 '" + spec.sheet + "' 시트가 없습니다 — 데이터표준문서 양식이 아닙니다");
    const xml = book.get(sheet.path), rows = parseRows(xml);
    const head = rows.find(r => r.r === 1);
    const got = spec.fields.map((f, i) => cellText(head && head.cells.find(c => c.col === i), book.sst));
    const diff = spec.header.findIndex((h, i) => normHead(h) !== normHead(got[i]));
    if (diff >= 0) stop("'" + spec.sheet + "' 시트 " + colName(diff) + "1 머리글이 양식과 다릅니다: '" + got[diff] + "' (양식: '" + spec.header[diff] + "')");
    const sampleRow = rows.find(r => r.r === 2);
    const stylesOf = row => spec.fields.map((f, i) => { const c = row && row.cells.find(x => x.col === i); return c ? c.s : undefined; });
    const sample = { attrs: freshRowAttrs(sampleRow ? sampleRow.attrs : ""), styles: stylesOf(sampleRow) };
    const recs = [], extras = [];
    for (const row of rows) {
      if (row.r < 2) continue;
      // 양식 밖 열(용어 M열 등)의 값: 이어 쓰기는 그대로 두고, 다시 만들 때(--edition)는 옮기지 못하니 알린다
      for (const c of row.cells) if (c.col >= spec.fields.length) { const v = cellText(c, book.sst); if (v.trim()) extras.push({ ref: colName(c.col) + row.r, text: v }); }
      const vals = spec.fields.map((f, i) => cellText(row.cells.find(c => c.col === i), book.sst));
      if (vals.slice(1).every(v => !v.trim())) continue;   // 빈 줄(번호만 있는 줄 포함)
      const rec = {};
      spec.fields.forEach((f, i) => { rec[f] = vals[i]; });
      if (spec.dash) for (const f of spec.dash) if (rec[f].trim() === "-") rec[f] = "";
      rec.added = rec.order.trim() === "추가";
      rec.style = { attrs: row.attrs, styles: stylesOf(row) };
      rec.at = row.r;
      recs.push(rec);
    }
    doc[kind] = { sheet, rows: recs, head: head ? head.raw : "", sample, extras };
  }
  const cover = book.sheet(COVER_SHEET);
  if (cover) {
    const rows = parseRows(book.get(cover.path));
    const at = ref => { const m = ref.match(/^([A-Z]+)(\d+)$/), row = rows.find(r => r.r === +m[2]); return cellText(row && row.cells.find(c => c.col === colIndex(m[1])), book.sst); };
    doc.version = at("H15").trim();
  }
  doc.cover = cover;
  doc.history = book.sheet(n => n.startsWith(HISTORY_SHEET));
  doc.dictEdition = customProp(book, "dictEdition");
  doc.round = maxRound(KINDS.flatMap(k => doc[k].rows.filter(r => !r.added)));
  return doc;
}

// ── 사전 찾아보기 ────────────────────────────────────
// 문서가 있으면 문서의 행(공식 · 추가)을 먼저 쓰고, 판에만 있는 공식 행을 뒤에 더한다
function buildIndex(E, doc) {
  const X = { E, doc };
  for (const kind of KINDS) {
    const list = [], seen = new Set(), ed = byName(E[kind].filter(r => !r.dead));
    if (doc) for (const r of doc[kind].rows) {
      // 문서가 비워 둔 칸(예: 도메인분류명)은 찾아보기에서만 판의 같은 이름 행 값으로 메운다
      const x = Object.assign({}, r, { src: r.added ? "add" : "doc" }), o = ed.get(nkey(r.name));
      if (o) for (const f of DOC[kind].fields) if (f !== "no" && !normVal(kind, f, x[f]) && str(o[f]).trim()) x[f] = o[f];
      if (kind === "domains" && !str(x.class).trim()) x.class = str(x.name).replace(/[A-Z][A-Z0-9,]*$/, "");
      list.push(x);
      seen.add(nkey(r.name));
    }
    for (const r of E[kind]) if (!r.dead && !seen.has(nkey(r.name))) list.push(Object.assign({}, r, { src: doc ? "edition" : "official" }));
    X[kind] = list;
  }
  const push = (map, k, v) => { if (!k) return; if (!map.has(k)) map.set(k, []); map.get(k).push(v); };
  X.termByName = new Map(); X.termByAbbr = new Map(); X.termSyn = new Map();
  for (const t of X.terms) {
    push(X.termByName, nkey(t.name), t);
    push(X.termByAbbr, t.abbr.trim().toUpperCase(), t);
    for (const s of listOf(t.synonyms)) push(X.termSyn, nkey(s), t);
  }
  for (const m of [X.termByName, X.termByAbbr]) for (const v of m.values()) v.sort((a, b) => (a.src === "add" ? 0 : 1) - (b.src === "add" ? 0 : 1));
  X.wordByName = new Map(); X.wordByAbbr = new Map(); X.wordSyn = new Map(); X.wordForbid = new Map();
  X.maxWordLen = 1;
  for (const w of X.words) {
    const k = nkey(w.name);
    push(X.wordByName, k, w);
    if (!X.wordByAbbr.has(w.abbr.trim().toUpperCase())) X.wordByAbbr.set(w.abbr.trim().toUpperCase(), w);
    for (const s of listOf(w.synonyms)) push(X.wordSyn, nkey(s), w);
    for (const s of listOf(w.forbidden)) push(X.wordForbid, nkey(s), w);
    X.maxWordLen = Math.max(X.maxWordLen, k.length);
  }
  for (const m of [X.wordSyn, X.wordForbid]) for (const k of m.keys()) X.maxWordLen = Math.max(X.maxWordLen, k.length);
  X.domainByName = new Map(); X.domainsByClass = new Map();
  for (const d of X.domains) {
    if (!X.domainByName.has(nkey(d.name))) X.domainByName.set(nkey(d.name), d);
    push(X.domainsByClass, nkey(d.class), d);
  }
  // 같은 형식단어로 끝나는 용어들이 쓴 도메인 수, 단어 약어가 용어에 쓰인 수, 도메인이 쓰인 수,
  // 단어 바로 뒤에 붙은 형식단어 수(구분 → 명 69 · 코드 19)
  X.lastUse = new Map(); X.wordUse = new Map(); X.domainUse = new Map(); X.next = new Map();
  for (const t of X.terms) {
    const parts = t.abbr.trim().toUpperCase().split("_").filter(Boolean);
    for (const p of parts) X.wordUse.set(p, (X.wordUse.get(p) || 0) + 1);
    for (let i = 0; i + 1 < parts.length; i++) {
      const w = X.wordByAbbr.get(parts[i + 1]);
      if (!w || w.classWord !== "Y") continue;
      if (!X.next.has(parts[i])) X.next.set(parts[i], new Map());
      const m = X.next.get(parts[i]);
      m.set(parts[i + 1], (m.get(parts[i + 1]) || 0) + 1);
    }
    if (t.domain.trim()) X.domainUse.set(nkey(t.domain), (X.domainUse.get(nkey(t.domain)) || 0) + 1);
    const last = parts[parts.length - 1];
    if (!last || !t.domain.trim()) continue;
    if (!X.lastUse.has(last)) X.lastUse.set(last, new Map());
    const m = X.lastUse.get(last);
    m.set(nkey(t.domain), (m.get(nkey(t.domain)) || 0) + 1);
  }
  return X;
}
function loadDict(opt) {
  const root = dataRoot(opt);
  const E = loadEdition(pickEdition(root, one(opt, "edition")));
  const file = docPathOf(opt);
  let doc = null;
  // 문서가 아직 없으면(첫 write 전) 공식 사전만 쓴다. 그 사실은 info만 알린다(find · check가 매번 경고하지 않게)
  if (file && fs.existsSync(file)) doc = readDoc(file);
  return buildIndex(E, doc);
}
const SRC_NAME = { add: "문서 추가", doc: "공식", edition: "공식(문서에 아직 없음)", official: "공식" };
const termOut = t => ({ name: t.name, abbr: t.abbr, domain: t.domain, desc: t.desc, src: t.src });
const wordOut = w => ({ name: w.name, abbr: w.abbr, english: w.english, classWord: w.classWord === "Y", domainClass: w.domainClass, src: w.src });

// 공식 사전의 이음동의어에는 없지만 화면에 흔한 말 → 표준 단어로 쓰는 말. find가 이름을 바꿔 볼 때만 쓴다(휴대폰번호 → 휴대전화번호).
// 이름 안에 있어도 바꿔 조합하고(휴대폰인증여부 → 휴대+[전화?]+인증+여부), 바꾼 말은 한 덩어리로 쪼갠다(compose의 units)
const EVERYDAY = [["휴대폰", "휴대전화"], ["핸드폰", "휴대전화"]];
// 형식단어가 아닌데 화면 항목 끝에 자주 오는 말 → 그 값이 흔히 담기는 도메인 분류.
// 이 말로 끝나는 공식 용어가 없어 사전만으로는 도메인 후보를 내지 못한다(유사도 임계값 · 팝업 위치는 보통 숫자)
const TAIL_DOMAINS = { 값: ["수", "율"], 위치: ["수", "좌표"] };
// 값을 보통 코드로 저장하는 끝말: find가 '코드'를 붙인 이름을 먼저, '명'을 다음으로 suggest 맨 앞에 둔다.
// 공식 용어 통계로는 이 끝말 뒤에 명이 훨씬 많다(유형 뒤 명 62 · 코드 3, 구분 69 · 19, 종류 28 · 3, 상태 18 · 2, 분류 22 · 2, 등급 21 · 0,
// 성별 3 · 0, 국적 2 · 0, 방식 15 · 0(내용 3), 언어 1 · 0 — 뒤에 명만 붙는 갈래 값이다).
// 화면에 보이는 이름이 공식 용어로 많이 올라 있어서다 — 저장하는 값은 코드라 코드를 먼저 본다
const CODE_TAILS = ["유형", "구분", "종류", "상태", "분류", "등급", "성별", "국적", "방식", "언어", "형태", "수단", "형식"];

// q의 i번째 글자에서 시작하는 아는 단어(이름 · 이음동의어 · 금칙어)가 가장 멀리 닿는 자리. 같은 q는 한 번만 센다
function wordEnds(X, q) {
  if (X.endsFor !== q) {
    X.endsFor = q;
    X.ends = Array.from({ length: q.length }, (_, i) => {
      let end = 0;
      for (let L = 1; L <= Math.min(X.maxWordLen, q.length - i); L++) {
        const piece = q.slice(i, i + L);
        if (X.wordByName.has(piece) || X.wordSyn.has(piece) || X.wordForbid.has(piece)) end = i + L;
      }
      return end;
    });
  }
  return X.ends;
}
// q의 b 자리(b-1번째와 b번째 글자 사이)를 가로지르는 아는 단어가 있는지
function crossesWord(X, q, b) {
  const ends = wordEnds(X, q);
  for (let i = Math.max(0, b - X.maxWordLen + 1); i < b; i++) if (ends[i] > b) return true;
  return false;
}
// 모르는 조각의 경계가 아는 단어를 가로지르는지: '[처?]+리'는 '처리'를, '[제?]+공사'는 '제공'을 자른다.
// parts는 조각 목록({ missing } 또는 { from: 이름에서 맞은 글자 })이다
function breaksWord(X, q, parts) {
  let pos = 0;
  for (let k = 0; k < parts.length - 1; k++) {
    const x = parts[k], y = parts[k + 1];
    pos += x.missing !== undefined ? x.missing.length : x.from.length;
    if ((x.missing !== undefined || y.missing !== undefined) && crossesWord(X, q, pos)) return true;
  }
  return false;
}

// 단어로 쪼개기: 조각이 적고, 마지막이 형식단어이고, 이음동의어 · 금칙어로 바꾼 것이 적고, 길게 맞는 쪽을 먼저.
// units({ at, len })는 흔한 말을 바꾼 표준 말(휴대전화)의 자리다. 덩어리와 일부만 겹치는 조각은 표준 단어 이름으로만 맞추고
// (휴대+전화번호는 되고, 이음동의어로 다시 바꾼 휴대+이전(전)+[화?]는 안 된다), 덩어리 안의 모르는 글자는 밖의 모르는 글자와 잇지 않는다
function compose(X, q, input, units) {
  const n = q.length, K = 10;
  units = units || [];
  const zone = Array.from({ length: n }, (_, i) => units.findIndex(u => i >= u.at && i < u.at + u.len));   // 글자가 든 덩어리(없으면 -1)
  const opts = Array.from({ length: n }, () => []);
  for (let i = 0; i < n; i++) {
    for (let L = 1; L <= Math.min(X.maxWordLen, n - i); L++) {
      const piece = q.slice(i, i + L), j = i + L;
      for (const w of X.wordByName.get(piece) || []) opts[i].push({ L, w, via: "word", from: piece });
      if (units.some(u => j > u.at && i < u.at + u.len && !(i <= u.at && j >= u.at + u.len))) continue;   // 덩어리와 일부만 겹친다
      for (const w of X.wordSyn.get(piece) || []) opts[i].push({ L, w, via: "synonym", from: piece });
      for (const w of X.wordForbid.get(piece) || []) opts[i].push({ L, w, via: "forbidden", from: piece });
    }
  }
  const cmp = (a, b) => a.unknown - b.unknown || a.pieces - b.pieces || a.via - b.via || b.sq - a.sq || b.use - a.use;
  const best = Array.from({ length: n + 1 }, () => []);
  best[0] = [{ parts: [], unknown: 0, pieces: 0, via: 0, sq: 0, use: 0 }];
  for (let i = 0; i < n; i++) {
    best[i].sort(cmp);
    best[i] = best[i].slice(0, K);
    for (const p of best[i]) {
      for (const o of opts[i]) {
        best[i + o.L].push({
          parts: p.parts.concat([{ w: o.w, via: o.via, from: o.from }]),
          unknown: p.unknown, pieces: p.pieces + 1, via: p.via + (o.via === "word" ? 0 : 1),
          sq: p.sq + o.L * o.L, use: p.use + Math.log(1 + (X.wordUse.get(o.w.abbr.trim().toUpperCase()) || 0)),
        });
      }
      const last = p.parts[p.parts.length - 1], glue = last && last.missing !== undefined && last.zone === zone[i];
      const parts = glue
        ? p.parts.slice(0, -1).concat([{ missing: last.missing + q[i], zone: zone[i] }])
        : p.parts.concat([{ missing: q[i], zone: zone[i] }]);
      best[i + 1].push({ parts, unknown: p.unknown + 1, pieces: p.pieces + (glue ? 0 : 1), via: p.via, sq: p.sq, use: p.use });
    }
  }
  const lastClass = p => { const l = p.parts[p.parts.length - 1]; return l && l.w && l.w.classWord === "Y" ? 0 : 1; };
  const done = best[n].sort((a, b) => a.unknown - b.unknown || a.pieces - b.pieces || lastClass(a) - lastClass(b) || cmp(a, b));
  // 후보 고르기: 모르는 글자 없이 맞는 후보가 있으면 그것만 낸다. 1순위는 늘 낸다.
  // 아니면 모르는 글자 수가 1순위와 같은 다른 쪼개기('[제?]+공사+명'과 '제공+[사?]+명')와,
  // 아는 단어를 가로질러 자르지 않고('[처?]+리'는 '처리'를 자름) 모르는 글자가 너무 많지 않은 후보를 낸다
  const minUnknown = done.length ? done[0].unknown : 0;
  // 모르는 조각 안에 2글자 이상의 아는 단어가 통째로 든 후보도 버린다('[카카오톡?]+알림+[여부?]'는 '여부'를, '[블록체인해시?]+값'은 '블록'을 삼킨다)
  const swallows = s => {
    for (let i = 0; i < s.length; i++) for (let L = 2; L <= Math.min(X.maxWordLen, s.length - i); L++) {
      const piece = s.slice(i, i + L);
      if (X.wordByName.has(piece) || X.wordSyn.has(piece) || X.wordForbid.has(piece)) return true;
    }
    return false;
  };
  // 아는 단어가 하나도 없는 후보('[청크수?]')는 1순위가 아니면 내지 않는다
  const keep = p => (minUnknown === 0 ? p.unknown === 0 : (p.unknown === minUnknown || (p.unknown <= minUnknown + 2 && !breaksWord(X, q, p.parts))) && p.parts.some(x => x.w)) && !p.parts.some(x => x.missing !== undefined && swallows(x.missing));
  const out = [], seen = new Set();
  const add = p => {
    const abbr = p.parts.map(x => x.w ? x.w.abbr.trim().toUpperCase() : "?").join("_");
    const sig = abbr + "|" + p.parts.map(x => x.missing || "").join(",");
    if (seen.has(sig)) return;
    seen.add(sig);
    out.push(candidate(X, p, abbr, q, input));
  };
  for (const p of done) {
    if (out.length && !keep(p)) continue;
    add(p);
    if (out.length >= 3) break;
  }
  // 1순위의 끝 단어가 형식단어가 아니면, 공식 용어에서 그 단어 바로 뒤에 두 번 이상 붙은 형식단어를 붙인 후보를 더한다(팝업구분 → 팝업구분코드 · 팝업구분명).
  // 붙인 이름이 이미 용어면 넣지 않는다(findOne이 '형식단어를 붙인 용어'로 낸다). 끝말이 CODE_TAILS(유형 · 구분 …)면 코드를 먼저 붙인다.
  // 끝말이 값 · 위치(TAIL_DOMAINS)면 붙인 후보를 맨 앞에 둔다 — check가 '형식단어가 아니다'로 경고하는 이름이라, 끝말 그대로 둔 후보(도메인 힌트)는 뒤로 간다
  const top = done[0], tail = top && top.parts[top.parts.length - 1];
  if (tail && tail.w && tail.w.classWord !== "Y") {
    const lead = Object.hasOwn(TAIL_DOMAINS, tail.w.name), rest = lead ? out.splice(0) : [];
    const code = ab => CODE_TAILS.includes(tail.w.name) && ab === "CD" ? 1 : 0;
    const next = [...(X.next.get(tail.w.abbr.trim().toUpperCase()) || [])].filter(([, k]) => k >= 2).sort((a, b) => code(b[0]) - code(a[0]) || b[1] - a[1]);
    for (const [ab, k] of next) {
      if (out.length >= (lead ? 2 : 3)) break;
      const parts = top.parts.concat([{ w: X.wordByAbbr.get(ab), via: "classword", from: "", uses: k }]);
      if (X.termByName.has(nkey(parts.map(x => x.w ? x.w.name : x.missing).join("")))) continue;
      add({ parts });
    }
    out.push(...rest.slice(0, 3 - out.length));
  }
  return out;
}
function candidate(X, p, abbr, q, input) {
  const last = p.parts[p.parts.length - 1];
  const cw = last && last.w && last.w.classWord === "Y" ? last.w : null;
  const missing = p.parts.filter(x => x.missing !== undefined).map(x => x.missing);
  const name = p.parts.map(x => x.w ? x.w.name : x.missing).join("");
  let domains = [];
  if (cw) {
    // 형식단어의 도메인분류에 든 도메인(모두) + 같은 형식단어로 끝나는 용어들이 쓴 다른 분류의 도메인(셋까지). 많이 쓴 것부터
    const use = X.lastUse.get(cw.abbr.trim().toUpperCase()) || new Map(), pool = new Map();
    for (const d of X.domainsByClass.get(nkey(cw.domainClass)) || []) pool.set(nkey(d.name), { name: d.name, uses: use.get(nkey(d.name)) || 0, src: d.src, inClass: true });
    for (const [k, uses] of use) {
      const d = X.domainByName.get(k);
      if (d && !pool.has(k)) pool.set(k, { name: d.name, uses, src: d.src, inClass: false });
    }
    let other = 0;
    domains = [...pool.values()].sort((a, b) => b.uses - a.uses || (b.inClass ? 1 : 0) - (a.inClass ? 1 : 0)).filter(d => d.inClass || ++other <= 3);
    // 비밀번호(늘 일방향 암호화 — ruleFind가 맨 앞에 둔다) · 개인정보(전화번호 · 생년월일 · 이메일주소 등, 사업 규칙 encrypt)는 암호화해 저장하니 암호화 도메인(암호화번호V256)도 쓰인 도메인 바로 뒤에 넣는다
    if (cw.name === "비밀번호" || isPersonal(nkey(name))) {
      const enc = [];
      for (const [k, list] of X.domainsByClass) if (k.startsWith("암호화")) for (const d of list) if (!domains.some(o => o.name === d.name)) enc.push({ name: d.name, uses: 0, src: d.src, inClass: false });
      const at = domains.findIndex(d => !d.uses);
      domains.splice(at < 0 ? domains.length : at, 0, ...enc);
    }
  } else if (last && last.w && Object.hasOwn(TAIL_DOMAINS, last.w.name)) {
    // 형식단어가 아닌 끝말(값 · 위치): 그 값이 흔히 담기는 분류의 도메인을 분류마다 셋(용어가 많이 쓴 것부터)
    const used = d => X.domainUse.get(nkey(d.name)) || 0;
    for (const cls of TAIL_DOMAINS[last.w.name]) {
      for (const d of (X.domainsByClass.get(nkey(cls)) || []).slice().sort((a, b) => used(b) - used(a)).slice(0, 3)) {
        domains.push({ name: d.name, uses: 0, src: d.src, inClass: false, hint: "끝말 '" + last.w.name + "'" });
      }
    }
  }
  const conflict = missing.length ? [] : (X.termByAbbr.get(abbr) || []).filter(t => nkey(t.name) !== q && nkey(t.name) !== nkey(name)).map(t => ({ name: t.name, abbr: t.abbr, domain: t.domain, src: t.src }));
  const notes = [], why = [];
  p.parts.forEach((x, i) => {
    if (x.via === "synonym") {
      notes.push(josa("'" + x.from + "'", "은", "는") + " 이음동의어 — 표준 단어 '" + x.w.name + "'(" + x.w.abbr + ")" + pick(x.w.name, "으로", "로") + " 바꿈");
      why.push("'" + x.from + "' → '" + x.w.name + "'(이음동의어)");
    }
    if (x.via === "forbidden") {
      notes.push(josa("'" + x.from + "'", "은", "는") + " 금칙어 — 표준 단어 '" + x.w.name + "'(" + x.w.abbr + ")" + pick(x.w.name, "을", "를") + " 쓴다");
      why.push("'" + x.from + "' → '" + x.w.name + "'(금칙어)");
    }
    if (x.via === "classword") {
      const prev = p.parts[i - 1];
      notes.push("형식단어 '" + x.w.name + "'(" + x.w.abbr + ")" + pick(x.w.name, "을", "를") + " 붙인 조합 — 공식 용어에서 '" + prev.w.name + "' 바로 뒤에 " + x.uses + "번 붙는다");
      why.push("형식단어 " + josa("'" + x.w.name + "'", "을", "를") + " 붙임");
    }
  });
  if (!cw && !missing.length) notes.push("마지막 단어 " + josa("'" + last.w.name + "'", "이", "가") + " 형식단어가 아니다 — 형식단어(명 · 코드 · 일자 · 여부 · 번호 등)로 끝내는 것이 좋다");   // check와 같은 말
  const out = {
    name, abbr, words: p.parts.map(x => x.w ? Object.assign(wordOut(x.w), { via: x.via, from: x.from }) : { missing: x.missing }),
    missing, classWord: cw ? cw.name : null, domainClass: cw ? cw.domainClass : null, domains, conflict, notes,
  };
  // 이름이 바뀌면(이음동의어 · 금칙어 · 형식단어) 무엇이 왜 바뀌는지 따로 남긴다
  if (nkey(name) !== q) out.renamed = { from: input, to: name, why };
  return out;
}
// 형식단어를 붙이면 용어가 되는 이름: 등록일 → 등록일자 · 등록일시, 이메일 → 이메일주소.
// forms는 찾는 이름과, 이음동의어 · 금칙어 · 흔한 말을 표준 단어로 바꾼 이름들({ key, why }).
// 이름 끝이 형식단어의 앞부분이면(등록'일' → '일자') 형식단어의 절반 이상을 이미 덮을 때만 본다('등록일련번호'는 아니다).
// 이미 형식단어로 끝나는 이름(메뉴코드)에는 내지 않는다. 공식 용어에서 앞 단어 바로 뒤에 그 형식단어가 붙은 수가 많은 것부터 다섯
function suggestTerms(X, input, forms, c0) {
  if (c0 && c0.classWord) return [];
  if (!X.tails) {
    X.tails = [];
    for (const t of X.terms) {
      const parts = t.abbr.trim().toUpperCase().split("_").filter(Boolean), cw = X.wordByAbbr.get(parts[parts.length - 1]);
      const key = nkey(t.name), wn = cw ? nkey(cw.name) : "";
      if (cw && cw.classWord === "Y" && wn && key.endsWith(wn)) X.tails.push({ t, key, at: key.length - wn.length, cw, prev: parts.length > 1 ? parts[parts.length - 2] : "" });
    }
  }
  const found = new Map();
  for (const f of forms) {
    for (const s of X.tails) {
      if (s.key.length <= f.key.length || !s.key.startsWith(f.key) || s.at > f.key.length || found.has(s.key)) continue;
      const overlap = f.key.length - s.at;
      if (overlap && s.key.length - f.key.length > overlap) continue;
      found.set(s.key, { s, f, overlap, n: (X.next.get(s.prev) || new Map()).get(s.cw.abbr.trim().toUpperCase()) || 0 });
    }
  }
  const cwUse = s => X.wordUse.get(s.cw.abbr.trim().toUpperCase()) || 0;
  return [...found.values()]
    .sort((a, b) => b.n - a.n || cwUse(b.s) - cwUse(a.s) || a.s.key.length - b.s.key.length)
    .slice(0, 5)
    .map(({ s, f, overlap }) => Object.assign(termOut(s.t), {
      classWord: s.cw.name,
      why: "형식단어를 붙인 " + (s.t.src === "add" ? "문서 추가" : "공식") + " 용어",
      renamed: { from: input, to: s.t.name, why: f.why.concat([overlap ? "끝 " + josa("'" + f.key.slice(s.at) + "'", "을", "를") + " 형식단어 '" + s.cw.name + "'" + pick(s.cw.name, "으로", "로") : "형식단어 " + josa("'" + s.cw.name + "'", "을", "를") + " 붙임"]) },
    }));
}
// 조합 후보 하나를 suggest 한 줄로 낸다: 공식 용어가 아니니 src는 compose, domain은 첫 도메인 후보(ruleFind가 사업 규칙에 맞는 것을 앞에 둔다)
const composedSuggest = (c, input, why, renamedWhy) => Object.assign({}, c, { src: "compose", domain: c.domains.length ? c.domains[0].name : "", desc: "", why, renamed: { from: input, to: c.name, why: renamedWhy } });
function findOne(X, input) {
  const q = nkey(input);
  const res = { input, match: "", term: null, suggest: [], candidates: [], notes: [] };
  if (!q) { res.match = "empty"; return res; }
  const hits = X.termByName.get(q) || [];
  if (hits.length) {
    res.match = hits[0].src === "add" ? "add" : "official";
    res.term = termOut(hits[0]);
    if (hits[0].src === "edition") res.notes.push("새 판에만 있는 공식 용어 — 문서는 아직 이 판을 반영하지 않았다");
    return res;
  }
  const syn = X.termSyn.get(q);
  if (syn) {
    res.match = "synonym";
    res.term = termOut(syn[0]);
    res.renamed = { from: input, to: syn[0].name, why: ["용어 '" + syn[0].name + "'의 이음동의어"] };
    res.notes.push(josa("'" + input + "'", "은", "는") + " '" + syn[0].name + "'의 이음동의어 — 표준 용어 " + josa("'" + syn[0].name + "'", "을", "를") + " 쓴다");
    return res;
  }
  // 공식 사전에 없는 흔한 말을 표준 단어로 바꾼 이름(휴대폰번호 → 휴대전화번호)이 표준 용어면 그것을 쓴다
  let q2 = q;
  const everyday = [], told = [];
  for (const [from, to] of EVERYDAY) if (q2.includes(from)) {
    q2 = q2.split(from).join(to);
    everyday.push("'" + from + "' → '" + to + "'(흔한 말)");
    told.push("흔한 말 " + josa("'" + from + "'", "은", "는") + " 표준 '" + to + "'" + pick(to, "으로", "로") + " 바꿔 정한다");
  }
  const hit2 = q2 !== q ? X.termByName.get(q2) : null;
  if (hit2) {
    res.match = "word-synonym";
    res.term = termOut(hit2[0]);
    res.renamed = { from: input, to: hit2[0].name, why: everyday };
    res.notes.push(everyday.join(", ") + " — 공식 사전에 없는 흔한 말을 표준 단어로 바꾸면 표준 용어 " + josa("'" + hit2[0].name + "'", "이", "가") + " 있다 — 이 용어를 쓴다");
    return res;
  }
  res.match = "compose";
  // 용어가 없으면 바꾼 이름으로 조합한다(휴대폰인증여부 → 휴대전화인증여부). 표준 말(휴대전화)은 화면에 원래 있던 것도 한 덩어리로 쪼갠다
  const unitsOf = s => {
    const units = [];
    for (const to of new Set(EVERYDAY.map(e => e[1]))) for (let at = s.indexOf(to); at >= 0; at = s.indexOf(to, at + to.length)) units.push({ at, len: to.length });
    return units;
  };
  res.candidates = compose(X, q2, input, unitsOf(q2));
  if (everyday.length) {
    for (const c of res.candidates) c.renamed = { from: input, to: c.name, why: everyday.concat(c.renamed ? c.renamed.why : []) };
    res.notes.push(...told);
  }
  // 단어의 이음동의어 · 금칙어를 표준 단어로 바꾼 이름이 이미 표준 용어면(메세지내용 → 메시지내용) 충돌이 아니라 그 표준 용어다
  for (const c of res.candidates) {
    if (c.missing.length || !c.words.some(w => w.via === "synonym" || w.via === "forbidden")) continue;
    const hit = X.termByName.get(nkey(c.name));
    if (!hit) continue;
    res.match = "word-synonym";
    res.term = termOut(hit[0]);
    res.renamed = { from: input, to: hit[0].name, why: c.renamed ? c.renamed.why : [] };
    res.notes = res.notes.concat(c.notes, ["표준 단어로 바꾸면 표준 용어 " + josa("'" + hit[0].name + "'", "이", "가") + " 있다 — 이 용어를 쓴다"]);
    res.candidates = [];
    return res;
  }
  // 형식단어를 붙이면 용어가 되는 이름을 조합 후보보다 먼저 낸다(등록일 → 등록일자). 있으면 형식단어를 붙인 조합 후보는 뺀다(등록일수 같은 것)
  const forms = [{ key: q, why: [] }];
  if (q2 !== q) forms.push({ key: q2, why: everyday });
  for (const c of res.candidates) if (!c.missing.length && c.renamed && !c.words.some(w => w.via === "classword")) forms.push({ key: nkey(c.name), why: c.renamed.why });
  res.suggest = suggestTerms(X, input, forms, res.candidates[0]);
  // 'URL'로 끝나는 이름: 공식 용어에서 URL 뒤에는 늘 '주소'가 붙고(URL주소 · 메뉴URL주소 등 24개), 설명이 'URL 주소'인 '…주소' 용어도 있다(연결주소 · 누리집주소).
  // 바꾼 이름(링크URL → 연결URL)의 URL을 주소로 바꾼 용어가 있고 그 설명에 URL이 있을 때만 suggest 맨 앞에 낸다(설명에 근거가 없으면 잇지 않는다)
  for (const f of forms) {
    if (!/URL(주소)?$/.test(f.key)) continue;
    // 앞에 다른 말이 붙은 이름(배너링크URL)은 끝 조각이 그런 용어인 곳(연결URL → 연결주소)을 찾아 앞말과 조합한다(배너+연결+주소)
    let at = -1, hit = null;
    for (let i = 0; i < f.key.length - 3 && !hit; i++) {
      const h = X.termByName.get(f.key.slice(i).replace(/URL(주소)?$/, "주소"));
      if (h && /URL/i.test(str(h[0].desc))) { at = i; hit = h; }
    }
    const k = hit ? f.key.slice(0, at) + nkey(hit[0].name) : "";
    if (!hit) continue;
    // 조합의 도메인은 URL을 담는 공식 용어의 도메인을 맨 앞에 둔다(배너연결주소 · 연결URL주소 → 연결주소의 주소V2000. 흔한 주소V200이 아니다). 이름 그대로의 조합도 같다
    const hk = nkey(hit[0].domain), lead = x => {
      if (!X.domainByName.has(hk)) return x;
      const d0 = x.domains.find(d => nkey(d.name) === hk) || { name: hit[0].domain, uses: 0, src: X.domainByName.get(hk).src, inClass: true, hint: "공식 용어 '" + hit[0].name + "'의 도메인" };
      return Object.assign({}, x, { domains: [d0].concat(x.domains.filter(d => d !== d0)) });
    };
    res.candidates = res.candidates.map(x => !x.missing.length && /URL주소$/.test(nkey(x.name)) ? lead(x) : x);
    if (res.suggest.some(s => nkey(s.name) === k)) continue;
    const why = f.why.concat(["'URL' → 설명이 URL 주소인 용어"]), full = X.termByName.get(k), c = full ? null : compose(X, k, input, unitsOf(k))[0];
    const s = full ? Object.assign(termOut(full[0]), { classWord: "주소", why: "URL을 담는 " + (full[0].src === "add" ? "문서 추가" : "공식") + " 용어(설명: " + str(full[0].desc).trim() + ")", renamed: { from: input, to: full[0].name, why } })
      : c && !c.missing.length ? composedSuggest(lead(c), input, "URL을 담는 공식 용어 '" + hit[0].name + "'(설명: " + str(hit[0].desc).trim() + ")" + pick(hit[0].name, "을", "를") + " 붙인 조합(공식 용어 아님)", why) : null;
    if (!s) continue;
    res.suggest.unshift(s);
    // 형식단어를 붙인 조합(링크URL → 연결URL주소)도 바로 뒤에 둔다 — 공식 URL 용어는 모두 '…URL주소'다(형식단어를 붙인 조합 후보는 suggest가 있으면 빠지니 여기로 옮긴다)
    const v = f.key.replace(/URL(주소)?$/, "URL주소"), cv = res.candidates.find(c => !c.missing.length && c.words.some(w => w.via === "classword") && nkey(c.name) === v);
    if (cv) res.suggest.splice(1, 0, composedSuggest(lead(cv), input, "형식단어를 붙인 조합(공식 용어 아님) — 공식 용어의 URL 뒤에는 늘 '주소'가 붙는다", cv.renamed ? cv.renamed.why : []));
  }
  // 비밀번호로 끝나는 이름: 비밀번호는 규칙과 상관없이 일방향 암호화해 저장한다(개인정보의 안전성 확보조치 기준). 앞말에 '암호화비밀번호'를 붙인 용어가 있으면
  // suggest 맨 앞에 낸다(관리자비밀번호 → 관리자암호화비밀번호, 비밀번호 → 암호화비밀번호). 없으면 조합 후보가 암호화 도메인을 맨 앞에 둔다(ruleFind)
  for (const f of forms) {
    const k = f.key.endsWith("비밀번호") && !f.key.endsWith("암호화비밀번호") ? f.key.slice(0, -4) + "암호화비밀번호" : "", hit = k ? X.termByName.get(k) : null;
    if (!hit || res.suggest.some(s => nkey(s.name) === k)) continue;
    res.suggest.unshift(Object.assign(termOut(hit[0]), { classWord: "암호화비밀번호", why: "비밀번호는 일방향 암호화해 저장한다(개인정보의 안전성 확보조치 기준) — 암호화한 값을 담는 " + (hit[0].src === "add" ? "문서 추가" : "공식") + " 용어", renamed: { from: input, to: hit[0].name, why: f.why.concat(["'비밀번호' → '암호화비밀번호'(일방향 암호화)"]) } }));
  }
  // 끝말이 CODE_TAILS(유형 · 구분 · 종류 · 상태 · 분류 · 등급)면 '코드'를 붙인 이름을 먼저, '명'을 다음으로 suggest 맨 앞에 둔다(공식 용어면 그 용어, 아니면 조합)
  const top = res.candidates[0], tw = top && !top.missing.length ? top.words[top.words.length - 1] : null;
  if (tw && CODE_TAILS.includes(tw.name)) {
    const front = [];
    for (const cw of ["코드", "명"]) {
      const name = top.name + cw, hit = X.termByName.get(nkey(name)), why = (top.renamed ? top.renamed.why : []).concat(["형식단어 " + josa("'" + cw + "'", "을", "를") + " 붙임"]);
      if (hit) front.push(Object.assign(termOut(hit[0]), { classWord: cw, why: "형식단어를 붙인 " + (hit[0].src === "add" ? "문서 추가" : "공식") + " 용어", renamed: { from: input, to: hit[0].name, why } }));
      else {
        const c = compose(X, nkey(name), input)[0];
        if (c && !c.missing.length) front.push(composedSuggest(c, input, "형식단어를 붙인 조합(공식 용어 아님)" + (cw === "코드" ? " — 끝말 " + josa("'" + tw.name + "'", "은", "는") + " 값을 코드로 저장한다" : ""), why));
      }
    }
    res.suggest = front.concat(res.suggest.filter(s => !front.some(f => nkey(f.name) === nkey(s.name))));
  }
  if (res.suggest.length) res.candidates = res.candidates.filter(c => !c.words.some(w => w.via === "classword"));
  // 모르는 조각을 빼면 표준 용어가 되는 경우(게시물첨부파일개수 → 게시물첨부파일수) 알려 준다.
  // 빠진 조각에 뜻을 뒤집는 글자(미 · 비 · 불 · 무 · 반 · 재 · 탈 · 역)가 있으면 내지 않는다(회원미가입일자 → 회원가입일자는 반대 뜻).
  // 빠진 조각이 옆 글자와 아는 단어를 이루면(제공사명의 '제'는 '제공') 빼지 않는다 — '공사명'은 다른 말이다.
  // 흔한 말을 바꾼 이름에는 내지 않는다(핸드폰인증일시에서 '핸드폰'을 빼면 '인증일시'지만 뜻이 다르다)
  const c0 = res.candidates[0];
  if (!everyday.length && c0 && c0.missing.length && !c0.missing.some(m => /[미비불무반재탈역]/.test(m)) && !breaksWord(X, q, c0.words)) {
    const known = nkey(c0.words.filter(w => w.missing === undefined).map(w => w.name).join(""));
    const near = known && known !== q ? X.termByName.get(known) : null;
    if (near && near.length) {
      res.similar = termOut(near[0]);
      res.notes.push(josa(c0.missing.map(m => "'" + m + "'").join(", "), "을", "를") + " 빼면 표준 용어 '" + near[0].name + "' — 뜻이 같을 때만 쓴다");
    }
  }
  // 새 단어 없이 되는 길: 조합 후보의 모르는 조각이 아는 단어 바로 뒤에 있고, 그 조각으로 시작하는 형식단어가 공식 용어에서 그 단어 바로 뒤에 두 번 이상 붙으면
  // 조각을 그 형식단어로 바꿔 다시 조합한다(휴대+[전화?]+인증+여부 → 휴대+전화번호+인증+여부). 모르는 글자 없이 되면 이름 바뀜을 달아 조합 후보 맨 앞에 둔다.
  // 한 글자 조각은 뜻이 여럿이라 늘이지 않는다(연계기관+[사?]+명을 사업자등록번호로, 가입+[금?]을 금액으로 읽으면 다른 말이 된다)
  const zero = [];
  for (const c of res.candidates) {
    let at = 0;
    c.words.forEach((w, i) => {
      const m = w.missing, prev = c.words[i - 1];
      if (m !== undefined && m.length >= 2 && prev && prev.missing === undefined) {
        const fits = ([ab, n]) => { const wn = nkey((X.wordByAbbr.get(ab) || {}).name); return n >= 2 && wn.length > m.length && wn.startsWith(m); };
        const [ab, k] = [...(X.next.get(prev.abbr.trim().toUpperCase()) || [])].filter(fits).sort((a, b) => b[1] - a[1])[0] || [];
        const cw = ab ? X.wordByAbbr.get(ab) : null, q3 = cw ? q2.slice(0, at) + nkey(cw.name) + q2.slice(at + m.length) : "";
        const z = q3 ? compose(X, q3, input, unitsOf(q3))[0] : null;
        if (z && !z.missing.length && !X.termByName.has(nkey(z.name)) && !zero.concat(res.candidates).some(o => o.abbr === z.abbr)) {
          const why = "'" + m + "' → 형식단어 '" + cw.name + "'" + pick(cw.name, "으로", "로") + " 바꿔 새 단어 없이 조합";
          z.renamed = { from: input, to: z.name, why: everyday.concat(z.renamed ? z.renamed.why : [], [why]) };
          z.notes.unshift(why + " — 공식 용어에서 '" + prev.name + "' 바로 뒤에 " + k + "번 붙는다");
          zero.push(z);
        }
      }
      at += m !== undefined ? m.length : str(w.from).length;
    });
  }
  res.candidates = zero.concat(res.candidates);
  return res;
}
// 사업 규칙(db.json rules)을 find 결과에 붙인다. 판정은 check와 같은 ruleClash다.
// 공식 용어(그대로 쓰는 용어 · suggest의 공식 용어)는 도메인이 규칙과 어긋나면 ruleClash로 사용자에게 물을 것을 알리고,
// 조합(조합 후보 · 조합 suggest)은 규칙에 맞는 도메인을 맨 앞에 둔다.
// fileRef가 fileGroup이면 첨부 · 파일 · 썸네일 · 이미지로 끝나는 이름에 '…파일그룹번호'를 suggest 맨 앞에 낸다(첨부파일명보다 먼저. 앞말에 새 단어가 필요해도 낸다 — 메인썸네일)
// rules가 없어도 비밀번호 기준(ruleClash)은 본다. rules.key가 있으면 번호로 끝나는 이름에 key: true를 적으라고 알린다(키인지는 이름으로 가리지 못한다)
function ruleFind(X, res) {
  const rules = X.rules || {};
  if (res.match === "empty") return res;
  const c0 = res.candidates[0], base = nkey(c0 && !c0.missing.length ? c0.name : res.input);
  if (res.match === "compose" && rules.fileRef === "fileGroup" && /(첨부|파일|썸네일|이미지)$/.test(base)) {
    const name = base + (base.endsWith("파일") ? "그룹번호" : "파일그룹번호"), hit = X.termByName.get(name);
    const why = "사업 규칙 fileRef(fileGroup) — 첨부 · 썸네일은 파일 테이블을 가리키는 파일그룹번호 하나로 둔다";
    const rw = (c0 && c0.renamed ? c0.renamed.why : []).concat(["사업 규칙 fileRef"]);
    const c = hit ? null : compose(X, name, res.input)[0];
    const g = hit ? Object.assign(termOut(hit[0]), { classWord: "번호", why, renamed: { from: res.input, to: hit[0].name, why: rw } })
      : c ? composedSuggest(c, res.input, why + "(조합, 공식 용어 아님" + (c.missing.length ? " · 새 단어 필요: " + c.missing.join(", ") : "") + ")", rw) : null;
    if (g) {
      res.suggest = [g].concat(res.suggest.filter(s => nkey(s.name) !== nkey(g.name)));
      res.candidates = res.candidates.filter(x => !x.words.some(w => w.via === "classword"));
    }
  }
  const official = t => {
    const raw = (X.termByName.get(nkey(t.name)) || [])[0], dom = raw && X.domainByName.get(nkey(raw.domain));
    return raw && dom ? ruleClash(nkey(raw.name), raw.abbr.trim().toUpperCase().split("_"), raw, dom, rules, X.domains).map(x => Object.assign(x, { note: clashText(x, true) })) : [];
  };
  if (res.term) { const cs = official(res.term); if (cs.length) res.ruleClash = cs; }
  for (const s of res.suggest) {
    if (s.src === "compose") { ruleFirst(X, s); continue; }
    const cs = official(s);
    if (cs.length) s.ruleClash = cs;
  }
  for (const c of res.candidates) ruleFirst(X, c);
  // …그룹번호는 늘 키로 보고(ruleClash), 비밀번호 · 개인정보 번호(전화번호 · 주민등록번호 등)는 키가 아니라 넘어간다
  // 첫 후보의 도메인 분류가 번호 · 일련번호인 것만 본다(우편번호 · 사업자등록번호 · 팩스번호처럼 분류가 따로 있는 번호는 넘어간다)
  // 키 번호인지는 화면 이름이 아니라 고른 후보의 이름으로 본다(카테고리 → 범주번호)
  const chosen = res.term || res.suggest[0] || res.candidates[0];
  const nm = nkey(chosen && str(chosen.name).trim() ? chosen.name : res.input);
  if (rules.key != null && nm.endsWith("번호") && KEY_CLASS.has(domClassOf(X, res.term || res.suggest[0] || res.candidates[0])) && !KEY_NO.test(nm) && !nm.endsWith("비밀번호") && !PERSONAL.some(p => nm.endsWith(p))) {
    const to = keyTo(nm, rules, X.domains);
    res.notes.push("키 번호(행을 가리키는 키 · 그 외래키)면 additions에 \"key\": true를 적는다 — rules.key대로 도메인 " + to.name + (to.isNew ? "(새 도메인 · " + to.type + ")" : ""));
  }
  return res;
}
// 조합은 아직 정하지 않은 용어라, 첫 도메인 후보가 규칙과 어긋나면 맞는 도메인을 맨 앞에 두고(사전에 없으면 새 도메인으로 넣는다) ruleClash로 알린다
function ruleFirst(X, c) {
  const d0 = c.domains.length ? X.domainByName.get(nkey(c.domains[0].name)) : null;
  if (!d0) return;
  const cs = ruleClash(nkey(c.name), c.abbr.split("_"), {}, d0, X.rules, X.domains);
  if (!cs.length) return;
  const to = cs[0].to, at = c.domains.findIndex(d => nkey(d.name) === nkey(to.name)), rec = X.domainByName.get(nkey(to.name));
  const d = at >= 0 ? c.domains.splice(at, 1)[0] : { name: to.name, uses: 0, src: rec ? rec.src : "new", inClass: false };
  c.domains.unshift(Object.assign(d, to.isNew ? { new: true, type: to.type } : {}, { rule: cs[0].rule }));
  if (c.src === "compose") c.domain = c.domains[0].name;
  c.ruleClash = cs.map(x => Object.assign(x, { note: clashText(x, false) }));
}
function decodeOne(X, input) {
  const pieces = str(input).trim().toUpperCase().split(/[_\-\s]+/).filter(Boolean);   // '-' · 공백도 '_'처럼 쪼갠다
  if (!pieces.length) return { input, match: "empty", terms: [], name: "", parts: [], unknown: [], classWord: false };
  const a = pieces.join("_");
  const terms = X.termByAbbr.get(a) || [];
  if (terms.length) return { input, match: "term", terms: terms.map(termOut), parts: [], unknown: [] };
  const parts = pieces.map(p => {
    const w = X.wordByAbbr.get(p);
    return w ? Object.assign({ abbr: p }, wordOut(w)) : { abbr: p, unknown: true };
  });
  const unknown = parts.filter(p => p.unknown).map(p => p.abbr);
  const last = parts[parts.length - 1];
  return {
    input, match: unknown.length ? "partial" : "words", terms: [],
    name: parts.map(p => p.unknown ? "[" + p.abbr + "?]" : p.name).join(""),
    parts, unknown, classWord: !!(last && last.classWord),
  };
}

// ── DB 타입(경고용) ──────────────────────────────────
const DB_TYPES = {
  mariadb: "CHAR VARCHAR TINYTEXT TEXT MEDIUMTEXT LONGTEXT JSON BINARY VARBINARY TINYBLOB BLOB MEDIUMBLOB LONGBLOB TINYINT SMALLINT MEDIUMINT INT INTEGER BIGINT DECIMAL DEC NUMERIC FIXED FLOAT DOUBLE REAL BIT BOOL BOOLEAN DATE TIME DATETIME TIMESTAMP YEAR ENUM SET UUID INET4 INET6 VECTOR GEOMETRY POINT LINESTRING POLYGON",
  mysql: "CHAR VARCHAR TINYTEXT TEXT MEDIUMTEXT LONGTEXT JSON BINARY VARBINARY TINYBLOB BLOB MEDIUMBLOB LONGBLOB TINYINT SMALLINT MEDIUMINT INT INTEGER BIGINT DECIMAL DEC NUMERIC FIXED FLOAT DOUBLE REAL BIT BOOL BOOLEAN DATE TIME DATETIME TIMESTAMP YEAR ENUM SET VECTOR GEOMETRY POINT LINESTRING POLYGON",
  postgresql: "CHAR CHARACTER VARCHAR TEXT BYTEA SMALLINT INT INTEGER BIGINT SMALLSERIAL SERIAL BIGSERIAL DECIMAL NUMERIC REAL FLOAT DOUBLE BOOLEAN BOOL DATE TIME TIMETZ TIMESTAMP TIMESTAMPTZ INTERVAL UUID JSON JSONB XML INET CIDR MACADDR MONEY BIT VARBIT TSVECTOR TSQUERY POINT VECTOR HALFVEC",
  oracle: "CHAR NCHAR VARCHAR VARCHAR2 NVARCHAR2 CLOB NCLOB BLOB RAW LONG NUMBER INTEGER FLOAT BINARY_FLOAT BINARY_DOUBLE DATE TIMESTAMP INTERVAL JSON XMLTYPE BOOLEAN VECTOR NUMERIC DECIMAL DEC INT SMALLINT REAL DOUBLE",
  tibero: "CHAR NCHAR VARCHAR VARCHAR2 NVARCHAR2 CLOB NCLOB BLOB RAW LONG NUMBER INTEGER FLOAT BINARY_FLOAT BINARY_DOUBLE DATE TIME TIMESTAMP INTERVAL XMLTYPE",
  sqlserver: "CHAR VARCHAR NCHAR NVARCHAR TEXT NTEXT BINARY VARBINARY IMAGE TINYINT SMALLINT INT BIGINT DECIMAL NUMERIC FLOAT REAL MONEY SMALLMONEY BIT DATE TIME DATETIME DATETIME2 DATETIMEOFFSET SMALLDATETIME UNIQUEIDENTIFIER XML JSON",
  cubrid: "CHAR VARCHAR STRING NCHAR CLOB BLOB SHORT SMALLINT INT INTEGER BIGINT NUMERIC DECIMAL FLOAT REAL DOUBLE MONETARY DATE TIME TIMESTAMP DATETIME BIT ENUM SET JSON",
  altibase: "CHAR VARCHAR NCHAR NVARCHAR CLOB BLOB BYTE VARBYTE SMALLINT INTEGER BIGINT NUMERIC DECIMAL NUMBER FLOAT REAL DOUBLE DATE",
};
const DB_ALIAS = {
  maria: "mariadb", mariadb: "mariadb", 마리아db: "mariadb", mysql: "mysql", 마이에스큐엘: "mysql",
  postgres: "postgresql", postgresql: "postgresql", postgre: "postgresql", pg: "postgresql", 포스트그레스: "postgresql", 포스트그레스큐엘: "postgresql",
  oracle: "oracle", oracledb: "oracle", 오라클: "oracle", tibero: "tibero", 티베로: "tibero",
  mssql: "sqlserver", sqlserver: "sqlserver", mssqlserver: "sqlserver", microsoftsqlserver: "sqlserver",
  cubrid: "cubrid", 큐브리드: "cubrid", altibase: "altibase", 알티베이스: "altibase",
};
// SQL Server는 연도로 적는 일이 많다(2019 → 15)
const SQLSERVER_YEAR = { 2008: "10", 2012: "11", 2014: "12", 2016: "13", 2017: "14", 2019: "15", 2022: "16", 2025: "17" };
// db.json의 DB 한 줄 → 종류 · 버전. 'Oracle 23ai' · 'MS SQL Server 2019'처럼 이름에 붙은 버전과 '19c' · '23ai' 같은 표기도 읽는다
function dbKind(db) {
  const raw = str(db && db.dbms).trim(), m = raw.match(/^(.*?)[\s_-]*v?(\d+(?:\.\d+)*)\s*[a-z]*\s*$/i);
  const name = m && m[1].trim() ? m[1] : raw;
  const kind = DB_ALIAS[nkey(name).toLowerCase()] || DB_ALIAS[nkey(raw).toLowerCase()] || null;
  let ver = (str(db && db.version).match(/\d+(?:\.\d+)*/) || [])[0] || (m && m[1].trim() ? m[2] : "");
  if (kind === "sqlserver" && SQLSERVER_YEAR[ver]) ver = SQLSERVER_YEAR[ver];
  return { kind, ver };
}
// 그 버전부터 생긴 타입
const DB_SINCE = { mariadb: { UUID: "10.7", INET4: "10.10", INET6: "10.5", VECTOR: "11.7" }, mysql: { JSON: "5.7.8", VECTOR: "9.0" }, postgresql: { JSONB: "9.4" }, oracle: { JSON: "21", BOOLEAN: "23", VECTOR: "23" }, sqlserver: { JSON: "17" } };
const verGe = (a, b) => { const x = str(a).split(".").map(Number), y = str(b).split(".").map(Number); for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d > 0; } return true; };
// DB마다의 큰 글자 타입. 큰 글자 도메인은 DB와 상관없이 CLOB으로 적고(내용CLOB) ddl이 이 타입으로 바꾼다
const BIG_TEXT = { mariadb: "LONGTEXT", mysql: "LONGTEXT", postgresql: "TEXT", sqlserver: "NVARCHAR(MAX)", oracle: "CLOB", tibero: "CLOB", cubrid: "CLOB", altibase: "CLOB" };
function typeStrange(type, db) {
  const { kind, ver } = dbKind(db);
  if (!kind) return null;   // 모르는 DBMS는 보지 않는다(checkAdditions가 '타입 검사 건너뜀'을 한 번 알린다)
  // CLOB은 그 DB의 큰 글자 타입(BIG_TEXT)으로 본다 — 어느 DB에서도 경고하지 않는다
  const t0 = str(type).toUpperCase().replace(/\(.*$/, "").trim().split(/\s+/)[0], t = t0 === "CLOB" ? BIG_TEXT[kind].replace(/\(.*$/, "") : t0;
  if (!t) return "타입이 비었다";
  if (!DB_TYPES[kind].split(" ").includes(t)) return db.dbms + "에 없는 타입 " + t;
  const since = DB_SINCE[kind] && DB_SINCE[kind][t];
  if (since && ver && !verGe(ver, since)) return db.dbms + " " + since + "부터 있는 타입 " + t + "(지금 " + (db.version || ver) + ")";
  return null;
}

// ── 추가 검사(check) ─────────────────────────────────
const NAME_OK = /^[\p{L}\p{N}]+$/u;
const DOMAIN_NAME_OK = /^[\p{L}\p{N},]+$/u;
function readAdditions(file) {
  let a;
  try { a = readJsonFile(path.resolve(file)); }
  catch (e) { stop("추가 파일을 읽지 못했습니다 — " + file + " · " + e.message); }
  const out = {};
  // questions(사용자에게 물을 것) · decided(AI가 그림을 보고 정한 것) · docs(문서 지도)는 shot · ask · check가 읽는다. write는 이 셋을 쓰지 않는다
  for (const k of ["words", "domains", "terms", "history", "official", "questions", "decided"]) {
    if (a[k] !== undefined && !Array.isArray(a[k])) stop("추가 파일의 " + josa(k, "은", "는") + " 배열로 적습니다");
    out[k] = (a[k] || []).filter(x => x && typeof x === "object");
  }
  if (a.docs !== undefined && (!a.docs || typeof a.docs !== "object" || Array.isArray(a.docs))) stop("추가 파일의 docs는 { \"문서 라벨\": \"저장소 기준 경로\" } 객체로 적습니다");
  out.docs = a.docs || {};
  return out;
}
// 이름(nkey)이 단어들을 차례로 이은 것인지: 단어마다 이름 · 이음동의어 · 금칙어 중 하나로 맞으면 된다
function spellsName(key, words) {
  let at = new Set([0]);
  for (const w of words) {
    const forms = [w.name].concat(listOf(w.synonyms), listOf(w.forbidden)).map(nkey).filter(Boolean);
    const next = new Set();
    for (const i of at) for (const f of forms) if (key.startsWith(f, i)) next.add(i + f.length);
    if (!next.size) return false;
    at = next;
  }
  return at.has(key.length);
}
// 사업 규칙(db.json rules)과 분명히 어긋나는 도메인만 찾는다: IPv6인데 짧은 IP 주소 도메인, 공통코드 길이와 다른 코드 도메인,
// 개인정보를 암호화하는데 암호화한 값이 들어가지 않을 만큼 짧은 개인정보 도메인, 에디터 본문이 editorText와 다른 타입,
// 키 번호가 key 형식과 다른 도메인. 비밀번호는 규칙과 상관없이(rules가 없어도) 본다. check와 find가 같이 쓴다
const PERSONAL = ["전화번호", "이메일주소", "생년월일", "주민등록번호", "외국인등록번호", "여권번호", "운전면허번호", "계좌번호", "신용카드번호"];
// 전화번호는 기관 · 업체 · 시설의 번호나 쓰임만 적은 번호가 아니면 사람의 번호(개인정보)로 본다: 앞말이 없거나(휴대전화번호 · 자택전화번호) 사람 · 일하는 곳(회원 · 담당자 · 대표자 · 직장 · 근무지 · 사무실 · 연락 · 비상연락)일 때.
// 기관 · 부서 · 대표 · 고객센터 · 콜센터 · 회사 · 법인 · 업체 · 기업 · 병원 · 학교 · 센터 · 시설 · 상담실 · 민원실 · 팩스, 본사 · 지점 · 영업소 · 사업장 · 사무소 · 가맹점 ·
// 거래처 · 구매처 · 판매처 · 문의처 · 제조사 · 공장 · 은행 · 조직과 쓰임(상담 · 발신 · 회신)은 넘어간다. 애매하면 본다(잘못 보면 한 번 더 묻는 값이다)
const ORG_TEL = /(기관|부서|대표|센터|회사|법인|업체|기업|병원|학교|시설|상담실|민원실|팩스|상담|발신|회신|본사|지점|영업소|사업장|사무소|가맹점|거래처|구매처|판매처|문의처|제조사|공장|은행|조직)(유선)?전화번호$/;
const isPersonal = key => key.endsWith("전화번호") ? !ORG_TEL.test(key) : PERSONAL.some(p => key.endsWith(p));
const LOB_TYPE = /TEXT|CLOB|LOB|\(\s*MAX\s*\)/i, NUM_TYPE = /^(NUMERIC|NUMBER|DECIMAL|DEC|INT|INTEGER|BIGINT|SMALLINT)\b/i;
// 에디터 본문으로 보는 이름(editorText가 true일 때): 콘텐츠 · 본문 · 게시물 · 게시글 · 게시판 · 공지 · 팝업 · 상세 · 에디터 내용과, 이름 전체가 내용 · 본문인 것.
// 처리내용 · 오류내용 같은 짧은 글은 넘어간다
const EDITOR_BODY = /^(내용|본문)$|(콘텐츠|컨텐츠|본문|게시물|게시글|게시판|공지|공지사항|팝업|상세|에디터)내용$/;
// 행을 가리키는 키 번호(rules.key): additions에 "key": true로 적은 항목과, 이름만으로 분명한 …그룹번호(파일그룹번호 등).
// 그 밖은 이름으로 짐작하지 않는다(모델일련번호 · 장비일련번호는 키가 아니고 회원번호 · 공지번호는 키다). …ID · …키도 로그인 아이디 · 암호화키가 섞여 보지 않는다
const KEY_NO = /그룹번호$/;
// 키 번호로 볼 도메인 분류와, 후보(용어 · 조합)의 첫 도메인 분류. 새 도메인(번호N10 등)은 이름 앞부분이 분류다
const KEY_CLASS = new Set(["번호", "일련번호"]);
const domClassOf = (X, o) => {
  const n = !o ? "" : o.domains && o.domains.length ? o.domains[0].name : str(o.domain), d = X.domainByName.get(nkey(n));
  return d ? nkey(d.class) : nkey(n.replace(/[A-Z].*$/, ""));
};
// rules.key에 맞는 키 번호 도메인: seq면 수 타입, 수면 그 길이의 문자 타입. 끝이 일련번호면 일련번호 분류, 아니면 번호 분류에서
// 가장 짧은 것(사전 · 문서 · 이번 추가)을 고르고, 없으면 새 도메인(번호N10 · 번호V32 꼴)
function keyTo(key, rules, pool) {
  const kc = key.endsWith("일련번호") ? "일련번호" : "번호", dlen = d => parseInt(str(d.len), 10) || 0;
  const ok = d => nkey(d.class) === nkey(kc) && (rules.key === "seq" ? NUM_TYPE.test(str(d.type)) : /CHAR/i.test(str(d.type)) && dlen(d) === rules.key);
  const d = (pool || []).filter(ok).sort((a, b) => dlen(a) - dlen(b))[0];
  if (d) return { name: d.name, isNew: false };
  return rules.key === "seq" ? { name: kc + "N10", type: "NUMERIC(10)", isNew: true } : { name: kc + "V" + rules.key, type: "VARCHAR(" + rules.key + ")", isNew: true };
}
// key: 이름(nkey), parts: 약어 조각, t: 용어 행(codeName · key), dom: 쓰는 도메인, rules: 사업 규칙(없으면 비밀번호만 본다), pool: 고를 수 있는 도메인(사전 · 문서 · 이번 추가).
// 돌려주는 것: [{ rule, why, to }] — to는 pool에서 조건에 맞는 가장 짧은 도메인, 없으면 새 도메인({ name, type, isNew })
function ruleClash(key, parts, t, dom, rules, pool) {
  rules = rules || {};
  const out = [], len = parseInt(str(dom.len), 10), cls = str(dom.class).trim(), type = str(dom.type).trim();
  const has = josa("도메인 '" + dom.name + "'", "은", "는") + " " + (len ? len + "자리다" : (type || "길이 없는") + " 타입이다");
  const typed = josa("도메인 '" + dom.name + "'", "은", "는") + " " + (type || "타입 없음") + (len && !/\(/.test(type) ? "(" + len + ")" : "") + "이다";
  const dlen = d => parseInt(str(d.len), 10) || 0, inClass = (d, c) => nkey(d.class) === nkey(c);
  const to = (ok, name, newType) => { const d = (pool || []).filter(ok).sort((a, b) => dlen(a) - dlen(b))[0]; return d ? { name: d.name, isNew: false } : { name, type: newType, isNew: true }; };
  // 비밀번호는 사업 규칙과 상관없이 일방향 암호화해 저장한다(개인정보의 안전성 확보조치 기준). 암호화한 값(bcrypt 60자 · SHA-256 64자)이 들어가지 않는 도메인을 알린다
  if (/비밀번호$/.test(key) && !/^암호화/.test(cls) && !LOB_TYPE.test(type) && !(len >= 60))
    out.push({ rule: "password", why: "비밀번호는 일방향 암호화해 저장하는데 " + has + "(암호화한 값은 60자 이상)", to: to(d => /^암호화/.test(str(d.class).trim()) && dlen(d) >= 60, "암호화번호V256", "VARCHAR(256)") });
  if (rules.ipv6 === true && parts.includes("IP") && parts[parts.length - 1] === "ADDR" && len < 45)
    out.push({ rule: "ipv6", why: "IPv6를 쓰는데 " + has + "(IPv6 주소는 39자, IPv4를 섞어 적으면 45자까지)", to: to(d => inClass(d, "주소") && dlen(d) >= 45, "주소V45", "VARCHAR(45)") });
  const n = codeLenOf(rules);
  if (n && nkey(cls) === nkey("코드") && !str(t.codeName).trim() && len !== n)
    out.push({ rule: "codeLen", why: "공통코드 길이가 " + n + "자리인데 " + has + "(행정표준코드처럼 길이가 정해진 코드면 codeName을 적는다)", to: to(d => inClass(d, "코드") && dlen(d) === n, "코드C" + n, "CHAR(" + n + ")") });
  if (rules.encrypt === true && isPersonal(key) && !/^암호화/.test(cls) && !LOB_TYPE.test(type) && !(len >= 64))
    out.push({ rule: "encrypt", why: "개인정보를 암호화해 저장하는데 " + has + "(암호화한 값은 보통 64자 이상)", to: to(d => /^암호화/.test(str(d.class).trim()) && dlen(d) >= 64, "암호화번호V256", "VARCHAR(256)") });
  // editorText: true면 본문으로 보는 이름(EDITOR_BODY)이 큰 글자 타입이 아닐 때, false면 끝이 '내용'인 이름이 큰 글자 타입일 때.
  // 공식 사전에는 큰 글자 도메인이 없어 DB와 상관없는 새 도메인 내용CLOB을 낸다(DB마다의 큰 글자 타입으로는 ddl이 바꾼다)
  if (rules.editorText === true && EDITOR_BODY.test(key) && !LOB_TYPE.test(type))
    out.push({ rule: "editorText", why: "에디터 본문을 큰 글자 타입으로 저장하는데 " + typed + "(에디터로 쓰는 본문일 때)", to: to(d => inClass(d, "내용") && LOB_TYPE.test(str(d.type)) && !/BLOB/i.test(str(d.type)), "내용CLOB", "CLOB") });
  if (rules.editorText === false && key.endsWith("내용") && LOB_TYPE.test(type))
    out.push({ rule: "editorText", why: "에디터 본문을 VARCHAR로 저장하는데 " + typed, to: to(d => inClass(d, "내용") && /CHAR/i.test(str(d.type)) && dlen(d) >= 4000, "내용V4000", "VARCHAR(4000)") });
  // key: 키 번호(t.key가 true인 항목 · …그룹번호)의 도메인이 seq면 수 타입, 수면 그 길이의 문자 타입이어야 한다
  const isKey = t.key === true || KEY_NO.test(key);
  if (isKey && rules.key === "seq" && !NUM_TYPE.test(type))
    out.push({ rule: "key", why: "키 번호를 숫자 자동 증가로 두는데 " + typed, to: keyTo(key, rules, pool) });
  if (isKey && typeof rules.key === "number" && !(/CHAR/i.test(type) && len === rules.key))
    out.push({ rule: "key", why: "키 번호를 " + rules.key + "자리 문자로 두는데 " + typed, to: keyTo(key, rules, pool) });
  return out;
}
// ruleClash 한 줄. ask면(공식 용어 · 문서에 있는 용어) 사용자에게 물을 것으로, 아니면(추가하는 용어 · 조합 후보) 쓸 도메인으로 적는다
function clashText(c, ask) {
  const pw = c.rule === "password", to = (pw ? "암호화 도메인 " : "사업 도메인 ") + c.to.name + (c.to.isNew ? "(새 도메인 · " + c.to.type + ")" : "");
  return (pw ? "비밀번호 저장 기준(개인정보의 안전성 확보조치 기준)에 맞지 않음" : "사업 규칙 rules." + c.rule + "에 맞지 않음") + " — " + c.why + " — " + (ask
    ? "사용자에게 물어 " + to + pick(c.to.name, "으로", "로") + " 바꿀지 정한다(바꾸면 override, 그대로 두면 official에 keep: true)"
    : to + pick(c.to.name, "을", "를") + " 쓴다" + (c.to.isNew ? "(domains에 추가한다)" : ""));
}
// 물어볼 것(공식 용어 · 지금 도메인 · ruleClash)을 규칙과 바꿀 도메인별로 한 줄에 묶는다 — 사용자에게 한 번에 묻게.
// 예: IPv6(45자 이상): IP주소(주소V15) · 관리자IP주소(주소V15) → 주소V200으로 바꿀지
const ruleLabel = (rule, rules) => ({
  password: "비밀번호 일방향 암호화(60자 이상)", ipv6: "IPv6(45자 이상)", encrypt: "개인정보 암호화(64자 이상)",
  editorText: "에디터 본문 " + (rules && rules.editorText === false ? "VARCHAR" : "큰 글자 타입"), codeLen: "공통코드 " + codeLenOf(rules) + "자리",
  key: "키 번호 " + (rules && rules.key === "seq" ? "숫자 자동 증가" : (rules && rules.key) + "자리 문자"),
})[rule] || rule;
const askTo = c => c.to.name + (c.to.isNew ? "(새 도메인 · " + c.to.type + ")" : "");
const askShort = (c, rules) => ruleLabel(c.rule, rules) + " → " + askTo(c);
function askLines(list, rules) {
  const groups = new Map();
  for (const a of list) {
    const k = a.c.rule + " " + a.c.to.name + (a.c.ifKey ? " ?" : "");
    if (!groups.has(k)) groups.set(k, { c: a.c, names: [] });
    groups.get(k).names.push(a.name + "(" + a.dom + ")");
  }
  return [...groups.values()].map(g => ruleLabel(g.c.rule, rules) + (g.c.ifKey ? "(키 번호면)" : "") + ": " + g.names.join(" · ") + " → " + askTo(g.c) + pick(g.c.to.name, "으로", "로") + " 바꿀지");
}
// 규칙에 맞춘 새 도메인 행(사전에 없음): 같은 분류의 공식 도메인 그룹을 따른다. draft와 물어볼 것의 제안이 같이 쓴다
function ruleDomainRow(X, name, type, rule) {
  const cls = name.replace(/[A-Z].*$/, ""), like = X.domains.find(x => nkey(x.class) === nkey(cls)), m = str(type).match(/^([A-Z]+)(?:\((\d+)\))?/i);
  return { group: like ? like.group : cls, class: cls, name, desc: "사업 규칙 " + rule + "에 맞춘 " + cls + " 도메인", type: m ? m[1] : str(type), len: m && m[2] ? +m[2] : "", reason: "신규; 사업 규칙 " + rule + "(" + type + ")" };
}
// 물어볼 것의 제안: 공식 용어(official 항목 o)를 규칙에 맞는 도메인으로 바꾼 override 용어 한 줄과, 새 도메인이면 그 도메인 행. 어긋나지 않으면 null.
// 키 번호는 o.key나 draft가 단 제안의 key(키 번호면 바꾸는 제안)로 본다
function proposalOf(X, o, rules, pool) {
  const hit = (X.termByName.get(nkey(o.name)) || [])[0], dom = hit && hit.src !== "add" ? X.domainByName.get(nkey(hit.domain)) : null;
  // 후보를 바꾼 뒤 남은 앞 후보의 제안은 보지 않는다(이름이 같을 때만)
  const key = o.key === true || !!(o.proposal && o.proposal.key === true && nkey(str(o.proposal.name)) === nkey(str(o.name)));
  const cs = dom ? ruleClash(nkey(hit.name), hit.abbr.trim().toUpperCase().split("_"), Object.assign({}, hit, { key }), dom, rules, pool) : [];
  if (!cs.length) return null;
  const to = cs[0].to, term = { name: hit.name };
  if (str(o.from).trim()) term.from = str(o.from).trim();
  // 보정 목록의 위치(source · sourceOf)도 옮긴다(override로 옮긴 행도 위치가 비지 않게)
  if (str(o.source).trim()) term.source = str(o.source).trim();
  if (o.sourceOf && typeof o.sourceOf === "object") term.sourceOf = o.sourceOf;
  for (const f of ["desc", "abbr", "allowed", "codeName", "org", "synonyms"]) if (str(hit[f]).trim()) term[f] = str(hit[f]).trim();
  Object.assign(term, { domain: to.name, reason: "사업 규칙 rules." + cs[0].rule + "에 맞춰 도메인 " + hit.domain + " → " + to.name, override: true });
  if (cs.some(c => c.rule === "key")) term.key = true;
  return { term, domain: to.isNew ? ruleDomainRow(X, to.name, to.type, cs[0].rule) : null, cs };
}
function checkAdditions(X, adds, dbs, rules) {
  const errors = [], warnings = [], renamed = [];
  const E = (what, msg) => errors.push(what + ": " + msg), W = (what, msg) => warnings.push(what + ": " + msg);
  const srcName = r => r.src === "add" ? "문서 추가" : "공식";
  // draft가 단 정할 것(decide)이 남아 있으면 오류다(write도 쓰지 않는다)
  for (const [k, label] of [["words", "단어"], ["domains", "도메인"], ["terms", "용어"], ["official", "공식 용어"]])
    for (const a of adds[k]) if (a.decide !== undefined) E(label + " '" + str(a.name).trim() + "'", "정할 것(decide)이 남았다 — 후보에서 골라 항목을 고치고 decide를 지운다");
  // 사용자에게 물을 것(questions)이 남아도 오류다(write도 쓰지 않는다). decided(AI가 정한 것) · docs(문서 지도)는 기록이라 오류가 아니다
  if (adds.questions && adds.questions.length) E("questions " + adds.questions.map((q, i) => str(q.id).trim() || "#" + (i + 1)).join(" · "), "사용자에게 물을 것(questions)이 남았다 — dict ask로 묻고 답을 반영한 뒤 지운다");
  // 물어볼 것의 답(official의 answer): keep이면 공식 도메인 그대로(keep: true), override면 제안(proposalOf)대로 같은 이름의 override 용어로 옮긴다(새 도메인이면 domains에도).
  // check와 write가 같이 쓰니 adds를 여기서 고친다(write는 고친 adds로 쓴다)
  const answered = new Set();
  for (const o of adds.official) {
    const ans = str(o.answer).trim(), what = "공식 용어 '" + str(o.name).trim() + "'";
    if (!ans) continue;
    if (ans === "keep") { o.keep = true; continue; }
    if (ans !== "override") { E(what, "answer는 \"keep\"이나 \"override\"로 적는다"); continue; }
    const p = proposalOf(X, o, rules, X.domains.concat(adds.domains));
    if (!p) { E(what, "answer가 override인데 규칙과 어긋나는 것이 없다(키 번호면 \"key\": true도 적는다)"); continue; }
    adds.terms.push(p.term);
    if (p.domain && !adds.domains.some(d => nkey(d.name) === nkey(p.domain.name))) adds.domains.push(p.domain);
    answered.add(o);
  }
  adds.official = adds.official.filter(o => !answered.has(o));
  // 이번에 더하는 단어 · 도메인도 뒤의 검사에서 쓴다
  const newWordByAbbr = new Map(), newWordByName = new Map(), newDomainByName = new Map();
  for (const w of adds.words) {
    const name = str(w.name).trim(), abbr = str(w.abbr).trim(), what = "단어 '" + name + "'";
    if (!name || !NAME_OK.test(name)) E(what, "이름이 비었거나 공백 · 특수문자가 있다");
    if (!/^[A-Z0-9]+$/.test(abbr)) E(what, "약어 " + josa("'" + abbr + "'", "은", "는") + " 대문자 · 숫자로만 적는다(단어 약어에는 _도 쓰지 않는다)");
    const k = nkey(name);
    const old = (X.wordByName.get(k) || [])[0];
    if (old) E(what, "이미 있는 단어다(" + srcName(old) + ", 약어 " + old.abbr + ")");
    else if (newWordByName.has(k)) E(what, "이번 추가 안에서 이름이 두 번 나온다");
    const same = X.wordByAbbr.get(abbr) || newWordByAbbr.get(abbr);
    if (abbr && same) E(what, "약어 " + abbr + " — 단어 '" + same.name + "'(" + (same.src === "new" ? "이번 추가" : srcName(same)) + ")" + pick(same.name, "과", "와") + " 겹친다");
    if (!["Y", "N"].includes(str(w.classWord || "N").trim().toUpperCase())) E(what, "classWord는 Y 또는 N으로 적는다");
    if (str(w.classWord).trim().toUpperCase() === "Y" && !str(w.domainClass).trim()) W(what, "형식단어인데 domainClass(도메인분류)가 비었다");
    const syn = X.wordSyn.get(k), bad = X.wordForbid.get(k);
    if (syn) W(what, "공식 단어 '" + syn[0].name + "'의 이음동의어다 — '" + syn[0].name + "'(" + syn[0].abbr + ")" + pick(syn[0].name, "을", "를") + " 쓴다");
    if (bad) W(what, "공식 단어 '" + bad[0].name + "'의 금칙어다 — '" + bad[0].name + "'(" + bad[0].abbr + ")" + pick(bad[0].name, "을", "를") + " 쓴다");
    if (abbr) newWordByAbbr.set(abbr, Object.assign({}, w, { name, abbr, classWord: str(w.classWord || "N").trim().toUpperCase(), domainClass: str(w.domainClass), src: "new" }));
    if (k) newWordByName.set(k, true);
  }
  if (adds.domains.length) for (const db of dbs || []) if (!dbKind(db).kind) W("DB '" + (db.name || db.dbms || "?") + "'", "모르는 DB 종류 '" + str(db.dbms) + "' — 타입 검사 건너뜀");
  for (const d of adds.domains) {
    const name = str(d.name).trim(), what = "도메인 '" + name + "'";
    if (!name || !DOMAIN_NAME_OK.test(name)) E(what, "이름이 비었거나 공백 · 특수문자가 있다(쉼표만 쓸 수 있다)");
    const k = nkey(name);
    if (X.domainByName.has(k)) E(what, "이미 있는 도메인이다(" + srcName(X.domainByName.get(k)) + ")");
    else if (newDomainByName.has(k)) E(what, "이번 추가 안에서 이름이 두 번 나온다");
    for (const db of dbs || []) { const why = typeStrange(d.type, db); if (why) W(what, why + (db.name ? "(" + db.name + " DB)" : "")); }
    if (k) newDomainByName.set(k, Object.assign({}, d, { name, class: str(d.class) }));
  }
  const pool = X.domains.concat([...newDomainByName.values()]);   // 규칙에 맞는 도메인을 고를 곳(사전 · 문서 · 이번 추가)
  const seenTerms = new Set(), seenAbbr = new Map();
  for (const t of adds.terms) {
    const name = str(t.name).trim(), abbr = str(t.abbr).trim(), what = "용어 '" + name + "'";
    if (!name || !NAME_OK.test(name)) E(what, "이름이 비었거나 공백 · 특수문자가 있다");
    if (!/^[A-Z0-9]+(_[A-Z0-9]+)*$/.test(abbr)) E(what, "약어 " + josa("'" + abbr + "'", "은", "는") + " 대문자 · 숫자 · '_'로만 적는다");
    const k = nkey(name), olds = X.termByName.get(k) || [];
    if (seenTerms.has(k)) E(what, "이번 추가 안에서 이름이 두 번 나온다");
    seenTerms.add(k);
    if (abbr && seenAbbr.has(abbr)) E(what, "약어 " + abbr + " — 이번 추가의 용어 " + josa("'" + seenAbbr.get(abbr) + "'", "과", "와") + " 겹친다(같은 배치 안에서 용어 약어는 하나씩)");
    else if (abbr) seenAbbr.set(abbr, name);
    if (t.override === true) {
      if (olds.some(o => o.src === "add")) E(what, "이미 문서에 추가된 이름이다 — override는 공식 용어에만 쓴다");
      else if (!olds.length) E(what, "override는 공식 용어 이름일 때만 쓴다(같은 이름의 공식 용어가 없다)");
    } else if (olds.length) E(what, "이미 있는 용어다(" + srcName(olds[0]) + ", " + olds[0].abbr + " · " + olds[0].domain + "). 공식 용어를 바꿔야 하면 override:true와 reason을 적는다");
    const parts = abbr.split("_").filter(Boolean);
    const words = parts.map(p => X.wordByAbbr.get(p) || newWordByAbbr.get(p));
    const missing = parts.filter((p, i) => !words[i]);
    if (missing.length) E(what, "약어 조각 " + missing.join(" · ") + "에 맞는 단어가 없다 — 단어를 먼저 추가한다");
    const dom = X.domainByName.get(nkey(t.domain)) || newDomainByName.get(nkey(t.domain));
    if (!str(t.domain).trim()) E(what, "도메인이 비었다");
    else if (!dom) E(what, "도메인 '" + t.domain + "'" + pick(t.domain, "이", "가") + " 없다 — 있는 도메인을 쓰거나 도메인을 먼저 추가한다");
    // 약어를 단어로 풀어 이름과 맞는지 본다. 단어의 이음동의어 · 금칙어로 적은 이름도 맞는 것으로 보되(회원명칭 + WBHK_ADDR_NM은 경고),
    // 표준 단어로 쓰면 이름이 바뀌는 것(최소일치율 → 최소일치비율)은 알린다
    const wsyn = X.wordSyn.get(k), wbad = X.wordForbid.get(k);
    const spelled = name && words.length && !missing.length ? spellsName(k, words) : null, std = words.map(w => w ? w.name : "").join("");
    if (spelled === false) W(what, "약어 " + josa(abbr, "을", "를") + " 단어로 풀면 " + josa("'" + std + "'", "이라", "라") + " 이름과 맞지 않는다");
    else if (spelled && !wsyn && !wbad && nkey(std) !== k) W(what, "이름에 단어의 이음동의어 · 금칙어가 있다 — 표준 단어로 쓰면 '" + std + "'(이름을 바꾸면 사용자에게 알린다)");
    const last = words[words.length - 1];
    if (last && str(last.classWord).toUpperCase() !== "Y") W(what, "마지막 단어 " + josa("'" + last.name + "'", "이", "가") + " 형식단어가 아니다");
    // 도메인 분류가 형식단어의 분류와 다르면 경고. 암호화 도메인(암호화번호V256 등)은 어떤 값이든 암호화한 값을 담으니 견주지 않는다(비밀번호 + 암호화번호V256)
    if (last && dom && str(last.classWord).toUpperCase() === "Y" && str(last.domainClass).trim() && nkey(last.domainClass) !== nkey(dom.class) && !/^암호화/.test(str(dom.class).trim()))
      W(what, "도메인 '" + dom.name + "'의 분류(" + (dom.class || "-") + ")가 형식단어 '" + last.name + "'의 분류(" + last.domainClass + ")와 다르다");
    if (dom) for (const c of ruleClash(k, parts, t, dom, rules, pool)) W(what, clashText(c, false));
    const syn = X.termSyn.get(k);
    if (syn) W(what, "공식 용어 '" + syn[0].name + "'의 이음동의어다 — '" + syn[0].name + "'(" + syn[0].abbr + ")" + pick(syn[0].name, "을", "를") + " 쓴다");
    if (wsyn) W(what, "공식 단어 '" + wsyn[0].name + "'의 이음동의어다 — " + josa("'" + wsyn[0].name + "'", "을", "를") + " 쓴다");
    if (wbad) W(what, "공식 단어 '" + wbad[0].name + "'의 금칙어다 — " + josa("'" + wbad[0].name + "'", "을", "를") + " 쓴다");
    const same = (X.termByAbbr.get(abbr) || []).filter(o => nkey(o.name) !== k);
    if (abbr && same.length) W(what, "같은 약어 " + josa(abbr, "을", "를") + " 다른 용어 " + josa("'" + same[0].name + "'", "이", "가") + " 쓴다(충돌)");
    if (!str(t.reason).trim()) W(what, "reason(조합 근거)이 비었다 — 메모로 남길 근거를 적는다");
    // 화면에 적힌 이름(from)과 다른 이름으로 쓰면(최소일치율 → 최소일치비율) check · write가 '이름 바뀜'으로 알린다
    const from = str(t.from).trim();
    if (from && nkey(from) !== k) renamed.push({ from, to: name });
  }
  // 이번에 더하는 도메인을 쓰는 용어가 없으면 알린다(draft가 넣어 둔 새 도메인을 쓰지 않는 후보로 정한 뒤 남은 것 등)
  for (const [k, d] of newDomainByName) if (!adds.terms.some(t => nkey(t.domain) === k)) W("도메인 '" + d.name + "'", "이번 추가의 용어가 쓰지 않는다 — 쓰지 않으면 지운다");
  // 공식 용어를 그대로 쓴 항목(official): 사전 · 문서에 있는 용어여야 한다. 화면 이름(from)과 다르면 renamed에 모은다(문서에는 쓰지 않고 write가 개수만 센다).
  // 공식 용어도 사업 규칙 · 비밀번호 기준과 견주되 경고가 아니라 사용자에게 물을 것(ask)으로 모아, 규칙 · 바꿀 도메인별로 한 줄에 묶는다(askLines).
  // 사용자가 공식 도메인을 그대로 쓰기로 했거나(keep: true) 같은 이름의 override 용어가 있으면 묻지 않는다. 문서에 추가된 용어는 이미 정한 것이라 넘어간다(override는 공식 용어에만 쓴다)
  const ask = [], keyAsk = [], proposals = [], overridden = new Set(adds.terms.filter(t => t.override === true).map(t => nkey(t.name)));
  for (const o of adds.official) {
    const name = str(o.name).trim(), from = str(o.from).trim(), hit = (X.termByName.get(nkey(name)) || [])[0];
    if (!hit) E("공식 용어 '" + name + "'", "사전 · 문서에 없는 용어다 — 조합이면 terms에 적는다");
    if (from && nkey(from) !== nkey(name)) renamed.push({ from, to: name });
    const dom = hit && hit.src !== "add" && o.keep !== true && !overridden.has(nkey(name)) ? X.domainByName.get(nkey(hit.domain)) : null;
    const cs = dom ? ruleClash(nkey(hit.name), hit.abbr.trim().toUpperCase().split("_"), Object.assign({}, hit, { key: o.key === true }), dom, rules, pool) : [];
    for (const c of cs) ask.push({ name: hit.name, dom: hit.domain, c, o });
    // 답이 없는 물어볼 것은 오류다(write도 쓰지 않는다). 바로 답하게 제안(override 용어 · 새 도메인)을 proposals에 낸다
    if (cs.length) {
      const p = proposalOf(X, o, rules, pool);
      E("공식 용어 '" + name + "'", "물어볼 것(" + cs.map(c => askShort(c, rules)).join(" · ") + ")에 답이 없다 — 사용자에게 물어 \"answer\": \"keep\"(공식 도메인 그대로)이나 \"override\"(proposals의 제안대로 바꿈)를 적는다");
      if (p) proposals.push(p.domain ? Object.assign({}, p.term, { newDomain: p.domain }) : p.term);
    } else if (hit && hit.src !== "add" && o.keep !== true && typeof o.key !== "boolean" && !overridden.has(nkey(name)) && o.proposal && o.proposal.key === true && nkey(str(o.proposal.name)) === nkey(name)) {
      // draft가 '(키 번호면)'으로 물은 것: 키인지 답이 없으면 오류다(키면 key: true와 answer, 아니면 key: false나 answer: keep)
      E("공식 용어 '" + name + "'", "키 번호인지 답이 없다(draft의 '(키 번호면)' 물어볼 것) — 키 번호면 \"key\": true와 \"answer\"를 적고, 아니면 \"key\": false나 \"answer\": \"keep\"을 적는다");
      keyAsk.push(o);
    }
  }
  for (const h of adds.history) {
    if (!str(h.item).trim() || !str(h.kind).trim()) W("변경이력", "item · kind가 빈 줄이 있다: " + JSON.stringify(h));
  }
  // askItems(항목 o · 규칙 c) · keyItems('(키 번호면)' 항목)는 ask가 카드를 만들 때 쓴다
  return { errors, warnings, renamed, ask: askLines(ask, rules), asked: ask.length, proposals, askItems: ask, keyItems: keyAsk };
}

// ── 문서 쓰기 ────────────────────────────────────────
const byName = list => { const m = new Map(); for (const r of list) if (!m.has(nkey(r.name))) m.set(nkey(r.name), r); return m; };
const normVal = (kind, f, v) => {
  const s = str(v).trim();
  if (kind === "domains" && f === "scale" && s === "0") return "";   // 소수점길이 0과 빈칸은 같다(문서는 0, 공식 CSV는 빈칸으로 둔 경우가 있다)
  return DOC[kind].dash && DOC[kind].dash.includes(f) && s === "-" ? "" : s;
};
const differs = (kind, a, b) => KEY_FIELDS[kind].some(f => normVal(kind, f, a[f]) !== normVal(kind, f, b[f]));
const sameRow = (kind, a, b) => DOC[kind].fields.every(f => f === "no" || normVal(kind, f, a[f]) === normVal(kind, f, b[f]));
function keyDesc(kind, r) {
  if (kind === "terms") return str(r.abbr).trim() + " · " + str(r.domain).trim();
  if (kind === "words") return str(r.abbr).trim();
  return str(r.type).trim() + str(r.len).trim() + (str(r.scale).trim() ? "," + str(r.scale).trim() : "");
}
function bumpVersion(v) {
  const m = str(v).trim().match(/^(v?)(\d+(?:\.\d+)*)$/i);
  if (!m) stop("표지 문서버전(H15) " + josa("'" + v + "'", "을", "를") + " 읽지 못했습니다 — --version v1.0처럼 적습니다");
  const parts = m[2].split(".");
  parts[parts.length - 1] = String(+parts[parts.length - 1] + 1);
  return (m[1] || "v") + parts.join(".");
}
const memoOf = (kind, text, author) => text ? { [DOC[kind].memo]: { text, author: author || "dict" } } : {};
// additions.json 한 줄 → 문서 행. 용어의 저장 · 표현 형식을 비워 두면 도메인 것을 쓴다
function additionRow(kind, a, X, newDomains) {
  const rec = { order: "추가" };
  for (const f of DOC[kind].fields) if (f !== "no" && f !== "order") rec[f] = Array.isArray(a[f]) ? a[f].join(", ") : str(a[f]).trim();
  if (kind === "words") rec.classWord = (rec.classWord || "N").toUpperCase();
  if (kind === "terms") {
    const d = X.domainByName.get(nkey(rec.domain)) || newDomains.get(nkey(rec.domain));
    // 저장 · 표현 형식을 비워 두면 도메인의 것을 쓴다
    if (d && !rec.store) rec.store = str(d.store);
    if (d && !rec.display) rec.display = str(d.display);
  }
  const why = str(a.reason).trim();
  return { rec, style: null, memo: memoOf(kind, a.override === true ? "공식 대체; " + why : why), override: a.override === true };
}
function planKind(kind, c) {
  const docRows = c.exists ? c.doc[kind].rows : [];
  const docOff = docRows.filter(r => !r.added), docAdd = docRows.filter(r => r.added), docOffBy = byName(docOff);
  const fresh = (c.adds[kind] || []).map(a => additionRow(kind, a, c.X, c.newDomains));
  if (c.exists && !c.replacing) {
    // 같은 판에 더하기: 문서의 행은 그대로 두고 새 행만 뒤에 붙인다. override는 같은 이름의 공식 행을 그 자리에서 바꾼다
    for (const it of fresh) if (it.override) it.replaces = docOffBy.get(nkey(it.rec.name)) || null;
    const gone = new Set(fresh.map(it => it.replaces).filter(Boolean));
    return { official: docOff.filter(r => !gone.has(r)), added: docAdd.concat(fresh), moved: [], fresh, textOnly: 0 };
  }
  // 다시 만들기(새 문서 · --edition): 공식 행은 판의 활성 행으로 바꾸고, 추가 행과 그 자리에서 고친 공식 행은 남긴다
  const keep = r => ({ rec: r, style: r.style, memo: {}, from: r.at });
  const oldAct = c.oldEd ? byName(c.oldEd[kind].filter(r => !r.dead)) : null;
  const moved = oldAct ? docOff.filter(r => { const o = oldAct.get(nkey(r.name)); return o && differs(kind, o, r); }) : [];
  const movedKeys = new Set(moved.map(r => nkey(r.name)));
  const addItems = docAdd.map(keep).concat(moved.map(r => ({ rec: Object.assign({}, r, { order: "추가" }), style: null, from: r.at,
    memo: memoOf(kind, "공식 " + (c.oldEd && c.oldEd.round ? c.oldEd.round.label : "") + " 행을 그 자리에서 고친 것 — " + (c.E.round ? c.E.round.label : "") + " 반영 때 추가 행으로 옮김") })));
  // 공식 행 대신 넣은 같은 이름의 추가 행(그 자리에서 고친 행 · 이번 override 포함)은 그 공식 행 자리에 둔다
  const own = new Map();
  for (const it of addItems.concat(fresh.filter(it => it.override))) if (!own.has(nkey(it.rec.name))) own.set(nkey(it.rec.name), it);
  const placed = new Set(), official = [], order = [];
  let textOnly = 0;
  for (const r of c.E[kind]) {
    if (r.dead) continue;
    const k = nkey(r.name), mine = own.get(k);
    if (mine) { if (!placed.has(mine)) { placed.add(mine); order.push(mine); } continue; }
    const old = docOffBy.get(k);
    // 열쇠 칸(KEY_FIELDS)은 같고 설명 · 허용값 같은 글만 새 판과 달랐던 공식 행은 새 판 글로 바뀐다. 그 수를 센다
    if (old && c.replacing && !differs(kind, old, r) && !sameRow(kind, old, r)) textOnly++;
    const item = { rec: r, style: old && sameRow(kind, old, r) ? old.style : null, memo: {}, from: old ? old.at : null };
    official.push(item);
    order.push(item);
  }
  order.push(...addItems.concat(fresh).filter(it => !placed.has(it)));
  if (c.replacing) {
    const K = KIND_NAME[kind];
    const newAct = byName(c.E[kind].filter(r => !r.dead)), newAll = byName(c.E[kind]);
    for (const r of docAdd) {
      const k = nkey(r.name);
      if (newAct.has(k) && (!oldAct || !oldAct.has(k))) c.conflicts.push({ kind, name: r.name, type: "추가 이름이 새 판에서 공식이 됨", detail: "문서 " + keyDesc(kind, r) + " / 새 판 " + keyDesc(kind, newAct.get(k)) + " — 문서의 추가 행을 그대로 두었다" });
    }
    for (const r of docOff) {
      const k = nkey(r.name);
      if (!newAct.has(k)) c.conflicts.push({ kind, name: r.name, type: "쓰던 공식 " + josa(K, "이", "가") + " 새 판에서 " + (newAll.has(k) ? "폐기됨" : "빠짐"), detail: movedKeys.has(k) ? "그 자리에서 고친 행이라 추가 행으로 남겼다" : "문서에서 뺐다(" + keyDesc(kind, r) + ")" });
    }
    if (oldAct) for (const r of docAdd.concat(moved)) {
      const k = nkey(r.name), o = oldAct.get(k), n = newAct.get(k);
      if (o && n && differs(kind, o, n)) c.conflicts.push({ kind, name: r.name, type: "고친 공식 " + josa(K, "이", "가") + " 새 판에서 바뀜", detail: "옛 판 " + keyDesc(kind, o) + " → 새 판 " + keyDesc(kind, n) + " (문서 " + keyDesc(kind, r) + ")" });
    }
  }
  return { order, official, added: addItems.concat(fresh), moved, fresh, textOnly };
}
function fixNames(book, sheet, lastRow, names, grow) {
  const wb = book.get(book.wbPath);
  const out = wb.replace(/<definedName\b([^>]*)>([^<]*)<\/definedName>/g, (m, a, text) => {
    if (attr(a, "localSheetId") !== String(sheet.idx) || !names.includes(attr(a, "name"))) return m;
    const t = unesc(text).replace(/(\$?)(\d+)$/, (x, d, n) => d + (grow ? Math.max(+n, lastRow) : lastRow));
    return "<definedName" + a + ">" + esc(t) + "</definedName>";
  });
  if (out !== wb) book.put(book.wbPath, out);
}
// 'A1:L13541' 꼴 범위의 끝 줄을 last로(grow면 늘리기만) 바꾼다. 끝 열은 양식 열보다 좁히지 않는다
function rangeTo(ref, last, ncols, grow) {
  const m = str(ref).match(/^(\$?[A-Z]+\$?\d+):(\$?)([A-Z]+)(\$?)(\d+)$/);
  if (!m) return "A1:" + colName(ncols - 1) + last;
  return m[1] + ":" + m[2] + (colIndex(m[3]) >= ncols - 1 ? m[3] : colName(ncols - 1)) + m[4] + (grow ? Math.max(+m[5], last) : last);
}
// 시트의 <dimension>과 자동 필터 범위
function setRange(xml, last, ncols, grow) {
  xml = setDimension(xml, rangeTo((xml.match(/<dimension\b[^>]*\sref="([^"]*)"/) || [])[1], last, ncols, grow));
  return xml.replace(/(<autoFilter\b[^>]*?\sref=")([^"]*)"/, (m, a, ref) => a + rangeTo(ref, last, ncols, grow) + '"');
}
const numericCols = spec => new Set([0].concat((spec.numeric || []).map(f => spec.fields.indexOf(f))));
const dashed = (spec, f, v) => spec.dash && spec.dash.includes(f) && !str(v).trim() ? "-" : str(v);
const memosAt = (item, r) => Object.entries(item.memo || {}).map(([c, m]) => Object.assign({ ref: colName(+c) + r, row: r, col: +c }, m));
// 다시 만들기(새 문서 · --edition): 머리글 아래를 목록대로 다시 쓴다. 번호는 1..N.
// 있던 행의 메모(머리글 포함)는 그 행을 따라 옮기고, 옮기지 못한 메모와 양식 밖 열 값은 lost에 적는다
function renderData(book, kind, part, list, lost) {
  const spec = DOC[kind], sample = part.sample, numeric = numericCols(spec);
  const body = [part.head], memos = [], moveTo = new Map([[1, 1]]);
  list.forEach((item, i) => {
    const r = i + 2, st = item.style || sample;
    if (item.from) moveTo.set(item.from, r);
    let x = rowOpen(r, item.style ? item.style.attrs : sample.attrs);
    spec.fields.forEach((f, c) => {
      const v = f === "no" ? String(i + 1) : dashed(spec, f, item.rec[f]);
      x += cellXml(colName(c) + r, st.styles[c] !== undefined ? st.styles[c] : sample.styles[c], v, numeric.has(c));
    });
    body.push(x + "</row>");
    memos.push(...memosAt(item, r));
  });
  const last = list.length + 1;
  let xml = replaceSheetData(book.get(part.sheet.path), body.join(""));
  xml = setRange(xml, last, spec.fields.length, false);
  // 머리글 틀 고정의 아래 칸이 엉뚱한 행(예: A13560)에 가 있으면 A2로 되돌린다(다시 만들 때만. 이어 쓰기는 sheetViews를 건드리지 않는다)
  xml = xml.replace(/<pane\b[^>]*\/>/, m => /\sySplit="1"/.test(m) && /\sstate="frozen"/.test(m) ? m.replace(/\stopLeftCell="[^"]*"/, ' topLeftCell="A2"') : m);
  book.put(part.sheet.path, xml);
  fixNames(book, part.sheet, last, ["_xlnm._FilterDatabase", "_xlnm.Print_Area"], false);
  for (const m of writeMemos(book, part.sheet, memos, r => moveTo.has(r) ? moveTo.get(r) : null)) lost.push({ kind, what: "메모", ref: m.ref, text: m.text });
  for (const e of part.extras) lost.push({ kind, what: "양식 밖 값", ref: e.ref, text: e.text });
  return { rows: list.length, memos: memos.length };
}
// 이어 쓰기(같은 판에 더하기): 있던 <row>는 XML 그대로 두고 새 행만 마지막 행 뒤에 붙인다. 번호는 있던 번호의 최댓값+1부터.
// override는 같은 이름의 공식 행 한 줄만 그 자리에서 추가 행으로 바꾼다(번호 · 양식 밖 칸 · 줄 속성은 그 행 것을 둔다).
// 메모는 모두 남기고 sheetViews(틀 고정 · 스크롤 위치)는 건드리지 않는다. '-' 채우기는 새 행에만 한다
function appendData(book, kind, part, plan) {
  const spec = DOC[kind], sample = part.sample, numeric = numericCols(spec);
  let xml = book.get(part.sheet.path);
  const rows = parseRows(xml), put = new Map(), memos = [];
  let last = 1, maxNo = 0;
  for (const row of rows) {
    if (row.cells.some(c => cellText(c, book.sst).trim())) last = Math.max(last, row.r);
    const no = row.r > 1 ? Number(cellText(row.cells.find(c => c.col === 0), book.sst).trim()) : NaN;
    if (isFinite(no)) maxNo = Math.max(maxNo, no);
  }
  let replaced = 0;
  for (const it of plan.fresh) {
    const row = it.replaces ? rows.find(x => x.r === it.replaces.at) : null;
    if (row) {
      const r = row.r;
      const cells = row.cells.filter(c => c.col === 0 || c.col >= spec.fields.length)
        .map(c => ({ col: c.col, raw: /^<c\b[^>]*\sr="/.test(c.raw) ? c.raw : c.raw.replace(/^<c\b/, '<c r="' + colName(c.col) + r + '"') }));
      spec.fields.forEach((f, c) => {
        if (c === 0) return;   // 번호는 그 공식 행 것을 이어받는다
        const old = row.cells.find(x => x.col === c);
        cells.push({ col: c, raw: cellXml(colName(c) + r, old && old.s !== undefined ? old.s : sample.styles[c], dashed(spec, f, it.rec[f]), numeric.has(c)) });
      });
      cells.sort((a, b) => a.col - b.col);
      put.set(r, rowOpen(r, row.attrs) + cells.map(c => c.raw).join("") + "</row>");
      memos.push(...memosAt(it, r));
      replaced++;
      continue;
    }
    const r = ++last;
    put.set(r, rowOpen(r, sample.attrs) + spec.fields.map((f, c) => cellXml(colName(c) + r, sample.styles[c], f === "no" ? String(++maxNo) : dashed(spec, f, it.rec[f]), numeric.has(c))).join("") + "</row>");
    memos.push(...memosAt(it, r));
  }
  if (!put.size) return { rows: 0, replaced: 0, memos: 0 };
  const byR = new Map(rows.map(x => [x.r, x]));
  const order = [...new Set(rows.map(x => x.r).concat([...put.keys()]))].sort((a, b) => a - b);
  xml = replaceSheetData(xml, order.map(r => put.has(r) ? put.get(r) : byR.get(r).raw).join(""));
  book.put(part.sheet.path, setRange(xml, last, spec.fields.length, true));
  fixNames(book, part.sheet, last, ["_xlnm._FilterDatabase", "_xlnm.Print_Area"], true);
  writeMemos(book, part.sheet, memos, null);
  return { rows: put.size - replaced, replaced, memos: memos.length };
}
// 메모 한 개(comments 파트의 <comment>)와 메모 상자(VML)
const commentXml = (c, authorId) => '<comment ref="' + c.ref + '" authorId="' + authorId + '"><text><r><rPr><sz val="9"/><color indexed="81"/><rFont val="Tahoma"/><family val="2"/></rPr><t xml:space="preserve">' + esc(c.text) + "</t></r></text></comment>";
const NOTE_TYPE = ' <v:shapetype id="_x0000_t202" coordsize="21600,21600" o:spt="202" path="m,l,21600r21600,l21600,xe"><v:stroke joinstyle="miter"/><v:path gradientshapeok="t" o:connecttype="rect"/></v:shapetype>\n';
function noteShape(id, c, z) {
  return ' <v:shape id="_x0000_s' + id + '" type="#_x0000_t202" style="position:absolute;margin-left:59.25pt;margin-top:1.5pt;width:240pt;height:80pt;z-index:' + z + ';visibility:hidden" fillcolor="#ffffe1" o:insetmode="auto">'
    + '<v:fill color2="#ffffe1"/><v:shadow color="black" obscured="t"/><v:path o:connecttype="none"/>'
    + '<v:textbox style="mso-direction-alt:auto"><div style="text-align:left"></div></v:textbox>'
    + '<x:ClientData ObjectType="Note"><x:MoveWithCells/><x:SizeWithCells/>'
    + "<x:Anchor>" + (c.col + 1) + ", 15, " + Math.max(0, c.row - 2) + ", 10, " + (c.col + 4) + ", 15, " + (c.row + 3) + ", 4</x:Anchor>"
    + "<x:AutoFill>False</x:AutoFill><x:Row>" + (c.row - 1) + "</x:Row><x:Column>" + c.col + "</x:Column></x:ClientData></v:shape>\n";
}
// legacyDrawing은 시트 XML 안에서 자리가 정해져 있다(drawing 뒤, legacyDrawingHF 앞)
const BEFORE_LEGACY = ["sheetData", "sheetCalcPr", "sheetProtection", "protectedRanges", "scenarios", "autoFilter", "sortState", "dataConsolidate", "customSheetViews", "mergeCells", "phoneticPr", "conditionalFormatting", "dataValidations", "hyperlinks", "printOptions", "pageMargins", "pageSetup", "headerFooter", "rowBreaks", "colBreaks", "customProperties", "cellWatches", "ignoredErrors", "smartTags", "drawing"];
function insertLegacy(xml, rid) {
  let at = -1;
  for (const tag of BEFORE_LEGACY) {
    const close = xml.lastIndexOf("</" + tag + ">");
    if (close >= 0) at = Math.max(at, close + tag.length + 3);
    for (const m of xml.matchAll(new RegExp("<" + tag + "\\b[^>]*/>", "g"))) at = Math.max(at, m.index + m[0].length);
  }
  const tag = '<legacyDrawing r:id="' + rid + '"/>';
  xml = at >= 0 ? xml.slice(0, at) + tag + xml.slice(at) : xml.replace(/<\/worksheet>\s*$/, tag + "</worksheet>");
  if (!/<worksheet\b[^>]*\sxmlns:r=/.test(xml)) xml = xml.replace(/<worksheet\b/, '<worksheet xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"');
  return xml;
}
const REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/";
const cellOf = ref => { const m = str(ref).match(/^([A-Z]+)(\d+)$/); return m ? { row: +m[2], col: colIndex(m[1]) } : null; };
// 메모(조합 근거): 있던 메모는 XML 그대로 두고 새 메모만 붙인다. 새 메모의 칸에 메모가 이미 있으면 있던 것을 둔다.
// move(옛 줄) → 새 줄(null이면 그 줄이 없어져 메모를 버린다)을 주면 메모의 줄 번호만 고쳐 옮긴다.
// 메모 VML은 시트의 <legacyDrawing r:id>가 가리키는 것만 쓴다. legacyDrawingHF(머리글 · 바닥글 그림)의 VML은 건드리지 않고,
// legacyDrawingHF만 있는 시트면 메모 VML을 새로 만든다. 메모가 0개가 되면 comments · 메모 VML 파트와 관계를 지운다.
// 돌려주는 값: 옮기지 못한 메모 [{ref, text}]
function writeMemos(book, sheet, add, move) {
  let sheetXml = book.get(sheet.path);
  const rels = book.rels(sheet.path);
  const ldId = attr((sheetXml.match(/<legacyDrawing\b([^>]*?)\/?>/) || [])[1], "r:id");
  const cRel = rels.list.find(r => /\/comments$/.test(r.type));
  const vRel = ldId ? rels.list.find(r => r.id === ldId) : null;
  if (!cRel && !add.length) return [];
  const cPath = cRel ? resolvePart(sheet.path, cRel.target) : null;
  const cXml = cPath ? str(book.get(cPath)) : "";
  const lost = [], kept = [], refs = new Set(), shift = new Map();   // shift: 옛 칸 → {새 칸, 줄 차이} (null이면 버림)
  for (const m of cXml.matchAll(/<comment\b([^>]*)>[\s\S]*?<\/comment>/g)) {
    const ref = str(attr(m[1], "ref")), c = cellOf(ref);
    if (!move) { kept.push({ ref, xml: m[0] }); refs.add(ref); continue; }   // 이어 쓰기: 모든 메모를 그대로 둔다
    const r = c ? move(c.row) : null;
    if (r == null) { lost.push({ ref, text: richText(m[0]) }); shift.set(ref, null); continue; }
    const nref = colName(c.col) + r;
    kept.push({ ref: nref, row: r, col: c.col, xml: nref === ref ? m[0] : m[0].replace(/(<comment\b[^>]*?\sref=")[^"]*"/, (x, a) => a + nref + '"') });
    refs.add(nref);
    shift.set(ref, { ref: nref, row: r, delta: r - c.row });
  }
  const fresh = [];
  for (const c of add) if (!refs.has(c.ref)) { refs.add(c.ref); fresh.push(c); }
  const moved = lost.length > 0 || [...shift.values()].some(s => s && s.delta);
  if (!moved && !fresh.length) return lost;   // 바꿀 것이 없으면 메모 파트를 건드리지 않는다
  let vPath = vRel ? resolvePart(sheet.path, vRel.target) : null;
  let vXml = vPath ? book.get(vPath) : null;
  const hasShape = new Set();
  if (vXml != null && moved) {
    // 메모 상자: 옮긴 칸이면 줄 번호(Row · Anchor)만 고치고, 버린 칸이면 지운다. 메모가 아닌 도형과 메모 없는 상자는 그대로 둔다
    vXml = vXml.replace(/<v:shape\b[\s\S]*?<\/v:shape>\s*/g, s => {
      const row = +(s.match(/<x:Row>\s*(\d+)\s*<\/x:Row>/) || [])[1], col = +(s.match(/<x:Column>\s*(\d+)\s*<\/x:Column>/) || [])[1];
      if (!/ObjectType="Note"/.test(s) || !isFinite(row) || !isFinite(col)) return s;
      const sh = shift.get(colName(col) + (row + 1));
      if (sh === undefined) return s;
      if (sh === null) return "";
      hasShape.add(sh.ref);
      if (!sh.delta) return s;
      return s.replace(/(<x:Row>\s*)\d+/, (x, a) => a + (sh.row - 1)).replace(/(<x:Anchor>\s*)([^<]*)/, (x, a, v) => {
        const n = v.split(",").map(t => t.trim());
        if (n.length === 8) { n[2] = String(+n[2] + sh.delta); n[6] = String(+n[6] + sh.delta); }
        return a + n.join(", ");
      });
    });
  } else if (vXml != null) {
    for (const m of vXml.matchAll(/<x:Row>\s*(\d+)\s*<\/x:Row>\s*<x:Column>\s*(\d+)\s*<\/x:Column>/g)) hasShape.add(colName(+m[2]) + (+m[1] + 1));
  }
  if (!kept.length && !fresh.length) {
    // 메모가 0개: comments 파트 · 관계 · 형식 등록을 지운다. 메모 VML에 다른 도형이 없으면 그것과 <legacyDrawing>도 지운다
    if (cRel) { book.remove(cPath); dropRel(book, sheet.path, cRel.id); setOverride(book, cPath, null); }
    if (vXml != null) {
      if (/<v:shape\b/.test(vXml)) book.put(vPath, vXml);
      else { book.remove(vPath); book.remove(relsOf(vPath)); dropRel(book, sheet.path, vRel.id); book.put(sheet.path, sheetXml.replace(/<legacyDrawing\b[^>]*\/>/, "")); }
    }
    return lost;
  }
  const names = book.entries.map(e => e.name);
  const nextNum = re => 1 + Math.max(0, ...names.map(n => +((n.match(re) || [])[1] || 0)));
  // comments 파트: 있던 <comment>는 그대로, 새 메모는 뒤에 붙인다
  const freshXml = aId => fresh.map(c => commentXml(c, aId)).join("");
  let out;
  if (cXml) {
    out = cXml;
    const authors = [...str((out.match(/<authors\b[^>]*>([\s\S]*?)<\/authors>/) || [])[1]).matchAll(/<author>([\s\S]*?)<\/author>/g)].map(m => unesc(m[1]));
    let aId = authors.indexOf("dict");
    if (fresh.length && aId < 0) {
      aId = authors.length;
      out = /<\/authors>/.test(out) ? out.replace("</authors>", "<author>dict</author></authors>")
        : /<authors\b[^>]*\/>/.test(out) ? out.replace(/<authors\b[^>]*\/>/, "<authors><author>dict</author></authors>")
        : out.replace(/<comments\b[^>]*>/, m => m + "<authors><author>dict</author></authors>");
    }
    const list = moved ? kept.map(k => k.xml).join("") + freshXml(aId) : null;
    if (!/<commentList\b/.test(out)) out = out.replace("</comments>", () => "<commentList>" + (list != null ? list : freshXml(aId)) + "</commentList></comments>");
    else if (/<commentList\b[^>]*\/>/.test(out)) out = out.replace(/<commentList\b([^>]*?)\s*\/>/, (m, a) => "<commentList" + a + ">" + (list || freshXml(aId)) + "</commentList>");
    else out = list != null ? out.replace(/(<commentList\b[^>]*>)[\s\S]*<\/commentList>/, (m, a) => a + list + "</commentList>") : out.replace("</commentList>", () => freshXml(aId) + "</commentList>");
  } else {
    out = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<comments xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><authors><author>dict</author></authors><commentList>' + kept.map(k => k.xml).join("") + freshXml(0) + "</commentList></comments>";
  }
  const newC = cPath || "xl/comments" + nextNum(/^xl\/comments(\d+)\.xml$/) + ".xml";
  book.put(newC, out);
  if (!cRel) addRel(book, sheet.path, REL_NS + "comments", path.posix.relative(dirOf(sheet.path), newC));
  setOverride(book, newC, "application/vnd.openxmlformats-officedocument.spreadsheetml.comments+xml");
  // 메모 상자: 새 메모와 상자가 없는 메모에만 만든다. 번호는 이 VML의 idmap 묶음(1024개씩)의 빈 번호를 쓰고,
  // 모자라면 다른 VML(머리글 그림 등)이 쓰지 않는 묶음을 더한다
  const need = (move ? kept.filter(k => !hasShape.has(k.ref)) : []).concat(fresh);
  const others = new Set();
  for (const n of names) {
    if (!/\.vml$/i.test(n) || n === vPath) continue;
    for (const m of str(book.get(n)).matchAll(/<o:idmap\b[^>]*\bdata="([^"]*)"/g)) for (const b of m[1].split(",")) others.add(+b);
  }
  const idmapOf = x => ((str(x).match(/<o:idmap\b[^>]*\bdata="([^"]*)"/) || [])[1] || "");
  const blocks = idmapOf(vXml).split(",").map(Number).filter(b => b > 0), blocksBefore = blocks.join(",");
  const used = new Set([...str(vXml).matchAll(/_x0000_s(\d+)/g)].map(m => +m[1]));
  const nextId = () => {
    for (;;) {
      for (const b of blocks) for (let id = b * 1024 + 1; id < (b + 1) * 1024; id++) if (!used.has(id)) { used.add(id); return id; }
      let b = 1;
      while (blocks.includes(b) || others.has(b)) b++;
      blocks.push(b);
    }
  };
  let z = (str(vXml).match(/<v:shape\b/g) || []).length;
  const shapes = need.map(c => noteShape(nextId(), c, ++z)).join("");
  if (vXml == null) {
    vPath = "xl/drawings/vmlDrawing" + nextNum(/^xl\/drawings\/vmlDrawing(\d+)\.vml$/) + ".vml";
    vXml = '<xml xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel">\n'
      + ' <o:shapelayout v:ext="edit"><o:idmap v:ext="edit" data="' + blocks.join(",") + '"/></o:shapelayout>\n' + NOTE_TYPE + shapes + "</xml>";
    if (vRel) dropRel(book, sheet.path, vRel.id);   // 가리키는 파트가 없는 관계
    const vId = addRel(book, sheet.path, REL_NS + "vmlDrawing", path.posix.relative(dirOf(sheet.path), vPath));
    sheetXml = /<legacyDrawing\b/.test(sheetXml) ? sheetXml.replace(/<legacyDrawing\b[^>]*\/>/, '<legacyDrawing r:id="' + vId + '"/>') : insertLegacy(sheetXml, vId);
    book.put(sheet.path, sheetXml);
  } else if (shapes) {
    if (!/\bid="_x0000_t202"/.test(vXml)) vXml = vXml.replace(/<v:shape\b|<\/xml>/, m => NOTE_TYPE + m);
    if (blocks.join(",") !== blocksBefore) {
      vXml = /<o:idmap\b/.test(vXml) ? vXml.replace(/(<o:idmap\b[^>]*\bdata=")[^"]*"/, (m, a) => a + blocks.join(",") + '"')
        : vXml.replace(/<xml\b[^>]*>/, m => m + '\n <o:shapelayout v:ext="edit"><o:idmap v:ext="edit" data="' + blocks.join(",") + '"/></o:shapelayout>');
    }
    vXml = vXml.replace(/<\/xml>\s*$/, m => shapes + m);
  }
  book.put(vPath, vXml);
  let ct = book.get("[Content_Types].xml");
  if (!/<Default\b[^>]*Extension="vml"/i.test(ct)) book.put("[Content_Types].xml", ct.replace(/<Types\b[^>]*>/, m => m + '<Default Extension="vml" ContentType="application/vnd.openxmlformats-officedocument.vmlDrawing"/>'));
  return lost;
}
// 변경이력: 마지막으로 내용이 있는 줄 뒤에 붙인다. 서식은 머리글 바로 아래 줄(견본)을 따른다
function appendHistory(book, sheet, entries, serial) {
  let xml = book.get(sheet.path);
  const rows = parseRows(xml);
  const val = (row, col) => cellText(row.cells && row.cells.find(c => c.col === col), book.sst).trim();
  const head = rows.find(r => val(r, 1).toUpperCase() === "NO") || { r: 2 };
  const sample = rows.find(r => r.r === head.r + 1);
  const styles = [1, 2, 3, 4, 5].map(c => { const x = sample && sample.cells.find(cc => cc.col === c); return x ? x.s : undefined; });
  const content = rows.filter(r => r.r > head.r && [1, 2, 3, 4, 5].some(c => val(r, c)));
  let lastRow = content.length ? content[content.length - 1].r : head.r;
  let no = Math.max(0, ...content.map(r => +val(r, 1) || 0));
  for (const e of entries) {
    const r = ++lastRow;
    const cells = [[1, String(++no), true], [2, e.item, false], [3, e.kind, false], [4, String(serial), true], [5, e.detail, false]];
    const item = { r, raw: rowOpen(r, freshRowAttrs(sample ? sample.attrs : "")) + cells.map(([c, v, num]) => cellXml(colName(c) + r, styles[c - 1], v, num)).join("") + "</row>" };
    const i = rows.findIndex(o => o.r === r);
    if (i >= 0) rows[i] = item; else rows.push(item);
  }
  rows.sort((a, b) => a.r - b.r);
  xml = replaceSheetData(xml, rows.map(rowXml).join(""));
  const last = Math.max(lastRow, ...rows.map(r => r.r));
  const dim = (xml.match(/<dimension\b[^>]*\sref="([^"]*)"/) || [])[1] || "B2";
  xml = setDimension(xml, /:/.test(dim) ? dim.replace(/\d+$/, String(last)) : dim + ":F" + last);
  book.put(sheet.path, xml);
  fixNames(book, sheet, lastRow, ["_xlnm.Print_Area"], true);
}
function dropCalcChain(book) {
  if (!book.entries.some(e => e.name === "xl/calcChain.xml")) return;
  book.remove("xl/calcChain.xml");   // 엑셀이 열 때 다시 만든다
  const rels = book.rels(book.wbPath);
  if (rels.xml) book.put(rels.name, rels.xml.replace(/<Relationship\b[^>]*calcChain[^>]*\/>/g, ""));
  book.put("[Content_Types].xml", book.get("[Content_Types].xml").replace(/<Override\b[^>]*calcChain[^>]*\/>/g, ""));
}
function touchCore(book) {
  const xml = book.get("docProps/core.xml");
  if (!xml) return;
  const now = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  const out = xml.replace(/(<dcterms:modified\b[^>]*>)[^<]*(<\/dcterms:modified>)/, (m, a, b) => a + now + b);
  if (out !== xml) book.put("docProps/core.xml", out);
}
function lockCheck(file) {
  const dir = path.dirname(file), base = path.basename(file);
  // 엑셀 잠금 파일 이름은 '~$'+이름이고, 이름이 길면 앞 두 글자를 '~$'로 바꾼 꼴이라 둘 다 본다
  const locks = ["~$" + base].concat(base.length > 2 ? ["~$" + base.slice(2)] : []);
  const hit = locks.map(n => path.join(dir, n)).find(p => fs.existsSync(p));
  if (hit) stop("엑셀에서 문서를 닫고 다시 하세요. 엑셀을 모두 닫았는데도 이 말이 나오면 엑셀이 비정상 종료하며 남긴 ~$ 파일이니 지워도 됩니다(" + hit + ")");
}
// 덮어쓰기 전 원본: <저장소>/unpack/dict/backup/<이름>_<시각>.xlsx (저장소가 없으면 문서 옆 .backup/)
function backupDoc(file) {
  const t = findTop(path.dirname(file));
  const ext = path.extname(file), name = path.basename(file, ext) + "_" + stamp();
  let dir;
  if (t) {
    const u = path.join(t.top, "unpack");
    dir = path.join(u, "dict", "backup");
    fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(path.join(u, ".gitignore"))) fs.writeFileSync(path.join(u, ".gitignore"), "*\n");
  } else {
    dir = path.join(path.dirname(file), ".backup");
    fs.mkdirSync(dir, { recursive: true });
  }
  // 같은 초에 두 번 쓰면 이름이 겹친다: 이미 있으면 -2, -3을 붙인다
  for (let i = 1; i <= 100; i++) {
    const dest = path.join(dir, name + (i > 1 ? "-" + i : "") + ext);
    try { fs.copyFileSync(file, dest, fs.constants.COPYFILE_EXCL); return dest; }
    catch (e) { if (e.code !== "EEXIST") throw e; }   // 같은 이름이 이미 있다(같은 초에 또 씀): 다음 번호
  }
  throw new Error("백업 이름을 정하지 못했습니다 — " + dir);
}
function saveBook(book, file, exists, before) {
  const buf = writeZip(book.entries);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), "." + path.basename(file) + ".tmp-" + process.pid);
  fs.writeFileSync(tmp, buf);
  try { for (const e of readZip(fs.readFileSync(tmp))) entryData(e); }
  catch (e) { removePath(tmp); throw new Error("쓴 파일을 다시 읽지 못했습니다 — " + e.message); }
  const drop = p => { try { if (p) removePath(p); } catch (_) { /* 다음에 지워도 된다 */ } };
  // 읽은 뒤 문서가 바뀌었으면(동시에 돈 다른 쓰기 · 엑셀 저장) 덮어쓰지 않는다. 덮으면 그쪽 추가가 조용히 사라진다
  if (before) {
    const now = fs.statSync(file);
    if (now.mtimeMs !== before.mtimeMs || now.size !== before.size) { drop(tmp); stop("문서가 그 사이 바뀌었습니다(다른 dict 쓰기나 엑셀 저장). 다시 실행하면 바뀐 문서에 이어 씁니다 — 문서는 그대로입니다"); }
  }
  let backup = null;
  try { backup = exists ? backupDoc(file) : null; }
  catch (e) { drop(tmp); stop("원본을 백업하지 못해 문서를 쓰지 않았습니다 — " + e.message + ". 문서는 그대로입니다"); }
  try { fs.renameSync(tmp, file); }
  catch (e) {
    drop(tmp);
    drop(backup);   // 쓰지 못했으니 이번 백업은 필요 없다
    if (["EBUSY", "EPERM", "EACCES"].includes(e.code)) stop("엑셀이나 다른 프로그램(동시에 돈 다른 dict 쓰기 포함)이 문서를 쥐고 있습니다. 닫고 다시 하세요 — " + file + "에 쓰지 못했습니다(" + e.code + "). 문서는 그대로입니다");
    throw e;
  }
  return backup;
}
function autoHistory(adds) {
  const out = [];
  for (const kind of ["words", "domains", "terms"]) {
    const names = adds[kind].filter(a => a.override !== true).map(a => str(a.name).trim());
    if (names.length) out.push({ item: KIND_NAME[kind] + ": " + names.slice(0, 3).join(", ") + (names.length > 3 ? " 외 " + (names.length - 3) + "건" : ""), kind: "추가", detail: names.length + "건 추가" + (names.length > 3 ? "\n" + names.join(", ") : "") });
    for (const a of adds[kind].filter(a => a.override === true)) out.push({ item: KIND_NAME[kind] + ": " + str(a.name).trim(), kind: "변경", detail: "공식 행을 추가 행으로 대체 — " + str(a.reason).trim() });
  }
  return out;
}
async function cmdWrite(args) {
  const root = dataRoot(args.opt);
  const target = docTarget(args.opt) || stop("문서 경로를 --doc으로 적습니다(또는 <저장소>/unpack/db.json의 doc)");
  const file = target.file;
  const addFile = one(args.opt, "add"), want = one(args.opt, "edition");
  if (!addFile && !want) stop("--add <additions.json>이나 --edition <YYYYMMDD>를 적습니다");
  if (want && !/^\d{8}$/.test(String(want))) stop("--edition은 YYYYMMDD로 적습니다");
  let version = one(args.opt, "version");
  if (version && !/^v?\d+(\.\d+)*$/i.test(version)) stop("--version은 v1.10처럼 적습니다");
  const adds = addFile ? readAdditions(addFile) : { words: [], domains: [], terms: [], history: [], official: [] };
  const exists = fs.existsSync(file);
  if (exists) lockCheck(file);
  else if (!/\.xlsx$/i.test(file)) stop("문서 경로는 .xlsx로 적습니다 — " + file);
  else if (!fs.existsSync(TEMPLATE)) stop("양식 파일이 없습니다 — " + TEMPLATE);
  const E = loadEdition(pickEdition(root, want));
  const before = exists ? fs.statSync(file) : null;   // 읽은 뒤 다른 쓰기 · 엑셀 저장으로 바뀌었는지 저장 직전에 본다
  const doc = readDoc(exists ? file : TEMPLATE);
  const X = buildIndex(E, exists ? doc : null);
  const db = readDbJson() || readDbJson(path.dirname(file));
  const checked = checkAdditions(X, adds, db && db.data && db.data.dbs, rulesOf(db));
  if (checked.errors.length) {
    console.log(JSON.stringify({ ok: false, errors: checked.errors, warnings: checked.warnings, ask: checked.ask, proposals: checked.proposals }, null, 2));
    stop("고칠 것이 있어 문서를 쓰지 않았습니다 — additions.json을 고친 뒤 check로 확인합니다");
  }
  for (const w of checked.warnings) warn(w);
  const replacing = exists && !!want;
  // 문서의 기준 판: dictEdition, 없으면 같은 차수 중 가장 오래된 판. --edition이면 이 판이 옛 판(비교 기준)이다
  const base = exists ? baseEditionOf(root, doc) : null;
  const oldEd = replacing && base ? loadEdition(base.entry) : null;
  if (replacing && !oldEd) {
    // 비교 기준이 없으면 프로젝트가 그 자리에서 고친 공식 행이 새 판 값으로 덮이고 override 행이 충돌로 잘못 잡힌다
    if (!args.opt["no-base"]) stop("문서 기준 " + (doc.round ? doc.round.label : "차수") + "의 판(비교 기준)이 이 PC에 없어 새 차수 반영을 멈춥니다. 이대로 하면 프로젝트가 그 자리에서 고친 공식 행이 새 판 값으로 덮이고 override 행이 충돌로 잘못 잡힙니다. 그 판을 받아 둔 PC에서 하거나, 알고 진행하려면 --no-base를 붙입니다");
    warn("문서 기준 " + (doc.round ? doc.round.label : "차수") + "의 판이 없어, 그 자리에서 고친 공식 행과 '고친 공식 행이 새 판에서 바뀜'은 가리지 못합니다");
  }
  const conflicts = [], plans = {};
  const newDomains = new Map(adds.domains.map(d => [nkey(d.name), d]));
  for (const kind of KINDS) plans[kind] = planKind(kind, { doc, exists, E, oldEd, adds, replacing, conflicts, X, newDomains });
  if (replacing) {
    // 추가 용어가 쓰는 도메인 · 단어가 새 판에서 빠지면 충돌로 적는다
    const abbrs = new Set(plans.words.official.concat(plans.words.added).map(it => str(it.rec.abbr).trim().toUpperCase()));
    const doms = new Set(plans.domains.official.concat(plans.domains.added).map(it => nkey(it.rec.name)));
    for (const it of plans.terms.added) {
      const r = it.rec, miss = [];
      if (str(r.domain).trim() && !doms.has(nkey(r.domain))) miss.push("도메인 " + r.domain);
      const parts = str(r.abbr).trim().toUpperCase().split("_").filter(p => p && !abbrs.has(p));
      if (parts.length) miss.push("단어 약어 " + parts.join(" · "));
      if (miss.length) conflicts.push({ kind: "terms", name: r.name, type: "추가 용어가 쓰는 도메인 · 단어가 새 판에서 빠짐", detail: miss.join(" · ") + " — 새 문서에 없다" });
    }
  }
  const oldVersion = exists ? str(doc.version) : "";
  if (!version) version = exists ? bumpVersion(oldVersion) : "v1.0";
  if (!/^v/i.test(version)) version = "v" + version;
  const toLabel = E.round ? E.round.label : E.edition, fromLabel = doc.round ? doc.round.label : "?";
  const book = doc.book, serial = excelDate(), lost = [], counts = {};
  for (const kind of KINDS) {
    counts[kind] = exists && !replacing ? appendData(book, kind, doc[kind], plans[kind]) : renderData(book, kind, doc[kind], plans[kind].order, lost);
  }
  const hist = [];
  if (!exists) hist.push({ item: "문서 작성", kind: "작성", detail: "문서 작성 " + version + ", 공통표준 " + toLabel + " 기준" });
  if (replacing) {
    hist.push({ item: "공통표준 차수", kind: "개정", detail: fromLabel + " → " + toLabel + " 반영(공식 용어 " + plans.terms.official.length + " · 단어 " + plans.words.official.length + " · 도메인 " + plans.domains.official.length + ")" });
    if (!oldEd) hist.push({ item: "공통표준 차수", kind: "확인 필요", detail: "문서 기준 판 없이 반영(--no-base) — 그 자리에서 고친 공식 행은 가려내지 못했다" });
    for (const kind of KINDS) for (const r of plans[kind].moved) hist.push({ item: KIND_NAME[kind] + ": " + r.name, kind: "변경", detail: "그 자리에서 고친 공식 행을 추가 행으로 옮김(" + keyDesc(kind, r) + ")" });
    for (const c of conflicts) hist.push({ item: KIND_NAME[c.kind] + ": " + c.name, kind: "확인 필요", detail: c.type + (c.detail ? "\n" + c.detail : "") });
    for (const kind of KINDS) {
      // 다시 만들며 옮기지 못한 양식 밖 열 값 · 메모
      const l = lost.filter(x => x.kind === kind);
      if (l.length) hist.push({ item: DOC[kind].sheet + " 시트", kind: "확인 필요", detail: "새 차수로 다시 만들며 옮기지 못함(" + l.length + "개)\n" + l.slice(0, 20).map(x => x.what + " " + x.ref + ": " + x.text.replace(/\s+/g, " ").slice(0, 80)).join("\n") + (l.length > 20 ? "\n… 외 " + (l.length - 20) + "개" : "") });
    }
  }
  hist.push(...(adds.history.length ? adds.history.map(h => ({ item: str(h.item), kind: str(h.kind), detail: str(h.detail) })) : autoHistory(adds)));
  if (exists) hist.push({ item: "문서 버전·표지", kind: "개정", detail: (oldVersion || "?") + " → " + version });
  if (doc.cover) book.put(doc.cover.path, setCells(book.get(doc.cover.path), { H15: { text: version }, H17: { num: serial } }));
  else warn("표지 시트가 없어 문서버전 · 작성일자를 쓰지 못했습니다");
  if (doc.history) appendHistory(book, doc.history, hist, serial);
  else warn("변경이력 시트가 없어 이력을 남기지 못했습니다");
  // 문서가 기준으로 삼은 판(docProps/custom.xml의 dictEdition). 다음 --edition이 이 판과 비교한다
  const dictEdition = exists && !replacing ? doc.dictEdition || (base ? base.entry.edition : "") : E.edition;
  if (dictEdition) setCustomProp(book, "dictEdition", dictEdition);
  dropCalcChain(book);
  touchCore(book);
  const backup = saveBook(book, file, exists, before);
  console.log((exists ? "문서를 고쳤습니다" : "문서를 새로 만들었습니다") + " — " + file + (target.from === "--doc" ? "" : " (" + target.from + ")"));
  console.log("  " + (exists ? (oldVersion || "?") + " → " : "") + version + " · 작성일자 " + localDate() + " · 공통표준 " + (replacing ? fromLabel + " → " : "") + (replacing || !exists ? toLabel : fromLabel) + " 기준" + (dictEdition ? " · 기준 판 " + dictEdition : ""));
  console.log("  " + KINDS.map(k => KIND_NAME[k] + " 공식 " + plans[k].official.length + " · 추가 " + plans[k].added.length).join(" / "));
  console.log("  이번에 더함: " + KINDS.map(k => KIND_NAME[k] + " " + plans[k].fresh.length).join(" · ") + " · 메모 " + KINDS.reduce((n, k) => n + plans[k].fresh.filter(a => Object.keys(a.memo).length).length, 0) + " · 변경이력 " + hist.length + "줄");
  if (addFile) {
    // 항목 수: 공식 용어 그대로 · 공식 용어로 바꿈(additions의 official 중 from이 이름과 다른 것) · 조합(terms) · 새 단어 · 새 도메인
    const reused = adds.official.filter(o => str(o.name).trim()), movedTo = reused.filter(o => str(o.from).trim() && nkey(o.from) !== nkey(o.name)).length;
    const overrides = adds.terms.filter(t => t.override === true).length;
    console.log("  항목: 공식 용어 그대로 " + (reused.length - movedTo) + " · 공식 용어로 바꿈 " + movedTo + "(from 있음) · 조합 " + (adds.terms.length - overrides) + " · 새 단어 " + adds.words.length + " · 새 도메인 " + adds.domains.length + (overrides ? " · override " + overrides : ""));
  }
  // 물어본 것(공식 용어의 도메인이 규칙과 맞지 않음)의 답 중 그대로 둔 것. 바꾼 것은 위 override 수이고, 답이 없으면 check가 오류를 내 여기까지 오지 않는다
  const kept = adds.official.filter(o => o.keep === true).length;
  if (kept) console.log("  물어본 것 중 공식 도메인 그대로 " + kept + "건(keep)");
  if (checked.renamed.length) console.log("  이름 바뀜 " + checked.renamed.length + "건(화면 이름 → 문서 이름): " + checked.renamed.map(x => x.from + " → " + x.to).join(", "));
  // 설계서 · 프로토타입 보정 목록: 화면 이름(from)과 다르게 정한 항목을 문서 옆 설계서보정목록.md에 쓰기마다 한 절씩 덧붙인다(앞 절은 고치지 않는다).
  // 종류 · 이유는 저장하지 않고, 화면 이름을 find처럼 다시 찾아 같은 이름 후보의 '이름 바뀜' 근거로 정한다(근거가 없으면 AI가 정한 것)
  X.rules = rulesOf(db);
  const classWhy = /^형식단어 '[^']+'(을|를) 붙임$|^끝 '.+'(을|를) 형식단어 '[^']+'(으로|로)$|^사업 규칙 |^'비밀번호' → '암호화비밀번호'/;
  const fix = [], cell = s => str(s).replace(/\r?\n/g, " ").replace(/\|/g, "\\|");
  // AI가 그림을 보고 정한 것(decided)은 그 이유(why)를 보정 목록의 이유로 쓴다. items는 '이름=화면 글자'일 수 있어 '=' 앞만 본다
  const decidedWhy = new Map();
  for (const d of adds.decided || []) for (const it of Array.isArray(d.items) ? d.items : []) {
    const k = nkey(str(it).split("=")[0]);
    if (k && str(d.why).trim() && !decidedWhy.has(k)) decidedWhy.set(k, str(d.why).trim());
  }
  for (const o of adds.terms.concat(adds.official)) {
    const name = str(o.name).trim(), t = adds.terms.includes(o) ? o : (X.termByName.get(nkey(name)) || [])[0] || {};
    // 화면 이름마다 draft가 남긴 제 근거(sourceOf)를 쓰고, 없으면 근거 전체
    const froms = str(o.from).split(",").map(s => s.trim()), at = o.sourceOf && typeof o.sourceOf === "object" ? o.sourceOf : {};
    for (const f of froms) {
      if (!f || nkey(f) === nkey(name)) continue;
      const src = Object.keys(at).length ? str(at[f]).trim() || "(근거 없음)" : str(o.source).trim();
      const r = ruleFind(X, findOne(X, f));
      const hit = [r.renamed && { name: r.renamed.to, renamed: r.renamed }].concat(r.candidates || [], r.suggest || []).find(x => x && x.renamed && x.renamed.why.length && nkey(x.name) === nkey(name));
      let why = hit ? hit.renamed.why : [];
      // 후보에 근거가 없어도 화면 이름 뒤에 형식단어 하나만 붙였으면(교육대상 → 교육대상명) '형식단어 붙임'으로 본다
      if (!why.length && nkey(name).startsWith(nkey(f))) {
        const rest = nkey(name).slice(nkey(f).length), cw = rest ? (X.wordByName.get(rest) || []).find(w => w.classWord === "Y") : null;
        if (cw) why = ["형식단어 " + josa("'" + cw.name + "'", "을", "를") + " 붙임"];
      }
      fix.push([src, f, name, str(t.abbr).trim(), !why.length ? "AI가 정함" : why.every(w => classWhy.test(w)) ? "형식단어 붙임" : "표준 단어로 바꿈", why.length ? why.join(", ") : decidedWhy.get(nkey(f)) || decidedWhy.get(nkey(name)) || "화면 뜻에 맞춰 정함"]);
    }
  }
  if (fix.length) {
    fix.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
    const fixFile = path.join(path.dirname(file), "설계서보정목록.md");
    const sec = "\n## " + version + " · " + localDate() + " (공통표준 " + (replacing || !exists ? toLabel : fromLabel) + ")\n\n| 위치 | 화면 이름 | 표준 용어 | 약어 | 종류 | 이유 |\n|---|---|---|---|---|---|\n" + fix.map(x => "| " + x.map(cell).join(" | ") + " |").join("\n") + "\n";
    try { fs.writeFileSync(fixFile, "# 설계서 · 프로토타입 보정 목록\n\n데이터표준문서(dict)가 화면 이름과 다르게 정한 항목이다. 설계서 · 프로토타입의 항목명을 표준 용어로 맞춘다. '형식단어 붙임'은 저장 방식을 붙인 이름이라 화면에 보이는 문구는 그대로 둬도 된다.\n" + sec, { flag: "wx" }); }
    catch (err) { if (err.code !== "EEXIST") throw err; fs.appendFileSync(fixFile, sec); }
    console.log("  보정 목록: " + fixFile + " (" + fix.length + "건 덧붙임)");
  }
  if (exists && !replacing) {
    const replaced = KINDS.reduce((n, k) => n + counts[k].replaced, 0);
    console.log("  있던 행 · 번호 · 메모는 그대로 두고 새 행을 뒤에 붙였습니다" + (replaced ? "(override " + replaced + "건은 같은 이름의 공식 행 자리에서 바꿈)" : ""));
  }
  if (replacing) {
    console.log("  비교 기준(옛 판): " + (oldEd ? oldEd.label + " — " + base.why : "없음"));
    const moved = KINDS.reduce((n, k) => n + plans[k].moved.length, 0);
    if (moved) console.log("  그 자리에서 고친 공식 행 " + moved + "건을 추가 행으로 옮겼습니다");
    const textOnly = KINDS.reduce((n, k) => n + plans[k].textOnly, 0);
    if (textOnly) console.log("  설명 · 허용값 등 글만 달랐던 공식 행 " + textOnly + "건(" + KINDS.map(k => KIND_NAME[k] + " " + plans[k].textOnly).join(" · ") + ")을 새 판 글로 바꿨습니다");
    console.log(conflicts.length ? "확인할 것 " + conflicts.length + "건(변경이력에도 적었습니다):" : "확인할 것 없음");
    for (const c of conflicts) console.log("  - " + KIND_NAME[c.kind] + " '" + c.name + "': " + c.type + (c.detail ? " — " + c.detail.replace(/\n/g, " ") : ""));
    if (lost.length) {
      console.log("옮기지 못한 것 " + lost.length + "개(변경이력에도 적었습니다):");
      for (const x of lost.slice(0, 20)) console.log("  - " + DOC[x.kind].sheet + " " + x.ref + " " + x.what + ": " + x.text.replace(/\s+/g, " ").slice(0, 80));
      if (lost.length > 20) console.log("  … 외 " + (lost.length - 20) + "개");
    }
  }
  if (backup) console.log("  원본 보관: " + backup);
  return 0;
}

// ── 확인 기록 ────────────────────────────────────────
function readHistory(root) { try { return readJsonFile(historyFile(root)); } catch (_) { return {}; } }
function saveHistory(root, h) {
  fs.mkdirSync(path.dirname(historyFile(root)), { recursive: true });
  fs.writeFileSync(historyFile(root), JSON.stringify(h, null, 2) + "\n");
}
function record(root, h, ok, result, edition) {
  h.lastTry = new Date().toISOString();
  h.result = result;
  if (ok) { h.lastCheck = localDate(); h.failedAt = null; }
  else h.failedAt = h.lastTry;
  h.log = (h.log || []).concat([{ at: h.lastTry, date: localDate(), result, edition }]).slice(-50);
  saveHistory(root, h);
}
// 문서의 기준 차수는 파일이 바뀌었을 때만 다시 읽는다(update가 매번 부르므로)
function docInfoCached(root, file) {
  const st = fs.statSync(file), h = readHistory(root), c = (h.docs || {})[file];
  if (c && c.mtimeMs === st.mtimeMs && c.size === st.size) return c;
  const d = readDoc(file);
  const v = { mtimeMs: st.mtimeMs, size: st.size, round: d.round ? d.round.label : "", n: d.round ? d.round.n : 0, version: d.version || "" };
  h.docs = Object.assign({}, h.docs, { [file]: v });
  saveHistory(root, h);
  return v;
}
function newRoundHint(root) {
  try {
    const file = docPathOf({});
    if (!file || !fs.existsSync(file)) return;
    const d = docInfoCached(root, file), newest = pickEdition(root);
    if (d.n && edRoundN(newest) > d.n) console.log("새 차수 반영 가능 — 문서는 " + d.round + " 기준, 사전은 " + edLabel(newest) + ". 사용자에게 묻고 write --edition " + newest.edition);
  } catch (_) { /* 알림은 덤이다. 실패해도 update는 조용히 끝낸다 */ }
}
const nextPlanned = e => Object.values((e.manifest && e.manifest.pages) || {}).map(p => p.nextPlanned).filter(d => d && d >= localDate()).sort()[0] || "";

// ── 명령 ────────────────────────────────────────────
async function cmdUpdate(args) {
  let root, label = "?";
  try {
    root = dataRoot(args.opt);
    const cur = pickEdition(root);
    label = edLabel(cur);
    const base = String(one(args.opt, "base") || PORTAL).replace(/\/+$/, "");
    const h = readHistory(root);
    if (h.lastCheck === localDate()) { console.log("오늘 확인함 — 지금 사전은 " + label + " 기준"); newRoundHint(root); return 0; }
    if (h.failedAt && Date.now() - Date.parse(h.failedAt) < RETRY_MS) { console.log("확인 못 함 — 지금 사전은 " + label + " 기준"); newRoundHint(root); return 0; }
    let tmp = null;
    try {
      const jar = new Map(), pages = {};
      for (const kind of KINDS) pages[kind] = await readPage(base, DATASET[kind], jar);
      const latest = KINDS.map(k => pages[k].edition).sort().pop();
      if (latest <= cur.edition) {
        record(root, h, true, "최신", cur.edition);
        const next = KINDS.map(k => pages[k].nextPlanned).filter(d => d && d >= localDate()).sort()[0];
        console.log("최신 — 지금 사전은 " + label + " 기준" + (next ? " · 다음 판 예정 " + next : ""));
        newRoundHint(root);
        return 0;
      }
      tmp = path.join(root, "dict", "tmp-" + latest + "-" + process.pid);
      removePath(tmp);
      await fetchRaw(base, path.join(tmp, "raw"), pages, jar);
      buildEdition(path.join(tmp, "raw"), path.join(tmp, "out"), latest);   // 머리글 · 행 수가 맞을 때만 만든다
      const dest = path.join(editionsDir(root), latest);
      fs.mkdirSync(editionsDir(root), { recursive: true });
      removePath(dest);
      fs.renameSync(path.join(tmp, "out"), dest);
      const now = pickEdition(root);
      record(root, h, true, "새 판 받음: " + latest, latest);
      console.log("새 판 받음 — 지금 사전은 " + edLabel(now) + " 기준");
      newRoundHint(root);
      return 0;
    } catch (e) {
      record(root, h, false, "실패: " + (e && e.message ? e.message : String(e)), cur.edition);
      console.log("확인 못 함 — 지금 사전은 " + label + " 기준");
      newRoundHint(root);   // 포털에 못 닿아도(망분리) 이미 받아 둔 새 판이 있으면 알린다
      return 0;
    } finally {
      if (tmp) try { removePath(tmp); } catch (_) { /* 임시 폴더는 다음에 지워도 된다 */ }
    }
  } catch (e) {
    console.log("확인 못 함 — 지금 사전은 " + label + " 기준");
    if (root) newRoundHint(root);
    return 0;
  }
}
async function cmdFetch(args) {
  const out = args.pos[0] || stop("받을 폴더를 적습니다: fetch <outDir>");
  const base = String(one(args.opt, "base") || PORTAL).replace(/\/+$/, "");
  const pages = await fetchRaw(base, path.resolve(out));
  for (const kind of KINDS) {
    const p = pages[kind], size = fs.statSync(path.join(path.resolve(out), kind + ".csv")).size;
    console.log(KIND_NAME[kind] + "  " + p.title + " · 전체 행 " + p.rows + " · 수정일 " + p.modified + " · 차기 등록 예정일 " + p.nextPlanned + " · " + size + "바이트");
  }
  console.log("다듬기: " + CMD + " build " + JSON.stringify(path.resolve(out).replace(/\\/g, "/")) + " <outDir>");
  return 0;
}
function cmdBuild(args) {
  if (args.pos.length < 2) stop("build <rawDir> <outDir> [--edition YYYYMMDD]");
  const want = one(args.opt, "edition");
  let m;
  try { m = buildEdition(path.resolve(args.pos[0]), path.resolve(args.pos[1]), want); }
  catch (e) { stop("만들지 않았습니다 — " + e.message); }
  console.log("사전 " + m.round + " (" + m.edition + ") — " + path.resolve(args.pos[1]));
  for (const kind of KINDS) console.log("  " + KIND_NAME[kind] + " " + m.counts[kind] + "행 · 폐기 빼고 " + m.active[kind]);
  return 0;
}
function cmdInfo(args) {
  const root = dataRoot(args.opt), all = listEditions(root), cur = pickEdition(root, one(args.opt, "edition")), h = readHistory(root);
  const newest = all[all.length - 1];
  console.log("쓰는 판: " + edLabel(cur) + " · " + cur.where + " · 용어 " + cur.manifest.active.terms + " · 단어 " + cur.manifest.active.words + " · 도메인 " + cur.manifest.active.domains + "(폐기 뺌)");
  console.log("번들 판: " + (all.filter(e => e.where === "번들").map(edLabel).join(" · ") || "(없음)"));
  const bundled = new Set(all.filter(e => e.where === "번들").map(e => e.edition));
  console.log("받은 판: " + (all.filter(e => e.where === "받은 판").map(e => edLabel(e) + (bundled.has(e.edition) ? "(번들 보관본)" : "")).join(" · ") || "(없음)") + " — " + editionsDir(root));
  console.log("마지막 확인: " + (h.lastTry ? fmtAt(h.lastTry) + " · " + h.result : "(아직 없음)") + (nextPlanned(newest) ? " · 다음 판 예정 " + nextPlanned(newest) : ""));
  const target = docTarget(args.opt), file = target ? target.file : null, from = target && target.from !== "--doc" ? " (" + target.from + ")" : "";
  if (!file) console.log("문서: (없음 — --doc을 적거나 <저장소>/unpack/db.json을 만든다. doc을 비우면 " + DEFAULT_DOC + ")");
  else if (!fs.existsSync(file)) console.log("문서: " + file + from + " (아직 없음 — write가 양식으로 새로 만든다)");
  else {
    const d = readDoc(file);
    const n = k => d[k].rows.filter(r => r.added).length;
    console.log("문서: " + file + from + " · " + (d.version || "버전 ?") + " · 기준 " + (d.round ? d.round.label : "?") + (d.dictEdition ? "(판 " + d.dictEdition + ")" : "") + " · 추가 용어 " + n("terms") + " · 단어 " + n("words") + " · 도메인 " + n("domains"));
    if (d.round && edRoundN(newest) > d.round.n) console.log("새 차수 반영 가능: " + edLabel(newest) + " — 사용자에게 묻고 write --edition " + newest.edition);
  }
  const db = readDbJson();
  if (db) {
    console.log("DB: " + ((db.data && db.data.dbs) || []).map(x => (x.name ? x.name + " " : "") + x.dbms + (x.version ? " " + x.version : "")).join(" · ") + " — " + db.file);
    console.log("사업 규칙: " + rulesText(rulesOf(db)));
  }
  return 0;
}
function printFind(r) {
  const t = r.term;
  // 이름이 바뀌면(이음동의어 · 금칙어 · 흔한 말 · 형식단어) 따로 한 줄로 알린다
  const renamed = x => "이름 바뀜: " + x.renamed.from + " → " + x.renamed.to + (x.renamed.why.length ? " (" + x.renamed.why.join(", ") + ")" : "");
  if (r.match === "empty") { console.log("- (빈 이름) " + JSON.stringify(r.input)); return; }
  if (t) {
    const head = r.match === "synonym" ? "이음동의어 → 표준 용어 '" + t.name + "'"
      : r.match === "word-synonym" ? "표준 단어로 바꾸면 표준 용어 '" + t.name + "'" : SRC_NAME[t.src] + " 용어";
    console.log("- " + r.input + " → " + head + "  " + t.abbr + " · " + t.domain);
    if (r.renamed) console.log("    " + renamed(r));
    for (const n of r.notes) console.log("    알림: " + n);
    for (const c of r.ruleClash || []) console.log("    " + c.note);
    return;
  }
  console.log("- " + r.input + " → 표준 용어 없음, " + (r.suggest.length ? "형식단어를 붙인 용어와 " : "") + "단어 조합 후보");
  if (r.suggest.length) {
    console.log("    형식단어를 붙인 용어(조합 후보보다 먼저 본다):");
    for (const s of r.suggest) {
      console.log("    · " + s.name + "  " + s.abbr + " · " + s.domain + (s.domains && s.domains[0] && s.domains[0].new ? "(새 도메인)" : "") + "  [" + s.why + " · " + renamed(s) + "]");
      for (const c of s.ruleClash || []) console.log("      " + c.note);
    }
    if (r.candidates.length) console.log("    단어 조합 후보:");
  }
  r.candidates.forEach((c, i) => {
    const words = c.words.map(w => w.missing !== undefined ? "[" + w.missing + "?]" : w.name + (w.src === "add" ? "*" : "")).join("+");
    const doms = c.domains.slice(0, 9).map(d => d.name + (d.new ? "(새 도메인)" : d.uses ? "(" + d.uses + ")" : "")).join(" / ") + (c.domains.length > 9 ? " 외 " + (c.domains.length - 9) + "개" : "");
    const tail = [];
    if (c.classWord) tail.push("형식단어 " + c.classWord + (c.domains.length ? " · 도메인 " + doms : ""));
    else if (c.domains.length) tail.push((c.domains[0].hint ? c.domains[0].hint + "에 흔한 " : "") + "도메인 " + doms);
    if (c.missing.length) tail.push("새 단어 필요: " + c.missing.join(", "));
    if (c.conflict.length) tail.push("충돌: " + c.conflict.map(x => "'" + x.name + "' " + x.abbr).join(", "));
    console.log("    " + (i + 1) + ") " + words + "  " + c.abbr + (tail.length ? "  [" + tail.join(" · ") + "]" : ""));
    if (c.renamed) console.log("       " + renamed(c));
    for (const n of c.notes) console.log("       알림: " + n);
    for (const x of c.ruleClash || []) console.log("       " + x.note);
  });
  for (const n of r.notes) console.log("    알림: " + n);
}
// ── AI용 짧은 결과(find --json · draft의 decide) ──
// 후보는 사람이 읽는 출력의 순서(용어 → suggest → 조합 후보)대로 이름이 다른 것 3개까지.
// 있는 용어는 '이름 약어 도메인 공식'(문서 추가 용어는 '문서'), 조합은 단어를 '+'로 잇고 새 단어는 [조각?], 새 도메인에는 (새)를 붙인다
function candsOf(r) {
  const out = [], seen = new Set();
  const add = (o, isTerm) => { if (out.length < 3 && !seen.has(nkey(o.name))) { seen.add(nkey(o.name)); out.push({ o, isTerm }); } };
  if (r.term) add(r.term, true);
  for (const s of r.suggest) add(s, s.src !== "compose");
  for (const c of r.candidates) add(c, false);
  return out;
}
function candText(x) {
  const o = x.o, d = x.isTerm ? null : o.domains[0];
  if (x.isTerm) return o.name + " " + o.abbr + " " + o.domain + (o.src === "add" ? " 문서" : " 공식");
  return o.words.map(w => w.missing !== undefined ? "[" + w.missing + "?]" : w.name).join("+") + " " + o.abbr + " " + (d ? d.name + (d.new ? "(새)" : "") : "-");
}
// 한 항목: 이름 · 상태(공식 / 이름 바뀜 / 조합) · 후보 3개까지 · 조합이면 도메인 후보 3개까지(쓴 수는 뺀다) · 알림 한 줄씩
function briefOf(X, r) {
  if (r.match === "empty") return { name: r.input, status: "빈 이름" };
  const cs = candsOf(r), top = cs[0], o = top ? top.o : null;
  const res = { name: r.input, status: r.match === "official" || r.match === "add" ? "공식" : top && top.isTerm ? "이름 바뀜" : "조합", cands: cs.map(candText) };
  if (top && !top.isTerm && o.domains.length > 1) res.domains = o.domains.slice(0, 3).map(d => d.name + (d.new ? "(새)" : ""));
  const notes = [], rn = r.renamed || (o && o.renamed);
  if (rn && nkey(rn.to) !== nkey(r.input)) notes.push("이름 바뀜: " + rn.from + " → " + rn.to + (rn.why.length ? " (" + rn.why.join(", ") + ")" : ""));
  for (const c of (top && top.isTerm ? (o === r.term ? r.ruleClash : o.ruleClash) : null) || []) notes.push("물어볼 것: " + askShort(c, X.rules));
  for (const n of r.notes.concat(top && !top.isTerm ? o.notes : [])) if (!notes.includes(n)) notes.push(n);
  if (notes.length) res.notes = notes;
  return res;
}
function cmdFind(args) {
  if (!args.pos.length) stop("찾을 이름을 적습니다: find 가입일자 회원명 …");
  const X = loadDict(args.opt), db = readDbJson();
  X.rules = rulesOf(db);   // 사업 규칙을 후보에 반영한다(ruleFind)
  const out = args.pos.map(s => ruleFind(X, findOne(X, s)));
  // --json은 AI가 읽을 짧은 결과(항목마다 한 줄, briefOf). 자세한 결과는 사람이 읽는 출력이나 --json --full
  if (args.opt.json && args.opt.full) { console.log(JSON.stringify({ edition: X.E.label, doc: X.doc ? X.doc.file : null, rules: X.rules, warnings: WARNINGS, results: out }, null, 2)); return 0; }
  if (args.opt.json) { console.log("{\"edition\": " + JSON.stringify(X.E.label) + ", \"doc\": " + JSON.stringify(X.doc ? X.doc.file : null) + ", \"rules\": " + JSON.stringify(X.rules) + ", \"warnings\": " + JSON.stringify(WARNINGS) + ",\n\"results\": [\n" + out.map(r => JSON.stringify(briefOf(X, r))).join(",\n") + "\n]}"); return 0; }
  console.log("사전 " + X.E.label + (X.doc ? " + 문서 " + path.basename(X.doc.file) + " " + (X.doc.version || "") : "") + "  (* = 문서에 추가된 단어, 괄호 = 같은 형식단어로 끝나는 용어가 쓴 수)");
  if (X.rules) console.log("사업 규칙: " + rulesText(X.rules));
  for (const r of out) printFind(r);
  return 0;
}
function cmdDecode(args) {
  if (!args.pos.length) stop("풀 약어를 적습니다: decode MBR_JOIN_YMD …");
  const X = loadDict(args.opt);
  const out = args.pos.map(s => decodeOne(X, s));
  if (args.opt.json) { console.log(JSON.stringify({ edition: X.E.label, doc: X.doc ? X.doc.file : null, warnings: WARNINGS, results: out }, null, 2)); return 0; }
  for (const r of out) {
    if (r.match === "empty") { console.log("- (빈 약어) " + JSON.stringify(r.input)); continue; }
    if (r.match === "term") { for (const t of r.terms) console.log("- " + r.input + " → " + SRC_NAME[t.src] + " 용어 '" + t.name + "' · " + t.domain); continue; }
    console.log("- " + r.input + " → " + r.name + "  (" + (r.match === "words" ? "용어는 없고 단어로 풂" : "모르는 조각: " + r.unknown.join(", "))
      + " · " + r.parts.map(p => p.unknown ? p.abbr + "=?" : p.abbr + "=" + p.name + (p.src === "add" ? "*" : "")).join(" ") + (r.classWord ? " · 마지막은 형식단어" : "") + ")");
  }
  return 0;
}
function cmdCheck(args) {
  const file = args.pos[0] || stop("검사할 파일을 적습니다: check <additions.json>");
  const adds = readAdditions(file);
  const X = loadDict(args.opt), db = readDbJson();
  const res = checkAdditions(X, adds, db && db.data && db.data.dbs, rulesOf(db));
  console.log(JSON.stringify({ ok: !res.errors.length, errors: res.errors, warnings: WARNINGS.concat(res.warnings), ask: res.ask, proposals: res.proposals, renamed: res.renamed }, null, 2));
  return res.errors.length ? 1 : 0;
}
// 항목 목록(이름 · 근거 · 설명)으로 additions 초안을 쓴다 — AI는 decide가 달린 것만 정하고, 물어볼 것은 사용자에게 한 번에 묻는다.
// 공식 용어(문서 추가 용어 포함)와 바로 맞으면 official, 공식 용어로 바꾸는 제안이 하나뿐이고 확실하면(형식단어를 붙임 · 이음동의어 · 금칙어 · 흔한 말)
// official에 from까지 채운다. 나머지는 첫 후보로 채우고 decide(짧은 후보 3개까지)를 단다 — check는 decide가 남으면 오류를 낸다.
// 규칙에 맞춘 새 도메인(내용CLOB · 번호N10 등)은 domains에 넣고, 규칙과 맞지 않는 공식 용어에는 ask를 달아 규칙별로 묶어 보인다.
// 있던 파일은 덮어쓰지 않고 이름 뒤에 -2, -3 …을 붙인 새 파일에 쓴다(AI가 정하던 것을 잃지 않게).
// '여부'를 붙이는 것은 값이 Y/N으로 바뀌어 뜻이 달라질 수 있어(교육대상 → 교육대상여부), '명' · '내용'을 붙이는 것은 코드 · 글 중 무엇을 담을지 몰라(결제수단 → 결제수단명 · 신청방법 → 신청방법내용) 확실한 것으로 보지 않는다
const SURE = /^형식단어 '(?!(여부|명|내용)')[^']+'(을|를) 붙임$|^끝 '.+'(을|를) 형식단어 '(?!여부')[^']+'(으로|로)$|\((이음동의어|금칙어|흔한 말)\)$|^용어 '.+'의 이음동의어$/;
function cmdDraft(args) {
  const file = args.pos[0] || stop("항목 파일을 적습니다: draft <items.json>");
  let list, docs;
  try { list = readJsonFile(path.resolve(file)); } catch (e) { stop("항목 파일을 읽지 못했습니다 — " + file + " · " + e.message); }
  // { "docs": { "문서 라벨": "저장소 기준 경로" }, "items": [...] } 꼴도 받는다. docs(문서 지도)는 additions 맨 위로 옮긴다(shot · ask가 근거의 라벨로 파일을 찾는다)
  if (list && !Array.isArray(list)) { docs = list.docs; list = list.items; }
  if (!Array.isArray(list)) stop("항목 파일은 [{ \"name\": \"가입일\", \"reason\": \"근거\", \"desc\": \"설명\" }] 배열로 적습니다");
  if (docs != null && (typeof docs !== "object" || Array.isArray(docs))) stop("항목 파일의 docs는 { \"문서 라벨\": \"저장소 기준 경로\" } 객체로 적습니다");
  const t = findTop(process.cwd());
  const want = path.resolve(one(args.opt, "out") || (t ? path.join(t.top, "unpack", "dict", "additions.json") : stop("저장소 밖에서는 --out으로 초안 파일을 적습니다")));
  const X = loadDict(args.opt);
  X.rules = rulesOf(readDbJson());
  const adds = { words: [], domains: [], terms: [], history: [], official: [] }, asks = [], keys = [], seen = new Set(), doms = new Map(), byName = new Map(), todo = [];
  let same = 0, moved = 0, asked = 0, decide = 0;
  for (const it of list) {
    const input = str(typeof it === "string" ? it : it && it.name).trim(), item = it && typeof it === "object" ? it : {};
    if (!input || seen.has(nkey(input))) continue;
    seen.add(nkey(input));
    const r = ruleFind(X, findOne(X, input)), cs = candsOf(r), c0 = cs[0], o = c0 ? c0.o : null, rn = r.renamed || (o && o.renamed);
    const exact = (r.match === "official" || r.match === "add") && r.term.src !== "edition";
    const sure = !exact && c0 && c0.isTerm && rn && rn.why.length > 0 && rn.why.every(w => SURE.test(w)) && (!!r.term || r.suggest.length === 1);
    const e = { name: o ? o.name : input }, src = str(item.reason).trim();
    if (nkey(e.name) !== nkey(input)) e.from = input;
    // 근거(source)는 모든 항목에 단다 — write가 설계서보정목록.md의 위치로 쓴다
    if (src) e.source = src;
    // 화면 이름마다 제 근거를 따로 남긴다(합칠 때 위치가 엉뚱한 이름과 짝지어지지 않게)
    if (src && e.from) e.sourceOf = { [e.from]: src };
    // 다른 화면 이름이 같은 이름으로 바뀌면(휴대폰번호 · 핸드폰번호 → 휴대전화번호) 한 항목으로 두고 from · source를 잇는다
    const dup = byName.get(nkey(e.name));
    if (dup) {
      if (e.from) dup.from = dup.from ? dup.from + ", " + e.from : e.from;
      if (e.from && src) dup.sourceOf = Object.assign(dup.sourceOf || {}, { [e.from]: src });
      if (src && !str(dup.source).split(", ").includes(src)) dup.source = dup.source ? dup.source + ", " + src : src;
      continue;
    }
    byName.set(nkey(e.name), e);
    const keyish = r.notes.some(n => n.startsWith("키 번호("));   // 키 번호인지 볼 것(ruleFind: rules.key가 있고 도메인 분류가 번호 · 일련번호)
    if (keyish) keys.push(e.name);
    if (c0 && c0.isTerm) {
      // 규칙과 맞지 않는 공식 용어에는 물어볼 것(ask)과 바로 답할 제안(proposal: override 용어)을 단다. 키 번호일 수 있으면 '키 번호면 바꿀지'로 같이 묶는다
      const p = proposalOf(X, { name: o.name, from: e.from, key: keyish }, X.rules, X.domains);
      if (p) {
        for (const c of p.cs) if (keyish && c.rule === "key") c.ifKey = true;
        e.ask = p.cs.map(c => askShort(c, X.rules) + (c.ifKey ? "(키 번호면)" : "")).join(" · ");
        e.proposal = p.term;
        asked++;
        for (const c of p.cs) asks.push({ name: o.name, dom: o.domain, c });
      }
      adds.official.push(e);
    } else {
      const d = o ? o.domains[0] : null;
      Object.assign(e, { abbr: o ? o.abbr : "", domain: d ? d.name : "", desc: str(item.desc).trim(), reason: o ? "신규; 조합 근거: " + o.words.map(w => w.missing !== undefined ? w.missing + "(?)" : w.name + "(" + w.abbr + ")").join("·") : "" });
      // 규칙에 맞춘 새 도메인(사전에 없음)은 같은 분류의 공식 도메인 그룹을 따라 domains에 넣는다
      if (d && d.new && !doms.has(nkey(d.name))) doms.set(nkey(d.name), ruleDomainRow(X, d.name, d.type, d.rule));
      adds.terms.push(e);
    }
    if (exact) same++;
    else if (sure) moved++;
    else {
      const b = briefOf(X, r), notes = (b.notes || []).filter(n => !n.startsWith("물어볼 것: "));
      e.decide = b.cands || [];
      if (notes.length) e.notes = notes;
      decide++;
    }
    // 정할 것과 키 번호인지 볼 것은 한 줄씩 모아 요약 뒤에 낸다(이름 (근거) → 1) 후보 | 2) … · 키?). 공식 용어로 정해진 것에도 키 번호 알림을 단다
    if (keyish && !e.decide) e.notes = r.notes.filter(n => n.startsWith("키 번호("));
    if (e.decide || keyish) {
      todo.push("- " + input + (src ? " (" + (src.length > 40 ? src.slice(0, 40) + "…" : src) + ")" : "") + " → " + (e.decide ? e.decide.map((x, i) => (i + 1) + ") " + x).join(" | ") : candText(c0)) + (keyish ? " · 키?" : ""));
    }
  }
  adds.domains = [...doms.values()];
  const rows = v => v.length ? "[\n" + v.map(x => "    " + JSON.stringify(x)).join(",\n") + "\n  ]" : "[]";
  const head = docs && Object.keys(docs).length ? "  \"docs\": " + JSON.stringify(docs, null, 2).replace(/\n/g, "\n  ") + ",\n" : "";
  const text = "{\n" + head + Object.keys(adds).map(k => "  " + JSON.stringify(k) + ": " + rows(adds[k])).join(",\n") + "\n}\n";
  // 있던 파일은 덮어쓰지 않는다: 없을 때만 만드는 쓰기(wx)로 쓰고, 있으면 -2, -3 …을 붙여 다시 쓴다(보고 쓰는 사이에 다른 쓰기가 끼어도 잃지 않게)
  fs.mkdirSync(path.dirname(want), { recursive: true });
  let out = want;
  for (let i = 2; ; i++) {
    try { fs.writeFileSync(out, text, { flag: "wx" }); break; }
    catch (err) { if (err.code !== "EEXIST") throw err; out = want.replace(/(\.json)?$/i, "-" + i + "$1"); }
  }
  console.log("초안을 썼습니다 — " + out + (out !== want ? "\n  있던 " + josa(path.basename(want), "을", "를") + " 덮어쓰지 않으려고 새 이름으로 썼다 — 이어서 이 파일로 한다" : ""));
  if (asks.length) { console.log("물어볼 것(규칙별로 묶음 — 사용자에게 한 번에 묻고, 항목에 \"answer\": \"keep\"(그대로)이나 \"override\"(proposal대로 바꿈)를 적는다):"); for (const a of askLines(asks, X.rules)) console.log("  - " + a); }
  if (keys.length) console.log("키 번호인지 볼 것(행을 가리키는 키 · 그 외래키면 \"key\": true): " + keys.join(" · "));
  console.log("읽은 문서: " + (X.doc ? X.doc.file + (X.doc.version ? " " + X.doc.version : "") : "없음 — 새 문서 기준으로 초안을 만들었다"));
  console.log("요약: 자동 " + same + " · 이름 바뀜 " + moved + " · 물어볼 것 " + asked + " · 정할 것 " + decide);
  if (todo.length) {
    const head = "정할 것 " + decide + " · 키 번호인지 볼 것 " + keys.length + " — 1)로 채워 두었다. 다른 후보면 항목을 고치고(그때는 ask · proposal도 지운다), 키 번호면 \"key\": true를 적고, decide · notes를 지운다(source는 보정 목록의 위치라 남긴다)", body = todo.join("\n");
    if (body.length <= 12000) console.log(head + ":\n" + body);
    else { const txt = out.replace(/(\.json)?$/i, "-todo.txt"); fs.writeFileSync(txt, head + ":\n" + body + "\n"); console.log(head + " — 한 줄씩 적은 목록: " + txt); }
  }
  return 0;
}
// ── 그림으로 묻기(shot · ask) ─────────────────────────
// 정할 것이 생기면 화면설계서(pptx) · 프로토타입(HTML)에서 그 항목이 있는 곳을 찍어 빨간 상자로 보인다. 찍기와 look 페이지 만들기는 shot.mjs가 한다.
// 근거(source · items.json의 reason)는 " · "로 나뉜 조각마다 '<라벨> p.<n>[, <n>…]'(슬라이드 · PDF 쪽)이거나 '[<라벨> ]<경로>:<줄>'(HTML)이다.
// 쪽은 P.37 · pp.37 · p.37-38(범위)도 받고, 쪽 번호 뒤의 글(p.37(메모) · p.37 회원정보)은 메모로 본다.
// draft가 같은 이름을 합칠 때 근거를 ", "로 잇는다: ", " 뒤가 숫자(38 · 38-40 · 38 회원정보)나 라벨 없는 쪽(p.38)이면 앞 조각의 쪽 번호, 아니면 새 조각이다
const pageRange = (a, b) => { const x = +a, y = +b; return b && y >= x && y - x <= 50 ? Array.from({ length: y - x + 1 }, (_, i) => x + i) : [x]; };
function parseSource(src) {
  const out = [];
  for (const piece of str(src).split(/\s+·\s+/)) {
    let cur = null;
    for (const tok of piece.split(/,\s*/)) {
      const t = tok.trim();
      if (!t) continue;
      const more = cur && cur.pages ? t.match(/^(\d+)(?:\s*[-~]\s*(\d+))?(?!\d)/) : null;
      if (more) { cur.pages.push(...pageRange(more[1], more[2])); continue; }
      const ln = t.match(/^(?:(.*\S)\s+)?(\S+):(\d+)(?:-\d+)?$/);
      if (ln && /[./\\]/.test(ln[2])) { out.push(cur = { label: (ln[1] || "").trim(), file: ln[2], line: +ln[3] }); continue; }
      const pg = /(?<![A-Za-z])[pP]{1,2}\.\s*(\d+)(?:\s*[-~]\s*(\d+))?/.exec(t), label = pg ? t.slice(0, pg.index).trim() : "";
      if (pg && !label && cur && cur.pages) { cur.pages.push(...pageRange(pg[1], pg[2])); continue; }
      cur = pg && label ? { label, pages: pageRange(pg[1], pg[2]) } : null;
      if (cur) out.push(cur);
    }
  }
  return out;
}
const whereOf = (r, n) => r.pages ? r.label + " p." + (n || r.pages[0]) : (r.label ? r.label + " " : "") + r.file + ":" + r.line;
// 항목의 화면 이름과 그 근거: from(여럿이면 sourceOf로 짝짓는다), from이 없으면 name. 그림에서 찾을 글자가 화면 이름이다
function screensOf(e) {
  const froms = str(e.from).split(",").map(s => s.trim()).filter(Boolean), at = e.sourceOf && typeof e.sourceOf === "object" ? e.sourceOf : {};
  if (!froms.length) return [{ text: str(e.name).trim(), source: str(e.source).trim() }];
  return froms.map(f => ({ text: f, source: str(at[f]).trim() || str(e.source).trim() }));
}
// 그림 찍을 곳: 저장소(top · main), 문서 지도(additions의 docs가 먼저, 없는 라벨은 items.json의 docs), items.json 항목
function shotContext(addFile, adds) {
  const t = (addFile && findTop(path.dirname(path.resolve(addFile)))) || findTop(process.cwd());
  const roots = t ? [...new Set([t.top, t.main])] : [path.dirname(path.resolve(addFile || "."))];
  let items = [], idocs = {};
  for (const r of roots) {
    const f = path.join(r, "unpack", "dict", "items.json");
    if (!fs.existsSync(f)) continue;
    try {
      const j = readJsonFile(f);
      items = Array.isArray(j) ? j : j && Array.isArray(j.items) ? j.items : [];
      if (j && !Array.isArray(j) && j.docs && typeof j.docs === "object" && !Array.isArray(j.docs)) idocs = j.docs;
    } catch (e) { warn("items.json을 읽지 못했습니다 — " + f + " · " + e.message); }
    break;
  }
  return { repo: !!t, top: roots[0], roots, docs: Object.assign({}, idocs, adds ? adds.docs : {}), items, files: null };
}
// 저장소 기준 경로: 지금 worktree에 있으면 그것, 없으면 main 저장소 것
const inRepo = (ctx, rel) => { for (const r of ctx.roots) { const p = path.resolve(r, rel); if (fs.existsSync(p)) return p; } return null; };
// 저장소의 파일 목록(깊이 6까지, node_modules · .git은 건너뜀). 라벨 · 파일 이름으로 찾을 때 한 번만 훑는다
function repoFiles(ctx) {
  if (ctx.files) return ctx.files;
  // worktree와 main 저장소를 모두 훑되, 같은 저장소 기준 경로는 앞(지금 worktree) 것 하나만 둔다
  const out = [], seen = new Set();
  let root = "";
  const walk = (d, depth) => {
    let list;
    try { list = fs.readdirSync(d, { withFileTypes: true }); } catch (_) { return; }
    for (const x of list) {
      if (x.name === "node_modules" || x.name === ".git") continue;
      const p = path.join(d, x.name);
      if (x.isDirectory()) { if (depth < 6) walk(p, depth + 1); }
      else if (x.isFile()) { const rel = path.relative(root, p).toLowerCase(); if (!seen.has(rel)) { seen.add(rel); out.push(p); } }
    }
  };
  for (const r of ctx.roots) { root = r; walk(r, 1); }
  return (ctx.files = out);
}
// 라벨 → 문서 파일: docs(additions → items.json), 없으면 저장소에서 파일 이름에 라벨이 든 .pptx · .pdf(하나일 때만)
function docOf(ctx, label) {
  const keys = Object.keys(ctx.docs), key = keys.find(k => k === label) || keys.find(k => nkey(k) === nkey(label));
  if (key) {
    const v = str(ctx.docs[key]).trim();
    if (/^https?:\/\//i.test(v)) return { url: v };
    const p = v ? inRepo(ctx, v) : null;
    return p ? { file: p } : { why: "docs의 '" + key + "' 경로가 없다 — " + v };
  }
  const want = nkey(label);
  const hits = want ? repoFiles(ctx).filter(p => /\.(pptx|pdf)$/i.test(p) && !path.basename(p).startsWith("~$") && nkey(path.basename(p)).includes(want)) : [];
  if (hits.length === 1) return { file: hits[0] };
  return { why: hits.length ? "파일 이름에 '" + label + "'" + pick(label, "이", "가") + " 든 문서가 " + hits.length + "개다 — items.json의 docs에 적는다" : "'" + label + "' 문서를 찾지 못했다 — items.json의 docs에 적는다" };
}
// HTML 근거 → 파일: 저장소 기준 → 폴더인 docs 값 기준(라벨이 맞는 것 먼저) → 저장소에서 같은 파일 이름이 하나일 때.
// 라벨의 docs 값이 주소(127.0.0.1 · localhost)면 그 주소 아래 경로로 열고, 찾은 파일은 줄 세기에만 쓴다.
// 라벨이 docs에 없고(화면 이름을 라벨로 적은 근거) docs의 주소 값이 하나뿐이면 그 주소를 쓴다
function htmlOf(ctx, r) {
  if (/^https?:\/\//i.test(r.file)) return { url: r.file };
  const keys = Object.keys(ctx.docs), mine = keys.filter(k => r.label && nkey(k) === nkey(r.label));
  let local = path.isAbsolute(r.file) ? (fs.existsSync(r.file) ? r.file : null) : inRepo(ctx, r.file);
  for (const k of mine.concat(keys.filter(k => !mine.includes(k)))) {
    if (local) break;
    const v = str(ctx.docs[k]).trim(), base = v && !/^https?:\/\//i.test(v) ? inRepo(ctx, v) : null;
    if (base && fs.statSync(base).isDirectory() && fs.existsSync(path.resolve(base, r.file))) local = path.resolve(base, r.file);
  }
  if (!local) { const same = repoFiles(ctx).filter(p => path.basename(p) === path.basename(r.file)); if (same.length === 1) local = same[0]; }
  const urls = [...new Set(keys.map(k => str(ctx.docs[k]).trim()).filter(v => /^https?:\/\//i.test(v)))];
  const url = mine.length ? mine.map(k => str(ctx.docs[k]).trim()).find(v => /^https?:\/\//i.test(v)) : urls.length === 1 ? urls[0] : "";
  if (url) return { url: new URL(r.file.replace(/\\/g, "/").replace(/^\.?\//, ""), url.replace(/\/?$/, "/")).href, src: local };
  return local ? { file: local } : { why: "'" + r.file + "' 파일을 찾지 못했다(저장소 · docs의 프로토타입 폴더 기준)" };
}
// 같은 이름이 나오는 다른 쪽: 찍은 곳을 뺀 나머지 근거(관리자화면설계서 p.84, 87 · join.html:30)
function othersText(refs, shot) {
  const out = [];
  for (const r of refs) {
    if (!r.pages) { if (!shot.has(whereOf(r))) out.push(whereOf(r)); continue; }
    const rest = r.pages.filter(n => !shot.has(whereOf(r, n)));
    if (rest.length) out.push(r.label + " p." + rest.join(", "));
  }
  return out.join(" · ");
}
// 항목 하나의 그림 job: 화면 이름마다 근거 조각의 첫 쪽(줄)을 찍는다. 같은 문서 · 같은 글자는 한 번만, 항목당 셋까지.
// 찍지 않은 쪽 · 화면 이름은 job의 others(같은 이름이 나오는 다른 쪽)에 남기고, 못 찍는 조각은 skip에 이유와 함께 남긴다.
// only를 주면 그 화면 이름만 본다(화면 이름으로 부른 항목). look을 주면 화면 이름 대신 그 글자를 찾는다('이름=화면 글자')
function jobsOf(ctx, e, only, look) {
  const jobs = [], skip = [], rest = [], used = new Set(), name = str(e.name).trim();
  for (const s of screensOf(e)) {
    if (only && nkey(s.text) !== nkey(only)) continue;
    const text = look || s.text, refs = parseSource(s.source), shot = new Set();
    rest.push({ text, refs, shot });
    if (!refs.length) skip.push({ name, text, where: "", why: s.source ? "근거에서 쪽 · 줄을 읽지 못했다 — " + s.source : "근거(source)가 없다" });
    for (const r of refs) {
      if (jobs.length >= 3) break;
      const d = r.pages ? docOf(ctx, r.label) : htmlOf(ctx, r), key = (r.pages ? "doc " : "html ") + (d.file || d.url || (r.pages ? r.label : r.file)) + " " + nkey(text);
      if (used.has(key)) continue;
      used.add(key);
      const where = whereOf(r), kind = !r.pages ? "html" : d.url ? "" : /\.pptx?$/i.test(d.file || "") ? "pptx" : /\.pdf$/i.test(d.file || "") ? "pdf" : "other";
      if (d.why || !kind) { skip.push({ name, text, where, why: d.why || "쪽 번호 근거인데 docs가 주소를 가리킨다 — " + d.url }); continue; }
      shot.add(where);
      jobs.push(Object.assign(r.pages ? { kind, file: d.file, page: r.pages[0] } : { kind, file: d.url || d.file, line: r.line, src: d.url ? d.src : d.file },
        { texts: [text], screen: text, name, where }));
    }
  }
  // 다른 쪽: 화면 이름마다 찍지 않은 쪽. 다른 화면 이름의 것은 그 이름을 앞에 붙인다('핸드폰번호' 사용자화면설계서 p.91)
  for (const j of jobs) j.others = rest.map(x => { const t = othersText(x.refs, x.shot); return t && nkey(x.text) !== nkey(j.screen) ? "'" + x.text + "' " + t : t; }).filter(Boolean).join(" · ");
  return { jobs, skip };
}
// 이름(name이나 from)이 맞는 항목: additions의 terms · official(pool), 없으면 items.json(name · reason)
function entriesOf(ctx, pool, name) {
  const k = nkey(name), es = pool.filter(e => nkey(e.name) === k || str(e.from).split(",").some(f => nkey(f) === k));
  if (es.length) return es;
  return ctx.items.filter(it => it && typeof it === "object" && nkey(it.name) === k).map(it => ({ name: str(it.name).trim(), source: str(it.reason).trim() }));
}
// 출력의 이름: 화면 이름이 항목 이름과 다르면 함께 적는다(휴대전화번호('휴대폰번호'))
const shotName = x => { const s = x.screen || x.text || ""; return x.name + (s && nkey(s) !== nkey(x.name) ? "('" + s + "')" : ""); };
const foundText = r => !r.ok ? "그림 없음: " + r.note : !r.found ? "못 찾음" : r.exact ? "찾음(정확)" : "찾음(부분)";
// '이름=화면 글자': 화면에 적힌 글자가 항목 이름과 다를 때 찾을 글자를 준다('='는 이름에 쓸 수 없는 글자라 섞이지 않는다. from에는 넣지 않는다)
const splitLook = s => { const t = str(s), i = t.indexOf("="); return i > 0 ? [t.slice(0, i).trim(), t.slice(i + 1).trim()] : [t.trim(), ""]; };
async function cmdShot(args) {
  if (!args.pos.length) stop("찍을 항목 이름을 적습니다: shot <이름[=화면 글자]…>");
  const t = findTop(process.cwd()), given = one(args.opt, "add");
  const addFile = given ? path.resolve(String(given)) : t ? path.join(t.top, "unpack", "dict", "additions.json") : null;
  const adds = given || (addFile && fs.existsSync(addFile)) ? readAdditions(addFile) : null;
  const ctx = shotContext(addFile, adds), pool = adds ? adds.terms.concat(adds.official) : [];
  const { shoot, removePath } = await import("./shot.mjs");
  // 기본 폴더: <저장소>/unpack/dict/.tmp-shots/shot-<시각>/. 한 시간 넘은 shot-* 폴더만 지운다(그 밖의 것은 두고)
  let outDir = one(args.opt, "out");
  if (outDir) outDir = path.resolve(String(outDir));
  else {
    if (!ctx.repo) stop("저장소 밖에서는 --out으로 그림 폴더를 적습니다");
    const parent = path.join(ctx.top, "unpack", "dict", ".tmp-shots");
    for (const n of fs.existsSync(parent) ? fs.readdirSync(parent) : []) {
      const p = path.join(parent, n);
      try { if (/^shot-/.test(n) && Date.now() - fs.statSync(p).mtimeMs > 3600000) removePath(p); } catch (_) { /* 쓰는 중이면 다음에 지운다 */ }
    }
    outDir = path.join(parent, "shot-" + stamp());
  }
  const rows = [], jobs = [], sid = stamp() + "-";
  for (const raw of args.pos) {
    const [name, look] = splitLook(raw), es = entriesOf(ctx, pool, name);
    if (!es.length) { rows.push(name + " · 항목을 찾지 못했다(additions의 terms · official, items.json에 없다)"); continue; }
    for (const e of es) {
      const r = jobsOf(ctx, e, nkey(e.name) === nkey(name) ? null : name, look);
      for (const j of r.jobs) { j.id = sid + (jobs.length + 1); jobs.push(j); rows.push(j); }
      for (const s of r.skip) rows.push(shotName(s) + (s.where ? " · " + s.where : "") + " · 그림 없음: " + s.why);
    }
  }
  const got = new Map((jobs.length ? await shoot(jobs, { outDir }) : []).map(x => [x.id, x]));
  // 한 줄씩: 이름 · 위치 · 찾음(정확)|찾음(부분)|못 찾음 · crop · full (그림이 없으면 '그림 없음: 이유')
  for (const x of rows) {
    if (typeof x === "string") { console.log(x); continue; }
    const r = got.get(x.id) || { ok: false, note: "결과가 없다" };
    console.log(shotName(x) + " · " + x.where + " · " + foundText(r) + (r.ok ? (r.found ? " · " + r.crop : "") + " · " + r.full : "") + (r.ok && r.note ? " (" + r.note + ")" : ""));
  }
  return 0;
}
// 물어볼 것 페이지: ① 답이 없는 규칙 ask(check와 같은 기준, 규칙 · 바꿀 도메인별로 묶음)와 '(키 번호면)', ② questions, ③ decided(AI가 그림을 보고 정한 것)를
// 카드로 만들어 항목의 그림(shot과 같은 job)과 함께 look 페이지 한 장에 담는다. 사용자가 고른 것은 '피드백 복사'의 "(선택: …)"로 돌아온다
async function cmdAsk(args) {
  const t = findTop(process.cwd());
  const file = path.resolve(String(args.pos[0] || (t ? path.join(t.top, "unpack", "dict", "additions.json") : stop("저장소 밖에서는 추가 파일을 적습니다: ask <additions.json>"))));
  if (!fs.existsSync(file)) stop("추가 파일이 없습니다 — " + file);
  const adds = readAdditions(file), ctx = shotContext(file, adds), pool = adds.terms.concat(adds.official);
  // 답이 적힌 규칙 ask 중 규칙대로 바꾼 것(override)은 AI가 정한 것으로 보인다. checkAdditions가 adds를 고치니 먼저 모은다
  const changed = adds.official.filter(o => str(o.answer).trim() === "override");
  const X = loadDict(args.opt), db = readDbJson() || readDbJson(path.dirname(file)), rules = rulesOf(db);
  const res = checkAdditions(X, adds, db && db.data && db.data.dbs, rules);
  const cards = [], groups = new Map(), names = v => (Array.isArray(v) ? v : str(v).split(/\s*[,·]\s*/)).map(x => str(x).trim()).filter(Boolean);
  for (const a of res.askItems) {
    const k = a.c.rule + " " + a.c.to.name;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(a);
  }
  let nr = 0, nk = 0;
  for (const list of groups.values()) {
    const c = list[0].c;
    cards.push({ id: "r" + (++nr), title: askLines(list, rules)[0], entries: list.map(a => a.o), options: [
      { label: "바꿈(" + c.to.name + ")", why: "사업 규칙대로 " + askTo(c) + pick(c.to.name, "으로", "로") + " 바꾼다(answer: override)", recommended: true },
      { label: "그대로 둠", why: "공식 도메인(" + [...new Set(list.map(a => a.dom))].join(" · ") + ")을 그대로 쓴다(answer: keep)", recommended: false },
    ] });
  }
  for (const o of res.keyItems) {
    const name = str(o.name).trim(), hit = (X.termByName.get(nkey(name)) || [])[0], to = str(o.proposal && o.proposal.domain).trim();
    cards.push({ id: "k" + (++nk), title: "키 번호인지: " + name + (hit ? "(" + hit.domain + ")" : "") + " — 행을 가리키는 키 · 외래키면 " + to + pick(to, "으로", "로") + " 바꾼다", entries: [o], options: [
      { label: "키 번호다", why: "key: true와 answer: override로 적는다(도메인 " + to + ")", recommended: false },
      { label: "키 번호가 아니다", why: "key: false로 적는다(공식 도메인 그대로)", recommended: false },
    ] });
  }
  // 질문 카드 id는 'q-<questions의 id>'(r · k · d 카드와 겹치지 않게), 같은 id가 또 있으면 -2, -3 …을 붙인다
  const qids = new Set(), qid = (q, i) => { const b = "q-" + (str(q.id).trim() || String(i + 1)); let id = b; for (let n = 2; qids.has(id); n++) id = b + "-" + n; qids.add(id); return id; };
  adds.questions.forEach((q, i) => cards.push({ id: qid(q, i), title: str(q.text).trim() || "(질문이 비었다)", names: names(q.items),
    options: (Array.isArray(q.options) ? q.options : []).map(x => typeof x === "string" ? { label: x } : x).filter(x => x && str(x.label).trim())
      .map(x => ({ label: str(x.label).trim(), why: str(x.why).trim(), recommended: x.recommended === true })) }));
  adds.decided.forEach((d, i) => cards.push({ id: "d" + (i + 1), decided: true, title: "AI가 정함: " + str(d.text).trim(), why: str(d.why).trim(), names: names(d.items), options: [] }));
  if (!cards.length) { console.log("물어볼 것(답 없는 규칙 ask · questions)도 AI가 정한 것(decided)도 없다 — 페이지를 만들지 않았다"); return 0; }
  // 카드마다 항목의 그림 job(같은 쪽 · 같은 글자는 한 번만 찍는다)
  const sid = stamp() + "-", jobs = [], seen = new Map();
  for (const c of cards) {
    c.jobs = [];
    c.skip = [];
    const ents = (c.entries || []).map(e => ({ e, only: null, look: "" }));
    for (const raw of c.names || []) {
      const [nm, look] = splitLook(raw), es = entriesOf(ctx, pool, nm);
      if (!es.length) c.skip.push({ name: nm, text: look || nm, where: "", why: "항목을 찾지 못했다(additions의 terms · official, items.json에 없다)" });
      for (const e of es) ents.push({ e, only: nkey(e.name) === nkey(nm) ? null : nm, look });
    }
    for (const { e, only, look } of ents) {
      const r = jobsOf(ctx, e, only, look);
      c.skip.push(...r.skip);
      for (const j of r.jobs) {
        if (c.jobs.length >= 4) break;   // 카드마다 그림 자리 넷까지(페이지가 너무 커지지 않게)
        const key = [j.kind, j.file, j.page || j.line, j.texts.join("|")].join(" "), same = seen.get(key);
        if (same) { if (!c.jobs.some(x => x.id === same.id)) c.jobs.push(Object.assign({}, j, { id: same.id })); continue; }
        j.id = sid + (jobs.length + 1);
        seen.set(key, j);
        jobs.push(j);
        c.jobs.push(j);
      }
    }
  }
  const shotsDir = ctx.repo ? path.join(ctx.top, "unpack", "dict", ".tmp-shots", "ask-" + stamp()) : path.join(path.dirname(file), ".tmp-shots-ask-" + stamp());
  const { shoot, makePage, openFile, removePath } = await import("./shot.mjs");
  const got = new Map((jobs.length ? await shoot(jobs, { outDir: shotsDir }) : []).map(x => [x.id, x]));
  // look 카드: 확대(crop, 빨간 상자) · 전체(full) 그림과 "빨간 상자가 '<화면 이름>'입니다(<위치>)." 설명, 고를 것(options)
  const nv = new Map(), unseen = (what, why) => { if (!nv.has(what)) nv.set(what, { what, why }); };
  const looks = cards.map(c => {
    const items = [], says = [], multi = new Set(c.jobs.map(j => j.name)).size > 1;
    for (const j of c.jobs) {
      const r = got.get(j.id) || { ok: false, note: "결과가 없다" }, tag = (multi ? j.name + " · " : "") + j.where;
      const more = j.others ? " 같은 이름이 나오는 다른 쪽: " + j.others + "." : "";
      if (r.ok && r.found) {
        items.push({ label: tag + " 확대", src: r.crop, hit: true }, { label: tag + " 전체", src: r.full });
        says.push("빨간 상자가 '" + j.screen + "'입니다(" + j.where + ")." + more);
        continue;
      }
      if (r.ok) items.push({ label: tag + " 전체", src: r.full });
      says.push("'" + j.screen + "'" + pick(j.screen, "을", "를") + " 그림에서 찾지 못했습니다(" + j.where + " — " + r.note + ")." + more);
      unseen(j.screen + " · " + j.where, r.note || "글자를 찾지 못했다");
    }
    for (const s of c.skip) {
      says.push("'" + s.text + "' 그림 없음" + (s.where ? "(" + s.where + ")" : "") + " — " + s.why + ".");
      unseen(s.text + (s.where ? " · " + s.where : ""), s.why);
    }
    return { id: c.id, title: "[" + c.id + "] " + c.title, look: (c.why ? "이유: " + c.why.replace(/[.。]?\s*$/, ".") + " " : "") + says.join(" ") + (c.options && c.options.length ? " 고른 뒤 '✓ 확인함'을 눌러야 답이 됩니다." : ""), kind: items.length ? "crop" : "decision", items, options: c.options };
  });
  const asks = cards.filter(c => !c.decided), allRec = asks.length > 0 && asks.every(c => c.options.some(o => o.recommended)), nDec = cards.length - asks.length, nRule = groups.size, nKey = res.keyItems.length, nQ = adds.questions.length;
  const shots = jobs.map(j => got.get(j.id) || {}), nFound = shots.filter(r => r.ok && r.found).length, nPics = shots.filter(r => r.ok).length;
  const data = {
    title: "dict 물어볼 것 — " + path.basename(ctx.top),
    conclusion: asks.length ? "사용자가 정할 것 " + asks.length + "건을 화면설계서 · 프로토타입의 그 자리 그림과 함께 모았습니다." : "물을 것은 없고, AI가 그림을 보고 정한 것 " + nDec + "건을 보입니다.",
    // commit(초 단위 시각)은 페이지가 고른 것을 기억하는 열쇠가 된다: 다시 만든 페이지가 앞 페이지의 선택을 이어받지 않게
    meta: { scope: "데이터표준 · 물어볼 것", at: fmtAt(Date.now()), commit: stamp() },
    stats: {},
    brief: {
      changed: "물어볼 것 " + asks.length + "건(규칙 " + nRule + " · 키 번호 " + nKey + " · 질문 " + nQ + ")" + (nDec ? "과 AI가 그림을 보고 정한 것 " + nDec + "건" : "") + "을 카드로 모았습니다. 그림의 빨간 상자가 그 항목이 있는 곳입니다.",
      checks: ["빨간 상자가 묻는 항목을 가리키는지", "카드마다 화면 뜻에 맞는 것을 골랐는지" + (allRec ? "(추천이 먼저 골라져 있다)" : "")].concat(nDec ? ["AI가 정한 것이 그림과 맞는지"] : []),
      good: "카드마다 고른 뒤 '✓ 확인함'을 누르고, 아래 '에이전트에게 보낼 피드백 복사'로 붙여 넣으면 AI가 additions.json에 답을 반영합니다. '✓ 확인함'을 누르지 않은 카드는 고른 것이 보여도 답으로 보지 않고 다시 묻습니다.",
    },
    noScreenshot: nPics ? "" : "그림을 찍지 못했습니다 — " + ([...nv.values()][0] || { why: "그림을 찍을 근거(쪽 · 줄)가 없다" }).why,
    looks,
    gallery: [],
    criteria: [{ tag: "볼 것", state: "open", text: asks.length ? "물어볼 것 " + asks.length + "건 답하기" : "AI가 정한 것 " + nDec + "건 확인", summary: "카드마다 고르거나 메모를 적은 뒤 피드백을 복사해 붙여 넣습니다.", evidence: "" }]
      .concat(jobs.length ? [{ tag: "검증", state: nFound === jobs.length ? "pass" : "open", text: "그림 " + jobs.length + "곳 찍기", summary: "찾음 " + nFound + " · 못 찾음 " + (jobs.length - nFound),
        evidence: jobs.map(j => j.where + " '" + j.screen + "' → " + foundText(got.get(j.id) || { ok: false, note: "결과가 없다" })).join("\n") }] : []),
    notVerified: [...nv.values()],
    hardToUndo: [],
    agentDecided: changed.map(o => ({ what: str(o.name).trim() + ": " + (str(o.ask).trim() || "사업 규칙") + " — 규칙대로 바꿈(answer: override)", why: "additions.json에 답이 적혀 있다" }))
      .concat(adds.decided.map(d => ({ what: str(d.text).trim(), why: str(d.why).trim() || "그림을 보고 정했다" }))),
    files: [],
  };
  // 기본: additions 옆 물어볼것-YYYYMMDD-HHmm.html(같은 이름이 있으면 -2, -3 …)
  const given = one(args.opt, "out"), base = path.join(path.dirname(file), "물어볼것-" + stamp().slice(0, 13));
  let out = given ? path.resolve(String(given)) : base + ".html";
  if (!given) for (let i = 2; fs.existsSync(out); i++) out = base + "-" + i + ".html";
  fs.mkdirSync(path.dirname(out), { recursive: true });
  // 임시 그림 폴더는 embed가 그림을 넣으며 지우고, 실패해도 여기서 지운다
  let page;
  try { page = makePage(data, { out, clean: fs.existsSync(shotsDir) ? shotsDir : "", cwd: ctx.top }); }
  finally {
    try { if (fs.existsSync(shotsDir)) removePath(shotsDir); } catch (_) { /* 못 지우면 남긴다 */ }
    // 비어 남은 그림 폴더(저장소 밖 .tmp-shots-ask-<시각>)와 저장소의 부모 .tmp-shots도 지운다(비지 않았거나 못 지우면 넘어간다)
    for (const d of ctx.repo ? [shotsDir, path.dirname(shotsDir)] : [shotsDir]) try { if (!fs.readdirSync(d).length) fs.rmdirSync(d); } catch (_) { /* 없거나 비지 않았다 */ }
  }
  console.log("물어볼 것 페이지를 만들었습니다 — " + out);
  console.log("  질문 " + asks.length + "건(규칙 " + nRule + " · 키 번호 " + nKey + " · questions " + nQ + ") · AI가 정함 " + nDec + "건 · 그림 " + jobs.length + "곳(찾음 " + nFound + " · 못 찾음 " + (jobs.length - nFound) + ")");
  for (const c of asks) { const rec = c.options.find(o => o.recommended); console.log("  - " + c.id + " · " + c.title + " · 추천: " + (rec ? rec.label : "없음")); }
  if (!page.embedOk || !page.checkOk) { console.log("look 페이지 검사를 통과하지 못했습니다 —\n" + [page.embed, page.check].filter(Boolean).join("\n")); return 1; }
  console.log("  look 검사 통과(그림 · 글꼴을 파일 안에 넣었다)");
  if (args.opt.open) openFile(out);
  return 0;
}
function cmdHelp() {
  console.log([
    "데이터 사전 명령 — 행안부 공공데이터 공통표준(용어 · 단어 · 도메인)으로 데이터 항목의 이름 · 약어 · 도메인을 정하고 데이터표준문서.xlsx를 쓴다.",
    "",
    "사전",
    "  update                                   포털에서 새 판을 확인해 받는다(하루 한 번, 실패하면 1시간 뒤 다시). 오류여도 종료 코드 0",
    "  info [--doc <xlsx>]                      쓰는 판 · 번들 판 · 받은 판 · 마지막 확인, 문서의 기준 차수와 새 차수 반영 가능 여부, DB · 사업 규칙",
    "",
    "찾기",
    "  find <한글 이름…> [--json [--full]]       문서 추가 용어 → 공식 용어 → 용어 이음동의어 → 단어 조합 순으로 찾는다",
    "                                           표준 용어가 없으면 형식단어를 붙인 용어(등록일 → 등록일자)를 조합 후보보다 먼저 내고, 바뀐 이름은 '이름 바뀜'으로 알린다",
    "  decode <약어…> [--json]                   약어를 용어로, 없으면 '_' · '-' · 공백 조각마다 단어로 푼다(MBR_JOIN_YMD)",
    "",
    "문서",
    "  draft <items.json> [--out <file>]        항목 목록([{name, reason, desc}] 또는 {docs, items})으로 additions 초안을 쓴다. 공식 용어 · 확실한 이름 바뀜은 채우고,",
    "                                           나머지는 첫 후보로 채워 decide(후보 3개까지)를 단다. 있던 파일은 덮어쓰지 않고 -2, -3 …을 붙여 쓴다",
    "  check <additions.json>                   더할 단어 · 도메인 · 용어를 검사한다. 오류(decide · questions가 남은 것 포함)가 있으면 종료 코드 1.",
    "                                           규칙과 맞지 않는 공식 용어는 ask로 규칙별로 묶어 낸다",
    "  write [--doc <xlsx>] --add <additions.json> [--version vX.Y]",
    "                                           문서가 없으면 양식으로 만들고, 있으면 있던 행은 그대로 두고 뒤에 이어 쓴다",
    "  write [--doc <xlsx>] --edition YYYYMMDD [--add <additions.json>] [--version vX.Y]",
    "                                           공식 행을 그 판으로 바꿔 다시 만들고 충돌을 알린다(추가 행은 남긴다)",
    "                                           --doc을 빼면 <저장소>/unpack/db.json의 doc",
    "",
    "그림으로 묻기(정할 것이 생기면 화면설계서 · 프로토타입의 그 자리를 찍어 빨간 상자로 보인다)",
    "  shot <이름[=화면 글자]…> [--add <additions.json>] [--out <폴더>]",
    "                                           항목 근거(source · items.json의 reason)의 화면설계서 쪽(pptx: PowerPoint) · 프로토타입 줄(HTML: Chrome · Edge)을 찍어",
    "                                           화면 이름에 빨간 상자를 그린다(같은 문서 · 같은 글자는 한 번, 항목당 셋까지). 한 줄씩: 이름 · 위치 · 찾음 · crop · full.",
    "                                           라벨은 additions · items.json의 docs로 파일을 찾는다. 기본 폴더 <저장소>/unpack/dict/.tmp-shots/shot-<시각>/",
    "                                           화면 글자가 이름과 다르면 '이름=화면 글자'(예: \"API키=API Key\")로 찾을 글자를 준다(questions · decided의 items도 같다)",
    "  ask [<additions.json>] [--out <html>] [--open]",
    "                                           답이 없는 규칙 ask · questions와 AI가 정한 것(decided)을 그림과 함께 look 페이지 한 장으로 만든다",
    "                                           (기본: additions 옆 물어볼것-YYYYMMDD-HHmm.html). --open이면 연다",
    "",
    "관리자",
    "  fetch <outDir>                           포털에서 원본 CSV 세 개와 pages.json을 받는다",
    "  build <rawDir> <outDir> [--edition YYYYMMDD]  원본 CSV를 사전 파일로 다듬는다(머리글 · 행 수가 맞을 때만)",
    "",
    "공통 옵션",
    "  --data <dir>        받은 판 · 확인 기록을 둘 폴더(${CLAUDE_PLUGIN_DATA}). 모든 명령이 받는다. 없으면 ~/.claude/plugins/data/unpack-unpack",
    "  --edition YYYYMMDD  판을 고른다(기본: 번들 판과 받은 판 중 가장 새 판)",
    "  --doc <xlsx>        데이터표준문서. 없으면 <저장소>/unpack/db.json의 doc(비면 unpack/dict/데이터표준문서.xlsx. 지금 worktree에 파일이 있으면 그것, 없으면 main 저장소 기준)",
    "  --json              find · decode의 결과와 경고를 JSON 하나로 낸다(find는 db.json의 사업 규칙 rules도 넣는다. check는 늘 JSON).",
    "                      find는 AI용 짧은 결과(항목마다 한 줄: 이름 · 상태 · 후보 3개 · 도메인 후보 3개 · 알림), --full이면 자세한 결과 전부",
    "  --base <주소>        포털 주소(시험용, update · fetch)",
    "",
    "규칙",
    "  - 공식 행은 고치지 않는다. 바꿔야 하면 같은 이름의 용어를 override:true와 reason으로 추가한다(그 공식 행 자리가 추가 행으로 바뀐다).",
    "  - reason은 메모(용어 E열 · 단어 D열 · 도메인 E열)로 남는다.",
    "  - 쓰기 전에 엑셀 잠금 파일(~$<파일명>)이 있으면 멈춘다. 덮어쓰기 전 원본은 <저장소>/unpack/dict/backup/에 둔다.",
    "  - --edition은 문서 기준 판(비교 기준)이 이 PC에 없으면 멈춘다. 알고 진행하려면 --no-base를 붙인다.",
    "  - 읽은 뒤 문서가 바뀌었으면(동시에 돈 다른 쓰기 · 엑셀 저장) 쓰지 않고 멈춘다. 다시 실행하면 바뀐 문서에 이어 쓴다.",
  ].join("\n"));
  return 0;
}

const COMMANDS = {
  help: { run: cmdHelp, opts: ["data"] },
  update: { run: cmdUpdate, opts: ["data", "base"] },
  info: { run: cmdInfo, opts: ["data", "edition", "doc"] },
  find: { run: cmdFind, opts: ["data", "edition", "doc", "json", "full"] },
  decode: { run: cmdDecode, opts: ["data", "edition", "doc", "json"] },
  check: { run: cmdCheck, opts: ["data", "edition", "doc"] },
  draft: { run: cmdDraft, opts: ["data", "edition", "doc", "out"] },
  write: { run: cmdWrite, opts: ["data", "edition", "doc", "add", "version", "no-base"] },
  shot: { run: cmdShot, opts: ["data", "add", "out"] },
  ask: { run: cmdAsk, opts: ["data", "edition", "doc", "out", "open"] },
  fetch: { run: cmdFetch, opts: ["base", "data"] },
  build: { run: cmdBuild, opts: ["edition", "data"] },
};

async function main() {
  const argv = process.argv.slice(2);
  const name = argv[0] === undefined || argv[0] === "-h" || argv[0] === "--help" ? "help" : argv[0];
  const cmd = Object.prototype.hasOwnProperty.call(COMMANDS, name) ? COMMANDS[name] : null;
  if (!cmd) stop("모르는 명령입니다: " + name + "\n" + CMD + " help 로 명령을 확인합니다.");
  const args = parseArgs(argv.slice(1));
  for (const k of Object.keys(args.opt)) {
    if (!cmd.opts.includes(k)) stop(name + "에는 " + josa("--" + k, "을", "를") + " 쓸 수 없습니다. 쓸 수 있는 것: " + (cmd.opts.map(o => "--" + o).join(" ") || "(없음)"));
  }
  warnQuiet = !!args.opt.json || name === "check";
  // 번들 판을 받은 판 폴더에 한 번 보관해 둔다(다음 플러그인이 번들을 바꿔도 옛 판 비교 기준이 남게)
  if (["update", "info", "find", "decode", "check", "draft", "write", "ask"].includes(name)) keepBundle(dataRoot(args.opt));
  // db.json이 있으면 팀이 같이 쓰게 git에 올라가도록 unpack/.gitignore를 맞춘다(조회 명령은 저장소를 건드리지 않는다)
  if (["update", "info", "write"].includes(name)) shareDbJson();
  return (await cmd.run(args)) || 0;
}

// 직접 실행했을 때만 명령을 돈다. ddl이 import할 때는 돌지 않는다(argv[1]의 실제 경로가 이 파일일 때. Windows는 대소문자를 가리지 않는다)
const realOf = p => { try { return fs.realpathSync(p); } catch (_) { return path.resolve(p); } };
const sameFile = (a, b) => process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
if (process.argv[1] && sameFile(realOf(process.argv[1]), realOf(SCRIPT))) {
  main().then(code => { process.exitCode = code; }, e => {
    if (e instanceof Stop) { console.error(e.message); process.exitCode = e.code; return; }
    console.error("사전 명령이 실패했습니다 — " + ((e && e.stack) || e));
    process.exitCode = 1;
  });
}

// ddl(skills/ddl/assets/ddl.mjs)이 쓰는 것
export {
  Stop, stop, warn, str, nkey, josa, localDate, stamp, excelDate, colName,
  findTop, readDbJson, rulesOf, docTarget, dataRoot, shareDbJson, keepBundle,
  loadDict, findOne, ruleFind, compose, candsOf, dbKind, verGe, DB_SINCE, isPersonal, parseSource,
  openBook, parseRows, cellText, cellXml, rowOpen, replaceSheetData, setDimension, setCells, fixNames,
  dropCalcChain, touchCore, lockCheck, saveBook, bumpVersion, cmdShot, cmdAsk,
};
