#!/usr/bin/env node
// exerd 명령 — 검수한 DDL과 eXERD 사전(공통표준도메인.xdmn · 공통표준용어.xdic)으로 eXERD에서 바로 여는 .exerd를 쓴다.
// 기준: eXERD가 그 DDL을 역공학하고 도메인을 붙인 모델과 같게. 그림 내보내기는 사람이 eXERD에서 한다.
// 저장소 · db.json 읽기는 dict.mjs를 그대로 쓴다(플러그인 안에서 스킬 폴더는 늘 나란히 있다). Node 18 이상, 내장 모듈만. 사용법: node exerd.mjs help
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as dict from '../../dict/assets/dict.mjs';
import { loadFormat, readExerd, writeExerd, decodeStream, streamToTree, encodeTree, writeXmi } from './codec.mjs';
import { parseDdl } from './ddlparse.mjs';
import { readDomains, readTerms } from './xdict.mjs';
import { assignDomains, buildDocument, latin1Risks, latin1At, PRODUCTS } from './model.mjs';
import { estimateSize, layoutFresh, placeNew, noteRects, overlapPairs, readPrevious, pointText, DEFAULT_CELLS } from './layout.mjs';

const SCRIPT = fileURLToPath(import.meta.url);
const HERE = path.dirname(SCRIPT);
const CMD = 'node "' + SCRIPT.replace(/\\/g, '/') + '"';
const FORMAT = path.join(HERE, 'exerd-format.json');
const { stop, josa } = dict;
const BOOL = new Set(['json', 'relayout']);
const LIST_MAX = 15;
const KIND_LABEL = { mariadb: 'MariaDB', mysql: 'MySQL', postgresql: 'PostgreSQL', oracle: 'Oracle', tibero: 'Tibero', sqlserver: 'SQL Server', cubrid: 'CUBRID', altibase: 'Altibase' };
const PRODUCT_OF = { mariadb: 'my', mysql: 'my', postgresql: 'pg' };
const XDIC = '공통표준용어.xdic';
const DEFAULT_NAMES = { db: { logical: '새 데이터베이스', physical: 'NEW_DATABASE' }, schema: { logical: '내 스키마', physical: 'MY_SCHEMA' }, area: { logical: '기본 업무영역', physical: 'DEFAULT_AREA' } };
const K = (s) => String(s).toUpperCase();
const fileSafe = (s) => String(s == null ? '' : s).trim().replace(/[\\/:*?"<>|\x00-\x1F]/g, '_') || 'DB';
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

// 인자: 앞은 위치 인자, --이름 값(여러 번 줄 수 있다), --json · --relayout은 켜기 옵션
function parseArgs(list) {
  const pos = [], opt = {};
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (!a.startsWith('--') || a === '--') { pos.push(a); continue; }
    let key = a.slice(2), val;
    const eq = key.indexOf('=');
    if (eq >= 0) { val = key.slice(eq + 1); key = key.slice(0, eq); }
    else if (BOOL.has(key)) val = true;
    else if (i + 1 < list.length) val = list[++i];
    else stop('--' + key + ' 뒤에 값을 적습니다');
    (opt[key] = opt[key] || []).push(val);
  }
  return { pos, opt };
}
const one = (opt, k) => (opt[k] ? opt[k][opt[k].length - 1] : undefined);

// ── 대상 정하기 ─────────────────────────────────────────
// db.json의 ddl.dir과 dbs[](name · dbms)로 대상마다 입력 · 출력을 정한다. --ddl을 주면 db.json 없이도 쓴다
function targetsOf(opt) {
  const db = dict.readDbJson();
  const t = dict.findTop(process.cwd());
  const repo = db ? db.top : t ? t.top : process.cwd();
  const conf = db && isObj(db.data) && isObj(db.data.ddl) ? db.data.ddl : {};
  const dir = path.resolve(repo, typeof conf.dir === 'string' && conf.dir.trim() ? conf.dir.trim() : 'unpack/ddl');
  const dbs = db && db.data && Array.isArray(db.data.dbs) ? db.data.dbs.filter(isObj) : [];
  const listed = dbs.map((x, i) => {
    const { kind, ver } = dict.dbKind(x);
    return { name: String(x.name || x.dbms || 'DB' + (i + 1)).trim(), dbms: String(x.dbms || '').trim(), version: String(x.version || '').trim(), kind, ver, schema: typeof x.schema === 'string' && x.schema.trim() ? x.schema.trim() : null };
  });
  const want = one(opt, 'db');
  const ddls = opt.ddl ? opt.ddl.map(f => path.resolve(String(f))) : null;
  let targets;
  if (ddls) {
    let base = want ? listed.find(x => dict.nkey(x.name) === dict.nkey(want)) : listed.length === 1 ? listed[0] : null;
    if (want && !base && !one(opt, 'dbms')) stop("db.json에 '" + want + "' 대상이 없습니다 — --dbms로 DB 종류를 적습니다");
    let kind = base ? base.kind : null, dbms = base ? base.dbms : '';
    if (one(opt, 'dbms')) { const k = dict.dbKind({ dbms: one(opt, 'dbms') }); kind = k.kind; dbms = String(one(opt, 'dbms')); }
    if (!kind) stop('DB 종류를 정하지 못했습니다 — --dbms MariaDB · MySQL · PostgreSQL로 적습니다');
    const name = want || (base ? base.name : path.basename(ddls[0]).replace(/(_DDL)?\.sql$/i, ''));
    const outDir = base ? dir : path.dirname(ddls[0]);
    targets = [{ name, dbms, kind, schema: base ? base.schema : null, ddls, dir: outDir, fromDb: !!base }];
  } else {
    if (!db) stop('저장소의 unpack/db.json이 없습니다 — dict · ddl 설정부터 하거나, --ddl · --dbms · --xdmn · --xdic로 바로 줍니다(' + CMD + ' help)');
    if (!listed.length) stop('db.json에 dbs(대상 DB)가 없습니다 — dict 설정 때 적는다');
    targets = listed.filter(x => !want || dict.nkey(x.name) === dict.nkey(want)).map(x => ({ name: x.name, dbms: x.dbms, kind: x.kind, schema: x.schema, ddls: [path.join(dir, fileSafe(x.name) + '_DDL.sql')], dir, fromDb: true }));
    if (want && !targets.length) stop("db.json에 '" + want + "' 대상이 없습니다(" + listed.map(x => x.name).join(' · ') + ')');
  }
  const multi = targets.length > 1;
  for (const k of ['out', 'from', 'xdmn', 'xdic']) if (multi && one(opt, k)) stop('대상이 여럿이라 --' + k + '를 어느 대상에 쓸지 모릅니다 — --db로 하나를 고른다');
  // 같은 종류의 대상이 여럿이고 판이 다르면 ddl은 공통표준도메인_<대상>.xdmn을 쓴다
  for (const tg of targets) {
    tg.label = KIND_LABEL[tg.kind] || tg.dbms || '(모름)';
    tg.product = PRODUCT_OF[tg.kind] || null;
    const xd = one(opt, 'xdmn');
    tg.xdmn = xd ? path.resolve(String(xd)) : [path.join(tg.dir, '공통표준도메인_' + fileSafe(tg.name) + '.xdmn'), path.join(tg.dir, '공통표준도메인_' + tg.label + '.xdmn'), path.join(tg.dir, '공통표준도메인.xdmn')].find(f => fs.existsSync(f)) || path.join(tg.dir, '공통표준도메인.xdmn');
    tg.xdic = one(opt, 'xdic') ? path.resolve(String(one(opt, 'xdic'))) : path.join(tg.dir, XDIC);
    tg.out = one(opt, 'out') ? path.resolve(String(one(opt, 'out'))) : path.join(tg.dir, fileSafe(tg.name) + '.exerd');
    const from = one(opt, 'from');
    tg.from = from ? path.resolve(String(from)) : fs.existsSync(tg.out) ? tg.out : null;
  }
  return { repo, db, targets };
}
const rel = (ctx, p) => { const r = path.relative(ctx.repo, p).replace(/\\/g, '/'); return r && !r.startsWith('..') && !path.isAbsolute(r) ? r : p.replace(/\\/g, '/'); };

// ── 검사: DDL 읽기 · 도메인 붙이기 · 오류 · 경고 ─────────────
function analyze(tg, meta) {
  const errors = [], warnings = [], notes = [];
  const E = (msg) => errors.push(msg), W = (msg) => warnings.push(msg);
  if (!tg.product) E((tg.dbms || '(빈칸)') + '은(는) 이번 판에서 만들지 않습니다 — MariaDB · MySQL · PostgreSQL만 된다(Tibero · Oracle은 다음 판)');
  // 여러 DDL은 차례대로 한 모델로 읽는다: 뒤 파일이 앞 파일의 테이블을 ALTER · CREATE INDEX하거나 FK로 가리킬 수 있고, FK와 인덱스 맞추기도 합친 뒤 한 번에 한다
  const sources = [];
  for (const f of tg.ddls) {
    if (!fs.existsSync(f)) { E('DDL이 없습니다 — ' + f.replace(/\\/g, '/') + (tg.fromDb ? ' (ddl write로 쓰거나 --ddl로 준다)' : '')); continue; }
    sources.push({ sql: fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''), file: path.basename(f) });
  }
  const r = tg.product && sources.length ? parseDdl(sources, tg.product) : { tables: [], sequences: [], views: [], routines: [], ignored: {}, errors: [], warnings: [] };
  for (const e of r.errors) E(e.at + ' ' + e.msg + (e.text ? ' — ' + e.text : ''));
  for (const w of r.warnings) W(w.at + ' ' + w.msg);
  const { tables, sequences, views, routines, ignored } = r;
  // 사전
  let domains = null, terms = null;
  if (!fs.existsSync(tg.xdmn)) E('공통표준도메인 파일이 없습니다 — ' + tg.xdmn.replace(/\\/g, '/') + ' (ddl write가 쓴다. 다른 파일이면 --xdmn)');
  else { try { domains = readDomains(fs.readFileSync(tg.xdmn, 'utf8')); } catch (e) { E('xdmn을 읽지 못했습니다 — ' + e.message); } }
  if (!fs.existsSync(tg.xdic)) E('공통표준용어 파일이 없습니다 — ' + tg.xdic.replace(/\\/g, '/') + ' (ddl write가 쓴다. 다른 파일이면 --xdic)');
  else { try { terms = readTerms(fs.readFileSync(tg.xdic, 'utf8')); } catch (e) { E('xdic을 읽지 못했습니다 — ' + e.message); } }
  if (domains && domains.dup.length) W('xdmn에 이름이 같은 도메인이 있어 처음 것을 씁니다: ' + domains.dup.slice(0, 10).join(', '));
  if (domains && domains.productId && tg.product && domains.productId !== PRODUCTS[tg.product].productId) W('xdmn의 제품(' + domains.productId + ')이 대상(' + tg.label + ')과 다릅니다 — 도메인 형식이 대상 DB 형식이 아닐 수 있다');
  if (terms && terms.dupNames.length) W('xdic에 이름이 같은 용어가 ' + terms.dupNames.length + '개 있어 처음 것을 씁니다');
  const mapping = domains && terms ? assignDomains(tables, domains, terms) : [];
  // ERD에 넣지 않는 것(명세 결정 10)
  const my = tg.product === 'my';
  const each = (pred, fmt) => { const xs = []; for (const t of tables) for (const x of pred(t)) xs.push(fmt(t, x)); return xs; };
  const groupList = (title, xs) => { if (xs.length) W(title + ' ' + xs.length + '건: ' + xs.slice(0, 8).join(', ') + (xs.length > 8 ? ' 외' : '')); };
  if (my) groupList('MariaDB · MySQL CHECK는 eXERD 역공학 모델에 없어 넣지 않았습니다', each(t => t.checks, (t, c) => t.name + '.' + c.name));
  groupList('AUTO_INCREMENT 시작값은 넣지 않았습니다', tables.filter(t => t.autoIncrement != null).map(t => t.name + '=' + t.autoIncrement));
  groupList('파티션은 넣지 않았습니다', tables.filter(t => t.partition).map(t => t.name));
  groupList('ON UPDATE(자동 수정 시각)는 eXERD 모델에 자리가 없어 넣지 않았습니다', each(t => t.cols.filter(c => c.onUpdate), (t, c) => t.name + '.' + c.name));
  groupList('계산 컬럼(GENERATED · AS) 식은 넣지 않았습니다', each(t => t.cols.filter(c => c.generated), (t, c) => t.name + '.' + c.name));
  if (my) groupList('컬럼 문자집합 · 정렬은 eXERD 모델에 자리가 없어 넣지 않았습니다', each(t => t.cols.filter(c => c.charset || c.collation), (t, c) => t.name + '.' + c.name));
  if (!my) groupList('IDENTITY는 시퀀스(<테이블>_<컬럼>_seq)로만 넣었습니다', each(t => t.cols.filter(c => c.identity), (t, c) => t.name + '.' + c.name));
  groupList('그 밖의 표 옵션은 넣지 않았습니다', tables.filter(t => t.otherOptions).map(t => t.name + '(' + t.otherOptions.join(' ') + ')'));
  groupList('색인의 식 · 접두 길이 · INCLUDE · WITH · eXERD에 없는 방식은 그 색인의 설명(comment)에 남겼습니다', each(t => [t.pk, ...t.uks, ...t.ixs].filter(g => g && ((g.extra && g.extra.length) || (!my && g.method && !['BTREE', 'HASH', 'GIST', 'SPGIST', 'GIN'].includes(g.method.toUpperCase())))), (t, g) => t.name + '.' + g.name));
  if (my) groupList('MySQL 색인 방식(USING)은 넣지 않았습니다', each(t => [...t.uks, ...t.ixs].filter(g => g.method && g.method !== 'BTREE'), (t, g) => t.name + '.' + g.name));
  if (views.length) W('뷰 ' + views.length + '개는 이번 판에서 넣지 않았습니다(다음 판): ' + views.map(v => v.name).slice(0, 8).join(', '));
  if (routines.length) W('함수 · 프로시저 · 트리거 등 ' + routines.length + '개는 넣지 않았습니다: ' + routines.map(r => r.kind + ' ' + r.name).slice(0, 8).join(', '));
  // 명세 결정 4: 가운뎃점 등 U+0080~U+00FF 글자가 U+00FF를 넘는 글자(한글 등)보다 앞에 있거나 그런 글자가 없는 글은 eXERD가 한 번 저장한 뒤 깨진다 — 경고만
  const l1 = [];
  for (const t of tables) {
    for (const [f, v] of [['이름', t.name], ['주석', t.comment]]) if (v && latin1At(v)) l1.push(t.name + ' ' + f + ' ' + JSON.stringify(v));
    for (const c of t.cols) for (const [f, v] of [['이름', c.name], ['주석', c.comment], ['기본값', c.def]]) if (v && latin1At(v)) l1.push(t.name + '.' + c.name + ' ' + f + ' ' + JSON.stringify(v));
    for (const ck of t.checks) if (latin1At(ck.expr || '')) l1.push(t.name + ' CHECK ' + ck.name + ' ' + JSON.stringify(ck.expr));
  }
  if (l1.length) W('eXERD가 한 번 저장하면 깨지는 글 ' + l1.length + '건 — 가운뎃점 등 U+0080~U+00FF 글자가 U+00FF를 넘는 글자(한글 등)보다 앞에 있거나, 그런 글자가 없는 글(DDL 주석에서 빼거나 ㆍ(U+318D)로 바꾼다): ' + l1.slice(0, 8).join(', ') + (l1.length > 8 ? ' 외' : ''));
  const ign = Object.entries(ignored);
  if (ign.length) notes.push('ERD와 상관없어 건너뛴 문장: ' + ign.map(([k, v]) => k + ' ' + v).join(' · '));
  // 도메인(명세 결정 1 · 2)
  const overrides = mapping.filter(r => r.override), byPhysical = mapping.filter(r => r.how === 'physical'), bySyn = mapping.filter(r => r.how === 'synonym'), unmapped = mapping.filter(r => !r.domain);
  const colName = (r) => r.table + '.' + r.column;
  if (overrides.length) W('도메인 형식과 DDL 형식이 다른 컬럼 ' + overrides.length + '개 — 도메인은 붙이고 형식은 DDL 값으로 두었습니다: ' + overrides.slice(0, 8).map(r => colName(r) + ' ' + r.domain + '(' + (r.domainType || '형식 없음') + ') / ' + r.type).join(', ') + (overrides.length > 8 ? ' 외' : ''));
  if (byPhysical.length) W('주석이 표준 용어명과 달라 물리명으로 용어를 찾은 컬럼 ' + byPhysical.length + '개(감리에서 걸릴 수 있다): ' + byPhysical.slice(0, 8).map(r => colName(r) + " '" + (r.comment || '') + "' → " + r.term).join(', ') + (byPhysical.length > 8 ? ' 외' : ''));
  if (bySyn.length) W('주석이 표준 용어명과 달라 이음동의어로 용어를 찾은 컬럼 ' + bySyn.length + '개(감리에서 걸릴 수 있다): ' + bySyn.slice(0, 8).map(r => colName(r) + " '" + (r.comment || '') + "' → " + r.term).join(', ') + (bySyn.length > 8 ? ' 외' : ''));
  if (unmapped.length) W('도메인을 붙이지 못한 컬럼 ' + unmapped.length + '개 — DDL 형식으로 두었습니다: ' + unmapped.slice(0, 8).map(r => colName(r) + '(' + r.reason + ')').join(', ') + (unmapped.length > 8 ? ' 외' : ''));
  return { errors, warnings, notes, tables, sequences, domains, terms, mapping, counts: {
    tables: tables.length, columns: mapping.length || tables.reduce((a, t) => a + t.cols.length, 0), columnsWithDomain: mapping.filter(r => r.domain).length,
    overrides: overrides.length, byPhysical: byPhysical.length, bySynonym: bySyn.length, unmapped: unmapped.length,
    pks: tables.filter(t => t.pk).length, uks: tables.reduce((a, t) => a + t.uks.length, 0), ixs: tables.reduce((a, t) => a + t.ixs.filter(x => !x.fkIndexOf).length, 0),
    fks: tables.reduce((a, t) => a + t.fks.filter(f => !f.bad).length, 0), checks: my ? 0 : tables.reduce((a, t) => a + t.checks.length, 0), views: views.length } };
}

// ── 쓰기: 배치 · 모델 · 부호 · 자체 확인 ─────────────────────
function build(tg, A, meta, opt) {
  const warnings = [];
  let prev = null;
  if (tg.from) {
    if (!fs.existsSync(tg.from)) stop('--from 파일이 없습니다 — ' + tg.from);
    try { prev = readPrevious(fs.readFileSync(tg.from), meta); }
    catch (e) { warnings.push('지난 파일을 읽지 못해 이어받지 않고 새로 놓았습니다 — ' + tg.from.replace(/\\/g, '/') + ' · ' + e.message); prev = null; }
  }
  if (prev) {
    warnings.push(...prev.warnings);
    if (prev.productId !== PRODUCTS[tg.product].productId) warnings.push('지난 파일의 제품(' + prev.productId + ')이 대상(' + tg.label + ')과 다릅니다 — 배치 · 이름만 이어받는다');
  }
  const relayout = !!opt.relayout;
  const cells = prev && Array.isArray(prev.cells) && prev.cells.length ? prev.cells : DEFAULT_CELLS;
  const sizes = new Map(A.tables.map(t => [K(t.name), estimateSize(t, cells)]));
  const positions = new Map(); let rects = new Map(); let placed = [], inherited = 0, fresh = null;
  if (prev && !relayout) {
    for (const t of A.tables) {
      const p = prev.positions.get(K(t.name)); if (!p) continue;
      const sz = sizes.get(K(t.name));
      rects.set(K(t.name), { x: p.x, y: p.y, w: sz.w, h: sz.h });
      positions.set(K(t.name), { location: p.location, columnFilter: p.columnFilter, theme: p.theme }); inherited++;
    }
    placed = placeNew(A.tables, rects, sizes, noteRects(prev.notes));   // 이어받은 메모 자리는 피한다
    for (const n of placed) positions.set(n, { location: pointText(rects.get(n).x, rects.get(n).y) });
    const now = new Set(A.tables.map(t => K(t.name)));
    const gone = prev.tables.filter(n => n && !now.has(K(n)));
    if (gone.length) warnings.push('지난 파일에 있던 테이블 ' + gone.length + '개가 DDL에 없어 빠졌습니다: ' + gone.slice(0, 10).join(', ') + (gone.length > 10 ? ' 외' : ''));
  } else {
    fresh = layoutFresh(A.tables, sizes);
    rects = fresh.rects;
    for (const [n, r] of rects) positions.set(n, { location: pointText(r.x, r.y) });
  }
  let notes = [];
  if (prev && prev.notes.length) {
    if (relayout) warnings.push('메모 ' + prev.notes.length + '개는 --relayout이라 옮기지 않았습니다(지난 파일은 backup에 있다)');
    else {
      for (const n of prev.notes) {
        if (n.targetLost) warnings.push("메모 '" + n.text + "'이(가) 가리키던 항목을 옮기지 못해 연결 없이 두었습니다");
        else if (n.targetTable && !positions.has(K(n.targetTable))) warnings.push("메모 '" + n.text + "'이(가) 가리키던 테이블 " + n.targetTable + '이(가) 빠져 연결 없이 두었습니다');
      }
      notes = prev.notes;
    }
  }
  const pn = prev ? prev.names : {};
  const names = {
    diagram: pn.diagram || { logical: tg.name, physical: tg.name },
    area: pn.area || DEFAULT_NAMES.area,
    schema: pn.schema || (tg.schema ? { logical: tg.schema, physical: tg.schema } : DEFAULT_NAMES.schema),
    db: pn.db || DEFAULT_NAMES.db,
  };
  const { tree, built } = buildDocument({ product: tg.product, tables: A.tables, sequences: A.sequences, domains: A.domains, positions, names,
    termFilePath: prev ? prev.termFilePath : undefined,
    viewSettings: (prev && prev.viewSettings) || undefined,
    presets: prev ? prev.presets : null, printSettings: prev ? prev.printSettings : null, notes }, meta);
  for (const s of built.skipped) warnings.push(s.table + ' FK ' + s.fk + ': ' + s.reason + ' — ERD에 넣지 않았습니다');
  const risks = latin1Risks(tree);
  const pairs = overlapPairs(rects);
  const nameOf = new Map(A.tables.map(t => [K(t.name), t.name]));
  if (pairs.length) warnings.push('어림 크기로는 겹쳐 보이는 표 ' + pairs.length + '쌍 — 이어받은 위치는 옮기지 않았으니 eXERD에서 보고 손본다: ' + pairs.slice(0, 6).map(([a, b]) => nameOf.get(a) + ' × ' + nameOf.get(b)).join(', ') + (pairs.length > 6 ? ' 외' : ''));
  const xs = [...rects.values()];
  const width = xs.length ? Math.max(...xs.map(r => r.x + r.w)) - Math.min(...xs.map(r => r.x)) : 0, height = xs.length ? Math.max(...xs.map(r => r.y + r.h)) - Math.min(...xs.map(r => r.y)) : 0;
  return { tree, built, warnings, risks, layout: { mode: prev && !relayout ? 'inherit' : 'fresh', from: prev ? tg.from : null, inherited, placed: placed.length, overlaps: pairs.length, width, height, aspect: height ? +(width / height).toFixed(2) : 0, notes: notes.length } };
}

function encodeAndVerify(tree, meta) {
  const bin = encodeTree(tree, meta, { safeHigh: true });
  const xmlText = writeXmi(tree, meta);
  const xml = Buffer.from(xmlText, 'utf8');
  const bytes = writeExerd({ xml, bin });
  // 자체 확인(명세 결정 11): 다시 풀어 이진 · XML이 같은지, 이진을 다시 써도 같은지, 이진으로 쓴 XML이 같은지
  const back = readExerd(bytes);
  const tree2 = streamToTree(decodeStream(back.bin, meta));
  const self = { binSame: back.bin.equals(bin), xmlSame: back.xml.equals(xml), reencodeSame: encodeTree(tree2, meta, { safeHigh: true }).equals(bin), xmlFromBinSame: writeXmi(tree2, meta) === xmlText };
  self.ok = Object.values(self).every(Boolean);
  return { bytes, self, binSize: bin.length, xmlSize: xml.length };
}

// 덮어쓰기 전 원본: <출력 폴더>/backup/<이름>_<시각>.exerd (같은 초에 또 쓰면 -2, -3)
function backup(file) {
  const bdir = path.join(path.dirname(file), 'backup'), ext = path.extname(file), name = path.basename(file, ext) + '_' + dict.stamp();
  fs.mkdirSync(bdir, { recursive: true });
  for (let i = 1; i <= 100; i++) {
    const dest = path.join(bdir, name + (i > 1 ? '-' + i : '') + ext);
    try { fs.copyFileSync(file, dest, fs.constants.COPYFILE_EXCL); return dest; } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  throw new Error('백업 이름을 정하지 못했습니다 — ' + bdir);
}

// ── 명령 ────────────────────────────────────────────────
const listOut = (head, xs) => { if (!xs.length) return; console.log(head + ' ' + xs.length + '건'); for (const x of xs.slice(0, LIST_MAX)) console.log('  - ' + x); if (xs.length > LIST_MAX) console.log('  … 외 ' + (xs.length - LIST_MAX) + '건(--json이면 모두)'); };
const countText = (c) => '테이블 ' + c.tables + ' · 컬럼 ' + c.columns + '(도메인 ' + c.columnsWithDomain + ') · PK ' + c.pks + ' · FK ' + c.fks + ' · UK ' + c.uks + ' · 인덱스 ' + c.ixs + (c.checks ? ' · CHECK ' + c.checks : '');

function cmdInfo(args) {
  const ctx = targetsOf(args.opt);
  const rows = ctx.targets.map(tg => ({ name: tg.name, dbms: tg.dbms, product: tg.product ? PRODUCTS[tg.product].productId : null, supported: !!tg.product,
    ddl: tg.ddls.map(f => ({ file: f, exists: fs.existsSync(f) })), xdmn: { file: tg.xdmn, exists: fs.existsSync(tg.xdmn) }, xdic: { file: tg.xdic, exists: fs.existsSync(tg.xdic) },
    out: { file: tg.out, exists: fs.existsSync(tg.out) }, from: tg.from }));
  if (args.opt.json) { console.log(JSON.stringify({ dbJson: ctx.db ? ctx.db.file : null, targets: rows }, null, 1)); return 0; }
  console.log('db.json: ' + (ctx.db ? ctx.db.file : '(없음)'));
  for (const r of rows) {
    const ex = (o) => rel(ctx, o.file) + (o.exists ? '' : ' (없음)');
    console.log('\n[' + r.name + '] ' + (r.dbms || '(DB 종류 없음)') + ' → ' + (r.product || '이번 판에서 만들지 않음'));
    console.log('  DDL: ' + r.ddl.map(ex).join(' · '));
    console.log('  도메인: ' + ex(r.xdmn));
    console.log('  용어: ' + ex(r.xdic));
    console.log('  출력: ' + ex(r.out));
    console.log('  배치: ' + (r.from ? '이어받음 ← ' + rel(ctx, r.from) : '새로 놓음(지난 .exerd 없음)'));
  }
  return 0;
}

function runCheck(args, meta) {
  const ctx = targetsOf(args.opt);
  return { ctx, results: ctx.targets.map(tg => ({ tg, A: analyze(tg, meta) })) };
}
function printTarget(ctx, tg, A) {
  console.log('[' + tg.name + '] ' + tg.label + ' — ' + tg.ddls.map(f => rel(ctx, f)).join(' · '));
  if (A.tables.length) console.log('  ' + countText(A.counts));
  for (const n of A.notes) console.log('  ' + n);
  listOut('  오류', A.errors);
  listOut('  경고', A.warnings);
}
function cmdCheck(args) {
  const meta = loadFormat(FORMAT);
  const { ctx, results } = runCheck(args, meta);
  const ok = results.every(r => !r.A.errors.length);
  if (args.opt.json) {
    console.log(JSON.stringify({ ok, targets: results.map(({ tg, A }) => ({ name: tg.name, dbms: tg.dbms, product: tg.product ? PRODUCTS[tg.product].productId : null, ddl: tg.ddls, xdmn: tg.xdmn, xdic: tg.xdic, out: tg.out, from: tg.from,
      ok: !A.errors.length, errors: A.errors, warnings: A.warnings, notes: A.notes, counts: A.counts,
      unmapped: A.mapping.filter(r => !r.domain).map(r => ({ table: r.table, column: r.column, comment: r.comment || null, reason: r.reason })),
      overrides: A.mapping.filter(r => r.override).map(r => ({ table: r.table, column: r.column, domain: r.domain, domainType: r.domainType, type: r.type })),
      termBy: A.mapping.filter(r => r.how === 'physical' || r.how === 'synonym').map(r => ({ table: r.table, column: r.column, comment: r.comment || null, term: r.term, how: r.how })) })) }, null, 1));
    return ok ? 0 : 1;
  }
  results.forEach(({ tg, A }, i) => { if (i) console.log(''); printTarget(ctx, tg, A); });
  console.log(ok ? '\n검사 통과 — exerd write로 쓴다' : '\n오류가 있어 쓰지 않습니다 — DDL을 고치고 다시 검사한다');
  return ok ? 0 : 1;
}

function cmdWrite(args) {
  const meta = loadFormat(FORMAT);
  const { ctx, results } = runCheck(args, meta);
  if (results.some(r => r.A.errors.length)) {
    if (args.opt.json) console.log(JSON.stringify({ ok: false, written: [], errors: results.flatMap(r => r.A.errors.map(e => r.tg.name + ': ' + e)) }, null, 1));
    else { results.forEach(({ tg, A }) => printTarget(ctx, tg, A)); console.log('\n오류가 있어 쓰지 않았습니다 — DDL을 고치고 exerd check로 다시 본다'); }
    return 1;
  }
  const written = [];
  for (const { tg, A } of results) {
    const B = build(tg, A, meta, { relayout: !!args.opt.relayout });
    const enc = encodeAndVerify(B.tree, meta);
    if (!enc.self.ok) stop(tg.name + ': 자체 확인에 실패해 쓰지 않았습니다(' + JSON.stringify(enc.self) + ') — exerd 버그이니 알려 준다');
    let bk = null;
    if (fs.existsSync(tg.out)) { if (fs.readFileSync(tg.out).equals(enc.bytes)) bk = 'same'; else bk = backup(tg.out); }
    fs.mkdirSync(path.dirname(tg.out), { recursive: true });
    if (bk !== 'same') {   // 임시 파일에 다 쓴 뒤 이름을 바꿔, 쓰다 멈춰도 지난 파일이 반쯤 덮이지 않게 한다
      const tmp = tg.out + '.tmp';
      fs.writeFileSync(tmp, enc.bytes);
      try { fs.renameSync(tmp, tg.out); } catch (e) { try { fs.unlinkSync(tmp); } catch { /* 지우지 못해도 아래 알림으로 충분하다 */ } stop(tg.name + ': 출력 파일을 바꾸지 못했습니다(eXERD에서 열려 있으면 닫고 다시 한다) — ' + tg.out + ' — ' + e.message); }
    }
    if (!fs.readFileSync(tg.out).equals(enc.bytes)) stop(tg.name + ': 쓴 파일을 다시 읽어 보니 바이트가 다릅니다 — ' + tg.out);
    written.push({ tg, A, B, enc, backup: bk });
  }
  if (args.opt.json) {
    console.log(JSON.stringify({ ok: true, written: written.map(({ tg, A, B, enc, backup: bk }) => ({ name: tg.name, out: tg.out, bytes: enc.bytes.length, unchanged: bk === 'same', backup: bk === 'same' ? null : bk, self: enc.self,
      counts: Object.assign({}, A.counts, { relations: B.built.relations, sequences: B.built.sequences, notes: B.built.notes }), layout: B.layout,
      warnings: [...A.warnings, ...B.warnings], latin1: B.risks.map(r => ({ where: r.where, field: r.field, value: r.value, chars: r.chars })) })) }, null, 1));
    return 0;
  }
  written.forEach(({ tg, A, B, enc, backup: bk }, i) => {
    if (i) console.log('');
    console.log('[' + tg.name + '] ' + (bk === 'same' ? '그대로(지난 파일과 바이트까지 같다) — ' : '썼습니다 — ') + rel(ctx, tg.out) + ' (' + enc.bytes.length.toLocaleString('en-US') + '바이트)');
    if (bk && bk !== 'same') console.log('  지난 파일: ' + rel(ctx, bk));
    console.log('  ' + countText(A.counts) + (B.built.sequences ? ' · 시퀀스 ' + B.built.sequences : ''));
    const L = B.layout;
    console.log('  배치: ' + (L.mode === 'inherit' ? '이어받음 ' + L.inherited + '개 + 새로 놓음 ' + L.placed + '개 (← ' + rel(ctx, L.from) + ')' : '새로 놓음') + (L.notes ? ' · 메모 ' + L.notes + '개' : '') + ' · 어림 크기 ' + L.width + '×' + L.height + 'px');
    console.log('  자체 확인: 통과(이진 · XML 다시 읽기 · 다시 쓰기 같음)');
    for (const n of A.notes) console.log('  ' + n);
    listOut('  경고', [...A.warnings, ...B.warnings]);
    const own = new Set(A.tables.map(t => K(t.name)));
    const otherRisks = B.risks.filter(r => !own.has(K(String(r.where).split('.')[0])));
    if (otherRisks.length) listOut('  eXERD가 한 번 저장하면 깨지는 글 — 가운뎃점 등 U+0080~U+00FF 글자가 U+00FF를 넘는 글자(한글 등)보다 앞에 있거나, 그런 글자가 없는 글(DDL 주석에서 빼거나 ㆍ(U+318D)로 바꾼다)', otherRisks.map(r => r.where + ' ' + r.field + ' ' + JSON.stringify(r.value)));
  });
  return 0;
}

function cmdHelp() {
  console.log([
    'exerd 명령 — 검수한 DDL과 eXERD 사전(공통표준도메인.xdmn · 공통표준용어.xdic)으로 eXERD에서 바로 여는 .exerd를 쓴다.',
    '',
    '명령',
    '  info [--json]                대상마다 입력(DDL · 도메인 · 용어) · 출력 · 이어받을 파일 · eXERD 제품',
    '  check [--json]               DDL을 읽고 도메인을 붙여 본다. 오류가 있으면 종료 코드 1(쓰지 않는다)',
    '  write [--from 파일] [--relayout] [--out 파일] [--json]',
    '                               검사 → .exerd 쓰기 → 다시 읽어 자체 확인. 출력이 이미 있으면 backup/에 두고 쓴다',
    '  help                         이 도움말',
    '',
    '공통 옵션',
    '  --db <대상>       db.json dbs의 name 하나만(없으면 모든 대상)',
    '  --ddl <파일>      DDL(여러 번 주면 한 ERD로 합친다). 기본: <ddl.dir>/<대상>_DDL.sql',
    '  --dbms <종류>     MariaDB · MySQL · PostgreSQL(db.json 없이 쓸 때)',
    '  --xdmn <파일>     도메인. 기본: <ddl.dir>/공통표준도메인_<대상>.xdmn → _<DBMS>.xdmn → 공통표준도메인.xdmn',
    '  --xdic <파일>     용어. 기본: <ddl.dir>/공통표준용어.xdic',
    '  --out <파일>      출력. 기본: <ddl.dir>/<대상>.exerd',
    '  --from <파일>     배치 · 메모 · 이름 · 보기 설정을 이어받을 .exerd(기본: 출력 파일이 있으면 그것)',
    '  --relayout        위치를 이어받지 않고 새로 놓는다(이름 · 보기 설정은 이어받는다)',
    '',
    '넣는 것: 테이블 · 컬럼 · 주석(논리명) · 형식 · NOT NULL · 기본값(DDL 글자 그대로) · PK · UK · 인덱스(FULLTEXT 포함) · FK(ON DELETE · ON UPDATE · 식별 관계) ·',
    '  AUTO_INCREMENT · SERIAL · 엔진 · 문자집합 · 정렬 · PostgreSQL CHECK · 시퀀스. FK 규칙을 안 적었으면 MariaDB · MySQL은 RESTRICT, PostgreSQL은 NO ACTION.',
    '넣지 않고 알리는 것: MariaDB · MySQL CHECK, 뷰 · 함수, AUTO_INCREMENT 시작값, 파티션, ON UPDATE CURRENT_TIMESTAMP, 계산 컬럼 식.',
    '도메인: 컬럼 주석 = 용어명 → 물리명이 같은 용어가 하나 → 이음동의어 차례로 용어를 찾고, 용어의 도메인을 붙인다. 형식이 다르면 DDL 형식을 둔다.',
    '같은 입력이면 같은 파일 바이트다(UUID는 이름으로 정하고 zip 시각은 고정).',
  ].join('\n'));
  return 0;
}

const COMMANDS = {
  info: { run: cmdInfo, opts: ['db', 'ddl', 'dbms', 'xdmn', 'xdic', 'out', 'from', 'json'] },
  check: { run: cmdCheck, opts: ['db', 'ddl', 'dbms', 'xdmn', 'xdic', 'out', 'from', 'json'] },
  write: { run: cmdWrite, opts: ['db', 'ddl', 'dbms', 'xdmn', 'xdic', 'out', 'from', 'relayout', 'json'] },
  help: { run: cmdHelp, opts: [] },
};

async function main() {
  const argv = process.argv.slice(2);
  const name = argv[0] === undefined || argv[0] === '-h' || argv[0] === '--help' ? 'help' : argv[0];
  const cmd = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : null;
  if (!cmd) stop('모르는 명령입니다: ' + name + '\n' + CMD + ' help 로 명령을 확인합니다.');
  const args = parseArgs(argv.slice(1));
  for (const k of Object.keys(args.opt)) if (!cmd.opts.includes(k)) stop(name + '에는 ' + josa('--' + k, '을', '를') + ' 쓸 수 없습니다. 쓸 수 있는 것: ' + (cmd.opts.map(o => '--' + o).join(' ') || '(없음)'));
  if (args.pos.length) stop(name + '에는 위치 인자를 쓰지 않습니다: ' + args.pos.join(' '));
  return (await cmd.run(args)) || 0;
}

main().then(code => { process.exitCode = code; }, e => {
  if (e instanceof dict.Stop) {
    if (process.argv.includes('--json')) console.log(JSON.stringify({ ok: false, errors: [e.message] }, null, 1));   // --json이면 멈춤 오류도 JSON으로
    else console.error(e.message);
    process.exitCode = e.code; return;
  }
  console.error('exerd 명령이 실패했습니다 — ' + ((e && e.stack) || e));
  process.exitCode = 1;
});
