// 배치: 테이블 그림 크기 어림, 처음 놓기(FK 이웃을 가까이 둔 격자), 지난 .exerd에서 위치 · 메모 · 이름 · 보기 설정 이어받기, 새 테이블 자리 찾기.
import { readExerd, decodeStream, streamToTree } from './codec.mjs';

const K = (s) => String(s).toUpperCase();
// 글자 폭(eXERD 기본 글꼴 그림에서 잰 값): 한글 등 넓은 글자 12px, 그 밖 6.6px
const textWidth = (s) => { let w = 0; for (const ch of String(s == null ? '' : s)) w += ch.codePointAt(0) >= 0x1100 ? 12 : 6.6; return w; };
const CELL = {
  name: { head: '논리 이름', val: (c) => c.comment || c.name },
  oppositeModeName: { head: '물리 이름', val: (c) => c.name },
  domain: { head: '도메인', val: (c) => (c.domain ? c.domain.name : '') },
  dataType: { head: '데이터 타입', val: (c) => c.dataType || c.type },
  nullable: { head: '널 허용', val: (c) => (c.nn ? 'N-N' : 'NULL') },
};
export const DEFAULT_CELLS = ['name', 'domain', 'dataType', 'oppositeModeName', 'nullable'];

/** 테이블 그림 크기 어림: 높이 = 제목 + 칸 머리 + 컬럼마다 20px, 너비 = 보이는 칸마다 가장 긴 글자 + 여백 (사용자 그림에서 잰 값) */
export function estimateSize(t, cells = DEFAULT_CELLS) {
  let w = 22;
  for (const k of cells) {
    const cell = CELL[k];
    if (!cell) { w += 80; continue; }
    w += Math.max(textWidth(cell.head) + 12, ...t.cols.map(c => textWidth(cell.val(c)))) + 14;
  }
  w = Math.max(w, textWidth(t.comment || t.name) + 40, 160);
  return { w: Math.ceil(w), h: 36 + 20 * Math.max(1, t.cols.length) };
}

const adjacency = (tables) => {
  const adj = new Map(tables.map(t => [K(t.name), new Set()]));
  for (const t of tables) for (const fk of t.fks) {
    const a = K(t.name), b = K(fk.parent);
    if (a !== b && adj.has(b) && !fk.bad) { adj.get(a).add(b); adj.get(b).add(a); }
  }
  return adj;
};

/** 한 가지 열 수로 격자에 놓는다: 연결 많은 테이블부터 너비 우선, 이미 놓인 FK 이웃과 칸 거리 합이 가장 작은 빈 칸 */
function gridOnce(tables, sizes, adj, cols, gapX, gapY) {
  const names = tables.map(t => K(t.name));
  const pos = new Map(names.map((n, i) => [n, i]));
  const deg = (n) => adj.get(n).size;
  const byPriority = (a, b) => deg(b) - deg(a) || pos.get(a) - pos.get(b);
  const order = []; const seen = new Set();
  for (const start of [...names].sort(byPriority)) {
    if (seen.has(start) || deg(start) === 0) continue;
    const q = [start]; seen.add(start);
    while (q.length) { const n = q.shift(); order.push(n); for (const m of [...adj.get(n)].sort(byPriority)) if (!seen.has(m)) { seen.add(m); q.push(m); } }
  }
  for (const n of names) if (!seen.has(n)) order.push(n);
  const N = order.length; const rows = Math.ceil(N / cols) + 1;
  const free = []; for (let k = 0; k < rows * cols; k++) free.push(k);
  const center = [(rows - 1) / 2, (cols - 1) / 2];
  const cell = new Map();
  for (const n of order) {
    const placed = [...adj.get(n)].filter(m => cell.has(m)).map(m => cell.get(m));
    let best = -1, bestScore = Infinity;
    for (const k of free) {
      const r = Math.floor(k / cols), c = k % cols;
      const s = placed.length ? placed.reduce((a, p) => a + Math.hypot(p[0] - r, p[1] - c), 0) : deg(n) > 0 ? Math.hypot(r - center[0], c - center[1]) : k;
      if (s < bestScore - 1e-9) { best = k; bestScore = s; }
    }
    free.splice(free.indexOf(best), 1);
    cell.set(n, [Math.floor(best / cols), best % cols]);
  }
  const usedR = [...new Set([...cell.values()].map(v => v[0]))].sort((a, b) => a - b);
  const usedC = [...new Set([...cell.values()].map(v => v[1]))].sort((a, b) => a - b);
  for (const [n, [r, c]] of cell) cell.set(n, [usedR.indexOf(r), usedC.indexOf(c)]);
  const colW = Array(usedC.length).fill(0), rowH = Array(usedR.length).fill(0);
  for (const [n, [r, c]] of cell) { colW[c] = Math.max(colW[c], sizes.get(n).w); rowH[r] = Math.max(rowH[r], sizes.get(n).h); }
  const x0 = 30, y0 = 30;
  const colX = []; let x = x0; for (let c = 0; c < colW.length; c++) { colX[c] = x; x += colW[c] + gapX; }
  const rowY = []; let y = y0; for (let r = 0; r < rowH.length; r++) { rowY[r] = y; y += rowH[r] + gapY; }
  const rects = new Map();
  for (const [n, [r, c]] of cell) rects.set(n, { x: colX[c], y: rowY[r], w: sizes.get(n).w, h: sizes.get(n).h });
  let dist = 0; for (const [a, set] of adj) for (const b of set) if (a < b) { const p = cell.get(a), q = cell.get(b); dist += Math.hypot(p[0] - q[0], p[1] - q[1]); }
  return { rects, width: x - gapX, height: y - gapY, columns: colW.length, rows: rowH.length, dist };
}

/** 처음 놓기: 열 수를 바꿔 가며 전체 가로세로 비가 한 장(A4 가로 1.41)에 가장 가까운 것을 고른다 */
export function layoutFresh(tables, sizes, opts = {}) {
  const gapX = opts.gapX ?? 80, gapY = opts.gapY ?? 60, target = opts.aspect ?? 1.414;
  const adj = adjacency(tables);
  if (!tables.length) return { rects: new Map(), width: 0, height: 0, columns: 0, rows: 0 };
  let best = null;
  for (let cols = 1; cols <= tables.length; cols++) {
    const g = gridOnce(tables, sizes, adj, cols, gapX, gapY);
    g.score = Math.abs(Math.log((g.width / g.height) / target));
    if (!best || g.score < best.score - 1e-9) best = g;
    if (g.width / g.height > target * 3) break;
  }
  return best;
}

// 어림 크기로 겹치는 표 쌍(이름)
export const overlapPairs = (rects) => {
  const list = [...rects.entries()]; const out = [];
  for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
    const [an, a] = list[i], [bn, b] = list[j];
    if (a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h) out.push([an, bn]);
  }
  return out;
};
export const overlapCount = (rects) => overlapPairs(rects).length;
const parsePoint = (s) => { const m = String(s || '').match(/Point\(\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*\)/); return m ? { x: +m[1], y: +m[2] } : null; };
export const pointText = (x, y) => 'Point(' + Math.round(x) + '.0, ' + Math.round(y) + '.0)';

/** 새 테이블 자리: 이미 놓인 것과 겹치지 않는 자리 가운데 FK 이웃(놓인 것) 가까운 곳. 이웃이 없으면 그림 아래쪽에 왼쪽부터 */
// 이어받은 메모가 차지하는 자리: 위치 + 크기(manualSize, 없으면 글로 어림) — 새 표를 놓을 때 피한다
export function noteRects(notes) {
  const out = [];
  for (const n of notes) {
    const p = parsePoint(n.props.location); if (!p) continue;
    const m = String(n.props.manualSize || '').match(/\(\s*([\d.]+)\s*,\s*([\d.]+)\s*\)/);
    const lines = String(n.props.text || '').split(/\r?\n/);
    const manual = m && +m[1] > 0 && +m[2] > 0;
    out.push({ x: p.x, y: p.y, w: manual ? +m[1] : Math.max(80, Math.ceil(Math.max(...lines.map(textWidth))) + 24), h: manual ? +m[2] : Math.max(40, lines.length * 18 + 16) });
  }
  return out;
}

export function placeNew(tables, rects, sizes, obstacles = [], gap = 60) {
  const adj = adjacency(tables);
  const placed = [];
  const near = (r, q) => r.x < q.x + q.w + gap && q.x < r.x + r.w + gap && r.y < q.y + q.h + gap && q.y < r.y + r.h + gap;
  const hits = (r) => { for (const q of rects.values()) if (near(r, q)) return true; for (const q of obstacles) if (near(r, q)) return true; return false; };
  const todo = tables.map(t => K(t.name)).filter(n => !rects.has(n));
  todo.sort((a, b) => [...adj.get(b)].filter(m => rects.has(m)).length - [...adj.get(a)].filter(m => rects.has(m)).length);
  // FK 이웃이 없는 표는 이어받은 그림 아래에 줄을 바꿔 가며 놓는다: 줄 폭은 그림 폭, 좁으면 모든 표 넓이로 어림한 폭(가로:세로 1.414)
  const base = [...rects.values(), ...obstacles];
  const bMinX = base.length ? Math.min(...base.map(r => r.x)) : 30, bMaxX = base.length ? Math.max(...base.map(r => r.x + r.w)) : 30, bMaxY = base.length ? Math.max(...base.map(r => r.y + r.h)) : 30;
  const area = [...rects.keys(), ...todo].reduce((a, n) => { const s = sizes.get(n); return a + (s.w + gap) * (s.h + gap); }, 0);
  const rowRight = bMinX + Math.max(bMaxX - bMinX, Math.sqrt(area * 1.414));
  for (const n of todo) {
    const sz = sizes.get(n);
    const nb = [...adj.get(n)].map(m => rects.get(m)).filter(Boolean);
    const all = [...rects.values(), ...obstacles];
    const minX = all.length ? Math.min(...all.map(r => r.x)) : 30, minY = all.length ? Math.min(...all.map(r => r.y)) : 30;
    const maxX = all.length ? Math.max(...all.map(r => r.x + r.w)) : 30, maxY = all.length ? Math.max(...all.map(r => r.y + r.h)) : 30;
    let best = null;
    const cand = (x, y, score) => { const r = { x: Math.max(30, Math.round(x)), y: Math.max(30, Math.round(y)), w: sz.w, h: sz.h }; if (hits(r)) return; if (!best || score(r) < best.s) best = { r, s: score(r) }; };
    if (nb.length) {
      const cx = nb.reduce((a, r) => a + r.x + r.w / 2, 0) / nb.length, cy = nb.reduce((a, r) => a + r.y + r.h / 2, 0) / nb.length;
      const score = (r) => Math.hypot(r.x + r.w / 2 - cx, r.y + r.h / 2 - cy);
      for (let y = minY - sz.h - gap; y <= maxY + gap; y += 40) for (let x = minX - sz.w - gap; x <= maxX + gap; x += 40) cand(x, y, score);
    }
    if (!best) { const score = (r) => r.y * 100000 + r.x; for (let y = bMaxY + gap; !best; y += 40) for (let x = bMinX; x === bMinX || x + sz.w <= rowRight; x += 40) cand(x, y, score); }
    rects.set(n, best.r); placed.push(n);
  }
  return placed;
}

const dataOf = (n, meta) => {
  const mc = meta.cls(n.$class); const o = {};
  for (const f of mc.features) if (!f.ref && Object.prototype.hasOwnProperty.call(n, f.name) && f.name !== 'UUID') o[f.name] = n[f.name];
  return o;
};

/**
 * 지난 .exerd에서 이어받을 것을 읽는다: 테이블 위치(물리명으로 짝), 메모, 다이어그램 · 업무영역 · 스키마 · DB 모델 이름, termFilePath, 보기 설정 · 프리셋 · 인쇄 설정.
 * 반환: { productId, positions: Map(물리명 대문자 → {location, columnFilter, theme, x, y}), notes, names, termFilePath, viewSettings, presets, printSettings, tables, warnings }
 */
export function readPrevious(buf, meta) {
  const ex = readExerd(buf);
  const tree = streamToTree(decodeStream(ex.bin, meta));
  const index = new Map();
  const walk = (n) => { if (!n || typeof n !== 'object') return; if (Array.isArray(n)) { n.forEach(walk); return; } if (n.$ref !== undefined) return; if (n.$id !== undefined) index.set(n.$id, n); for (const v of Object.values(n)) if (v && typeof v === 'object') walk(v); };
  tree.roots.forEach(walk);
  const R = (x) => (x && x.$ref !== undefined ? index.get(x.$ref) : x);
  const doc = tree.roots[0]; const warnings = [];
  if (!doc || doc.$class !== 'e:Document') throw new Error('eXERD 문서가 아닙니다');
  const diagrams = [];
  for (const ba of doc.businessAreas || []) for (const dg of ba.diagrams || []) diagrams.push({ ba, dg, n: (dg.diagramEntry || []).filter(e => e.$class === 'e:TableDiagram').length });
  diagrams.sort((a, b) => b.n - a.n);
  if (!diagrams.length) throw new Error('다이어그램이 없습니다');
  const { ba, dg } = diagrams[0];
  if (diagrams.length > 1) warnings.push('지난 파일에 다이어그램이 ' + diagrams.length + "개 있습니다 — 테이블이 가장 많은 '" + (dg.logicalName || '') + "'의 배치만 이어받습니다(" + diagrams.slice(1).map(d => "'" + (d.dg.logicalName || '') + "'").join(', ') + ' 은 버림)');
  const positions = new Map(); const tdTable = new Map();
  for (const e of dg.diagramEntry || []) {
    if (e.$class !== 'e:TableDiagram') continue;
    const t = R(e.table); if (!t || !t.physicalName) continue;
    const p = parsePoint(e.location); if (!p) continue;
    positions.set(K(t.physicalName), { location: e.location, columnFilter: e.columnFilter, theme: e.theme, x: p.x, y: p.y });
    tdTable.set(e, t.physicalName);
  }
  const notes = [];
  for (const e of dg.diagramEntry || []) {
    if (e.$class === 'e:TableDiagram') continue;
    if (e.$class !== 'e:Note') { warnings.push('다이어그램의 ' + e.$class.replace(/^e:/, '') + ' 항목은 이어받지 못했습니다'); continue; }
    const target = R(e.target);
    let targetTable = null, targetLost = false;
    if (target) { if (tdTable.has(target)) targetTable = tdTable.get(target); else targetLost = true; }
    notes.push({ UUID: e.UUID, props: dataOf(e, meta), targetTable, targetLost, text: String(e.text || '').slice(0, 30) });
  }
  const schema = R(doc.activeSchema) || (doc.databaseModel && doc.databaseModel.schema && doc.databaseModel.schema[0]);
  const dbm = doc.databaseModel;
  const nm = (n) => (n ? { logical: n.logicalName, physical: n.physicalName } : null);
  const tables = []; for (const s of (dbm && dbm.schema) || []) for (const t of s.tables || []) tables.push(t.physicalName);
  return {
    productId: doc.productId, positions, notes, tables, warnings,
    names: { diagram: nm(dg), area: nm(ba), schema: nm(schema), db: nm(dbm) },
    termFilePath: doc.configuration ? doc.configuration.termFilePath : undefined,
    viewSettings: dg.viewSettings ? dataOf(dg.viewSettings, meta) : null,
    presets: doc.configuration && doc.configuration.viewSettingsPreset ? doc.configuration.viewSettingsPreset.map(v => dataOf(v, meta)) : null,
    printSettings: dg.printSettings ? dataOf(dg.printSettings, meta) : null,
    cells: dg.viewSettings && dg.viewSettings.cellsToShow,
  };
}
