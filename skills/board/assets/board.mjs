#!/usr/bin/env node
// 작업판 명령 — AI가 카드 상태를 바꿀 때 쓴다. 사람은 같은 폴더의 board.html에서 버튼을 누른다.
// 이 파일은 작업판 폴더 안에 있고, 그 폴더의 board.json · tasks/ · locks/ · reports/만 고친다.
// 규칙: AI는 '확인 대기'까지만 올린다. '완료'는 사람이 누르거나, 커밋 허락 뒤 push가 확인되면 sync가 바꾼다.
// Node 18 이상이면 따로 설치할 것 없이 돈다. 사용법: node board.mjs help

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const SCRIPT = fileURLToPath(import.meta.url);
const DIR = path.dirname(SCRIPT);
const TASKS = path.join(DIR, "tasks");
const LOCKS = path.join(DIR, "locks");
const REPORTS = path.join(DIR, "reports");
const CMD = 'node "' + SCRIPT.replace(/\\/g, "/") + '"';
const STATUS = { todo: "할 일", doing: "진행 중", review: "확인 대기", done: "완료" };
const CAND_FLAG = "push된 커밋 있음 — 완료 후보";
const WAIT_SEC = 540;      // 도구 한 번의 시간 제한(보통 10분) 안에 끝나게
const POLL_MS = 2000;
const SYNC_MS = 30000;     // wait 중 push를 확인하는 간격
const BOOL = new Set(["take", "json", "quiet", "force", "undo"]);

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
    const board = readJson(path.join(DIR, "board.json")).data;
    const json = JSON.stringify({ takenAt: nowIso(), board, cards: allCards() }).replace(/</g, "\\u003c");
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
  if (!cr.length && !sg.length && c.status !== "done") L.push("완료 기준 · 단계 아직 없음 — 착수 때 plan으로 적는다");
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
function nextSteps(c, all) {
  const id = c.id, ref = commitRef(c, all), S = [];
  if (c.status === "todo") S.push("맡으려면: " + CMD + " start " + id);
  if (c.status === "doing") {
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
  const all = allCards();
  console.log(cardLines(c, readBoard(), all).join("\n"));
  const steps = nextSteps(c, all);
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
  const all = allCards(), c = readCard(r.id);
  console.log(r.resumed ? r.id + " — 이미 맡고 있던 카드입니다. 이어서 합니다." : r.id + pick(r.id, "을", "를") + " 맡았습니다(진행 중).");
  const pending = (c.after || []).filter(d => { const x = all.find(y => y.id === d); return !x || x.status !== "done"; });
  if (pending.length) warn("먼저 끝나야 하는 카드가 아직입니다: " + pending.join(", "));
  console.log("\n" + cardLines(c, readBoard(), all).join("\n"));
  console.log("\n순서\n" + nextSteps(c, all).map(s => "  - " + s).join("\n"));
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
      const r = syncCards({});
      for (const ch of r.changes) console.log(fmtAt(nowIso()) + "  " + pad(ch.id, 8) + ch.note + (ch.done ? "  → 완료" : ""));
      if (dirty) { refreshSnapshot(); dirty = false; }
    } catch (e) {
      console.error(fmtAt(nowIso()) + "  git 확인 실패 — " + (e.message || e));
    }
    await pause(every * 1000);
  }
}

const COMMANDS = {
  help: { run: cmdHelp, opts: [] },
  list: { run: cmdList, opts: ["status", "json"] },
  show: { run: cmdShow, opts: ["json"] },
  next: { run: cmdNext, opts: ["take", "json", "as"] },
  start: { run: cmdStart, opts: ["as"] },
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
