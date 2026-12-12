// 그림 찍기와 물어볼 것 페이지 만들기 — dict.mjs의 shot · ask가 부른다. 내장 모듈만 쓴다(HTML은 Node 22 이상의 전역 WebSocket).
// shoot(jobs, { outDir, timeoutMs }): 화면설계서(pptx)는 PowerPoint(Windows, shot-pptx.ps1)로, 프로토타입(HTML)은 Chrome · Edge headless(CDP)로 찍고
// 화면 이름이 있는 곳에 빨간 상자를 그린다.
//   job    { id, kind: "pptx" | "html" | "pdf", file, page | line, texts: [화면 이름, …], src?: 줄을 셀 HTML 원본 }
//   result { id, ok: 그림(full)이 생겼다, found: 글자를 찾았다, exact: 칸 · 요소의 글자 전체가 화면 이름과 같다, full, crop, note }
// makePage(data, { out, clean, cwd }): look의 기본 틀에 DATA를 채워 쓰고 look의 embed.mjs · check.mjs를 돌린다.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PS1 = path.join(HERE, "shot-pptx.ps1");
const LOOK = path.join(HERE, "..", "..", "look", "assets");
const VIEW = { width: 1440, height: 900 };   // HTML을 찍는 화면 크기(CSS px, 배율 1)
const sleep = ms => new Promise(r => setTimeout(r, ms));
// 늦어도 ms 안에 끝난다(약속이 실패해도 undefined). 기다린 타이머는 지운다(남은 타이머가 프로세스를 붙잡지 않게)
const within = (p, ms) => new Promise(resolve => {
  const t = setTimeout(() => resolve(undefined), ms);
  p.then(v => { clearTimeout(t); resolve(v); }, () => { clearTimeout(t); resolve(undefined); });
});
const fail = (j, note) => ({ id: j.id, ok: false, found: false, exact: false, full: "", crop: "", note });
const firstLine = s => String(s || "").split(/\r?\n/).map(x => x.trim()).find(Boolean) || "";

// 지우기: fs.rmSync · fs.cpSync는 쓰지 않는다. Node 24 · 코드페이지 949에서는 경로에 한글이 있으면 예외 없이 프로세스가 끝난다.
// look/assets/embed.mjs처럼 unlink · rmdir로 하나씩 지운다(링크는 따라가지 않고 링크만 지운다)
export function removePath(p) {
  const st = fs.lstatSync(p, { throwIfNoEntry: false });
  if (!st) return;
  if (st.isDirectory()) {
    for (const n of fs.readdirSync(p)) removePath(path.join(p, n));
    fs.rmdirSync(p);
  } else fs.unlinkSync(p);
}
// 막 끝난 브라우저 · PowerPoint가 파일을 쥐고 있으면 잠금이 풀릴 때까지 몇 번 다시 지운다
async function removeLater(p, tries) {
  for (let i = 0; i < (tries || 10); i++) {
    try { removePath(p); return true; } catch (_) { await sleep(300); }
  }
  return false;
}

// 명령 하나를 돌려 끝나기를 기다린다. 시간이 넘으면 끝낸다(timedOut)
function run(cmd, args, timeoutMs) {
  return new Promise(resolve => {
    let out = "", timedOut = false, p;
    try { p = spawn(cmd, args, { windowsHide: true }); } catch (e) { resolve({ code: null, out, error: e }); return; }
    const t = setTimeout(() => { timedOut = true; try { p.kill(); } catch (_) { /* 이미 끝났다 */ } }, timeoutMs);
    p.stdout.on("data", d => { out += d; });
    p.stderr.on("data", d => { out += d; });
    p.on("error", e => { clearTimeout(t); resolve({ code: null, out, error: e }); });
    p.on("close", code => { clearTimeout(t); resolve({ code, out, timedOut }); });
  });
}

// ── 화면설계서(pptx) ───────────────────────────────────
// shot-pptx.ps1을 한 번 불러 파일마다 한 번 열고 여러 쪽을 찍는다. 한글(경로 · 화면 이름)은 명령줄이 아니라 UTF-8 JSON 파일로 넘긴다.
// ps1은 ASCII만 쓰니(Windows PowerShell 5.1은 BOM 없는 파일을 ANSI로 읽는다) 알림은 코드로 받아 여기서 한국어로 바꾼다
const PPT_NOTE = [
  [/^no-powerpoint$/, () => "PowerPoint가 없어 그림을 못 만들었다"],
  [/^page-out-of-range:(\d+)$/, m => "쪽 번호가 슬라이드 수(" + m[1] + ")보다 크다"],
  [/^open-failed: ?([\s\S]*)$/, m => "파일을 열지 못했다 — " + firstLine(m[1])],
  [/^failed: ?([\s\S]*)$/, m => "그림을 만들지 못했다 — " + firstLine(m[1])],
];
const pptNote = s => {
  for (const [re, f] of PPT_NOTE) { const m = String(s || "").match(re); if (m) return f(m); }
  return String(s || "");
};
// 끊긴 shot이 남긴 PowerPoint 치우기: ps1은 PowerPoint를 새로 띄우면 표시 파일(작업 폴더와 임시 폴더의 unpack-shot-pptx.pid)에
// { pids, owner(PowerShell PID), work(사본 폴더) }를 적고 끝나면 지운다. 남은 표시 파일의 PID가 창 없는 POWERPNT면 taskkill하고 사본 폴더를 지운다.
// 표시 파일을 쓴 PowerShell이 아직 돌면(다른 shot이 쓰는 중) 건드리지 않는다(force는 방금 끊은 우리 것)
const PPT_MARK = path.join(os.tmpdir(), "unpack-shot-pptx.pid");
async function endStalePptx(markFile, force) {
  let m;
  try { m = JSON.parse(fs.readFileSync(markFile, "utf8").replace(/^\uFEFF/, "")); } catch (_) { return; }
  if (!force && m.owner) { try { process.kill(Number(m.owner), 0); return; } catch (_) { /* 끝났다 — 남은 것을 치운다 */ } }
  const pids = [].concat(m.pids || []).map(Number).filter(n => Number.isInteger(n) && n > 0);
  if (pids.length) {
    const ps = "foreach ($i in @(" + pids.join(",") + ")) { $p = Get-Process -Id $i -ErrorAction SilentlyContinue; "
      + "if ($p -and $p.ProcessName -eq 'POWERPNT' -and $p.MainWindowHandle -eq 0) { $i } }";
    const r = await run("powershell.exe", ["-NoProfile", "-Command", ps], 30000);
    for (const pid of String(r.out).split(/\s+/).filter(x => /^\d+$/.test(x))) await run("taskkill", ["/PID", pid, "/F"], 15000);
  }
  try { fs.unlinkSync(markFile); } catch (_) { /* 이미 없다 */ }
  if (m.work && /^unpack-shot-/.test(path.basename(String(m.work)))) await removeLater(String(m.work), 20);
}
async function shootPptx(jobs, outDir, timeoutMs) {
  if (process.platform !== "win32") return jobs.map(j => fail(j, "PowerPoint가 없어 그림을 못 만들었다"));
  await endStalePptx(PPT_MARK, false);
  // 시간 한도: 따로 주지 않으면 60초 + 설계서마다 40초 + 쪽마다 8초(PowerPoint를 띄우고 큰 설계서를 여는 데 오래 걸린다)
  const limit = timeoutMs || 60000 + 40000 * new Set(jobs.map(j => path.resolve(j.file))).size + 8000 * jobs.length;
  const late = "시간 초과(" + Math.round(limit / 1000) + "초)";
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "unpack-shot-"));
  try {
    const jobFile = path.join(work, "job.json"), outFile = path.join(work, "result.json"), mark = path.join(work, "pptx.pid");
    fs.writeFileSync(jobFile, JSON.stringify({ outDir, pidFiles: [mark, PPT_MARK], jobs: jobs.map(j => ({ id: j.id, file: path.resolve(j.file), page: j.page, texts: j.texts || [] })) }));
    const r = await run("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", PS1, "-Job", jobFile, "-Out", outFile], limit);
    // 결과는 쪽 하나를 찍을 때마다 다시 쓰니 끊겼어도 찍은 것은 읽는다(옮기던 중이면 .tmp)
    let res = null;
    for (const f of [outFile, outFile + ".tmp"]) {
      if (res) break;
      try { res = JSON.parse(fs.readFileSync(f, "utf8").replace(/^\uFEFF/, "")); } catch (_) { /* 없으면 아래에서 실패로 적는다 */ }
    }
    if (r.timedOut) {
      // 끊은 PowerShell이 띄운 PowerPoint(창 없음)를 끄고 표시 파일 · 사본을 지운다
      await endStalePptx(mark, true);
      try {
        const t = JSON.parse(fs.readFileSync(PPT_MARK, "utf8").replace(/^\uFEFF/, ""));
        if (path.resolve(String(t.work)) === path.resolve(work)) fs.unlinkSync(PPT_MARK);
      } catch (_) { /* 없다 */ }
    }
    if (!res) {
      const why = r.error ? r.error.message : r.timedOut ? late : firstLine(r.out) || "종료 코드 " + r.code;
      return jobs.map(j => fail(j, "PowerPoint로 그림을 만들지 못했다 — " + why));
    }
    const byId = new Map([].concat(res.results || []).map(x => [String(x.id), x]));
    return jobs.map(j => {
      const x = byId.get(j.id);
      if (!x) return fail(j, r.timedOut ? "PowerPoint로 그림을 만들지 못했다 — " + late : "PowerPoint가 결과를 내지 않았다");
      return { id: j.id, ok: !!x.ok, found: !!x.found, exact: !!x.exact, full: x.full || "", crop: x.crop || "", note: x.ok && !x.found ? "글자를 찾지 못해 쪽 전체만 찍었다" : pptNote(x.note) };
    });
  } finally { await removeLater(work, 20); }
}

// ── 프로토타입(HTML) ───────────────────────────────────
// 브라우저 찾기: CHROME_PATH → Windows의 Chrome · Edge 기본 경로 → macOS /Applications → Linux which
function findBrowser() {
  const env = process.env.CHROME_PATH;
  if (env && fs.existsSync(env)) return env;
  if (process.platform === "win32") {
    const bases = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA].filter(Boolean);
    for (const rel of [["Google", "Chrome", "Application", "chrome.exe"], ["Microsoft", "Edge", "Application", "msedge.exe"]])
      for (const b of bases) { const p = path.join(b, ...rel); if (fs.existsSync(p)) return p; }
    return null;
  }
  if (process.platform === "darwin") {
    return ["Google Chrome.app/Contents/MacOS/Google Chrome", "Microsoft Edge.app/Contents/MacOS/Microsoft Edge", "Chromium.app/Contents/MacOS/Chromium"]
      .map(p => "/Applications/" + p).find(p => fs.existsSync(p)) || null;
  }
  for (const n of ["google-chrome", "chromium", "chromium-browser", "microsoft-edge"]) {
    const r = spawnSync("which", [n], { encoding: "utf8" });
    const p = r.status === 0 ? firstLine(r.stdout) : "";
    if (p) return p;
  }
  return null;
}
// DevToolsActivePort(첫 줄 포트, 둘째 줄 경로)가 생길 때까지 기다린다. 브라우저가 먼저 끝나면 null
async function waitPort(dir, ms, proc) {
  const f = path.join(dir, "DevToolsActivePort"), end = Date.now() + ms;
  while (Date.now() < end) {
    if (proc.exitCode !== null) return null;
    try {
      const [port, p] = fs.readFileSync(f, "utf8").split(/\r?\n/);
      if (/^\d+$/.test(port) && p && p.trim()) return { port, path: p.trim() };
    } catch (_) { /* 아직 없다 */ }
    await sleep(100);
  }
  return null;
}
// CDP 연결: 보낸 id마다 답을 기다리고, 사건(method)은 듣는 함수들에 넘긴다
function connect(url) {
  return new Promise((resolve, reject) => {
    if (typeof WebSocket !== "function") { reject(new Error("이 Node에는 WebSocket이 없다(Node 22 이상이 필요하다)")); return; }
    const ws = new WebSocket(url), pending = new Map(), listeners = new Set();
    let seq = 0;
    const api = {
      send(method, params, sessionId) {
        const id = ++seq, msg = { id, method, params: params || {} };
        if (sessionId) msg.sessionId = sessionId;
        return new Promise((res, rej) => {
          const t = setTimeout(() => { pending.delete(id); rej(new Error(method + "에 답이 없다")); }, 30000);
          pending.set(id, { res: v => { clearTimeout(t); res(v); }, rej: e => { clearTimeout(t); rej(e); } });
          try { ws.send(JSON.stringify(msg)); } catch (e) { pending.delete(id); clearTimeout(t); rej(e); }
        });
      },
      on(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      close() { try { ws.close(); } catch (_) { /* 이미 닫혔다 */ } },
    };
    ws.addEventListener("open", () => resolve(api));
    ws.addEventListener("error", () => reject(new Error("브라우저(CDP)에 붙지 못했다")));
    ws.addEventListener("close", () => { for (const p of pending.values()) p.rej(new Error("브라우저 연결이 끊겼다")); pending.clear(); });
    ws.addEventListener("message", ev => {
      let m;
      try { m = JSON.parse(String(ev.data)); } catch (_) { return; }
      if (m.id && pending.has(m.id)) {
        const p = pending.get(m.id);
        pending.delete(m.id);
        if (m.error) p.rej(new Error(m.error.message)); else p.res(m.result);
      } else if (m.method) for (const fn of [...listeners]) fn(m);
    });
  });
}
const waitEvent = (cdp, method, sessionId, ms) => new Promise(resolve => {
  const off = cdp.on(m => { if (m.method === method && m.sessionId === sessionId) { clearTimeout(t); off(); resolve(true); } });
  const t = setTimeout(() => { off(); resolve(false); }, ms);
});
// 여는 주소는 file URL이나 127.0.0.1 · localhost만이다(밖 주소는 열지 않는다)
function urlOf(file) {
  let u;
  try { u = /^[a-z][a-z0-9+.-]*:\/\//i.test(file) ? new URL(file) : pathToFileURL(path.resolve(file)); } catch (_) { return null; }
  if (u.protocol === "file:") return u.href;
  return (u.protocol === "http:" || u.protocol === "https:") && (u.hostname === "127.0.0.1" || u.hostname === "localhost") ? u.href : null;
}
// 원본 HTML에서 그 줄 앞에 화면 이름이 나온 수. pageFind와 같은 기준으로 센다: 태그마다 바로 뒤 글 · placeholder · aria-label ·
// value(input · textarea · button) 값 전체에서 공백 · '*' · ':'를 뺀 것이 화면 이름과 같으면 exact, 같지 않고 포함하면 any.
// 주석 · head · script · style · noscript · template은 세기 전에 앞에서부터 나오는 차례로 지운다(script 안의 '<!--'가 뒤를 삼키지 않게). 못 읽거나 세다가 실패하면 null(화면에서 첫째를 고른다)
async function sourceCount(j, url) {
  try { return await countBefore(j, url); } catch (_) { return null; }
}
async function countBefore(j, url) {
  const norm = s => String(s == null ? "" : s).replace(/[\s*:]/g, "");
  const want = (j.texts || []).map(norm).filter(Boolean);
  if (!j.line || !want.length) return null;
  let text = null;
  const local = j.src || (/^https?:/i.test(j.file) ? "" : path.resolve(j.file));
  if (local) { try { text = fs.readFileSync(local, "utf8"); } catch (_) { /* 못 읽으면 첫째를 고른다 */ } }
  else { try { const res = await fetch(url, { signal: AbortSignal.timeout(5000) }); if (res.ok) text = await res.text(); } catch (_) { /* 같다 */ } }
  if (text == null) return null;
  const before = text.split(/\r?\n/).slice(0, Math.max(0, j.line - 1)).join("\n")
    .replace(/<!--[\s\S]*?(?:-->|$)|<(head|script|style|noscript|template)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, " ");
  const decode = s => String(s || "").replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
  let exact = 0, any = 0;
  for (const m of before.matchAll(/<([a-zA-Z][\w:-]*)([^>]*)>([^<]*)|<\/[^>]*>([^<]*)/g)) {
    const vals = [m[1] ? m[3] : m[4]];
    if (m[1]) for (const a of m[2].matchAll(/(?:^|\s)(placeholder|aria-label|value)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi))
      if (a[1].toLowerCase() !== "value" || /^(input|textarea|button)$/i.test(m[1])) vals.push(a[2] ?? a[3] ?? a[4]);
    const ns = vals.map(v => norm(decode(v))).filter(Boolean);
    if (ns.some(v => want.includes(v))) exact++;
    else if (ns.some(v => want.some(w => v.includes(w)))) any++;
  }
  return { exact, any };
}
// 화면 안에서 돈다(Runtime.evaluate): 화면 이름이 있는 요소를 찾아 가운데로 스크롤하고 빨간 상자 div를 덧그린다.
// 정확히 맞음: 보이는 요소의 직속 글자 · placeholder · aria-label · value에서 공백 · '*' · ':'를 뺀 것이 화면 이름과 같다. 없으면 그 글자를 포함하는 것.
// 같은 글자가 여럿이면 원본에서 센 수(k)번째를 고르고, 셀 수 없거나 그 요소가 보이지 않으면 보이는 첫째를 고른다.
// label · th · dt면 짝(label[for] 대상, 다음 td · dd)까지 상자에 넣는다
function pageFind(texts, k) {
  const norm = s => String(s == null ? "" : s).replace(/[\s*:]/g, "");
  const want = texts.map(norm).filter(Boolean);
  if (!want.length || !document.body) return { found: false };
  const own = el => { let t = ""; for (const n of el.childNodes) if (n.nodeType === 3) t += n.nodeValue; return t; };
  const shown = el => { const r = el.getBoundingClientRect(), cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none"; };
  const exact = [], part = [];
  for (const el of document.body.querySelectorAll("*")) {
    if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(el.tagName)) continue;
    const vals = [own(el), el.getAttribute("placeholder"), el.getAttribute("aria-label"), /^(INPUT|TEXTAREA|BUTTON)$/.test(el.tagName) ? el.value : ""].map(norm).filter(Boolean);
    if (vals.some(v => want.includes(v))) exact.push(el);
    else if (vals.some(v => want.some(w => v.includes(w)))) part.push(el);
  }
  const isExact = exact.some(shown), list = isExact ? exact : part, n = k ? (isExact ? k.exact : k.any) : null;
  let pick = n != null && list[n] && shown(list[n]) ? list[n] : null, note = "";
  if (!pick) {
    pick = list.find(shown) || null;
    if (pick && n != null && list.length > 1) note = "줄 번호로 고른 " + (n + 1) + "번째가 보이지 않아 보이는 첫째를 골랐다";
  }
  if (!pick) return { found: false, count: list.length };
  const host = pick.closest("label, th, dt") || pick;
  let pair = null;
  if (host.tagName === "LABEL" && host.htmlFor) pair = document.getElementById(host.htmlFor);
  else if (host.tagName === "TH" || host.tagName === "DT") {
    const nx = host.nextElementSibling;
    if (nx && nx.tagName === (host.tagName === "TH" ? "TD" : "DD")) pair = nx;
  }
  host.scrollIntoView({ block: "center", inline: "center" });
  let rs = [host, pair].filter(e => e && shown(e)).map(e => e.getBoundingClientRect());
  if (!rs.length) rs = [pick.getBoundingClientRect()];
  const left = Math.min(...rs.map(r => r.left)), top = Math.min(...rs.map(r => r.top));
  const right = Math.max(...rs.map(r => r.right)), bottom = Math.max(...rs.map(r => r.bottom));
  const sx = window.scrollX, sy = window.scrollY, de = document.documentElement;
  const box = { x: left + sx - 4, y: top + sy - 4, w: right - left + 8, h: bottom - top + 8 };
  const mark = document.createElement("div");
  mark.style.cssText = "position:absolute;left:" + box.x + "px;top:" + box.y + "px;width:" + box.w + "px;height:" + box.h + "px;"
    + "outline:4px solid rgba(220,38,38,.95);outline-offset:0;z-index:2147483647;pointer-events:none;margin:0;padding:0;border:0;background:transparent;box-sizing:border-box";
  de.appendChild(mark);
  return { found: true, exact: isExact, count: list.length, note, box, sx, sy, vw: window.innerWidth, vh: window.innerHeight,
    docW: Math.max(de.scrollWidth, window.innerWidth), docH: Math.max(de.scrollHeight, window.innerHeight) };
}
async function shootPage(cdp, sid, j, outDir) {
  const url = urlOf(j.file);
  if (!url) return fail(j, "file 주소나 127.0.0.1 · localhost 주소만 연다 — " + j.file);
  const k = await sourceCount(j, url);
  const loaded = waitEvent(cdp, "Page.loadEventFired", sid, 15000);
  const nav = await cdp.send("Page.navigate", { url }, sid);
  if (nav && nav.errorText) return fail(j, "화면을 열지 못했다 — " + nav.errorText);
  await loaded;
  await sleep(700);
  const ev = await cdp.send("Runtime.evaluate", { expression: "(" + pageFind.toString() + ")(" + JSON.stringify(j.texts || []) + ", " + JSON.stringify(k) + ")", returnByValue: true }, sid);
  if (ev.exceptionDetails) throw new Error(firstLine((ev.exceptionDetails.exception && ev.exceptionDetails.exception.description) || ev.exceptionDetails.text));
  const f = (ev.result && ev.result.value) || { found: false };
  await sleep(150);   // 덧그린 상자가 그려질 때까지
  // 전체: 지금 보이는 화면(1440x900)을 너비 1200px로 줄여 찍는다(요소 주변 crop은 2배로 찍는다)
  const full = path.join(outDir, j.id + "-full.png");
  const view = { x: f.sx || 0, y: f.sy || 0, width: VIEW.width, height: VIEW.height, scale: Math.min(1, 1200 / VIEW.width) };
  fs.writeFileSync(full, Buffer.from((await cdp.send("Page.captureScreenshot", { format: "png", clip: view }, sid)).data, "base64"));
  if (!f.found) return { id: j.id, ok: true, found: false, exact: false, full, crop: "", note: "글자를 찾지 못해 화면 첫머리만 찍었다" };
  // 요소 주변: 상자를 가운데 두고 최소 520x300(CSS px)을 2배로 찍는다. clip은 문서 기준 좌표다
  const b = f.box, pad = 24;
  const cw = Math.min(Math.max(b.w + pad * 2, 520), f.docW), ch = Math.min(Math.max(b.h + pad * 2, 300), f.docH);
  const cx = Math.max(0, Math.min(b.x + b.w / 2 - cw / 2, f.docW - cw)), cy = Math.max(0, Math.min(b.y + b.h / 2 - ch / 2, f.docH - ch));
  const inView = cx >= f.sx && cy >= f.sy && cx + cw <= f.sx + f.vw && cy + ch <= f.sy + f.vh;
  const crop = path.join(outDir, j.id + "-crop.png");
  const shot = await cdp.send("Page.captureScreenshot", { format: "png", clip: { x: cx, y: cy, width: cw, height: ch, scale: 2 }, captureBeyondViewport: !inView }, sid);
  fs.writeFileSync(crop, Buffer.from(shot.data, "base64"));
  return { id: j.id, ok: true, found: true, exact: !!f.exact, full, crop, note: f.note || "" };
}
async function shootHtml(jobs, outDir, timeoutMs) {
  const exe = findBrowser();
  if (!exe) return jobs.map(j => fail(j, "Chrome · Edge가 없어 그림을 못 만들었다(CHROME_PATH로 경로를 알려 줄 수 있다)"));
  // 사용자 브라우저와 섞이지 않게 임시 폴더에 새 프로필을 쓴다
  const prof = fs.mkdtempSync(path.join(os.tmpdir(), "unpack-shot-chrome-")), end = Date.now() + timeoutMs;
  let proc = null, cdp = null;
  try {
    proc = spawn(exe, ["--headless=new", "--remote-debugging-port=0", "--user-data-dir=" + prof, "--no-first-run", "--no-default-browser-check",
      "--disable-extensions", "--hide-scrollbars", "about:blank"], { stdio: "ignore", windowsHide: true });
    proc.on("error", () => { /* 못 띄우면 아래 waitPort가 null을 낸다 */ });
    const at = await waitPort(prof, 15000, proc);
    if (!at) return jobs.map(j => fail(j, "브라우저를 띄우지 못했다 — " + exe));
    cdp = await connect("ws://127.0.0.1:" + at.port + at.path);
    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    // 화면이 alert · confirm을 띄우면 받아 넘긴다(대화상자가 떠 있으면 화면이 멈춘다)
    cdp.on(m => {
      if (m.method === "Page.javascriptDialogOpening" && m.sessionId === sessionId)
        cdp.send("Page.handleJavaScriptDialog", { accept: true }, sessionId).catch(() => { /* 이미 닫혔다 */ });
    });
    await cdp.send("Page.enable", {}, sessionId);
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: VIEW.width, height: VIEW.height, deviceScaleFactor: 1, mobile: false }, sessionId);
    const out = [];
    for (const j of jobs) {
      if (Date.now() > end) { out.push(fail(j, "시간 초과(" + Math.round(timeoutMs / 1000) + "초)")); continue; }
      try { out.push(await shootPage(cdp, sessionId, j, outDir)); }
      catch (e) { out.push(fail(j, "그림을 만들지 못했다 — " + e.message)); }
    }
    return out;
  } catch (e) {
    return jobs.map(j => fail(j, "브라우저로 그림을 만들지 못했다 — " + e.message));
  } finally {
    // Browser.close를 보내고, 프로세스가 남으면 끝낸다. 임시 프로필은 잠금이 풀릴 때까지 몇 번 다시 지운다
    if (cdp) { await within(cdp.send("Browser.close"), 3000); cdp.close(); }
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      await within(new Promise(r => proc.once("exit", r)), 5000);
      if (proc.exitCode === null && proc.signalCode === null) { try { proc.kill(); } catch (_) { /* 이미 끝났다 */ } await sleep(500); }
    }
    await removeLater(prof, 20);
  }
}

// 그림 찍기: pptx는 PowerPoint 한 번, HTML은 브라우저 한 번에 모아 찍는다. PDF는 아직 찍지 않는다
export async function shoot(jobs, opts) {
  const o = opts || {}, outDir = path.resolve(o.outDir || ".");
  fs.mkdirSync(outDir, { recursive: true });
  const got = new Map();
  for (const j of jobs) if (j.kind !== "pptx" && j.kind !== "html") got.set(j.id, fail(j, j.kind === "pdf" ? "PDF는 아직 그림으로 찍지 않는다" : "그림으로 찍을 수 없는 문서다"));
  const pptx = jobs.filter(j => j.kind === "pptx"), html = jobs.filter(j => j.kind === "html");
  if (pptx.length) for (const r of await shootPptx(pptx, outDir, o.timeoutMs)) got.set(r.id, r);
  if (html.length) for (const r of await shootHtml(html, outDir, o.timeoutMs || 180000)) got.set(r.id, r);
  return jobs.map(j => got.get(j.id));
}

// ── look 페이지 ──────────────────────────────────────
// look의 기본 틀(base.html)을 복사해 DATA를 채우고 look의 embed.mjs(그림 · 글꼴 넣기, --clean으로 임시 그림 지우기) · check.mjs를 돌린다.
// embed의 --clean은 지금 폴더 안만 지우니 cwd(저장소 최상위)를 받는다
export function makePage(data, o) {
  const base = path.join(LOOK, "base.html");
  if (!fs.existsSync(base)) throw new Error("look 기본 틀이 없다 — " + base);
  const re = /<script[^>]*\bid="data"[^>]*>[\s\S]*?<\/script>/, html = fs.readFileSync(base, "utf8");
  if (!re.test(html)) throw new Error("look 기본 틀에서 DATA 자리를 찾지 못했다 — " + base);
  const json = JSON.stringify(data, null, 2).replace(/</g, "\\u003c");
  fs.writeFileSync(o.out, html.replace(re, () => '<script type="application/json" id="data">\n' + json + "\n</script>"));
  const node = args => spawnSync(process.execPath, args, { cwd: o.cwd, encoding: "utf8", windowsHide: true });
  const text = r => ((r.stdout || "") + (r.stderr || "") + (r.error ? r.error.message : "")).trim();
  const em = node([path.join(LOOK, "embed.mjs"), o.out].concat(o.clean ? ["--clean", o.clean] : []));
  const ck = node([path.join(LOOK, "check.mjs"), o.out]);
  return { embedOk: em.status === 0, embed: text(em), checkOk: ck.status === 0, check: text(ck) };
}
// OS 오프너로 연다(Windows: cmd /c start "" <file>, macOS: open, 그 밖: xdg-open)
export function openFile(file) {
  const o = { detached: true, stdio: "ignore", windowsHide: true };
  const p = process.platform === "win32"
    ? spawn("cmd.exe", ["/d", "/s", "/c", '"start "" "' + file + '""'], Object.assign({ windowsVerbatimArguments: true }, o))
    : spawn(process.platform === "darwin" ? "open" : "xdg-open", [file], o);
  p.on("error", () => { /* 열지 못해도 페이지는 만들었다 */ });
  p.unref();
}
