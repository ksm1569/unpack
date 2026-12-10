#!/usr/bin/env node
// 작업판 만들기 — 정리한 작업 목록(spec.json)으로 작업판 폴더를 만든다.
//   node make.mjs <spec.json> [--out <작업판 폴더>]   만들기 · 다시 가져오기(있는 카드의 진행 상태는 지킨다)
//   node make.mjs --refresh <작업판 폴더>               화면(board.html)과 명령(board.mjs)만 새것으로
// 판 폴더를 정하지 않으면 본 저장소(worktree면 원래 저장소)의 unpack/board/에 만들고, unpack/.gitignore로 git에서 뺀다.
// spec.json 모양은 SKILL.md의 '가져오기 파일'을 따른다.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATE = path.join(HERE, "board.html");
const COMMAND = path.join(HERE, "board.mjs");
const FONT = path.join(HERE, "..", "..", "visual", "assets", "fonts", "SUIT-Variable.woff2");
const MATCH = { 3: "같음", 2: "포함", 1: "짐작" };
// 프로그램목록의 기능 칸에 적힌 진행 상태는 문서를 쓸 때의 상태라 힌트로 쓰지 않는다
const STALE_FUNC = /^(개발\s*)?(예정|완료|진행\s*중?|미정|보류)$/;

const die = m => { console.error(m); process.exit(1); };
const nowIso = () => new Date().toISOString();
const byId = (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true });
const readJson = p => JSON.parse(fs.readFileSync(p, "utf8").replace(/^\uFEFF/, ""));
const writeJson = (p, v) => fs.writeFileSync(p, JSON.stringify(v, null, 2));
const escRe = s => String(s).replace(/[.*+?^(){}$|[\]\\]/g, "\\$&");
function gitSoft(args, cwd) {
  try { return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true }).trim(); }
  catch (_) { return null; }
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

// ── 이름 맞추기 ─────────────────────────────────────
let SYN = [];
const syn = s => SYN.reduce((t, [a, b]) => t.replace(new RegExp(escRe(a), "gi"), b), String(s || "").replace(/&gt;/g, ">"));
const strip = s => String(s || "").replace(/[\s·•‧・\-_/,.›>:「」『』\[\]]/g, "").toLowerCase();
const N = s => strip(syn(s).replace(/\(.*?\)/g, ""));   // 괄호 안을 빼고
const NK = s => strip(syn(s).replace(/[()]/g, ""));     // 괄호 안도 살려서
const head = s => syn(s).split(">")[0];
function bigrams(s) { const a = []; for (let i = 0; i < s.length - 1; i++) a.push(s.slice(i, i + 2)); return a; }
function dice(a, b) {
  const A = bigrams(a), B = bigrams(b);
  if (!A.length || !B.length) return 0;
  const m = new Map();
  for (const x of A) m.set(x, (m.get(x) || 0) + 1);
  let c = 0;
  for (const x of B) { const k = m.get(x); if (k) { c++; m.set(x, k - 1); } }
  return 2 * c / (A.length + B.length);
}
// 3 같음 · 2 한쪽이 다른 쪽을 품음 · 1 두 글자 짝이 60% 이상 같음(짐작).
// 3자 이하 이름이 품기만 한 것은 업무 낱말까지 맞을 때(shortOk)만 2로 친다
function score(names, keys, shortOk) {
  let best = 0, sim = 0;
  for (const c of names.filter(x => x && x.length >= 2)) {
    for (const k of keys.filter(x => x && x.length >= 2)) {
      let sc = 0;
      if (c === k) sc = 3;
      else if ((k.length >= 3 && c.includes(k)) || (c.length >= 3 && k.includes(c))) sc = Math.min(c.length, k.length) <= 3 && !shortOk ? 1 : 2;
      else if (dice(c, k) >= 0.6) sc = 1;
      const d = dice(c, k);
      if (sc > best || (sc === best && d > sim)) { best = sc; sim = d; }
    }
  }
  return { best, sim };
}
function bestOf(cands, namesOf, keys, okOf) {
  let top = null;
  for (const c of cands) {
    const r = score(namesOf(c), keys, okOf ? okOf(c) : true);
    if (r.best && (!top || r.best > top.best || (r.best === top.best && r.sim > top.sim))) top = { c, best: r.best, sim: r.sim };
  }
  return top;
}
// 'WBS 업무 낱말 + 화면 이름' 꼴이면 둘로 나눈다(예: '외부데이터연계 임상정보연계설정')
function splitName(name) {
  const s = String(name || "").trim(), i = s.indexOf(" ");
  return i < 0 ? { g: s, s, single: true } : { g: s.slice(0, i), s: s.slice(i + 1), single: false };
}
// 규칙의 거르개: { 칸: 정규식 } 은 모두 맞아야, [ {…}, {…} ] 은 하나만 맞으면 된다
function passes(item, filter) {
  if (!filter) return true;
  if (Array.isArray(filter)) return filter.some(f => passes(item, f));
  return Object.entries(filter).every(([k, re]) => new RegExp(re).test(String(item[k] ?? "")));
}
const ruleOf = (rules, task) => (rules || []).find(r => !r.group || new RegExp(r.group).test(String(task.group || ""))) || null;

// ── 판 폴더 · 화면 ───────────────────────────────────
function mainRepo(cwd) {
  const common = gitSoft(["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd);
  if (common && path.basename(common) === ".git") return path.dirname(common);
  return gitSoft(["rev-parse", "--show-toplevel"], cwd);
}
function buildHtml(dir) {
  let html = fs.readFileSync(TEMPLATE, "utf8");
  if (fs.existsSync(FONT)) {
    const font = fs.readFileSync(FONT).toString("base64");
    // OFL은 글꼴을 함께 배포할 때 저작권 표시와 라이선스를 붙이라고 한다
    const block = '<style id="font">\n'
      + "/* SUIT Variable. Copyright (c) 2022, SUNN, with Reserved Font Name SUIT. SIL Open Font License 1.1 (openfontlicense.org) */\n"
      + '@font-face { font-family: "SUIT Variable"; src: url(data:font/woff2;base64,' + font + ') format("woff2"); font-weight: 100 900; font-display: block; }\n'
      + "</style>";
    html = html.replace(/<style id="font">[\s\S]*?<\/style>/, () => block);
  }
  const board = readJson(path.join(dir, "board.json"));
  const cards = fs.readdirSync(path.join(dir, "tasks")).filter(n => n.endsWith(".json"))
    .map(n => readJson(path.join(dir, "tasks", n))).sort((a, b) => byId(a.id, b.id));
  const specs = {};
  for (const c of cards) {
    const f = path.join(dir, "specs", String(c.id), "spec.md");
    if (c.spec && fs.existsSync(f)) specs[c.id] = fs.readFileSync(f, "utf8").replace(/^\uFEFF/, "");
  }
  const json = JSON.stringify({ takenAt: nowIso(), board, cards, specs }).replace(/</g, "\\u003c");
  html = html.replace(/(<script type="application\/json" id="snapshot">)[\s\S]*?(<\/script>)/, (m, a, b) => a + json + b);
  fs.writeFileSync(path.join(dir, "board.html"), html);
  fs.copyFileSync(COMMAND, path.join(dir, "board.mjs"));
}

// ── 카드 만들기 ──────────────────────────────────────
function statusOf(t) {
  if (t.status && ["todo", "doing", "review", "done"].includes(t.status)) return [t.status, t.statusWhy || "가져오기 파일에 적힌 상태"];
  const d = String(t.done || "").trim();
  if (/^(●|완료|done|o|y|100%)$/i.test(d)) return ["done", "WBS 완료 칸에 " + d];
  if (/^(▲|◐|진행|진행중)$/.test(d)) return ["doing", "WBS 완료 칸에 " + d];
  if (t.start) return ["doing", "WBS 시작일 " + t.start + (t.end ? " · 종료일 " + t.end : "") + ", 완료 표시 없음"];
  return ["todo", "WBS 날짜 · 완료 표시 없음"];
}
function cardId(t, i) {
  if (t.id) return String(t.id);
  const letter = /^([A-Za-z])\s*[.)]/.exec(String(t.phase || ""));
  if (t.no) return (letter ? letter[1].toUpperCase() : "") + String(t.no).replace(/\s+/g, "");
  return t.row ? "R" + t.row : "T" + (i + 1);
}

function makeCards(spec) {
  SYN = Object.entries(spec.synonyms || {});
  const screens = spec.screens || [];
  const roots = screens.filter(p => !/-P\d+$/.test(String(p.programId || "")));
  const protoItems = (spec.prototype && spec.prototype.items) || [];
  const mine = (spec.tasks || []).filter(t => !spec.me || !t.who || String(t.who).split(/[,/·\s]+/).includes(spec.me));
  const out = [], report = [];
  mine.forEach((t, i) => {
    const id = cardId(t, i), nm = splitName(t.name), rule = ruleOf(spec.rules, t);
    const keys = [...new Set([N(nm.s), NK(nm.s), N(t.name), NK(t.name)])];
    const gKey = N(nm.g);
    // 화면: 프로그램목록에서 짝을 찾고, -P01 같은 딸린 화면을 붙인다
    const sCands = roots.filter(p => passes(p, rule && rule.screens));
    const sTop = bestOf(sCands, p => [N(p.name), NK(p.name), N(head(p.name)), NK(head(p.name))], keys,
      p => nm.single || [N(p.name), N(p.group || ""), N(p.app || "")].some(x => x && gKey && (x.includes(gKey) || gKey.includes(x))));
    let screen = null;
    if (sTop) {
      const p = sTop.c;
      const subs = screens.filter(x => x !== p && String(x.programId || "").replace(/-P\d+$/, "") === p.programId)
        .map(x => ({ programId: x.programId, name: x.name, func: STALE_FUNC.test(String(x.func || "").trim()) ? "" : x.func || "" }));
      screen = { programId: p.programId, screenId: p.screenId || p.programId, name: String(p.name || "").replace(/\s*>\s*/g, " › "),
        url: p.url || "", view: p.view || "", func: STALE_FUNC.test(String(p.func || "").trim()) ? "" : p.func || "", match: MATCH[sTop.best], subs };
    }
    // 프로토타입: 메뉴 · 경로에서 짝을 찾는다
    const pCands = protoItems.filter(x => passes(x, rule && rule.prototype));
    const pTop = bestOf(pCands, x => [N(x.name), NK(x.name)], keys,
      x => nm.single || [N(x.group || ""), N(x.name)].some(v => v && gKey && (v.includes(gKey) || gKey.includes(v))));
    let prototype = null;
    if (pTop) {
      const x = pTop.c;
      prototype = { version: (spec.prototype && spec.prototype.version) || "", role: x.roleName || x.role || "",
        menu: [x.group, x.name].filter(Boolean).join(" › ") };
      if (x.goSys !== undefined && x.goSys !== null) prototype.goSys = x.goSys; else if (x.route) prototype.route = x.route;
      Object.assign(prototype, { desc: x.desc || "", match: MATCH[pTop.best], level: x.level || (x.route ? "업무" : "화면"), source: x.source || "" });
    }
    const [status, why] = statusOf(t);
    // 제목: 화면 이름이 같으면 그 이름, 아니면 '업무 화면 › 작업' 꼴(업무 낱말과 같은 화면 · 메뉴 이름을 찾아 보기 좋게)
    let title = t.title || "";
    if (!title && screen && sTop.best === 3) title = screen.name;
    if (!title && prototype && pTop.best === 3) title = String(pTop.c.name);
    if (!title && !nm.single) {
      const parentName = [screen && screen.name.split(" › ")[0], pTop && pTop.c.name].find(x => x && N(x) === gKey);
      if (parentName) title = parentName + " › " + nm.s;
    }
    if (!title) title = String(t.name || id);
    const hints = [];
    if (prototype && prototype.desc) hints.push("프로토타입 설명: " + prototype.desc);
    if (screen && screen.func && !STALE_FUNC.test(screen.func.trim())) hints.push("프로그램목록 기능: " + screen.func);
    for (const h of t.hints || []) hints.push(h);
    out.push({
      id, title, status, assignee: t.assignee || "나", bundle: null,
      wbs: { phase: t.phase || "", group: t.group || "", no: t.no || "", name: t.name || "", who: t.who || "",
        start: t.start || "", end: t.end || "", done: t.done || "", note: t.note || "", row: t.row ?? "" },
      screen, prototype, flags: (t.flags || []).slice(), stages: [], criteria: [], after: (t.after || []).slice(), hints,
      history: [{ at: nowIso(), by: "import", to: status, note: why }],
      rev: 1, approval: null, commits: [], pushed: false, questions: [], evidence: [],
      _g: gKey, _gName: nm.g, _guess: !!(prototype && pTop.best === 1),
      _target: prototype ? (prototype.goSys !== undefined ? "goSys(" + prototype.goSys + ")" : prototype.route || "") : "",
    });
    report.push([id, title, screen ? screen.programId + " " + screen.match : "-", prototype ? prototype.menu + " " + prototype.match : "-"].join("\t"));
  });
  const count = new Map();
  for (const c of out) count.set(c.id, (count.get(c.id) || 0) + 1);
  const dup = [...count].filter(([, n]) => n > 1).map(([id]) => id);
  if (dup.length) die("카드 ID가 겹칩니다: " + dup.join(", ") + "\n단계 이름에 글자(A. · C.)가 없으면 단계마다 번호가 겹칠 수 있습니다. tasks에 id를 직접 적습니다(예: \"분석1-1\").");
  // 묶음: WBS 업무 낱말이 같거나 프로토타입 화면이 같은 카드끼리(같은 화면 틀을 함께 고칠 가능성이 크다)
  const parent = new Map(out.map(c => [c.id, c.id]));
  const find = x => parent.get(x) === x ? x : (parent.set(x, find(parent.get(x))), parent.get(x));
  const reasons = new Map();
  const groupBy = (keyOf, whyOf) => {
    const m = new Map();
    for (const c of out) { const k = keyOf(c); if (k) m.set(k, (m.get(k) || []).concat(c)); }
    for (const [k, cs] of m) {
      if (cs.length < 2) continue;
      for (const c of cs) { parent.set(find(c.id), find(cs[0].id)); reasons.set(c.id, (reasons.get(c.id) || new Set()).add(whyOf(k, cs[0], cs))); }
    }
  };
  groupBy(c => c._g, (k, c) => "WBS 업무 낱말이 같음(" + c._gName + ")");
  groupBy(c => c._target, (k, c0, cs) => "프로토타입 화면이 같음(" + k + (cs.some(x => x._guess) ? " · 짐작 포함" : "") + ")");
  for (const c of out) {
    const mates = out.filter(x => x !== c && find(x.id) === find(c.id)).map(x => x.id).sort(byId);
    if (mates.length) c.bundle = { with: mates, why: [...(reasons.get(c.id) || [])] };
    delete c._g; delete c._gName; delete c._target; delete c._guess;
  }
  return { cards: out.sort((a, b) => byId(a.id, b.id)), report };
}

// 다시 가져오기: 출처 칸(WBS · 화면 · 프로토타입 · 힌트 · 묶음)만 새것으로, 진행 상태 · 이력은 판의 것을 지킨다
const SOURCE_KEYS = ["title", "wbs", "screen", "prototype", "hints", "bundle", "after"];
function mergeCard(old, fresh) {
  const changed = SOURCE_KEYS.filter(k => JSON.stringify(old[k]) !== JSON.stringify(fresh[k]));
  if (!changed.length) return null;
  const next = Object.assign({}, old);
  for (const k of changed) next[k] = fresh[k];
  next.rev = (Number(old.rev) || 0) + 1;
  next.history = (old.history || []).concat({ at: nowIso(), by: "import", from: old.status, to: old.status, note: "다시 가져오기 · 바뀐 칸 " + changed.join(", ") });
  return next;
}

function cmdMake(specPath, outOpt) {
  const spec = readJson(specPath);
  const repo = spec.repo ? path.resolve(path.dirname(specPath), spec.repo) : mainRepo(process.cwd());
  const dir = path.resolve(outOpt || (repo ? path.join(repo, "unpack", "board") : die("판 폴더를 정할 수 없습니다. --out으로 적거나 spec.json에 repo를 적습니다.")));
  fs.mkdirSync(path.join(dir, "tasks"), { recursive: true });
  // <저장소>/unpack/ 아래면 git에서 빼 둔다(작업판은 커밋하지 않는다)
  const parent = path.dirname(dir);
  if (repo && path.basename(parent) === "unpack" && path.resolve(path.dirname(parent)) === path.resolve(repo) && !fs.existsSync(path.join(parent, ".gitignore"))) {
    fs.writeFileSync(path.join(parent, ".gitignore"), "*\n");
  }
  const boardFile = path.join(dir, "board.json");
  const oldBoard = fs.existsSync(boardFile) ? readJson(boardFile) : null;
  // 다시 가져올 때는 판에 손으로 적은 값(pushRef 등)을 지키고, spec에 적힌 칸만 바꾼다
  const board = Object.assign({ title: "작업판", project: "", me: "", createdAt: nowIso(), columns: ["todo", "doing", "review", "done"], sources: [] }, oldBoard || {});
  for (const k of ["title", "project", "me", "sources", "pushRef"]) if (spec[k] !== undefined) board[k] = spec[k];
  board.boardPath = dir;
  if (spec.repo || !board.repo) board.repo = repo || "";
  // 프로토타입 판: 폴더와 여는 파일을 절대 경로로 남긴다. worktree의 상대 경로는 브랜치를 딴 때의 옛 판일 수 있어서다
  const pv = spec.prototype || {};
  if (pv.dir) {
    const pdir = path.resolve(repo || path.dirname(path.resolve(specPath)), pv.dir);
    if (!fs.existsSync(pdir)) die("프로토타입 폴더가 없습니다: " + pdir);
    if (pv.entry && !fs.existsSync(path.join(pdir, pv.entry))) die("프로토타입을 여는 파일이 없습니다: " + path.join(pdir, pv.entry));
    if (!pv.version) pv.version = path.basename(pdir);
    const was = oldBoard && oldBoard.prototype;
    board.prototype = { version: pv.version, dir: pdir, entry: pv.entry || "", setAt: was && was.dir === pdir ? was.setAt : nowIso() };
  } else if ((pv.items || []).length) {
    console.warn("주의: spec.prototype.dir이 없습니다. 프로토타입 폴더와 여는 파일(entry)을 적어야 AI가 옛 판을 열지 않습니다.");
  }
  // 명세에 쓸 자료(DDL · 요구사항 등): 절대 경로로 남긴다. 하나면 문자열로 적어도 되고, 폴더면 안의 파일(숨김 빼고 두 단계 깊이까지, 60개까지)로 편다
  // 명세를 저장한 뒤 명세에 이름이 나온 자료가 바뀌면 카드에 '명세 낡음'이 붙는다
  if (spec.refs !== undefined) {
    const base = repo || path.dirname(path.resolve(specPath)), refs = [];
    const add = (kind, label, p) => { if (!refs.some(r => r.path.toLowerCase() === p.toLowerCase())) refs.push({ kind, label, path: p }); };
    for (const r of Array.isArray(spec.refs) ? spec.refs : spec.refs ? [spec.refs] : []) {
      const o = typeof r === "string" ? { path: r } : r || {};
      if (!o.path) die("refs 항목에 path가 없습니다: " + JSON.stringify(r));
      const p = path.resolve(base, String(o.path)), kind = String(o.kind || "");
      let st;
      try { st = fs.statSync(p); } catch (e) { die(e.code === "ENOENT" || e.code === "ENOTDIR" ? "명세 자료가 없습니다: " + p : "명세 자료를 읽지 못했습니다(" + e.code + "): " + p); }
      if (st.isFile()) { add(kind, String(o.label || path.basename(p)), p); continue; }
      if (!st.isDirectory()) die("명세 자료가 파일도 폴더도 아닙니다: " + p);
      const files = [];
      const walk = (d, depth) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          if (e.name.startsWith(".") || e.name.startsWith("~$")) continue;   // 숨김 · 오피스 임시 파일
          if (e.isFile()) files.push(path.join(d, e.name));
          else if (e.isDirectory() && depth < 2) walk(path.join(d, e.name), depth + 1);
        }
      };
      walk(p, 1);
      if (!files.length) die("명세 자료 폴더에 파일이 없습니다: " + p);
      if (files.length > 60) die("명세 자료 폴더의 파일이 " + files.length + "개입니다(60개까지): " + p + "\n볼 파일을 하나씩 적거나 더 좁은 폴더를 적습니다.");
      for (const f of files) add(kind, path.basename(f), f);
    }
    board.refs = refs;
  }
  // 개발 DB 구조를 읽는 방법(글만). 접속 정보(비밀번호 · 토큰)는 판에 남기지 않는다
  if (spec.db !== undefined) {
    const how = String((spec.db && typeof spec.db === "object" ? spec.db.how : spec.db) || "").trim();
    const leaks = findSecrets(how);
    if (leaks.some(x => x.strong)) {
      die("db.how에 접속 정보(" + leaks.filter(x => x.strong).map(x => x.what).join(" · ") + ")가 보입니다. 읽는 방법만 적고, 비밀번호는 환경 변수나 그 PC의 설정 파일에 둡니다.");
    }
    for (const x of leaks) console.warn("주의: db.how에 접속 정보처럼 보이는 값(" + x.what + ")이 있습니다 — 접속 정보면 지웁니다");
    if (how) board.db = { how }; else delete board.db;
  }
  writeJson(boardFile, board);
  const { cards, report } = makeCards(spec);
  let added = 0, updated = 0, kept = 0;
  const marked = [];
  for (const c of cards) {
    const p = path.join(dir, "tasks", c.id + ".json");
    if (!fs.existsSync(p)) { writeJson(p, c); added++; continue; }
    const old = readJson(p);
    let next = mergeCard(old, c);
    // 프로토타입 판이 바뀌면 진행 중 · 확인 대기 카드에 표시를 붙인다(옛 판을 보고 만들었을 수 있다). plan을 다시 적으면 지워진다
    const nv = board.prototype && board.prototype.version, ov = old.prototype && old.prototype.version;
    if (nv && ov && ov !== nv && (old.status === "doing" || old.status === "review")) {
      if (!next) next = Object.assign({}, old, { rev: (Number(old.rev) || 0) + 1, history: (old.history || []).slice() });
      next.flags = (next.flags || []).filter(f => !/^프로토타입 새 판 /.test(f)).concat("프로토타입 새 판 " + nv + " — 바뀐 점 확인");
      next.history.push({ at: nowIso(), by: "import", from: old.status, to: old.status, note: "프로토타입 새 판 " + ov + " → " + nv });
      marked.push(c.id);
    }
    if (next) { writeJson(p, next); updated++; } else kept++;
  }
  const ids = new Set(cards.map(c => c.id));
  const gone = fs.readdirSync(path.join(dir, "tasks")).filter(n => n.endsWith(".json") && !ids.has(n.slice(0, -5)));
  buildHtml(dir);
  console.log("작업판: " + dir);
  console.log("카드 " + cards.length + "장 — 새로 " + added + " · 갱신 " + updated + " · 그대로 " + kept + (gone.length ? " · 가져오기 파일에 없는 카드 " + gone.length + "장(지우지 않음): " + gone.map(n => n.slice(0, -5)).join(", ") : ""));
  if (board.prototype) console.log("프로토타입: " + board.prototype.version + " · " + path.join(board.prototype.dir, board.prototype.entry || ""));
  for (const r of board.refs || []) console.log("명세 자료: " + [r.kind, r.label].filter(Boolean).join(" ") + " · " + r.path);
  if (board.db && board.db.how) console.log("개발 DB 구조 읽는 법: " + board.db.how);
  if (marked.length) console.log("프로토타입 새 판 " + board.prototype.version + " — 표시를 붙인 카드(진행 중 · 확인 대기): " + marked.join(", "));
  console.log("\n짝 맞춘 결과(ID · 제목 · 화면 · 프로토타입)\n" + report.join("\n"));
  if (repo) {
    try {
      const out = execFileSync(process.execPath, [path.join(dir, "board.mjs"), "sync", "--quiet"], { cwd: dir, encoding: "utf8", windowsHide: true });
      if (out.trim()) console.log("\n" + out.trim());
    } catch (e) { console.error("git 커밋 잇기(sync)는 건너뜀 — " + ((e.stderr || e.message || "") + "").trim()); }
  }
  console.log("\n화면: " + path.join(dir, "board.html"));
  console.log('AI 명령: node "' + path.join(dir, "board.mjs").replace(/\\/g, "/") + '" help');
}

function cmdRefresh(dir) {
  const d = path.resolve(dir || "");
  if (!fs.existsSync(path.join(d, "board.json")) || !fs.existsSync(path.join(d, "tasks"))) die("작업판 폴더가 아닙니다: " + d);
  buildHtml(d);
  console.log("화면과 명령을 새것으로 넣었습니다: " + path.join(d, "board.html"));
}

const argv = process.argv.slice(2);
if (argv[0] === "--refresh") cmdRefresh(argv[1]);
else if (argv[0] && !argv[0].startsWith("--")) {
  const i = argv.indexOf("--out");
  cmdMake(path.resolve(argv[0]), i >= 0 ? argv[i + 1] : null);
} else {
  die("사용법:\n  node make.mjs <spec.json> [--out <작업판 폴더>]\n  node make.mjs --refresh <작업판 폴더>");
}
