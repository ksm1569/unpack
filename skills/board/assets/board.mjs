#!/usr/bin/env node
// 작업판 명령 — AI가 카드 상태를 바꿀 때 쓴다. 사람은 같은 폴더의 board.html에서 버튼을 누른다.
// 이 파일은 작업판 폴더 안에 있고, 그 폴더의 board.json · tasks/ · locks/ · reports/만 고친다.
// specs/<ID>/spec.md(카드 명세)는 AI가 쓰고, 이 명령은 읽어서 카드에 잇는다(spec <ID> --save).
// 규칙: AI는 '확인 대기'까지만 올린다. '완료'는 사람이 누르거나, 커밋 허락 뒤 push가 확인되면 sync가 바꾼다.
// Node 18 이상이면 따로 설치할 것 없이 돈다. 사용법: node board.mjs help

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import http from "node:http";

const SCRIPT = fileURLToPath(import.meta.url);
const DIR = path.dirname(SCRIPT);
const TASKS = path.join(DIR, "tasks");
const LOCKS = path.join(DIR, "locks");
const REPORTS = path.join(DIR, "reports");
const SPECS = path.join(DIR, "specs");
const CMD = 'node "' + SCRIPT.replace(/\\/g, "/") + '"';
const STATUS = { todo: "할 일", doing: "진행 중", review: "확인 대기", done: "완료" };
const CAND_FLAG = "push된 커밋 있음 — 완료 후보";
const WAIT_SEC = 540;      // 도구 한 번의 시간 제한(보통 10분) 안에 끝나게
const POLL_MS = 2000;
const SYNC_MS = 30000;     // wait 중 push를 확인하는 간격
const BOOL = new Set(["take", "json", "quiet", "force", "undo", "save"]);

let dirty = false;         // 이번 실행에서 카드를 고쳤으면 끝날 때 board.html 스냅숏을 새로 넣는다

class Stop extends Error {
  constructor(message, code) { super(message); this.code = code || 1; }
}
const stop = (message, code) => { throw new Stop(message, code); };
const warn = message => console.error("주의: " + message);
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const pause = ms => new Promise(r => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();
const byId = (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true });
const label = s => STATUS[s] || s || "";
const joinOf = (xs, sep) => xs.filter(x => x !== undefined && x !== null && x !== "").join(sep === undefined ? " " : sep);

function fmtAt(at) {
  const d = new Date(at);
  if (!at || isNaN(d)) return String(at || "");
  const p = n => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
}

// 터미널에서 한글은 두 칸을 차지한다
const isWide = ch => /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(ch);
const width = s => Array.from(String(s)).reduce((w, ch) => w + (isWide(ch) ? 2 : 1), 0);
const pad = (s, n) => String(s) + " ".repeat(Math.max(0, n - width(s)));

// 받침이 있으면 a(을 · 은 · 이), 없으면 b(를 · 는 · 가). 숫자는 읽는 소리로 가른다
function pick(word, a, b) {
  const ch = String(word).trim().slice(-1);
  const code = ch.charCodeAt(0) - 0xac00;
  if (code >= 0 && code <= 11171) return code % 28 ? a : b;
  if (/[013678]/.test(ch)) return a;
  if (/[2459]/.test(ch)) return b;
  return a + "(" + b + ")";
}
const idp = (id, a, b) => id + pick(id, a || "은", b || "는");

const qText = q => typeof q === "string" ? q : String((q && (q.q ?? q.text ?? q.question)) ?? "");
const qAns = q => !q || typeof q === "string" ? "" : String((q.a ?? q.answer) ?? "");
const itemText = x => typeof x === "string" ? x : String((x && (x.text ?? x.name ?? x.title)) ?? "");
const itemDone = x => !!(x && typeof x === "object" && (x.done === true || x.status === "done" || x.pass === true));

// 인자: 앞은 위치 인자, --이름 값(여러 번 쓰면 여러 개), --take 같은 켜기 옵션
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
const many = (opt, k) => (opt[k] || []).map(String).filter(s => s.trim());

// ── 파일 ─────────────────────────────────────────────
const readText = p => fs.readFileSync(p, "utf8").replace(/^\uFEFF/, "");
function readJson(p) {
  for (let i = 0; ; i++) {
    try {
      const raw = readText(p);
      return { raw, data: JSON.parse(raw) };
    } catch (e) {
      if (e.code === "ENOENT" || i >= 5) throw e;
      sleep(80);   // 다른 쪽이 쓰는 중이면 잠깐 뒤 다시 읽는다
    }
  }
}
function readBoard() {
  if (!fs.existsSync(path.join(DIR, "board.json")) || !fs.existsSync(TASKS)) {
    stop("작업판 폴더가 아닙니다: " + DIR + "\nboard.json과 tasks 폴더가 있는 작업판 폴더의 board.mjs를 실행합니다.");
  }
  return readJson(path.join(DIR, "board.json")).data;
}
const cardPath = id => path.join(TASKS, id + ".json");
const readCard = id => readJson(cardPath(id)).data;
function allCards() {
  const out = [];
  for (const n of fs.readdirSync(TASKS)) {
    if (!n.endsWith(".json")) continue;
    try { out.push(readJson(path.join(TASKS, n)).data); }
    catch (e) { warn("tasks/" + n + "을 읽지 못해 건너뜁니다 — " + e.message); }
  }
  return out.sort((a, b) => byId(a.id, b.id));
}
// C2-10 · c2-10 · 2-10(WBS 번호) 모두 받는다
function resolveId(input) {
  const want = String(input || "").trim();
  if (!want) stop("카드 ID를 적습니다. 예: " + CMD + " show C2-10");
  const names = fs.readdirSync(TASKS).filter(n => n.endsWith(".json")).map(n => n.slice(0, -5));
  if (names.includes(want)) return want;
  const ci = names.filter(n => n.toLowerCase() === want.toLowerCase());
  if (ci.length === 1) return ci[0];
  const byNo = allCards().filter(c => c.wbs && String(c.wbs.no) === want);
  if (byNo.length === 1) return byNo[0].id;
  if (byNo.length > 1) stop("WBS 번호 " + want + "에 카드가 여럿입니다: " + byNo.map(c => c.id).join(", ") + ". 카드 ID로 적습니다.");
  stop("카드 " + want + pick(want, "을", "를") + " 찾지 못했습니다. " + CMD + " list 로 ID를 확인합니다.");
}

// 임시 파일에 쓰고 이름을 바꿔 끼운다 — 읽는 쪽이 반쯤 쓴 파일을 보지 않게
// still(): 바꿔 끼우기 직전마다 원본이 읽었을 때 그대로인지 본다. 아니면 쓰지 않고 false
function writeAtomic(p, text, still) {
  const tmp = p + "." + process.pid + "." + Math.random().toString(36).slice(2, 8) + ".tmp";
  fs.writeFileSync(tmp, text);
  for (let i = 0; ; i++) {
    if (still && !still()) { try { fs.unlinkSync(tmp); } catch (_) { /* .tmp는 화면이 무시한다 */ } return false; }
    try { fs.renameSync(tmp, p); return true; }
    catch (e) {
      // Windows에서 브라우저가 그 파일을 읽는 순간이면 잠깐 막힌다
      if (i < 20 && ["EPERM", "EBUSY", "EACCES"].includes(e.code)) { sleep(50 + i * 25); continue; }
      try { fs.unlinkSync(tmp); } catch (_) { /* 지우지 못한 임시 파일은 .tmp라 화면이 무시한다 */ }
      throw e;
    }
  }
}

// 카드 한 장 고치기. 읽은 내용이 쓰기 직전까지 그대로일 때만 쓰고, 아니면 새로 읽어 다시 한다.
// mutate가 null을 돌려주면 바꿀 것이 없다는 뜻이다. 쓰면 rev를 올리고 이력을 남긴다.
function update(id, by, mutate) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const { raw, data: card } = readJson(cardPath(id));
    const next = JSON.parse(raw);
    const r = mutate(next, card);
    if (!r) return { card, changed: false };
    next.rev = (Number(card.rev) || 0) + 1;
    if (!Array.isArray(next.history)) next.history = [];
    next.history.push({ at: nowIso(), by, from: card.status, to: next.status, note: r.note || "" });
    const still = () => { try { return readText(cardPath(id)) === raw; } catch (_) { return false; } };
    if (!writeAtomic(cardPath(id), JSON.stringify(next, null, 2), still)) { sleep(40 + Math.floor(Math.random() * 160)); continue; }
    dirty = true;
    return { card: next, before: card, changed: true };
  }
  stop("카드 " + id + "가 다른 곳에서 계속 바뀌어 저장하지 못했습니다. 잠시 뒤 다시 실행합니다.");
}

// ── 잠금: 카드 하나를 AI 하나만 맡게 ─────────────────
const lockPath = id => path.join(LOCKS, id + ".lock");
function readLock(id) {
  if (!fs.existsSync(lockPath(id))) return null;
  try { return JSON.parse(readText(lockPath(id))); } catch (_) { return { by: "?", at: "" }; }
}
const samePlace = (a, b) => !!a && !!b && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const lockText = lk => joinOf([lk.by, lk.branch, lk.cwd, lk.at ? fmtAt(lk.at) + "부터" : ""], " · ");
function takeLock(id, who) {
  fs.mkdirSync(LOCKS, { recursive: true });
  const body = JSON.stringify({ id, by: who.name, at: nowIso(), cwd: who.cwd, branch: who.branch, pid: process.pid }, null, 2);
  const tmp = lockPath(id) + "." + process.pid + ".tmp";
  try {
    // 내용을 다 쓴 임시 파일을 잠금 이름으로 잇는다 — 이미 있으면 실패하고(둘이 동시에 잡아도 하나만), 빈 잠금이 남지 않는다
    fs.writeFileSync(tmp, body);
    try { fs.linkSync(tmp, lockPath(id)); }
    catch (e) {
      if (e.code === "EEXIST") throw e;
      const fd = fs.openSync(lockPath(id), "wx");   // 링크를 못 만드는 드라이브면 배타 생성으로
      fs.writeSync(fd, body);
      fs.closeSync(fd);
    }
    return { ok: true, resumed: false };
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    const lock = readLock(id);
    return { ok: !!lock && samePlace(lock.cwd, who.cwd), resumed: true, lock };
  } finally {
    try { fs.unlinkSync(tmp); } catch (_) { /* 없으면 그만 */ }
  }
}
const dropLock = id => { try { fs.unlinkSync(lockPath(id)); return true; } catch (_) { return false; } };

// ── 명세: specs/<ID>/spec.md 한 장(+ 같은 폴더의 캡처) ─────────────
// 저장(spec --save) 때 본 자료(프로토타입 판 · 명세에 이름이 나온 refs 파일)를 적어 두고, 그 뒤 바뀌면 '명세 낡음'을 붙인다
const specFile = id => path.join(SPECS, id, "spec.md");
const SPEC_STALE = /^명세 낡음/;
const SPEC_HEADS = ["요약", "화면", "동작 규칙", "DB", "다시 쓸 코드", "정할 것", "물을 것", "단계", "완료 기준", "출처"];
const SPEC_NEED = ["요약", "단계", "완료 기준"];
// 글 파일은 BOM을 떼고 줄바꿈(CRLF)을 LF로 맞춘 뒤 잰다 — git 설정 따라 줄바꿈만 바뀐 것은 바뀐 것으로 치지 않는다
const TEXT_EXT = new Set([".sql", ".md", ".txt", ".csv", ".json", ".html", ".js", ".xml"]);
const hashes = new Map();
// 파일 해시. 없으면 "", 있는데 못 읽으면 null
function fileHash(p) {
  if (!hashes.has(p)) {
    let h;
    try {
      const buf = fs.readFileSync(p), sum = crypto.createHash("sha1");
      if (TEXT_EXT.has(path.extname(p).toLowerCase())) sum.update(buf.toString("latin1").replace(/^\xEF\xBB\xBF/, "").replace(/\r\n/g, "\n"), "latin1");
      else sum.update(buf);
      h = sum.digest("hex").slice(0, 12);
    } catch (e) { h = e.code === "ENOENT" || e.code === "ENOTDIR" ? "" : null; }
    hashes.set(p, h);
  }
  return hashes.get(p);
}
function refsNow(board) {
  return (board.refs || []).filter(r => r && r.path).map(r => ({ kind: r.kind || "", label: r.label || path.basename(r.path), path: r.path, hash: fileHash(r.path) }));
}
// 명세를 저장한 뒤 프로토타입 판이나 명세에 적어 둔 자료가 바뀌었으면 그 까닭들. 자료를 못 읽어 모르면 null
// 판에 새로 생긴 자료는 까닭이 아니다(명세가 보지 않은 것이다)
function specStale(c, board) {
  const s = c.spec;
  if (!s) return [];
  const out = [], bp = board.prototype && board.prototype.version;
  if (bp && s.prototype && s.prototype !== bp) out.push("프로토타입 새 판 " + bp + "(명세는 " + s.prototype + ")");
  if (bp && !s.prototype) out.push("프로토타입 판 " + bp + " 생김");
  const had = s.refs || [], now = board.refs || [];
  for (const o of had) {
    const name = o.label || path.basename(o.path);
    if (now.some(r => samePlace(r.path, o.path))) {
      const h = fileHash(o.path);
      if (h === null) return null;
      if (h !== o.hash) out.push(name + (h ? " 바뀜" : " 없음"));
      continue;
    }
    // 판에서 경로가 바뀌었으면 같은 kind의 새 파일이 하나뿐일 때만 그 파일과 견준다(내용이 같으면 이름만 바뀐 것)
    const fresh = now.filter(r => (r.kind || "") === (o.kind || "") && !had.some(x => samePlace(x.path, r.path)));
    if (fresh.length !== 1) { out.push(name + " 판에서 빠짐"); continue; }
    const h = fileHash(fresh[0].path);
    if (h === null) return null;
    if (h !== o.hash) out.push(path.basename(o.path) + " → " + (fresh[0].label || path.basename(fresh[0].path)));
  }
  return out;
}
// 보여 줄 낡은 까닭. 완료된 카드는 없고, 자료를 못 읽어 모르면 카드에 붙은 표시대로
function staleOf(c, board) {
  if (c.status === "done") return [];
  const why = specStale(c, board);
  if (why) return why;
  const f = (c.flags || []).find(x => SPEC_STALE.test(x));
  return f ? [f.replace(/^명세 낡음\s*—?\s*/, "")] : [];
}
// 명세가 낡았으면 카드에 표시를 붙이고, 다시 맞으면 지운다. 완료된 카드는 지우기만 한다. 화면(board.html)은 이 표시로 안다
// 점검이 실패해도 부른 일(sync · watch · start · spec)은 이어 간다
function markSpecs(only) {
  const changes = [];
  try {
    hashes.clear();
    const board = readBoard();
    for (const c of allCards()) {
      if ((only && c.id !== only) || !(c.spec || (c.flags || []).some(f => SPEC_STALE.test(f)))) continue;
      try {
        const res = update(c.id, "점검", card => {
          const why = card.spec && card.status !== "done" ? specStale(card, board) : [];
          if (!why) return null;   // 자료를 못 읽었으면 이번에는 표시를 그대로 둔다
          const flag = why.length ? "명세 낡음 — " + why.join(" · ") : null;
          const flags = (card.flags || []).filter(f => !SPEC_STALE.test(f)).concat(flag ? [flag] : []);
          if (JSON.stringify(flags) === JSON.stringify(card.flags || [])) return null;
          card.flags = flags;
          return { note: flag || "명세 낡음 표시 지움 — " + (card.status === "done" ? "완료된 카드" : "자료가 명세 때와 같음") };
        });
        if (res.changed) changes.push({ id: c.id, note: res.card.history[res.card.history.length - 1].note });
      } catch (e) {
        warn(c.id + " 명세 낡음 점검을 건너뜁니다 — " + ((e && e.message) || e));
      }
    }
  } catch (e) {
    warn("명세 낡음 점검을 건너뜁니다 — " + ((e && e.message) || e));
  }
  return changes;
}

// ── git ──────────────────────────────────────────────
function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 512 * 1024 * 1024, windowsHide: true });
}
function gitSoft(args, cwd) {
  try { return git(args, cwd).trim(); } catch (_) { return null; }
}
// 누가 부르는지: 작업 폴더(worktree 꼭대기)로 가른다. 가지 이름은 바뀔 수 있어 이름표로만 쓴다
function me(opt) {
  const here = process.cwd();
  const top = gitSoft(["rev-parse", "--show-toplevel"], here);
  const branch = gitSoft(["rev-parse", "--abbrev-ref", "HEAD"], here) || "";
  const name = one(opt, "as") || process.env.BOARD_AGENT || (branch && branch !== "HEAD" ? "AI(" + branch + ")" : "AI");
  return { name: String(name), cwd: top ? path.resolve(top) : here, branch };
}
function repoDir(board) {
  if (board.repo) return path.resolve(DIR, board.repo);
  const guess = path.resolve(DIR, "..", "..");   // 보통 <저장소>/unpack/board
  return fs.existsSync(path.join(guess, ".git")) ? guess : null;
}
function pushRefOf(board, repo) {
  if (board.pushRef) return board.pushRef;
  const head = gitSoft(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], repo);
  if (head) return head;
  for (const r of ["origin/main", "origin/master"]) if (gitSoft(["rev-parse", "--verify", "--quiet", r], repo)) return r;
  return null;
}
// 커밋 메시지에 넣을 표시: WBS 번호가 판 안에서 하나뿐이면 (2-10), 아니면 (C2-10)
function commitRef(c, all) {
  const no = c.wbs && c.wbs.no;
  if (no && all.filter(x => x.wbs && x.wbs.no === no).length === 1) return "(" + no + ")";
  return "(" + c.id + ")";
}

// 커밋 메시지의 카드 ID · WBS 번호로 카드마다 커밋을 잇고, push 여부를 적는다.
// 커밋 허락(approval) 뒤에 만든 커밋이 push되면 그 카드는 완료로 바꾼다.
function syncCards(o) {
  const only = o && o.only;
  const board = readBoard();
  const repo = repoDir(board);
  if (!repo || !fs.existsSync(repo)) stop('git 저장소를 찾지 못했습니다. board.json의 "repo"에 저장소 경로를 적습니다.');
  const pushRef = pushRefOf(board, repo);
  const log = git(["log", "--branches", "--remotes", "--no-merges", "--format=%H%x1f%aI%x1f%cI%x1f%s"], repo);
  const pushedSet = new Set(pushRef ? git(["rev-list", pushRef], repo).split(/\r?\n/) : []);
  const commits = log.split(/\r?\n/).filter(Boolean).map(line => {
    const [full, authored, committed, subject] = line.split("\x1f");
    return { full, authored, committed, subject: subject || "", pushed: pushedSet.has(full) };
  });
  const cards = allCards();
  // 표시 하나가 카드 하나만 가리킬 때만 쓴다(단계가 달라 같은 WBS 번호가 둘이면 ID로만)
  const owners = new Map();
  for (const c of cards) {
    for (const r of new Set([c.id, c.wbs && c.wbs.no].filter(Boolean).map(String))) owners.set(r, (owners.get(r) || []).concat(c.id));
  }
  const matchers = [];
  for (const [r, ids] of owners) {
    if (ids.length !== 1) continue;
    const esc = r.replace(/[.*+?^(){}$|[\]\\]/g, "\\$&");
    matchers.push({ id: ids[0], re: new RegExp("(?<![\\p{L}\\p{N}_-])" + esc + "(?![\\p{L}\\p{N}_-])", "u") });
  }
  const found = new Map(cards.map(c => [c.id, new Map()]));
  for (const cm of commits) {
    for (const m of matchers) {
      if (!m.re.test(cm.subject)) continue;
      // 리베이스 · 체리픽으로 해시만 바뀐 같은 커밋은 하나로 친다(push된 쪽을 남긴다)
      const key = cm.authored + "\x1f" + cm.subject, have = found.get(m.id).get(key);
      if (!have || (!have.pushed && cm.pushed)) found.get(m.id).set(key, cm);
    }
  }
  const changes = [];
  for (const c of cards) {
    if (only && c.id !== only) continue;
    const list = Array.from(found.get(c.id).values())
      .sort((a, b) => new Date(a.authored) - new Date(b.authored))
      .map(x => ({ hash: x.full.slice(0, 7), full: x.full, subject: x.subject, at: x.authored, pushed: x.pushed }));
    let landed = null;
    const res = update(c.id, "git", card => {
      const key = xs => JSON.stringify((xs || []).map(x => [String(x.full || x.hash || "").slice(0, 7), !!x.pushed]));
      // 다시 연 카드는 다시 연 뒤의 커밋만 '완료 후보' 판단에 쓴다
      const reopen = (card.history || []).filter(h => h.from === "done" && h.to === "doing").pop();
      const live = reopen ? list.filter(x => new Date(x.at) >= new Date(reopen.at)) : list;
      const pushed = live.length > 0 && live.every(x => x.pushed);
      // 커밋 허락 뒤에 만든 커밋(작성 시각 기준)이 있고, 그것이 모두 push됐을 때만 완료
      const approvedAt = card.status === "review" && card.approval ? new Date(card.approval.at) : null;
      const afterOk = approvedAt ? list.filter(x => new Date(x.at) >= approvedAt) : [];
      landed = afterOk.length && afterOk.every(x => x.pushed) ? afterOk[afterOk.length - 1] : null;
      const flags = (card.flags || []).filter(f => f !== CAND_FLAG);
      if (pushed && card.status !== "done" && !landed) flags.push(CAND_FLAG);
      const same = key(card.commits) === key(list) && JSON.stringify(flags) === JSON.stringify(card.flags || [])
        && card.pushed === pushed && (card.commits || []).every(x => x.full);
      if (same && !landed) return null;
      const short = x => String(x.full || x.hash || "").slice(0, 7);
      const before = new Map((card.commits || []).map(x => [short(x), x]));
      const added = list.filter(x => !before.has(x.hash));
      const nowPushed = list.filter(x => x.pushed && before.has(x.hash) && !before.get(x.hash).pushed);
      card.commits = list;
      card.pushed = pushed;
      card.flags = flags;
      const notes = [];
      if (added.length) notes.push("커밋 연결 " + added.map(x => x.hash).join(", "));
      if (nowPushed.length) notes.push("push 확인 " + nowPushed.map(x => x.hash).join(", "));
      if (landed) {
        card.status = "done";
        notes.push("커밋 허락 뒤 push 확인 · " + landed.hash + " " + landed.subject);
      }
      return { note: notes.join(" · ") || "git 기록 맞춤" };
    });
    if (!res.changed) continue;
    if (res.card.status === "done") dropLock(c.id);
    changes.push({ id: c.id, note: res.card.history[res.card.history.length - 1].note, done: res.card.status === "done" && res.before.status !== "done" });
  }
  return { repo, pushRef, total: commits.length, changes };
}

// board.html 안의 스냅숏을 지금 카드로 바꿔 넣는다(폴더를 연결하지 않고 열어도 최신으로 보이게)
function refreshSnapshot() {
  const html = path.join(DIR, "board.html");
  if (!fs.existsSync(html)) return;
  try {
    const board = readJson(path.join(DIR, "board.json")).data, cards = allCards(), specs = {};
    for (const c of cards) {
      if (!c.spec) continue;
      try { specs[c.id] = readText(specFile(c.id)); } catch (_) { /* 지운 명세는 빼고 넣는다 */ }
    }
    const json = JSON.stringify({ takenAt: nowIso(), board, cards, specs }).replace(/</g, "\\u003c");
    const text = readText(html);
    const slot = /(<script type="application\/json" id="snapshot">)[\s\S]*?(<\/script>)/;
    if (!slot.test(text)) return;
    writeAtomic(html, text.replace(slot, (m, a, b) => a + json + b));
  } catch (e) {
    warn("board.html 스냅숏을 새로 넣지 못했습니다(카드 파일은 저장됨) — " + e.message);
  }
}

// ── 보여 주기 ─────────────────────────────────────────
function lastReturn(c) {
  // 진행 중으로 돌아온 마지막 이유(반려 · 다시 열기)
  const h = (c.history || []).slice().reverse().find(x => x.to === "doing" && x.from && x.from !== "doing");
  if (!h || (h.from !== "review" && h.from !== "done")) return null;
  return { kind: h.from === "review" ? "반려" : "다시 열기", note: h.note || "", at: h.at, by: h.by };
}
function cardLines(c, board, all) {
  const L = [], w = c.wbs || {}, sc = c.screen, pr = c.prototype;
  L.push(c.id + "  " + (c.title || ""));
  let st = "상태 " + label(c.status);
  if (c.status === "review") st += c.approval ? " · 커밋 허락됨(" + fmtAt(c.approval.at) + ")" : " · 사람 확인 기다림";
  L.push(st + " · 담당 " + (c.assignee || "-") + " · rev " + c.rev);
  const lock = readLock(c.id);
  if (lock) L.push("잠금 " + lockText(lock));
  if (w.no || w.name) {
    L.push("WBS " + joinOf([w.no, w.name]) + (w.group ? " (" + w.group + ")" : "")
      + (w.start || w.end ? " · " + (w.start || "?") + " ~ " + (w.end || "") : ""));
  }
  if (sc) {
    L.push("화면 " + joinOf([sc.programId, sc.name]) + (sc.match ? " [짝 " + sc.match + "]" : ""));
    if (sc.url) L.push("  주소 " + sc.url);
    if (sc.view) L.push("  뷰 파일 " + sc.view);
    if (sc.func) L.push("  기능 " + sc.func);
    for (const s of sc.subs || []) L.push("  딸린 화면 " + joinOf([s.programId, s.name]));
  }
  if (pr) {
    const where = pr.goSys !== undefined && pr.goSys !== null ? "goSys(" + pr.goSys + ")" : pr.route || "";
    L.push("프로토타입 " + joinOf([pr.role, pr.menu], " › ") + (where ? " · " + where : "") + (pr.match ? " [짝 " + pr.match + "]" : ""));
    if (pr.desc) L.push("  설명 " + pr.desc);
    if (pr.version || pr.source) L.push("  출처 " + joinOf([pr.version, pr.source], " · "));
    // 판이 정해 둔 프로토타입(절대 경로)만 연다 — worktree의 상대 경로는 브랜치를 딴 때의 옛 판일 수 있다
    const bp = board.prototype;
    if (bp && bp.dir) {
      L.push("  열기 " + path.join(bp.dir, bp.entry || "") + (where ? " → " + where : "") + " · 판 " + bp.version);
      if (pr.version && pr.version !== bp.version) L.push("  주의: 이 짝은 " + pr.version + " 기준입니다. 지금 판은 " + bp.version + " — 새 판에서 화면을 다시 확인합니다");
    }
  } else if (board.prototype && board.prototype.dir) {
    L.push("프로토타입 짝 없음 · 판 " + board.prototype.version + " · " + path.join(board.prototype.dir, board.prototype.entry || "") + " 에서 직접 찾는다");
  }
  if (c.spec) {
    const stale = staleOf(c, board);
    L.push("명세 " + specFile(c.id) + " · " + joinOf([fmtAt(c.spec.at), c.spec.prototype ? "판 " + c.spec.prototype : "", "rev " + (c.spec.rev || 1)], " · ")
      + (stale.length ? "\n  낡음: " + stale.join(" · ") : ""));
    for (const s of c.spec.summary || []) L.push("  - " + s);
  } else if (c.status !== "done") L.push("명세 없음 — 쓰려면 " + CMD + " spec " + c.id);
  const mates = (c.bundle && c.bundle.with) || [];
  if (mates.length) {
    L.push("묶음 " + mates.map(id => {
      const m = all.find(x => x.id === id), lk = readLock(id);
      return id + (m ? "(" + label(m.status) + (lk ? " · " + lk.by : "") + ")" : "");
    }).join(", "));
    if ((c.bundle.why || []).length) L.push("  " + c.bundle.why.join(" · "));
  }
  if ((c.after || []).length) L.push("먼저 끝나야 하는 카드 " + c.after.join(", "));
  if ((c.hints || []).length) { L.push("힌트"); for (const h of c.hints) L.push("  - " + h); }
  const cr = c.criteria || [], sg = c.stages || [];
  if (cr.length) { L.push("완료 기준"); for (const x of cr) L.push("  " + (itemDone(x) ? "[x] " : "[ ] ") + itemText(x)); }
  if (sg.length) {
    L.push("단계 " + sg.filter(itemDone).length + "/" + sg.length);
    sg.forEach((x, i) => L.push("  " + (i + 1) + ". " + (itemDone(x) ? "[x] " : "[ ] ") + itemText(x)));
  }
  if (!cr.length && !sg.length && c.status !== "done") L.push("완료 기준 · 단계 아직 없음 — 명세를 저장하면(spec --save) 채워지고, 아니면 착수 때 plan으로 적는다");
  const back = c.status === "doing" ? lastReturn(c) : null;
  if (back) L.push(back.kind + " 메모 " + (back.note || "(없음)") + " · " + joinOf([back.by, fmtAt(back.at)], " · "));
  const qs = c.questions || [];
  if (qs.length) {
    L.push("질문");
    for (const q of qs) L.push("  - " + qText(q) + (qAns(q) ? "\n    답: " + qAns(q) : " (답 없음)"));
  }
  const ev = c.evidence || [];
  if (ev.length) {
    L.push("근거");
    for (const x of ev) L.push("  - " + (typeof x === "string" ? x : joinOf([x.kind, x.text || x.title, x.path], " · ")));
  }
  const cm = c.commits || [];
  if (cm.length) {
    L.push("커밋");
    for (const x of cm) L.push("  " + x.hash + " " + (x.pushed ? "[push됨] " : "[push 안 됨] ") + x.subject);
  }
  const bpx = board.prototype && board.prototype.dir ? board.prototype : null;
  const src = (board.sources || []).filter(s => !(bpx && s.kind === "prototype"));
  if (src.length || board.repo || bpx) {
    L.push("자료");
    if (board.repo) L.push("  저장소 " + board.repo);
    if (bpx) L.push("  prototype " + bpx.version + " · " + path.join(bpx.dir, bpx.entry || "") + " (이 판만 본다)");
    for (const s of src) L.push("  " + joinOf([s.kind, s.where], " "));
  }
  const hi = (c.history || []).slice(-5);
  if (hi.length) {
    L.push("최근 이력");
    for (const h of hi) {
      L.push("  " + fmtAt(h.at) + " " + (h.by || "") + " " + (h.from && h.from !== h.to ? label(h.from) + " → " : "→ ")
        + label(h.to) + (h.note || h.why ? " · " + (h.note || h.why) : ""));
    }
  }
  return L;
}
function nextSteps(c, all, board) {
  const id = c.id, ref = commitRef(c, all), S = [];
  const stale = staleOf(c, board || readBoard()), open = (c.questions || []).filter(q => !qAns(q)).length;
  if (c.status === "todo") {
    if (!c.spec) S.push("명세를 쓰려면(착수 점검): " + CMD + " spec " + id);
    else if (stale.length) S.push("명세가 낡았다(" + stale.join(" · ") + ") — 고치려면: " + CMD + " spec " + id);
    S.push("맡으려면: " + CMD + " start " + id);
  }
  if (c.status === "doing") {
    if (c.spec) {
      S.push("명세부터 끝까지 읽는다: " + specFile(id) + " — 화면 · 규칙 · DB · 정할 것은 명세대로 하고, 명세와 다른 것을 찾으면 ask로 묻는다");
      S.push("질문의 답이 명세와 다르면 답이 우선이다 — 명세를 답대로 고치고 " + CMD + " spec " + id + " --save");
      if (stale.length) S.push("명세가 낡았다(" + stale.join(" · ") + ") — 바뀐 곳을 확인해 명세를 고치고 " + CMD + " spec " + id + " --save");
    } else {
      S.push("명세가 없다 — 화면 · DB가 걸린 일이면 " + CMD + " spec " + id + " 순서로 명세부터 쓰고 저장한 뒤 ask로 확인을 받는다. 작은 일이면 plan만 적는다");
    }
    if (open) S.push("답 없는 질문 " + open + "개 — 그 부분은 " + CMD + " wait " + id + " 로 답을 받은 뒤 한다");
    const back = lastReturn(c);
    if (back) S.push(back.kind + " 메모를 보고 고친 뒤 다시 확인 대기로 올린다");
    if ((c.flags || []).some(f => /^프로토타입 새 판 /.test(f))) S.push("프로토타입 새 판이 들어왔다 — 위 '열기' 경로의 새 판에서 바뀐 점을 보고 " + CMD + " plan " + id + ' --criteria "…" --stage "…" 로 다시 적는다(표시가 지워진다)');
    if (c.prototype) S.push("프로토타입은 위 '열기' 경로의 판만 연다 — 같은 곳의 다른 판 폴더나 다른 html은 보지 않는다");
    if (!(c.criteria || []).length) S.push("프로토타입 · 화면 정보를 보고 완료 기준과 단계를 적는다: " + CMD + " plan " + id + ' --criteria "…" --stage "…"');
    if ((c.stages || []).length) S.push("단계를 마칠 때마다: " + CMD + " step " + id + " <번호>");
    S.push("막히면 사람에게 묻는다: " + CMD + " ask " + id + ' "질문"  → 답은 ' + CMD + " wait " + id);
    S.push("끝나면 근거를 붙여 확인 대기로 올린다: " + CMD + " review " + id + ' --report <look 리포트.html> --test "검사 결과"');
    S.push("커밋은 아직 하지 않는다 — 사람이 확인(커밋 허락)한 뒤에 한다");
  }
  if (c.status === "review" && !c.approval) S.push("사람의 확인을 기다린다: " + CMD + " wait " + id + "  (커밋은 허락이 난 뒤에)");
  if (c.status === "review" && c.approval) {
    S.push("커밋 메시지에 " + ref + pick(ref.slice(1, -1), "을", "를") + " 넣어 커밋한 뒤: " + CMD + " sync");
    S.push("push는 사람이 하거나 시킬 때 한다. push가 확인되면 sync가 완료로 바꾼다");
  }
  if (c.status === "done") S.push("완료된 카드다. 다시 하려면 사람이 작업판에서 [다시 열기]를 누른다");
  return S;
}

// ── 명령 ─────────────────────────────────────────────
function cmdHelp() {
  console.log([
    "작업판 명령 — 사람은 board.html에서 누르고, AI는 이 명령으로 카드를 바꿉니다.",
    "작업판 폴더: " + DIR,
    "",
    "보기",
    "  list [--status todo|doing|review|done] [--json]   카드 목록",
    "  show <ID> [--json]                                카드 한 장(화면 · 프로토타입 · 힌트 · 다음 순서)",
    "  next [--take]                                     AI에게 맡긴 할 일 중 다음 것. --take면 바로 맡는다",
    "",
    "AI가 일할 때",
    "  start <ID>                                        맡는다: 잠금을 잡고 진행 중으로",
    '  plan <ID> --criteria "…" --stage "…"              완료 기준 · 단계를 적는다(옵션은 여러 번)',
    "  step <ID> <단계 번호…> [--undo]                   단계를 끝냈다고 표시한다",
    '  ask <ID> "질문"                                   사람에게 묻는다. 답은 wait로 받는다',
    '  review <ID> --report <look.html> --test "…" [--note "…"]',
    "                                                    근거를 붙여 확인 대기로 올린다",
    "  wait <ID> [--timeout 초]                          답 · 커밋 허락 · 반려를 기다린다(기본 " + WAIT_SEC + "초)",
    '  release <ID> [--why "…"]                          내려놓는다: 할 일로 돌리고 잠금을 푼다',
    "",
    "명세(착수 점검) — 맡기 전에 카드 하나를 깊게 본다",
    "  spec <ID>                                         명세 쓰는 순서 · 볼 자료 · 틀을 보여 준다",
    "  spec <ID> --save                                  specs/<ID>/spec.md를 카드에 잇는다(단계 · 완료 기준 · 질문도 채움)",
    "  proto [--port 번호] [--minutes 분]                프로토타입 판을 127.0.0.1에 띄운다(브라우저 도구가 file://을 막을 때)",
    "                                                    끝나지 않는 명령이다 — 백그라운드로 띄우고 다 보면 끈다. --minutes면 그 시간 뒤 스스로 끝난다",
    "",
    "git",
    "  sync                                              커밋 메시지의 (WBS 번호)로 카드에 커밋을 잇고 push를 확인한다",
    "  watch [--every 초]                                sync를 계속 돌린다(Ctrl+C로 멈춤)",
    "",
    "규칙",
    "  - AI는 확인 대기까지만 올린다. 완료는 사람이 누르거나, 커밋 허락 뒤 push가 확인되면 sync가 바꾼다.",
    "  - 확인 대기로 올릴 때는 근거(look 리포트, 검사 결과)를 붙인다. 리포트 파일은 작업판 reports/로 복사된다.",
    "  - 커밋은 사람이 [확인 — 커밋 허락]을 누른 뒤에 한다. 커밋 메시지에 (2-10)처럼 WBS 번호를 넣는다.",
    "  - 다른 AI가 잡은 카드는 고치지 않는다. 누가 잡았는지는 작업 폴더로 가른다.",
    "  - 이름표는 --as 또는 BOARD_AGENT로 정한다(기본: AI(가지 이름)).",
    "  - 명세는 맡기 전에 쓴다. 사람이 작업판에서 명세를 보고 질문에 답한 뒤 [AI에게 맡기기]를 누른다.",
  ].join("\n"));
  return 0;
}

function cmdList(args) {
  const want = one(args.opt, "status");
  if (want && !STATUS[want]) stop("--status에는 " + Object.keys(STATUS).join(" · ") + " 중 하나를 적습니다");
  const all = allCards(), shown = all.filter(c => !want || c.status === want);
  if (args.opt.json) { console.log(JSON.stringify(shown, null, 2)); return 0; }
  const board = readBoard();
  const count = Object.keys(STATUS).map(s => label(s) + " " + all.filter(c => c.status === s).length).join(" · ");
  console.log((board.title || "작업판") + " — 카드 " + all.length + "장 (" + count + ")");
  const idW = Math.max(4, ...shown.map(c => width(c.id))) + 2;
  for (const c of shown) {
    const lock = readLock(c.id), marks = [];
    if (lock) marks.push("잠금 " + lock.by);
    if (c.status === "review") marks.push(c.approval ? "커밋 허락됨" : "확인 기다림");
    const open = (c.questions || []).filter(q => !qAns(q)).length;
    if (open) marks.push("답 없는 질문 " + open);
    if (c.pushed && c.status !== "done") marks.push("완료 후보");
    if (c.spec) marks.push((c.flags || []).some(f => SPEC_STALE.test(f)) ? "명세 낡음" : "명세");
    console.log(pad(c.id, idW) + pad(label(c.status), 10) + pad(c.assignee || "-", 5) + (c.title || "")
      + (marks.length ? "  [" + marks.join(" · ") + "]" : ""));
  }
  if (!shown.length) console.log("(없음)");
  return 0;
}

function cmdShow(args) {
  const id = resolveId(args.pos[0]);
  const c = readCard(id);
  if (args.opt.json) { console.log(JSON.stringify(c, null, 2)); return 0; }
  const all = allCards(), board = readBoard();
  console.log(cardLines(c, board, all).join("\n"));
  const steps = nextSteps(c, all, board);
  if (steps.length) console.log("\n다음\n" + steps.map(s => "  - " + s).join("\n"));
  return 0;
}

// 맡기: 잠금을 먼저 잡고(배타 생성) 카드를 진행 중으로 바꾼다. soft면 실패를 조용히 null로
function begin(id, who, soft) {
  const cur = readCard(id);
  if (cur.status === "review") {
    if (soft) return null;
    stop(idp(id) + " 확인 대기입니다. 사람이 반려하면 진행 중으로 돌아옵니다 — " + CMD + " wait " + id);
  }
  if (cur.status === "done") {
    if (soft) return null;
    stop(idp(id) + " 완료된 카드입니다. 다시 하려면 사람이 작업판에서 [다시 열기]를 누릅니다.");
  }
  const lk = takeLock(id, who);
  if (!lk.ok) {
    if (soft) return null;
    stop(idp(id) + " 다른 AI가 맡고 있습니다 — " + lockText(lk.lock || { by: "?" })
      + "\n다른 카드를 고릅니다. 잠금이 잘못 남았다면 사람이 할 일로 되돌리거나 " + CMD + " release " + id + " --force 로 풉니다.");
  }
  let res;
  try {
    res = update(id, who.name, card => {
      if (card.status === "review" || card.status === "done") stop(idp(id) + " 방금 " + label(card.status) + "(으)로 바뀌었습니다");
      if (card.status === "doing" && lk.resumed && card.agent && samePlace(card.agent.cwd, who.cwd)) return null;
      card.status = "doing";
      card.assignee = "AI";
      card.agent = { name: who.name, cwd: who.cwd, branch: who.branch, at: nowIso() };
      return { note: "맡음 · " + joinOf([who.branch, who.cwd], " · ") };
    });
  } catch (e) {
    if (!lk.resumed) dropLock(id);   // 새로 잡은 잠금이면 되돌린다
    if (soft && e instanceof Stop) return null;
    throw e;
  }
  return { id, resumed: !res.changed };
}
function printStarted(r) {
  markSpecs(r.id);
  const all = allCards(), c = readCard(r.id), board = readBoard();
  console.log(r.resumed ? r.id + " — 이미 맡고 있던 카드입니다. 이어서 합니다." : r.id + pick(r.id, "을", "를") + " 맡았습니다(진행 중).");
  const pending = (c.after || []).filter(d => { const x = all.find(y => y.id === d); return !x || x.status !== "done"; });
  if (pending.length) warn("먼저 끝나야 하는 카드가 아직입니다: " + pending.join(", "));
  console.log("\n" + cardLines(c, board, all).join("\n"));
  console.log("\n순서\n" + nextSteps(c, all, board).map(s => "  - " + s).join("\n"));
  console.log("  - 완료는 사람이 확인한 뒤 바꾼다. AI는 완료로 옮기지 않는다");
}
function cmdStart(args) {
  const id = resolveId(args.pos[0]);
  printStarted(begin(id, me(args.opt), false));
  return 0;
}

function cmdNext(args) {
  const all = allCards(), who = me(args.opt);
  const index = new Map(all.map(c => [c.id, c]));
  const locks = new Map(all.map(c => [c.id, readLock(c.id)]));
  // 다른 AI가 하는 카드와 묶인 카드는 피하고, 내가 하는 카드와 묶인 카드를 먼저 고른다
  const busy = new Set(), mine = new Set();
  for (const c of all) {
    const lk = locks.get(c.id);
    if (!lk) continue;
    for (const w of (c.bundle && c.bundle.with) || []) (samePlace(lk.cwd, who.cwd) ? mine : busy).add(w);
  }
  const due = c => String((c.wbs && c.wbs.end) || "9999");
  const ready = all.filter(c => c.status === "todo" && c.assignee === "AI" && !locks.get(c.id) && !busy.has(c.id)
      && (c.after || []).every(d => !index.get(d) || index.get(d).status === "done"))
    .sort((a, b) => (mine.has(b.id) - mine.has(a.id)) || due(a).localeCompare(due(b)) || byId(a.id, b.id));
  if (!ready.length) {
    const waiting = all.filter(c => c.status === "todo" && c.assignee === "AI").length;
    console.log("지금 맡을 수 있는 AI 카드가 없습니다. " + (waiting
      ? "AI에게 맡긴 할 일 " + waiting + "장은 잠겼거나, 먼저 끝나야 할 카드가 남았거나, 다른 AI가 같은 묶음을 하고 있습니다."
      : "사람이 작업판에서 카드를 열고 [AI에게 맡기기]를 누르면 여기 잡힙니다."));
    return 0;
  }
  if (!args.opt.take) {
    if (args.opt.json) { console.log(JSON.stringify(ready[0], null, 2)); return 0; }
    const rest = ready.slice(1, 4).map(c => c.id).join(", ") + (ready.length > 4 ? " …" : "");
    console.log("다음 카드: " + ready[0].id + " " + ready[0].title + (rest ? " (그다음 " + rest + ")" : ""));
    console.log("맡으려면: " + CMD + " next --take   또는   " + CMD + " start " + ready[0].id);
    return 0;
  }
  for (const c of ready) {
    const r = begin(c.id, who, true);
    if (r) { printStarted(r); return 0; }
  }
  console.log("맡으려던 카드를 다른 AI가 먼저 잡았습니다. 다시 실행합니다: " + CMD + " next --take");
  return 0;
}

// 다른 AI가 잡은 카드는 고치지 않는다
function ensureOwner(id, who) {
  const lk = readLock(id);
  if (lk && !samePlace(lk.cwd, who.cwd)) stop(idp(id) + " 다른 AI가 맡고 있습니다 — " + lockText(lk) + ". 자기 카드만 고칩니다.");
}
function needDoing(card, what) {
  if (card.status !== "doing") stop(idp(card.id) + " " + label(card.status) + " 상태입니다. " + what + "는 진행 중일 때 합니다"
    + (card.status === "todo" ? " — 먼저 " + CMD + " start " + card.id : "."));
}

function cmdPlan(args) {
  const id = resolveId(args.pos[0]), who = me(args.opt);
  const crit = many(args.opt, "criteria"), stages = many(args.opt, "stage");
  if (!crit.length && !stages.length) stop("적을 것이 없습니다. 예: " + CMD + " plan " + id + ' --criteria "목록에서 검색이 된다" --stage "화면 틀"');
  ensureOwner(id, who);
  const res = update(id, who.name, card => {
    needDoing(card, "완료 기준 · 단계 적기");
    if (crit.length) card.criteria = crit.map(text => ({ text, done: false }));
    if (stages.length) card.stages = stages.map(text => ({ text, done: false }));
    // 프로토타입 새 판을 보고 계획을 다시 적었으면 '새 판' 표시를 지운다
    const hadNew = (card.flags || []).some(f => /^프로토타입 새 판 /.test(f));
    if (hadNew) card.flags = card.flags.filter(f => !/^프로토타입 새 판 /.test(f));
    return { note: joinOf([crit.length ? "완료 기준 " + crit.length + "개" : "", stages.length ? "단계 " + stages.length + "개" : ""], " · ") + " 적음" + (hadNew ? " · 프로토타입 새 판 확인" : "") };
  });
  console.log(id + " — " + res.card.history[res.card.history.length - 1].note + " (rev " + res.card.rev + ")");
  return 0;
}

function cmdStep(args) {
  const id = resolveId(args.pos[0]), who = me(args.opt), undo = !!args.opt.undo;
  const nums = args.pos.slice(1).map(Number);
  if (!nums.length || nums.some(n => !Number.isInteger(n) || n < 1)) stop("단계 번호를 1부터 적습니다. 예: " + CMD + " step " + id + " 1 2");
  ensureOwner(id, who);
  const res = update(id, who.name, card => {
    needDoing(card, "단계 표시");
    const st = card.stages || [];
    if (!st.length) stop(id + "에 단계가 없습니다. 먼저 plan으로 적습니다.");
    for (const n of nums) if (n > st.length) stop("단계는 " + st.length + "개입니다");
    for (const n of nums) {
      const s = st[n - 1];
      st[n - 1] = Object.assign(typeof s === "string" ? { text: s } : s, { done: !undo });
    }
    card.stages = st;
    return { note: (undo ? "단계 되돌림 " : "단계 끝남 ") + nums.map(n => n + "." + itemText(st[n - 1])).join(" · ") };
  });
  const st = res.card.stages || [];
  console.log(id + " — 단계 " + st.filter(itemDone).length + "/" + st.length + " (rev " + res.card.rev + ")");
  return 0;
}

function cmdAsk(args) {
  const id = resolveId(args.pos[0]), who = me(args.opt);
  const q = args.pos.slice(1).join(" ").trim();
  if (!q) stop("물을 내용을 적습니다. 예: " + CMD + " ask " + id + ' "목록 기본 정렬은 등록일 내림차순이 맞나요?"');
  ensureOwner(id, who);
  update(id, who.name, card => {
    if (card.status === "done") stop(idp(id) + " 완료된 카드입니다.");
    card.questions = (card.questions || []).concat({ at: nowIso(), by: who.name, q, a: null });
    return { note: "질문 · " + q };
  });
  console.log("질문을 남겼습니다. 사람이 작업판에서 답하면 이 명령으로 받습니다: " + CMD + " wait " + id);
  return 0;
}

// 리포트는 작업판 reports/<ID>/로 복사한다 — 작업 폴더(worktree)를 지워도 남게
function copyReport(id, src) {
  const inside = path.relative(REPORTS, src);
  if (inside && !inside.startsWith("..") && !path.isAbsolute(inside)) return path.relative(DIR, src).replace(/\\/g, "/");
  const d = new Date(), p = n => String(n).padStart(2, "0");
  const stamp = "" + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + "-" + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  const dir = path.join(REPORTS, id);
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, stamp + "-" + path.basename(src));
  fs.copyFileSync(src, dest);
  return path.relative(DIR, dest).replace(/\\/g, "/");
}
function cmdReview(args) {
  const id = resolveId(args.pos[0]), who = me(args.opt);
  const reports = many(args.opt, "report"), tests = many(args.opt, "test");
  const notes = many(args.opt, "note").concat(many(args.opt, "evidence"));
  if (!reports.length && !tests.length && !notes.length) {
    stop("근거 없이 확인 대기로 올릴 수 없습니다. look 리포트와 검사 결과를 붙입니다.\n예: " + CMD + " review " + id + ' --report <look 리포트.html> --test "npm test 통과 (32개)"');
  }
  ensureOwner(id, who);
  const cur = readCard(id);
  if (cur.status === "todo") stop(idp(id) + " 아직 시작 전입니다. 먼저 " + CMD + " start " + id);
  if (cur.status === "done") stop(idp(id) + " 이미 완료입니다.");
  if (cur.status === "review" && cur.approval) stop(idp(id) + " 이미 커밋 허락을 받았습니다. 커밋한 뒤 " + CMD + " sync");
  const srcs = reports.map(r => path.resolve(r));
  for (const s of srcs) if (!fs.existsSync(s) || !fs.statSync(s).isFile()) stop("리포트 파일이 없습니다: " + s);
  const at = nowIso(), items = [];
  for (const s of srcs) items.push({ at, by: who.name, kind: "리포트", text: path.basename(s), path: copyReport(id, s), from: s });
  for (const t of tests) items.push({ at, by: who.name, kind: "검사", text: t });
  for (const n of notes) items.push({ at, by: who.name, kind: "메모", text: n });
  let again = false;
  const res = update(id, who.name, card => {
    if (card.status === "todo" || card.status === "done" || (card.status === "review" && card.approval)) stop(idp(id) + " 방금 " + label(card.status) + "(으)로 바뀌었습니다.");
    again = card.status === "review";
    card.evidence = (card.evidence || []).concat(items);
    card.approval = null;
    card.status = "review";
    return { note: (again ? "근거 보탬 · " : "확인 요청 · ") + items.map(x => x.kind + " " + x.text).join(" · ") };
  });
  console.log(id + " — " + (again ? "근거를 보탰습니다(확인 대기 그대로)" : "확인 대기로 올렸습니다") + " (rev " + res.card.rev + ")");
  const c = res.card;
  const open = (c.questions || []).filter(q => !qAns(q)).length;
  if (open) warn("답을 못 받은 질문이 " + open + "개 있습니다");
  const st = c.stages || [];
  if (st.length && st.some(x => !itemDone(x))) warn("끝내지 않은 단계가 있습니다: " + st.map((x, i) => itemDone(x) ? "" : i + 1).filter(Boolean).join(", "));
  if (!srcs.length) warn("look 리포트 없이 올렸습니다. 화면이 바뀐 작업이면 리포트를 붙입니다(--report)");
  if (!tests.length) warn("검사 결과 없이 올렸습니다(--test)");
  if ((res.card.flags || []).some(f => /^프로토타입 새 판 /.test(f))) warn("프로토타입 새 판 표시가 남아 있습니다 — 새 판에서 바뀐 점을 확인하고 plan을 다시 적어 표시를 지웁니다");
  console.log("사람의 확인(커밋 허락 · 반려)을 기다립니다: " + CMD + " wait " + id);
  return 0;
}

// wait: 지금 상태로 할 일이 이미 정해져 있으면 바로 알려 준다
function readyNow(c, ref) {
  const open = (c.questions || []).filter(q => !qAns(q)).length;
  if (c.status === "todo") return idp(c.id) + " 아직 시작 전입니다(할 일). 맡으려면 " + CMD + " start " + c.id;
  if (c.status === "done") return idp(c.id) + " 완료됐습니다.";
  if (c.status === "review" && c.approval) {
    const after = (c.commits || []).filter(x => new Date(x.at) >= new Date(c.approval.at));
    if (!after.length) return "커밋 허락이 나 있습니다(" + fmtAt(c.approval.at) + "). 커밋 메시지에 " + ref + pick(ref.slice(1, -1), "을", "를") + " 넣어 커밋한 뒤 " + CMD + " sync";
    return null;   // 커밋은 했고 push를 기다린다
  }
  if (c.status === "doing" && !open) {
    const back = lastReturn(c);
    if (back) return back.kind + "된 카드입니다 — 메모: " + (back.note || "(없음)") + "\n고친 뒤 근거를 붙여 다시 올립니다: " + CMD + " review " + c.id + " …";
    return idp(c.id) + " 진행 중이고 기다릴 것이 없습니다. 끝나면 " + CMD + " review " + c.id + " 로 확인 대기로 올립니다.";
  }
  return null;
}
function waitingFor(c) {
  if (c.status === "review" && c.approval) return "push를 기다립니다(" + SYNC_MS / 1000 + "초마다 git 확인)";
  if (c.status === "review") return "사람의 확인(커밋 허락 · 반려)을 기다립니다";
  return "질문의 답을 기다립니다";
}
function describeChange(base, cur, ref) {
  const out = [];
  const bq = base.questions || [];
  (cur.questions || []).forEach((q, i) => {
    if (qAns(q) && !qAns(bq[i])) out.push("답이 왔습니다\n  물음: " + qText(q) + "\n  답: " + qAns(q));
  });
  if (cur.status !== base.status || !!cur.approval !== !!base.approval) {
    const last = (cur.history || [])[(cur.history || []).length - 1] || {};
    const memo = last.note && last.note !== "커밋 허락" ? " — 메모: " + last.note.replace(/^커밋 허락 · /, "") : "";
    if (cur.status === "done") out.push("완료됐습니다(" + (last.by || "") + ")" + memo);
    else if (cur.status === "review" && cur.approval && !base.approval) {
      out.push("커밋 허락이 났습니다(" + fmtAt(cur.approval.at) + " · " + (cur.approval.by || "") + ")" + memo
        + "\n다음: 커밋 메시지에 " + ref + pick(ref.slice(1, -1), "을", "를") + " 넣어 커밋한 뒤 " + CMD + " sync");
    } else if (base.status === "review" && cur.status === "doing") {
      out.push("반려됐습니다" + memo + "\n다음: 메모대로 고친 뒤 근거를 붙여 다시 올립니다 — " + CMD + " review " + cur.id + " …");
    } else if (cur.status === "todo") out.push("사람이 할 일로 되돌렸습니다" + memo + ". 이 카드 작업을 멈춥니다.");
    else out.push("상태가 바뀌었습니다: " + label(base.status) + " → " + label(cur.status) + memo);
  }
  return out.length ? out.join("\n") : null;
}
async function cmdWait(args) {
  const id = resolveId(args.pos[0]);
  const timeout = Number(one(args.opt, "timeout") ?? WAIT_SEC);
  if (!(timeout > 0)) stop("--timeout에는 초를 숫자로 적습니다");
  let base = readCard(id);
  const ref = commitRef(base, allCards());
  const ready = readyNow(base, ref);
  if (ready) { console.log(ready); return 0; }
  console.log(id + " — " + waitingFor(base) + " (최대 " + timeout + "초)");
  const until = Date.now() + timeout * 1000;
  let lastSync = 0;
  while (Date.now() < until) {
    if (base.status === "review" && base.approval && Date.now() - lastSync >= SYNC_MS) {
      lastSync = Date.now();
      try { syncCards({ only: id }); } catch (_) { /* git이 잠깐 안 되면 다음 차례에 */ }
      if (dirty) { refreshSnapshot(); dirty = false; }
    }
    let cur = null;
    try { cur = readCard(id); } catch (_) { /* 쓰는 중이면 다음 차례에 */ }
    if (cur && cur.rev !== base.rev) {
      const msg = describeChange(base, cur, ref);
      if (msg) { console.log(msg); return 0; }
      base = cur;   // 담당 표시 같은 작은 변화면 계속 기다린다
    }
    await pause(POLL_MS);
  }
  console.log(timeout + "초 동안 그대로입니다. 계속 기다리려면 같은 명령을 다시 실행합니다: " + CMD + " wait " + id);
  return 2;
}

function cmdRelease(args) {
  const id = resolveId(args.pos[0]), who = me(args.opt), why = String(one(args.opt, "why") || "").trim();
  const lk = readLock(id);
  if (lk && !samePlace(lk.cwd, who.cwd) && !args.opt.force) {
    stop(idp(id) + " 다른 AI가 맡고 있습니다 — " + lockText(lk) + "\n사람이 풀라고 한 경우에만 --force를 붙입니다.");
  }
  if (readCard(id).status === "review" && !args.opt.force) stop(idp(id) + " 확인 대기입니다. 내려놓으려면 사람이 반려하거나 할 일로 되돌립니다.");
  const res = update(id, who.name, card => {
    if (card.status !== "doing") return null;
    card.status = "todo";
    card.assignee = "나";   // 같은 AI 줄에 곧바로 다시 나오지 않게 사람에게 돌려준다
    card.agent = null;
    return { note: "내려놓음" + (why ? " · " + why : "") + " · 담당 나로" };
  });
  const dropped = res.changed || args.opt.force ? dropLock(id) : false;
  console.log(id + " — " + joinOf([res.changed ? "할 일로 돌렸습니다" : "", dropped ? "잠금을 풀었습니다" : "", !res.changed && !dropped ? "바꿀 것이 없습니다" : ""], " · "));
  return 0;
}

function cmdSync(args) {
  for (const m of markSpecs()) console.log("  " + pad(m.id, 8) + m.note);
  const r = syncCards({});
  if (!args.opt.quiet || r.changes.length) {
    console.log("git " + r.repo + " · push 기준 " + (r.pushRef || "없음(원격 가지 없음)") + " · 커밋 " + r.total + "개를 봤습니다");
    for (const ch of r.changes) console.log("  " + pad(ch.id, 8) + ch.note + (ch.done ? "  → 완료" : ""));
    console.log(r.changes.length ? "바뀐 카드 " + r.changes.length + "장" : "바뀐 카드 없음");
  }
  return 0;
}

async function cmdWatch(args) {
  const every = Number(one(args.opt, "every") ?? 30);
  if (!(every >= 5)) stop("--every에는 5 이상의 초를 적습니다");
  console.log(every + "초마다 git을 확인합니다. 멈추려면 Ctrl+C");
  for (;;) {
    try {
      for (const m of markSpecs()) console.log(fmtAt(nowIso()) + "  " + pad(m.id, 8) + m.note);
      const r = syncCards({});
      for (const ch of r.changes) console.log(fmtAt(nowIso()) + "  " + pad(ch.id, 8) + ch.note + (ch.done ? "  → 완료" : ""));
      if (dirty) { refreshSnapshot(); dirty = false; }
    } catch (e) {
      console.error(fmtAt(nowIso()) + "  git 확인 실패 — " + (e.message || e));
    }
    await pause(every * 1000);
  }
}

// ── 명세 쓰기(착수 점검) ─────────────────────────────────
// spec <ID>: 볼 자료 · 순서 · 틀을 보여 준다. spec <ID> --save: specs/<ID>/spec.md를 읽어 카드에 잇는다
function cmdSpec(args) {
  const id = resolveId(args.pos[0]);
  return args.opt.save ? saveSpec(id, me(args.opt)) : printSpecGuide(id);
}
function printSpecGuide(id) {
  markSpecs(id);
  const board = readBoard(), all = allCards(), c = readCard(id), folder = path.dirname(specFile(id));
  const stale = staleOf(c, board);
  console.log(c.id + "  " + (c.title || "") + " — 명세 쓰기(착수 점검)");
  if (c.status === "done") warn("완료된 카드입니다. 명세를 저장하려면 사람이 [다시 열기]를 누릅니다.");
  console.log(c.spec
    ? "지금 명세 " + specFile(id) + " · " + fmtAt(c.spec.at) + (c.spec.prototype ? " · 판 " + c.spec.prototype : "")
      + (stale.length ? "\n낡음: " + stale.join(" · ") + " — 바뀐 곳을 찾아 고친다" : " — 고칠 곳만 고친다")
    : "명세 없음 — 새로 쓴다: " + specFile(id));
  if (c.status === "doing" || c.status === "review") console.log(label(c.status) + " 카드라 저장하면 단계 · 완료 기준은 비어 있을 때만 채우고, 있으면 그대로 둔다(바꾸려면 plan)");
  console.log("\n카드\n" + cardLines(c, board, all).filter(l => !l.startsWith("명세 없음 — ")).join("\n"));
  const bp = board.prototype, pr = c.prototype;
  const where = pr ? (pr.goSys !== undefined && pr.goSys !== null ? "goSys(" + pr.goSys + ")" : pr.route || "") : "";
  const R = [];
  if (bp && bp.dir) R.push("프로토타입 " + bp.version + " · " + path.join(bp.dir, bp.entry || "") + (where ? " → " + where : "") + " (이 판만 연다)");
  else R.push("프로토타입: 판에 정해 둔 판이 없다 — 어느 판을 볼지 ask로 묻는다");
  for (const s of (board.sources || []).filter(s => s && s.kind === "programs" && s.where)) {
    const p = board.repo && !path.isAbsolute(s.where) ? path.join(board.repo, s.where) : s.where;
    R.push("프로그램 목록 · " + (fs.existsSync(p) ? p : s.where));
  }
  for (const r of refsNow(board)) R.push(joinOf([r.kind, r.label]) + " · " + r.path + (r.hash === "" ? " (지금 없음)" : r.hash === null ? " (지금 못 읽음)" : ""));
  if (!(board.refs || []).length) R.push("DDL · 요구사항 같은 자료: 판에 적힌 것이 없다 — 저장소에서 찾는다");
  R.push("개발 DB 구조: " + (board.db && board.db.how ? board.db.how : "판에 적힌 읽는 방법이 없다 — DDL로만 쓴다. 꼭 봐야 하면 ask로 방법을 묻는다(비밀번호는 받지 않는다)"));
  for (const m of (c.bundle && c.bundle.with) || []) {
    const mc = all.find(x => x.id === m);
    R.push("묶음 " + m + (mc && mc.spec ? " 명세 " + specFile(m) + " — 먼저 읽고, 같은 것은 '" + m + " 명세와 같음'으로 적는다" : " — 명세 없음"));
  }
  R.push("- 판에 없는 자료(초기 데이터 SQL 등)가 필요하면 저장소에서 찾아 쓰고 '출처'에 적는다. 자주 쓰면 판 refs에 넣자고 사용자에게 알린다",
    "- xlsx는 시트 목록부터 본다 — 근거가 추적표 같은 다른 시트에 있을 수 있다");
  console.log("\n명세에 쓸 자료\n" + R.map(x => "  " + x).join("\n"));
  console.log("\n순서\n" + [
    "1. 프로토타입을 띄워 본다 — 위 판만 연다. 브라우저 도구가 file://을 막으면 " + CMD + " proto --minutes 60 을 백그라운드로 띄운다(끝나지 않는 명령이다 — 다 보면 끈다)",
    "   들어가는 길(메뉴 · 버튼)을 따라가 머리 · 검색 · 목록 열 · 빈 결과 · 쪽 넘김 · 행 누르기 · 팝업 · 저장 버튼을 차례로 눌러 본다",
    "   같은 화면을 여러 모듈이 그리면 마지막에 그리는 쪽이 실제 화면이다 — 소스만 읽고 화면을 적지 않는다",
    "   카드 힌트 · 메뉴 설명이 실제 화면과 다르면 실제 화면을 기준으로 쓰고 다른 점을 적는다",
    "   목록 화면이 아니면 해당 없는 항목은 '없음'으로 적고, 띄우기 어려운 상태(빈 결과 · 오류 · 권한 없음)는 소스로 확인해 '소스로만 확인'이라고 적는다",
    "2. 캡처 — 첫 화면 · 팝업 · 빈 결과처럼 볼 상태를 " + folder + " 에 p01-목록.png 같은 이름(빈칸 없이)으로 둔다. 폭은 1280 안팎. 화면이 iframe 안이거나 잘리면 창 높이를 키워 찍는다. 실제 개인정보처럼 보이는 값이 찍히면 쓰지 않는다",
    "3. 동작 규칙 — 대상 조건 · 계산 · 검사 · 버튼 동작을 만드는 함수를 프로토타입 소스에서 찾아 파일:줄을 단다",
    "4. DB — DDL에서 읽을 · 저장할 테이블 · 칼럼 · 코드를 찾고, 화면 값마다 담을 칼럼이 있는지 대조한다. 칼럼이 없는 값은 따로 적는다. 개발 DB는 구조(테이블 · 칼럼 정의)와 코드 표만 보고, 업무 데이터 행은 읽지 않는다. DDL과 다른 곳은 적는다",
    "5. 기존 코드 — 저장소에서 묶음 카드 · 같은 화면 틀이 이미 만든 것(컨트롤러 · 매퍼 · 화면 · 공통 조각)을 찾는다",
    "6. 정할 것 · 물을 것 — 자료가 정해 주는 것은 근거와 함께 정한다. 자료끼리 다르면(프로토타입 ↔ DDL 주석 ↔ 요구사항) 혼자 고르지 않고 둘 다 적어 '물을 것'으로 보낸다",
    "7. 단계 · 완료 기준 — 단계는 끝났는지 확인할 수 있는 크기로(예: 1 테스트 데이터 · 2 서버 · 3 화면 · 4 대조 · 리뷰 · 5 최종 점검), 완료 기준은 화면이나 검사로 확인할 수 있는 문장으로",
    "8. 저장 — " + specFile(id) + " 를 아래 틀로 쓰고 " + CMD + " spec " + id + " --save",
  ].map(x => "  " + x).join("\n"));
  console.log("\n틀 — 이 제목들을 그대로 쓴다(저장할 때 이 제목으로 읽는다. 앞 번호 · 뒤 괄호 설명은 붙여도 된다)\n"
    + ["# " + id + " " + (c.title || "") + " — 명세"].concat(SPEC_HEADS.map(h => "## " + h)).map(x => "  " + x).join("\n"));
  console.log("\n칸마다 쓸 것\n" + [
    "요약 — 무엇을 만드는지와 핵심 결정. 목록으로 줄마다 240자 안, 6줄까지(넘으면 잘린다). [AI에게 맡기기] 지시문에 그대로 들어간다",
    "화면 — ![첫 화면](p01-목록.png) 다음에 머리 · 검색 · 목록 · 빈 결과 · 쪽 넘김 · 행 누르기 · 팝업 · 버튼",
    "동작 규칙 — 대상 조건 · 계산 · 검사 · 버튼 동작. 줄마다 근거",
    "DB — | 화면 동작 | 읽기 | 저장 | 표(목록 · 상세 · 저장 …), 코드, 담을 칼럼이 없는 입력값",
    "다시 쓸 코드 — 묶음 카드 · 같은 화면 틀이 이미 만든 것",
    "정할 것 — 자료로 정한 것과 근거",
    "물을 것 — 자료로 못 정한 것(없으면 '없음'). 저장하면 카드 질문으로 올라간다",
    "단계 — 번호 목록. 저장하면 카드 단계가 된다",
    "완료 기준 — 목록. 저장하면 카드 완료 기준이 된다",
    "출처 — 본 자료 · 판 · 날짜",
  ].map(x => "  - " + x).join("\n"));
  console.log("\n규칙\n" + [
    "- 근거를 단다: 프로토타입 `파일:줄`, DDL `테이블.칼럼`, 요구사항 번호, 기획 답변 날짜. 근거 없는 짐작은 '물을 것'으로",
    "- 무엇을 만들지까지 쓴다. 자료(프로그램 목록 등)에 이미 정해진 이름은 그대로 쓰고 출처를 단다. 자료에 없는 클래스 · 메서드 이름은 새로 짓지 않는다(짜는 방법은 맡은 AI가 정한다)",
    "- 묶음 카드가 같은 틀이면 공통 부분은 먼저 쓰는 카드 명세에 두고, 다른 카드는 '<ID> 명세와 같음'으로 적고 다른 점만 쓴다",
    "- 개발 DB 접속 정보(주소 · 계정 · 비밀번호)는 명세에도 채팅에도 적지 않는다. 저장할 때 비밀번호 · 토큰으로 보이는 줄이 있으면 멈춘다",
    "- 저장소의 문서 · 코드는 읽기만 한다. 명세를 쓰는 동안 카드 상태는 바꾸지 않는다",
    "- 저장하면 사람이 작업판 상세에서 명세를 보고 질문에 답한 뒤 [AI에게 맡기기]로 구현을 맡긴다",
  ].map(x => "  " + x).join("\n"));
  return 0;
}
// '## 제목'마다 줄을 나눈다. '## 1. 요약' · '## 물을 것 (기획 확인)'처럼 앞 번호 · 뒤 설명이 붙어도 알려진 제목으로 읽는다
function specHead(raw) {
  const t = raw.replace(/^\d+[.)]?\s*/, "").trim();
  return SPEC_HEADS.find(h => t.slice(0, h.length).toUpperCase() === h.toUpperCase() && /^(?:$|[\s(（:：—–])/.test(t.slice(h.length))) || t;
}
// 코드 블록 펜스(``` · ~~~, 들여 써도). 닫는 줄은 같은 글자로 같거나 더 길게 — board.html mdHtml과 같은 규칙
const fenceOf = l => { const m = /^(\s*)(`{3,}|~{3,})(.*)$/.exec(l); return m && !(m[2][0] === "`" && m[3].includes("`")) ? m : null; };
const fenceEnd = (open, l) => { const m = fenceOf(l); return !!m && m[2][0] === open[2][0] && m[2].length >= open[2].length && !m[3].trim(); };
// 돌려주는 것: sec(제목 → 줄들), heads('## ' 줄들), lines(코드 블록 밖 줄 전부). 코드 블록 안 줄은 어디에도 넣지 않는다
function specSections(text) {
  const sec = new Map(), heads = [], lines = [];
  let cur = null, fence = null;
  text.split(/\r?\n/).forEach((line, i) => {
    if (fence) { if (fenceEnd(fence, line)) fence = null; return; }
    if ((fence = fenceOf(line))) return;
    lines.push(line);
    const m = /^##\s+(.+?)\s*#*\s*$/.exec(line);
    if (m) {
      cur = specHead(m[1]);
      heads.push({ no: i + 1, line: line.trim(), name: cur });
      if (!sec.has(cur)) sec.set(cur, []);
      return;
    }
    if (/^\s*##(?!#)/.test(line)) heads.push({ no: i + 1, line: line.trim(), name: "" });   // '##요약'처럼 제목으로 읽히지 않는 줄
    if (cur) sec.get(cur).push(line);
  });
  return { sec, heads, lines };
}
const plain = s => String(s).replace(/!\[[^\]]*\]\([^)]*\)/g, "").replace(/\*\*(.+?)\*\*/g, "$1").replace(/\s+/g, " ").trim();
const NONE = /^(없음|없다|없습니다|해당 없음)/;
// 맨 윗단 목록 항목만. 들여 쓴 이어지는 줄은 앞 항목에 붙이고, 하위 항목은 명세에만 남긴다. 앞의 [ ] · [x]는 뗀다
function topItems(lines) {
  const out = [];
  let open = false, sub = false;
  for (const l of lines || []) {
    const m = /^(?:[-*+]|\d+[.)])\s+(.*)$/.exec(l);
    if (m) { out.push(m[1]); open = true; sub = false; continue; }
    if (!l.trim() || !/^\s/.test(l)) { open = false; continue; }
    if (/^\s+(?:[-*+]|\d+[.)])\s/.test(l)) { sub = true; continue; }
    if (open && !sub) out[out.length - 1] += " " + l.trim();
  }
  return out.map(s => plain(s.replace(/^\[[ xX]\]\s*/, ""))).filter(s => s && !NONE.test(s) && !/^[-—]$/.test(s));
}
// 접속 정보(계정 비밀번호 · 토큰 · 키)로 보이는 줄 — make.mjs와 board.mjs에 같은 내용으로 둔다
// 값이 ${…} · $VAR · %VAR% · '환경 변수' · '없음' 같은 가리킴이면 넘어간다. strong이면 막고, 아니면 알리기만 한다
const SECRET_POINTER = /^["']?(?:\$\{[^}]*\}|\$[A-Za-z_]\w*|%[A-Za-z_]\w*%|<[^>]*>|\*{3,}|x{3,}|…|\.{3}|환경\s*변수|env\b|없음|없다|없습니다|비움|빈\s*값)/i;
const SECRET_RULES = [
  { what: "주소 안의 계정:비밀번호", re: /\/\/[^\/\s:@]+:([^\/\s@]+)@/gd },
  { what: "jdbc 계정/비밀번호", re: /jdbc:\S*?[:\/]([^\s:\/@]+)\/([^\s\/@]+)@/gdi },
  { what: "계정/비밀번호@주소", re: /(?:^|[\s"'=(])[\w.$-]+\/([^\s\/@"']+)@(?![\w.-]*\.(?:png|jpe?g|gif|svg|webp|ico|css|js|html?|md|json|sql|xlsx?|csv|txt)\b)[\w-]+/gdi },
  { what: "mysql -p 비밀번호", re: /\b(?:mysql|mysqldump|mysqladmin|mariadb)\b.*?\s-p(?!\s)(["']?[^\s"']+)/gdi },
  { what: "Bearer 토큰", re: /\bbearer\s+([\w\-.~+\/]{8,}=*)/gdi },
  { what: "API 키", re: /(?:api|secret|access)[_-]?key\s*[:=]\s*["']?([^\s"',;]{8,})/gdi },
  // 한글 설명('8자 이상') · 알고리즘 이름(SHA-256) · 참거짓은 값이 아니다. 짧은 값은 알리기만 한다
  { what: "비밀번호", re: /(?<![A-Za-z])(?:password|passwd|pwd|pw|pass|비밀번호|비번|패스워드|암호)\s*[:=：]\s*["']?([^\s"',;]+)/gdi,
    judge: v => /[가-힣]/.test(v) || /^(?:true|false|null|none|yes|no|on|off)$/i.test(v) || /^(?:sha|md5|aes|bcrypt|scrypt|argon|pbkdf|rsa|hmac|seed|aria)/i.test(v) ? null
      : v.length >= 4 && !/^\d+[~\-–]\d+$/.test(v) },
  { what: "DB 접속 주소", re: /\b(?:jdbc:[a-z0-9]+:|(?:mysql|mariadb|postgres(?:ql)?|sqlserver|oracle|mongodb(?:\+srv)?|redis):\/\/)(\S+)/gdi, judge: () => false },
  { what: "토큰", re: /(?<![A-Za-z])(?:token|토큰|secret)\s*[:=：]\s*["']?([^\s"',;]{8,})/gdi, judge: () => false },
];
function findSecrets(text) {
  const out = [];
  String(text || "").split(/\r?\n/).forEach((line, i) => {
    let hit = null;
    for (const r of SECRET_RULES) {
      for (const m of line.matchAll(r.re)) {
        if (SECRET_POINTER.test(line.slice(m.indices[m.length - 1][0]))) continue;
        const strong = r.judge ? r.judge(m[m.length - 1]) : true;
        if (strong !== null && (!hit || (strong && !hit.strong))) hit = { no: i + 1, strong, what: r.what };
      }
    }
    if (hit) out.push(hit);
  });
  return out;
}
function saveSpec(id, who) {
  const file = specFile(id), folder = path.dirname(file);
  if (!fs.existsSync(file)) stop("명세 파일이 없습니다: " + file + "\n쓰는 순서와 틀: " + CMD + " spec " + id);
  const text = readText(file), { sec, heads, lines } = specSections(text);
  // 접속 정보는 코드 블록 안까지 본다
  const leaks = findSecrets(text), hard = leaks.filter(x => x.strong);
  if (hard.length) {
    stop("접속 정보는 명세에 적지 않는다 — " + hard.map(x => x.no + "줄(" + x.what + ")").join(" · ")
      + "\n값을 지우고, 꼭 적어야 하면 환경 변수 이름(${DB_PW} · %DB_PW%)처럼 가리키는 말만 적은 뒤 다시 저장합니다: " + file);
  }
  const miss = SPEC_NEED.filter(h => !sec.has(h));
  if (miss.length) {
    // 알려진 제목으로 못 읽은 '## ' 줄 중 빠진 제목과 글자가 겹치는 것(없으면 전부)을 같이 보여 준다
    const odd = heads.filter(h => !SPEC_HEADS.includes(h.name));
    const near = odd.filter(h => miss.some(t => Array.from(t.replace(/\s/g, "")).some(ch => h.line.includes(ch))));
    const show = (near.length ? near : odd).map(h => "  " + h.no + "줄 " + h.line);
    stop("명세에 '## " + miss.join("' · '## ") + "'" + pick(miss[miss.length - 1], "이", "가") + " 없습니다."
      + (show.length ? " 제목으로 읽지 못한 줄:\n" + show.join("\n") : "")
      + "\n제목은 '## 완료 기준'처럼 적는다(앞 번호 · 뒤 괄호 설명은 붙여도 된다). 틀: " + CMD + " spec " + id);
  }
  const sumItems = topItems(sec.get("요약"));
  // 요약을 문단으로 썼으면 줄마다 쓴다. 제목 · 표 · 가로줄은 빼고, 그림만 있는 줄은 plain이 비운다
  const sumLines = sec.get("요약").filter(l => !/^\s*(#|\||[-*_](\s*[-*_]){2,}\s*$)/.test(l)).map(plain).filter(Boolean);
  const summary = (sumItems.length ? sumItems : sumLines).slice(0, 6).map(s => s.length > 240 ? s.slice(0, 239) + "…" : s);
  const key = s => plain(s).toLowerCase();
  const stages = topItems(sec.get("단계")), criteria = topItems(sec.get("완료 기준"));
  const asks = topItems(sec.get("물을 것")).filter((q, i, all) => all.findIndex(x => key(x) === key(q)) === i);   // 같은 명세 안 같은 질문은 한 번만
  if (!summary.length) stop("'## 요약'이 비었습니다. 무엇을 만드는지와 핵심 결정을 3~5줄로 적습니다.");
  if (!stages.length || !criteria.length) stop("'## 단계'와 '## 완료 기준'은 목록(- 또는 1.)으로 하나 이상 적습니다.");
  // 그림은 명세 폴더 안의 파일만 작업판에 보인다. ![설명](파일 "제목") · ![설명](<빈칸 있는 파일>)도 읽는다(board.html과 같은 모양)
  const shots = new Set(), bad = [];
  for (const m of lines.join("\n").matchAll(/!\[[^\]]*\]\(\s*(?:<([^>]*)>|([^)\s]+))(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g)) {
    let src = m[1] !== undefined ? m[1] : m[2];
    try { src = decodeURIComponent(src); } catch (_) { /* 그대로 */ }
    if (/^[a-z][a-z0-9+.-]*:/i.test(src) || /^[\\/]/.test(src) || src.split(/[\\/]/).includes("..")) bad.push(src + " (명세 폴더 밖)");
    else if (!fs.existsSync(path.join(folder, src))) bad.push(src + " (파일 없음)");
    else shots.add(src.replace(/\\/g, "/"));
  }
  ensureOwner(id, who);
  const board = readBoard(), at = nowIso(), kept = [], bp = (board.prototype && board.prototype.version) || "";
  // 낡음 판단에 쓸 자료: 명세에 파일 이름이나 label이 나온 것만(하나도 안 나오면 전부). 없거나 못 읽는 자료는 뺀다
  const refs = refsNow(board).filter(r => {
    if (r.hash) return true;
    warn("자료 파일을 " + (r.hash === "" ? "찾지 못해" : "읽지 못해") + " 명세 낡음 판단에서 뺍니다: " + r.path);
    return false;
  });
  const low = text.toLowerCase();
  const named = refs.filter(r => low.includes(path.basename(r.path).toLowerCase()) || low.includes(r.label.toLowerCase()));
  const used = named.length ? named : refs;
  const isNew = f => !!bp && (f === "프로토타입 새 판 " + bp || f.startsWith("프로토타입 새 판 " + bp + " "));
  let added = 0;
  const res = update(id, who.name, card => {
    kept.length = 0;
    if (card.status === "done") stop(idp(id) + " 완료된 카드입니다. 명세를 고치려면 사람이 [다시 열기]를 누릅니다.");
    const fresh = card.status === "todo";
    if (fresh || !(card.stages || []).length) card.stages = stages.map(t => ({ text: t, done: false })); else kept.push("단계");
    if (fresh || !(card.criteria || []).length) card.criteria = criteria.map(t => ({ text: t, done: false })); else kept.push("완료 기준");
    const have = new Set((card.questions || []).map(q => key(qText(q))));
    const newQs = asks.filter(q => !have.has(key(q)));
    added = newQs.length;
    if (added) card.questions = (card.questions || []).concat(newQs.map(q => ({ at, by: who.name, q, a: null, from: "명세" })));
    const rev = ((card.spec && card.spec.rev) || 0) + 1;
    card.spec = { path: "specs/" + id + "/spec.md", rev, at, by: who.name, prototype: bp, refs: used, summary };
    // 지금 판을 보고 쓴 명세라 '프로토타입 새 판' 표시도 지운다
    const sawNew = (card.flags || []).some(isNew);
    card.flags = (card.flags || []).filter(f => !SPEC_STALE.test(f) && !isNew(f));
    return { note: joinOf([rev > 1 ? "명세 고침" : "명세 저장", bp ? "판 " + bp : "", "단계 " + stages.length,
      "완료 기준 " + criteria.length, added ? "새 질문 " + added : "", shots.size ? "캡처 " + shots.size : "", sawNew ? "프로토타입 새 판 확인" : ""], " · ") };
  });
  const c = res.card;
  console.log(id + " — " + c.history[c.history.length - 1].note + " (rev " + c.rev + ")");
  console.log("요약\n" + c.spec.summary.map(s => "  - " + s).join("\n"));
  console.log("낡음을 볼 자료: " + (used.length ? used.map(r => r.label).join(" · ") + (named.length ? "" : " (명세에 이름이 나온 자료가 없어 판의 자료 전부)") : "없음"));
  if (kept.length) warn(label(c.status) + " 카드라 " + kept.join(" · ") + pick(kept[kept.length - 1], "은", "는") + " 그대로 두었습니다 — 바꾸려면 " + CMD + " plan " + id + ' --criteria "…" --stage "…"');
  for (const b of bad) warn("그림이 작업판에 보이지 않습니다: " + b + " — 캡처는 " + folder + " 에 둡니다");
  for (const h of heads.filter(h => !SPEC_HEADS.includes(h.name) && /물을|질문/.test(h.line))) {
    warn(h.no + "줄 '" + h.line + "'을 '물을 것'으로 읽지 못했습니다 — 카드 질문으로 올리려면 '## 물을 것'으로 고쳐 다시 저장합니다");
  }
  for (const x of leaks.filter(x => !x.strong)) warn(x.no + "줄에 접속 정보처럼 보이는 값(" + x.what + ")이 있습니다 — 접속 정보면 지웁니다");
  if (!sec.has("출처")) warn("'## 출처'가 없습니다. 본 자료 · 판 · 날짜를 적어 둡니다");
  console.log(c.status === "todo"
    ? "사람이 작업판 상세에서 명세를 보고 질문에 답한 뒤 [AI에게 맡기기]를 누릅니다. 카드는 할 일 그대로입니다."
    : "명세대로 이어서 합니다.");
  return 0;
}

// 프로토타입 판을 이 PC 안(127.0.0.1)에서만 열리게 띄운다 — 브라우저 도구가 file://을 막을 때
// 끝나지 않는 명령이라 백그라운드로 띄우고 다 보면 끈다. --minutes N이면 N분 뒤 스스로 끝난다
const TYPES = { ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".map": "application/json; charset=utf-8", ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".ico": "image/x-icon",
  ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf", ".pdf": "application/pdf" };
async function cmdProto(args) {
  const bp = readBoard().prototype;
  if (!bp || !bp.dir) stop("판에 프로토타입 폴더가 없습니다. 작업판을 만들 때 spec.json의 prototype.dir · entry를 적습니다.");
  const root = path.resolve(bp.dir);
  if (!fs.existsSync(root)) stop("프로토타입 폴더가 없습니다: " + root);
  const port = Number(one(args.opt, "port") ?? 0);
  if (!Number.isInteger(port) || port < 0 || port > 65535) stop("--port에는 0 ~ 65535를 적습니다(0이면 빈 포트를 고른다)");
  const minutes = Number(one(args.opt, "minutes") ?? 0);
  if (!(minutes >= 0)) stop("--minutes에는 분을 숫자로 적습니다(0이면 끌 때까지 띄워 둔다)");
  const server = http.createServer((req, res) => {
    // 주소의 이름(Host)이 이 PC가 아니면 막는다 — 바깥 웹 페이지가 DNS를 바꿔 끼워 이 서버를 읽지 못하게
    const at = server.address().port, host = String(req.headers.host || "").toLowerCase();
    if (!["127.0.0.1:" + at, "localhost:" + at].concat(at === 80 ? ["127.0.0.1", "localhost"] : []).includes(host)) { res.writeHead(403); res.end(); return; }
    if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405); res.end(); return; }
    let rel;
    try { rel = decodeURIComponent(new URL(req.url, "http://127.0.0.1").pathname); } catch (_) { res.writeHead(400); res.end(); return; }
    let p = path.resolve(root, "." + rel);
    if (p !== root && !p.startsWith(root + path.sep)) { res.writeHead(403); res.end(); return; }
    try {
      if (fs.statSync(p).isDirectory()) p = path.join(p, p === root && bp.entry ? bp.entry : "index.html");
      const body = fs.readFileSync(p);
      res.writeHead(200, { "Content-Type": TYPES[path.extname(p).toLowerCase()] || "application/octet-stream", "Cache-Control": "no-store" });
      res.end(req.method === "HEAD" ? undefined : body);
    } catch (_) { res.writeHead(404); res.end(); }
  });
  await new Promise((ok, no) => { server.once("error", no); server.listen(port, "127.0.0.1", ok); });
  const base = "http://127.0.0.1:" + server.address().port + "/";
  console.log("프로토타입 " + bp.version + " · " + root);
  console.log("열기: " + base + (bp.entry ? bp.entry.split(/[\\/]/).map(encodeURIComponent).join("/") : ""));
  console.log("이 PC 안에서만 열립니다. 이 명령은 끝나지 않는다 — 백그라운드로 띄우고 다 보면 끈다"
    + (minutes ? " · " + minutes + "분 뒤 스스로 끝난다" : " · --minutes N을 붙이면 N분 뒤 스스로 끝난다"));
  await new Promise(done => { if (minutes) setTimeout(done, Math.min(minutes * 60000, 2147483647)); });   // 0이면 끌 때까지 기다린다
  server.close();
  if (server.closeAllConnections) server.closeAllConnections();
  console.log(minutes + "분이 지나 프로토타입 서버를 멈췄습니다");
  return 0;
}

const COMMANDS = {
  help: { run: cmdHelp, opts: [] },
  list: { run: cmdList, opts: ["status", "json"] },
  show: { run: cmdShow, opts: ["json"] },
  next: { run: cmdNext, opts: ["take", "json", "as"] },
  start: { run: cmdStart, opts: ["as"] },
  spec: { run: cmdSpec, opts: ["save", "as"] },
  proto: { run: cmdProto, opts: ["port", "minutes"] },
  plan: { run: cmdPlan, opts: ["criteria", "stage", "as"] },
  step: { run: cmdStep, opts: ["undo", "as"] },
  ask: { run: cmdAsk, opts: ["as"] },
  review: { run: cmdReview, opts: ["report", "test", "note", "evidence", "as"] },
  wait: { run: cmdWait, opts: ["timeout"] },
  release: { run: cmdRelease, opts: ["why", "force", "as"] },
  sync: { run: cmdSync, opts: ["quiet"] },
  watch: { run: cmdWatch, opts: ["every"] },
};

async function main() {
  const argv = process.argv.slice(2);
  const name = argv[0] === undefined || argv[0] === "-h" || argv[0] === "--help" ? "help" : argv[0];
  const cmd = Object.prototype.hasOwnProperty.call(COMMANDS, name) ? COMMANDS[name] : null;
  if (!cmd) stop("모르는 명령입니다: " + name + "\n" + CMD + " help 로 명령을 확인합니다.");
  const args = parseArgs(argv.slice(1));
  for (const k of Object.keys(args.opt)) {
    if (!cmd.opts.includes(k)) stop(name + "에는 --" + k + "를 쓸 수 없습니다. 쓸 수 있는 것: " + (cmd.opts.map(o => "--" + o).join(" ") || "(없음)"));
  }
  if (name !== "help") readBoard();
  return (await cmd.run(args)) || 0;
}

main().then(code => {
  if (dirty) refreshSnapshot();
  process.exitCode = code;
}, e => {
  if (dirty) refreshSnapshot();
  if (e instanceof Stop) { console.error(e.message); process.exitCode = e.code; return; }
  console.error("작업판 명령이 실패했습니다 — " + ((e && e.stack) || e));
  process.exitCode = 1;
});
