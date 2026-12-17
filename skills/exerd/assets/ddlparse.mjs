// DDL 읽기: MariaDB · MySQL · PostgreSQL의 CREATE TABLE · ALTER TABLE · CREATE INDEX · COMMENT ON · CREATE SEQUENCE를 읽어
// 테이블 · 컬럼 · 키 · 인덱스 · FK · CHECK · 시퀀스로 모은다. 이름의 대소문자는 DDL에 쓴 그대로 둔다(찾을 때만 가리지 않는다).
// 읽지 못한 문장은 errors에 남긴다(조용히 버리지 않는다). ERD와 상관없는 문장(SET · INSERT · DROP 등)은 ignored에 센다.
// ERD에 넣지 않는 것(뷰 · 함수 · MariaDB · MySQL CHECK 등)은 warnings에 남긴다. Node 내장 모듈만 쓴다.

const nk = (s) => String(s).toUpperCase();
class ParseError extends Error {}

// ── 낱말 나누기 ─────────────────────────────────────────
// 낱말: w(이름 · 예약어) q(따옴표 이름) s(문자열) n(수) p(기호) end(문장 끝). 주석은 버린다.
// MariaDB · MySQL: 백틱 이름, '#' 주석, /*! … */ 안은 SQL로 읽는다, DELIMITER 명령. PostgreSQL: 큰따옴표 이름, $tag$ 문자열.
export function tokenize(sql, dialect, range) {
  const my = dialect === 'my';
  // range: 실행되는 주석 /*! … */의 안쪽만, 바깥 구분자 · 줄 번호를 이어받아 나눈다
  const toks = []; let i = range ? range.from : 0, line = range ? range.line : 1, delim = range ? range.delim : ';', lineStart = !range;
  const n = range ? range.to : sql.length;
  const push = (t, v, s, e, l) => toks.push({ t, v, u: t === 'w' ? nk(v) : undefined, s, e, line: l });
  const countLines = (a, b) => { for (let k = a; k < b; k++) if (sql.charCodeAt(k) === 10) line++; };
  while (i < n) {
    const c = sql[i];
    if (c === '\n') { line++; i++; lineStart = true; continue; }
    if (c === ' ' || c === '\t' || c === '\r' || c === '\f' || c === '\uFEFF') { i++; continue; }
    if (my && lineStart) {
      const m = /DELIMITER[ \t]+(\S+)[^\n]*/iy; m.lastIndex = i;
      const r = m.exec(sql);
      if (r) { delim = r[1]; push('end', '', i, i, line); i += r[0].length; continue; }
    }
    if (!my && lineStart && c === '\\') { while (i < n && sql[i] !== '\n') i++; push('end', '', i, i, line); continue; }   // psql 메타 명령 줄(\restrict 등)은 건너뛴다
    lineStart = false;
    if (delim !== ';' && sql.startsWith(delim, i)) { push('end', delim, i, i + delim.length, line); i += delim.length; continue; }
    if (c === '-' && sql[i + 1] === '-') { while (i < n && sql[i] !== '\n') i++; continue; }
    if (my && c === '#') { while (i < n && sql[i] !== '\n') i++; continue; }
    if (c === '/' && sql[i + 1] === '*') {
      if (my && sql[i + 2] === '!') { // 실행되는 주석: 판 번호를 건너뛰고 안을 SQL로 읽는다
        let k = i + 3; while (k < n && /[0-9]/.test(sql[k])) k++;
        const e = sql.indexOf('*/', k); const end = e < 0 || e > n ? n : e;
        for (const t of tokenize(sql, dialect, { from: k, to: end, line, delim })) toks.push(t);
        countLines(i, end); i = end >= n ? n : end + 2; continue;
      }
      let depth = 1, k = i + 2;
      while (k < n && depth) { if (sql.startsWith('*/', k)) { depth--; k += 2; } else if (!my && sql.startsWith('/*', k)) { depth++; k += 2; } else k++; }
      countLines(i, k); i = k; continue;
    }
    const l0 = line;
    if (c === "'" || (my && c === '"') || (!my && (c === 'E' || c === 'e') && sql[i + 1] === "'")) {
      const q = c === '"' ? '"' : "'";   // MariaDB · MySQL의 큰따옴표는 글자(역슬래시 이스케이프)
      const esc = my || c !== "'"; let k = c === "'" || c === '"' ? i + 1 : i + 2, v = '';
      for (;;) {
        if (k >= n) throw new ParseError(l0 + '째 줄의 문자열이 닫히지 않았습니다');
        const d = sql[k];
        if (d === q) { if (sql[k + 1] === q) { v += q; k += 2; continue; } k++; break; }
        if (esc && d === '\\' && k + 1 < n) { const x = sql[k + 1]; v += x === 'n' ? '\n' : x === 't' ? '\t' : x === 'r' ? '\r' : x === '0' ? '\0' : x; k += 2; continue; }
        v += d; k++;
      }
      countLines(i, k); push('s', v, i, k, l0); i = k; continue;
    }
    if (c === '"' || c === '\x60') {
      let k = i + 1, v = '';
      for (;;) {
        if (k >= n) throw new ParseError(l0 + '째 줄의 따옴표가 닫히지 않았습니다');
        if (sql[k] === c) { if (sql[k + 1] === c) { v += c; k += 2; continue; } k++; break; }
        v += sql[k++];
      }
      countLines(i, k); push('q', v, i, k, l0); i = k; continue;
    }
    if (!my && c === '$') {
      const m = /\$([A-Za-z_][A-Za-z_0-9]*)?\$/y; m.lastIndex = i; const r = m.exec(sql);
      if (r) { const e = sql.indexOf(r[0], i + r[0].length); if (e < 0) throw new ParseError(l0 + '째 줄의 ' + r[0] + ' 문자열이 닫히지 않았습니다'); countLines(i, e); push('s', sql.slice(i + r[0].length, e), i, e + r[0].length, l0); i = e + r[0].length; continue; }
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(sql[i + 1] || ''))) {
      const m = /[0-9]*\.?[0-9]+(?:[eE][+-]?[0-9]+)?|[0-9]+\./y; m.lastIndex = i; const r = m.exec(sql);
      push('n', r[0], i, i + r[0].length, l0); i += r[0].length; continue;
    }
    if (/[A-Za-z_\u0080-\uFFFF]/.test(c)) {
      const m = /[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_$\u0080-\uFFFF]*/y; m.lastIndex = i; const r = m.exec(sql);
      let w = r[0];
      if (delim !== ';') { const di = w.indexOf(delim); if (di > 0) w = w.slice(0, di); }   // END$$처럼 낱말에 붙은 구분자
      push('w', w, i, i + w.length, l0); i += w.length; continue;
    }
    if (c === ';' && delim === ';') { push('end', ';', i, i + 1, l0); i++; continue; }
    if ('(),.;[]'.includes(c)) { push('p', c, i, i + 1, l0); i++; continue; }
    const m = /[+\-*\/<>=~!@#%^&|?:]+/y; m.lastIndex = i; const r = m.exec(sql);
    if (r) { push('p', r[0], i, i + r[0].length, l0); i += r[0].length; continue; }
    push('p', c, i, i + 1, l0); i++;
  }
  return toks;
}

// ── 문장 읽기 도구 ──────────────────────────────────────
class P {
  constructor(sql, toks) { this.sql = sql; this.toks = toks; this.i = 0; }
  peek(k = 0) { return this.toks[this.i + k]; }
  done() { return this.i >= this.toks.length; }
  next() { const t = this.toks[this.i++]; if (!t) throw new ParseError('문장이 중간에 끝났습니다'); return t; }
  isW(...ws) { const t = this.peek(); return !!t && t.t === 'w' && ws.includes(t.u); }
  isWAt(k, ...ws) { const t = this.peek(k); return !!t && t.t === 'w' && ws.includes(t.u); }
  isP(p) { const t = this.peek(); return !!t && t.t === 'p' && t.v === p; }
  acceptW(...ws) { if (this.isW(...ws)) return this.next(); return null; }
  acceptSeq(...ws) { for (let k = 0; k < ws.length; k++) if (!this.isWAt(k, ws[k])) return false; this.i += ws.length; return true; }
  acceptP(p) { if (this.isP(p)) return this.next(); return null; }
  expectW(...ws) { const t = this.acceptW(...ws); if (!t) throw new ParseError(ws.join(' | ') + '이(가) 와야 할 자리에 ' + this.what()); return t; }
  expectP(p) { const t = this.acceptP(p); if (!t) throw new ParseError("'" + p + "'이(가) 와야 할 자리에 " + this.what()); return t; }
  what() { const t = this.peek(); return t ? "'" + this.sql.slice(t.s, t.e).slice(0, 30) + "'" : '문장 끝'; }
  /** 이름 하나(따옴표 이름 포함). { name, quoted } */
  ident() {
    const t = this.peek();
    if (!t || (t.t !== 'w' && t.t !== 'q')) throw new ParseError('이름이 와야 할 자리에 ' + this.what());
    this.i++; return { name: t.v, quoted: t.t === 'q' };
  }
  /** a.b.c 꼴: 마지막이 이름, 앞은 스키마 */
  qname() {
    const parts = [this.ident()];
    while (this.isP('.')) { this.i++; parts.push(this.ident()); }
    const last = parts[parts.length - 1];
    return { name: last.name, quoted: last.quoted, schema: parts.length > 1 ? parts[parts.length - 2].name : null };
  }
  /** 괄호 묶음을 건너뛰고 안쪽 원문을 돌려준다 */
  paren() {
    const open = this.expectP('('); let depth = 1, last = open;
    while (depth) { const t = this.next(); if (t.t === 'p' && t.v === '(') depth++; else if (t.t === 'p' && t.v === ')') depth--; last = t; }
    return this.sql.slice(open.e, last.s).trim();
  }
  /** 이름 목록 (a, b, c) */
  identList() { this.expectP('('); const out = []; do out.push(this.ident().name); while (this.acceptP(',')); this.expectP(')'); return out; }
  raw(a, b) { return this.sql.slice(a.s, b.e); }
  rest() { if (this.done()) return ''; const a = this.peek(), b = this.toks[this.toks.length - 1]; this.i = this.toks.length; return this.sql.slice(a.s, b.e).trim(); }
  str() { const t = this.next(); if (t.t !== 's') throw new ParseError('문자열이 와야 할 자리에 ' + this.sql.slice(t.s, t.e).slice(0, 30)); return t.v; }
}
const oneLine = (s) => s.replace(/\s*\r?\n\s*/g, ' ').trim();

// 컬럼 정의에서 형식 뒤에 오는 말(여기서 형식이 끝난다)
const COL_MOD = new Set(['NOT', 'NULL', 'DEFAULT', 'PRIMARY', 'UNIQUE', 'KEY', 'REFERENCES', 'CHECK', 'CONSTRAINT', 'COMMENT', 'AUTO_INCREMENT', 'COLLATE', 'CHARSET', 'GENERATED', 'AS', 'ON', 'INVISIBLE', 'VISIBLE', 'STORAGE', 'COLUMN_FORMAT', 'SRID', 'IDENTITY', 'SERIAL']);
const RULES = ['CASCADE', 'RESTRICT', 'SET NULL', 'SET DEFAULT', 'NO ACTION'];

// ── 읽기 ────────────────────────────────────────────────
/**
 * input: DDL 글 하나, 또는 [{ sql, file }] 여럿 — 여럿이면 차례대로 한 모델로 읽는다(뒤 파일이 앞 파일의 표를 고치거나 가리킬 수 있다)
 * dialect: 'my'(MariaDB · MySQL) | 'pg'(PostgreSQL), file: 글 하나일 때 알림에 붙일 파일 이름
 * 반환: { tables, sequences, views, routines, ignored, errors, warnings }
 */
export function parseDdl(input, dialect, file = '') {
  const my = dialect === 'my';
  const sources = Array.isArray(input) ? input : [{ sql: input, file }];
  let sql = '', curFile = file;
  const out = { tables: [], sequences: [], views: [], routines: [], ignored: {}, errors: [], warnings: [] };
  const at = (line) => (typeof line === 'string' ? line : (curFile ? curFile + ':' : '') + line);
  const err = (line, msg, text) => out.errors.push({ at: at(line), msg, text: text ? oneLine(text).slice(0, 80) : undefined });
  const warn = (line, msg) => out.warnings.push({ at: at(line), msg });
  const ignore = (kind) => { out.ignored[kind] = (out.ignored[kind] || 0) + 1; };

  const tableBy = new Map();
  const findTable = (q, line, what) => {
    const t = tableBy.get(nk(q.name));
    if (!t) throw new ParseError((what || '') + "없는 테이블 '" + q.name + "'");
    return t;
  };
  const colOf = (t, name) => t.cols.find(c => nk(c.name) === nk(name));
  // MariaDB · MySQL 이름 없는 인덱스: 첫 컬럼 이름, 겹치면 _2 · _3(DB와 같게)
  const autoIxName = (t, base) => { const used = new Set([...t.uks, ...t.ixs].map(g => nk(g.name))); if (!used.has(nk(base))) return base; for (let k = 2; ; k++) if (!used.has(nk(base + '_' + k))) return base + '_' + k; };
  // ALTER … CHANGE로 이름이 바뀐 컬럼을 키 · 인덱스 · FK(가리키는 쪽 포함) · CHECK에서도 바꾼다
  const renameCol = (t, from, to) => {
    for (const g of [t.pk, ...t.uks, ...t.ixs]) if (g) for (const c of g.cols) if (nk(c.name) === nk(from)) c.name = to;
    for (const fk of t.fks) fk.cols = fk.cols.map(c => (nk(c) === nk(from) ? to : c));
    for (const x of out.tables) for (const fk of x.fks) if (nk(fk.parent) === nk(t.name) && fk.refCols) fk.refCols = fk.refCols.map(c => (nk(c) === nk(from) ? to : c));
    for (const ck of t.checks) if (ck.column && nk(ck.column) === nk(from)) ck.column = to;
  };
  const lower = (s, quoted) => (quoted ? s : s.toLowerCase());

  // 컬럼 형식: 첫 낱말 + 이어지는 낱말(DOUBLE PRECISION · CHARACTER VARYING · WITH TIME ZONE · UNSIGNED 등) + 괄호 인자 + 배열 []
  const parseType = (p) => {
    const first = p.next();
    if (first.t !== 'w' && first.t !== 'q') throw new ParseError('형식이 와야 할 자리에 ' + p.sql.slice(first.s, first.e));
    const parts = [first.t === 'w' ? first.u : first.v]; const head = parts[0];
    for (;;) {
      const t = p.peek(); if (!t) break;
      if (t.t === 'p' && t.v === '(') { const a = p.paren(); const args = /^[\d\s,]+$/.test(a) ? a.replace(/\s+/g, '') : a.replace(/\s*,\s*/g, ','); parts[parts.length - 1] += '(' + args + ')'; continue; }
      if (t.t === 'p' && t.v === '[') { p.next(); let s = '['; while (!p.isP(']')) s += p.next().v; p.next(); parts[parts.length - 1] += s + ']'; continue; }
      if (t.t !== 'w') break;
      const u = t.u;
      if (u === 'CHARACTER' && p.isWAt(1, 'SET')) break;
      if (u === 'PRECISION' || u === 'VARYING' || u === 'UNSIGNED' || u === 'SIGNED' || u === 'ZEROFILL') { parts.push(u); p.next(); continue; }
      if ((u === 'WITH' || u === 'WITHOUT') && p.isWAt(1, 'TIME') && p.isWAt(2, 'ZONE')) { parts.push(u, 'TIME', 'ZONE'); p.i += 3; continue; }
      if (head === 'INTERVAL' && ['YEAR', 'MONTH', 'DAY', 'HOUR', 'MINUTE', 'SECOND', 'TO'].includes(u)) { parts.push(u); p.next(); continue; }
      if ((head === 'LONG' && (u === 'VARCHAR' || u === 'VARBINARY')) || ((head === 'NATIONAL') && (u === 'CHAR' || u === 'CHARACTER' || u === 'VARCHAR'))) { parts.push(u); p.next(); continue; }
      if (u === 'BINARY' && /^(N?CHAR|N?VARCHAR|CHARACTER|TEXT|TINYTEXT|MEDIUMTEXT|LONGTEXT|ENUM|SET)/.test(head)) { parts.push(u); p.next(); continue; }
      break;
    }
    return parts.join(' ');
  };
  // 기본값 · 식: 다음 컬럼 수식어나 요소 끝(, ))까지의 원문
  const castType = (p) => {
    let t = p.next(); const u = t.u;
    if ((u === 'CHARACTER' || u === 'CHAR' || u === 'NATIONAL' || u === 'BIT') && p.isW('VARYING')) t = p.next();
    else if (u === 'DOUBLE' && p.isW('PRECISION')) t = p.next();
    if (p.isP('(')) { p.paren(); t = p.toks[p.i - 1]; }
    if ((u === 'TIMESTAMP' || u === 'TIME') && p.isW('WITH', 'WITHOUT') && p.isWAt(1, 'TIME')) { p.next(); p.next(); t = p.next(); }
    while (p.isP('[')) { p.next(); if (p.isP(']')) t = p.next(); }
    return t;
  };
  const parseExpr = (p, stopWords) => {
    const a = p.peek(); let depth = 0, last = null;
    while (!p.done()) {
      const t = p.peek();
      if (t.t === 'p' && t.v === '(') depth++;
      else if (t.t === 'p' && t.v === ')') { if (!depth) break; depth--; }
      else if (t.t === 'p' && t.v === ',' && !depth) break;
      else if (!depth && last && t.t === 'w' && stopWords.has(t.u)) break;
      last = p.next();
      if (last.t === 'p' && last.v === '::' && !p.done()) last = castType(p);   // PostgreSQL ::형식(character varying 등 여러 낱말)
    }
    if (!last) throw new ParseError('값이 와야 할 자리에 ' + p.what());
    return oneLine(p.raw(a, last));
  };
  const DEFAULT_STOP = new Set(['NOT', 'NULL', 'COMMENT', 'ON', 'AUTO_INCREMENT', 'PRIMARY', 'UNIQUE', 'KEY', 'CHECK', 'REFERENCES', 'CONSTRAINT', 'COLLATE', 'CHARSET', 'CHARACTER', 'GENERATED', 'INVISIBLE', 'VISIBLE']);

  // 키 · 인덱스의 컬럼 목록: 이름 [(길이)] [opclass] [ASC|DESC] [NULLS FIRST|LAST], 또는 (식)
  // cols.parts는 키 부분마다의 글(식 포함, 차례대로), cols.exprs는 식과 그 자리(앞에 온 컬럼 수) — 식이 쓰는 컬럼은 맞춰 보기에서 넣는다
  const keyCols = (p, t, extra) => {
    p.expectP('('); const cols = []; cols.parts = []; cols.exprs = [];
    const expr = (text) => {
      const s0 = p.i; while (!p.isP(',') && !p.isP(')')) p.next();
      const tail = p.toks.slice(s0, p.i).map(k => p.sql.slice(k.s, k.e)).join(' ');
      const whole = oneLine(text) + (tail ? ' ' + tail : '');
      extra.push(oneLine(text)); cols.parts.push(whole); cols.exprs.push({ pos: cols.length, text: whole });
    };
    do {
      if (p.isP('(')) { expr('(' + p.paren() + ')'); continue; }
      const id = p.ident();
      if (p.isP('(')) {
        const a = p.paren();
        // MariaDB · MySQL 이름(수)은 접두 길이, 그 밖(함수 꼴)은 식이라 컬럼으로 넣지 못한다
        if (!(my && /^\s*\d+\s*$/.test(a))) { expr(id.name + '(' + a + ')'); continue; }
        extra.push(id.name + '(' + a.trim() + ')');
      }
      const c = { name: id.name, order: '' };
      if (p.acceptW('COLLATE')) c.collation = p.ident().name;
      if (!my && p.peek() && p.peek().t === 'w' && !p.isW('ASC', 'DESC', 'NULLS')) c.opclass = p.ident().name;
      const o = p.acceptW('ASC', 'DESC'); if (o) c.order = o.u;
      if (p.acceptW('NULLS')) { c.nulls = p.expectW('FIRST', 'LAST').u; extra.push(c.name + ' NULLS ' + c.nulls); }
      cols.push(c);
      cols.parts.push([c.name, c.collation ? 'COLLATE ' + c.collation : '', c.opclass || '', c.order || '', c.nulls ? 'NULLS ' + c.nulls : ''].filter(Boolean).join(' '));
    } while (p.acceptP(','));
    p.expectP(')');
    return cols;
  };
  const fkTail = (p, fk) => {
    for (;;) {
      if (p.acceptW('MATCH')) { fk.match = p.expectW('FULL', 'PARTIAL', 'SIMPLE').u; continue; }
      if (p.isW('ON') && p.isWAt(1, 'DELETE', 'UPDATE')) {
        p.next(); const kind = p.next().u; let rule;
        if (p.acceptW('CASCADE')) rule = 'CASCADE'; else if (p.acceptW('RESTRICT')) rule = 'RESTRICT';
        else if (p.acceptSeq('SET', 'NULL')) rule = 'SET NULL'; else if (p.acceptSeq('SET', 'DEFAULT')) rule = 'SET DEFAULT';
        else if (p.acceptSeq('NO', 'ACTION')) rule = 'NO ACTION'; else throw new ParseError('ON ' + kind + ' 뒤를 읽지 못했습니다: ' + p.what());
        if (p.isP('(')) p.paren();   // PostgreSQL 15: SET NULL (컬럼)
        fk[kind === 'DELETE' ? 'onDelete' : 'onUpdate'] = rule; continue;
      }
      if (p.acceptW('DEFERRABLE')) { fk.deferrable = true; continue; }
      if (p.acceptSeq('NOT', 'DEFERRABLE')) continue;
      if (p.acceptW('INITIALLY')) { const w = p.expectW('DEFERRED', 'IMMEDIATE'); if (w.u === 'DEFERRED') fk.deferred = true; continue; }
      if (p.acceptSeq('NOT', 'VALID')) { fk.notValid = true; continue; }
      break;
    }
  };
  const indexTail = (p, ix) => {
    for (;;) {
      if (p.acceptW('USING')) { if (p.acceptW('INDEX')) { if (p.acceptW('TABLESPACE')) p.ident(); continue; } ix.method = p.ident().name.toUpperCase(); continue; }   // USING INDEX TABLESPACE는 방식이 아니다
      if (p.acceptW('COMMENT')) { ix.comment = p.str(); continue; }
      if (p.acceptW('KEY_BLOCK_SIZE', 'ALGORITHM', 'LOCK')) { p.acceptP('='); p.next(); continue; }
      if (p.acceptW('VISIBLE', 'INVISIBLE')) continue;
      if (p.acceptW('INCLUDE')) { ix.extra.push('INCLUDE (' + p.paren() + ')'); continue; }
      if (p.acceptW('WITH')) { if (p.isP('(')) ix.extra.push('WITH (' + p.paren() + ')'); else p.next(); continue; }
      if (p.acceptSeq('NULLS', 'NOT', 'DISTINCT') || p.acceptSeq('NULLS', 'DISTINCT')) continue;
      if (p.acceptW('TABLESPACE')) { ix.extra.push('TABLESPACE ' + p.ident().name); continue; }
      if (p.acceptW('WHERE')) { ix.where = oneLine(p.rest()); continue; }
      break;
    }
  };

  // 표 수준 제약 · 인덱스 (CREATE TABLE 안, ALTER TABLE ADD)
  const tableConstraint = (p, t, line) => {
    let cname = null;
    if (p.acceptW('CONSTRAINT')) { if (!p.isW('PRIMARY', 'UNIQUE', 'FOREIGN', 'CHECK')) cname = p.ident().name; }
    if (p.acceptW('PRIMARY')) {
      p.expectW('KEY'); const ix = { extra: [] };
      if (my && !p.isP('(') && !p.isW('USING')) cname = p.ident().name;
      indexTail(p, ix); const cols = keyCols(p, t, ix.extra); indexTail(p, ix);
      if (t.pk) throw new ParseError(t.name + '에 PK가 두 번 나옵니다');
      t.pk = { name: my ? 'PRIMARY' : (cname || lower(t.name, t.quoted) + '_pkey'), cols, method: ix.method, extra: ix.extra, line };
      return true;
    }
    if (p.acceptW('UNIQUE')) {
      p.acceptW('KEY', 'INDEX'); const ix = { extra: [] }; let iname = null;
      if (!p.isP('(') && !p.isW('USING')) iname = p.ident().name;
      indexTail(p, ix); const cols = keyCols(p, t, ix.extra); indexTail(p, ix);
      const name = iname || cname || (my ? autoIxName(t, cols[0].name) : lower(t.name, t.quoted) + '_' + cols.map(c => c.name.toLowerCase()).join('_') + '_key');
      t.uks.push({ name, cols, constraint: true, method: ix.method, comment: ix.comment, where: ix.where, extra: ix.extra, line });
      return true;
    }
    if (p.acceptW('FOREIGN')) {
      p.expectW('KEY'); let iname = null; if (!p.isP('(')) iname = p.ident().name;
      const cols = p.identList(); p.expectW('REFERENCES'); const parent = p.qname();
      const refCols = p.isP('(') ? p.identList() : null;
      const fk = { name: cname || iname || null, cols, parent: parent.name, refCols, onDelete: '', onUpdate: '', line };
      fkTail(p, fk); t.fks.push(fk); return true;
    }
    if (p.acceptW('CHECK')) {
      const expr = oneLine(p.paren()); const ck = { name: cname, expr, line };
      if (p.acceptSeq('NO', 'INHERIT')) ck.noInherit = true;
      if (p.acceptSeq('NOT', 'VALID')) ck.notValid = true;
      p.acceptW('ENFORCED'); if (p.acceptSeq('NOT', 'ENFORCED')) ck.notEnforced = true;
      t.checks.push(ck); return true;
    }
    if (cname) throw new ParseError("CONSTRAINT " + cname + " 뒤를 읽지 못했습니다: " + p.what());
    if (my && p.isW('KEY', 'INDEX', 'FULLTEXT', 'SPATIAL')) {
      const kind = p.next().u; if (kind === 'FULLTEXT' || kind === 'SPATIAL') p.acceptW('KEY', 'INDEX');
      const ix = { extra: [] }; let iname = null;
      if (!p.isP('(') && !p.isW('USING')) iname = p.ident().name;
      indexTail(p, ix); const cols = keyCols(p, t, ix.extra); indexTail(p, ix);
      t.ixs.push({ name: iname || autoIxName(t, cols[0].name), cols, fulltext: kind === 'FULLTEXT', spatial: kind === 'SPATIAL', method: ix.method, comment: ix.comment, extra: ix.extra, line });
      return true;
    }
    return false;
  };

  // 컬럼 정의
  const columnDef = (p, t, line) => {
    const id = p.ident();
    const c = { name: id.name, type: parseType(p), nn: false, line };
    const tu = c.type.toUpperCase();
    if (!my && /^(SMALL|BIG)?SERIAL\d?$/.test(tu)) { c.serial = true; c.auto = true; c.nn = true; }
    while (!p.done() && !p.isP(',') && !p.isP(')')) {
      let cname = null;
      if (p.acceptW('CONSTRAINT')) cname = p.ident().name;
      if (p.acceptSeq('NOT', 'NULL')) { c.nn = true; continue; }
      if (p.acceptW('NULL')) { continue; }
      if (p.acceptW('DEFAULT')) { c.def = parseExpr(p, DEFAULT_STOP); continue; }
      if (p.acceptW('AUTO_INCREMENT')) { c.auto = true; continue; }
      if (p.acceptW('COMMENT')) { c.comment = p.str(); continue; }
      if (p.acceptW('COLLATE')) { c.collation = p.ident().name; continue; }
      if (p.acceptW('CHARSET') || p.acceptSeq('CHARACTER', 'SET')) { c.charset = p.ident().name; continue; }
      if (p.isW('ON') && p.isWAt(1, 'UPDATE')) { p.i += 2; c.onUpdate = parseExpr(p, DEFAULT_STOP); continue; }
      if (p.acceptW('PRIMARY')) { p.acceptW('KEY'); if (t.pk) throw new ParseError(t.name + '에 PK가 두 번 나옵니다'); t.pk = { name: my ? 'PRIMARY' : (cname || lower(t.name, t.quoted) + '_pkey'), cols: [{ name: c.name, order: '' }], extra: [], line }; continue; }
      if (my && p.acceptW('KEY')) { if (t.pk) throw new ParseError(t.name + '에 PK가 두 번 나옵니다'); t.pk = { name: 'PRIMARY', cols: [{ name: c.name, order: '' }], extra: [], line }; continue; }
      if (p.acceptW('UNIQUE')) { p.acceptW('KEY'); t.uks.push({ name: cname || (my ? c.name : lower(t.name, t.quoted) + '_' + c.name.toLowerCase() + '_key'), cols: [{ name: c.name, order: '' }], constraint: true, extra: [], line, inline: true }); continue; }
      if (p.acceptW('REFERENCES')) {
        const parent = p.qname(); const refCols = p.isP('(') ? p.identList() : null;
        const fk = { name: cname, cols: [c.name], parent: parent.name, refCols, onDelete: '', onUpdate: '', line, inline: true };
        fkTail(p, fk);
        if (my) warn(line, t.name + '.' + c.name + ': 컬럼에 붙여 쓴 REFERENCES는 MariaDB · MySQL이 FK로 만들지 않아 ERD에 넣지 않았습니다(FOREIGN KEY 절로 쓴다)');
        else t.fks.push(fk);
        continue;
      }
      if (p.acceptW('CHECK')) { t.checks.push({ name: cname, expr: oneLine(p.paren()), line, column: c.name }); continue; }
      if (p.acceptW('GENERATED')) {
        const always = !!p.acceptW('ALWAYS'); if (!always) p.acceptSeq('BY', 'DEFAULT');
        p.expectW('AS');
        if (p.acceptW('IDENTITY')) { c.identity = always ? 'ALWAYS' : 'BY DEFAULT'; c.auto = true; c.nn = true; if (p.isP('(')) c.identityOpts = p.paren(); continue; }
        c.generated = oneLine(p.paren()); p.acceptW('STORED', 'VIRTUAL', 'PERSISTENT'); continue;
      }
      if (my && p.acceptW('AS')) { c.generated = oneLine(p.paren()); p.acceptW('STORED', 'VIRTUAL', 'PERSISTENT'); continue; }
      if (p.acceptW('INVISIBLE', 'VISIBLE')) continue;
      if (p.acceptW('STORAGE', 'COLUMN_FORMAT')) { p.next(); continue; }
      throw new ParseError('컬럼 ' + c.name + '의 ' + p.what() + '을(를) 읽지 못했습니다');
    }
    if (colOf(t, c.name)) throw new ParseError(t.name + '에 컬럼 ' + c.name + '이(가) 두 번 나옵니다');
    t.cols.push(c);
  };

  const TABLE_OPT_SKIP = new Set(['ROW_FORMAT', 'KEY_BLOCK_SIZE', 'STATS_PERSISTENT', 'STATS_AUTO_RECALC', 'STATS_SAMPLE_PAGES', 'PACK_KEYS', 'CHECKSUM', 'DELAY_KEY_WRITE', 'MAX_ROWS', 'MIN_ROWS', 'AVG_ROW_LENGTH', 'INSERT_METHOD', 'CONNECTION', 'PASSWORD', 'ENCRYPTION', 'COMPRESSION', 'PAGE_CHECKSUM', 'TRANSACTIONAL', 'PAGE_COMPRESSED', 'PAGE_COMPRESSION_LEVEL', 'TABLESPACE']);
  const tableOptions = (p, t, line) => {
    while (!p.done()) {
      if (p.acceptP(',')) continue;
      if (p.acceptW('ENGINE', 'TYPE')) { p.acceptP('='); t.engine = p.ident().name; continue; }
      if (p.isW('DEFAULT') && p.isWAt(1, 'CHARSET', 'CHARACTER', 'COLLATE')) { p.next(); continue; }
      if (p.acceptW('CHARSET') || p.acceptSeq('CHARACTER', 'SET')) { p.acceptP('='); t.charset = p.ident().name; continue; }
      if (p.acceptW('COLLATE')) { p.acceptP('='); t.collation = p.ident().name; continue; }
      if (p.acceptW('COMMENT')) { p.acceptP('='); t.comment = p.str(); continue; }
      if (p.acceptW('AUTO_INCREMENT')) { p.acceptP('='); t.autoIncrement = p.next().v; continue; }
      if (p.isW('PARTITION') && p.isWAt(1, 'BY')) { t.partition = oneLine(p.rest()); continue; }
      if (p.isW(...TABLE_OPT_SKIP)) { const k = p.next().u; p.acceptP('='); const v = p.next(); (t.otherOptions = t.otherOptions || []).push(k + '=' + v.v); continue; }
      if (!my && p.acceptW('WITH')) { if (p.isP('(')) (t.otherOptions = t.otherOptions || []).push('WITH (' + p.paren() + ')'); else p.next(); continue; }
      if (!my && p.acceptW('INHERITS')) { (t.otherOptions = t.otherOptions || []).push('INHERITS (' + p.paren() + ')'); continue; }
      throw new ParseError('표 옵션 ' + p.what() + '을(를) 읽지 못했습니다');
    }
  };

  const createTable = (p, line) => {
    p.acceptSeq('IF', 'NOT', 'EXISTS');
    const q = p.qname();
    if (p.isW('LIKE') || p.isW('AS')) throw new ParseError('CREATE TABLE … ' + p.peek().u + '는 읽지 않습니다(컬럼을 직접 적은 CREATE TABLE만 읽는다)');
    if (tableBy.has(nk(q.name))) throw new ParseError("테이블 이름 '" + q.name + "'이(가) 두 번 나옵니다(대소문자만 다른 것 포함)");
    const t = { name: q.name, quoted: q.quoted, schema: q.schema, comment: undefined, cols: [], pk: null, uks: [], ixs: [], fks: [], checks: [], line };
    p.expectP('(');
    do {
      if (p.isP(')')) break;
      if (!tableConstraint(p, t, line)) {
        if (p.isW('LIKE', 'EXCLUDE', 'PERIOD')) throw new ParseError(p.peek().u + ' 절은 읽지 않습니다');
        columnDef(p, t, line);
      }
    } while (p.acceptP(','));
    p.expectP(')');
    tableOptions(p, t, line);
    tableBy.set(nk(t.name), t); out.tables.push(t);
  };

  const alterTable = (p, line) => {
    p.acceptSeq('IF', 'EXISTS'); p.acceptW('ONLY');
    const t = findTable(p.qname(), line, 'ALTER TABLE: ');
    do {
      if (p.acceptW('ADD')) {
        if (tableConstraint(p, t, line)) continue;
        if (my && p.isW('INDEX', 'KEY', 'FULLTEXT', 'SPATIAL', 'UNIQUE')) { if (tableConstraint(p, t, line)) continue; }
        p.acceptW('COLUMN'); p.acceptSeq('IF', 'NOT', 'EXISTS');
        if (p.isP('(')) throw new ParseError('ADD ( … ) 여러 컬럼 꼴은 읽지 않습니다');
        columnDef(p, t, line); continue;
      }
      if (p.acceptW('ALTER')) {
        p.acceptW('COLUMN'); const c = colOf(t, p.ident().name); if (!c) throw new ParseError(t.name + '에 없는 컬럼을 바꿉니다');
        if (p.acceptSeq('SET', 'DEFAULT')) { c.def = parseExpr(p, DEFAULT_STOP); continue; }
        if (p.acceptSeq('DROP', 'DEFAULT')) { delete c.def; continue; }
        if (p.acceptSeq('SET', 'NOT', 'NULL')) { c.nn = true; continue; }
        if (p.acceptSeq('DROP', 'NOT', 'NULL')) { c.nn = false; continue; }
        if (p.acceptW('ADD') && p.acceptW('GENERATED')) { const w = p.next(); if (w.u === 'BY') p.next(); p.expectW('AS'); p.expectW('IDENTITY'); c.identity = w.u === 'ALWAYS' ? 'ALWAYS' : 'BY DEFAULT'; c.auto = true; c.nn = true; if (p.isP('(')) c.identityOpts = p.paren(); continue; }
        throw new ParseError('ALTER COLUMN ' + c.name + ' 뒤 ' + p.what() + '을(를) 읽지 못했습니다');
      }
      if (my && p.acceptW('MODIFY', 'CHANGE')) {
        const kind = p.toks[p.i - 1].u; p.acceptW('COLUMN');
        const oldName = kind === 'CHANGE' ? p.ident().name : (p.peek() && p.peek().v);
        const idx = t.cols.findIndex(c => nk(c.name) === nk(oldName)); if (idx < 0) throw new ParseError(t.name + '에 없는 컬럼 ' + oldName + '을(를) 바꿉니다');
        const keep = t.cols.splice(idx, 1)[0]; const before = t.cols.length; columnDef(p, t, line);
        const nc = t.cols.pop(); if (nc.comment === undefined && keep.comment !== undefined && kind === 'MODIFY') { /* MODIFY는 주석을 지운다(DB와 같게) */ }
        t.cols.splice(idx, 0, nc); if (t.cols.length !== before + 1) throw new ParseError('컬럼 바꾸기를 읽지 못했습니다');
        if (nk(nc.name) !== nk(oldName)) renameCol(t, oldName, nc.name);
        p.acceptW('FIRST'); if (p.acceptW('AFTER')) p.ident(); continue;
      }
      if (p.isW('ENGINE', 'CHARSET', 'CHARACTER', 'COLLATE', 'COMMENT', 'AUTO_INCREMENT', 'DEFAULT', 'ROW_FORMAT')) { const sub = new P(p.sql, []); const start = p.i; while (!p.done() && !p.isP(',')) p.next(); sub.toks = p.toks.slice(start, p.i); tableOptions(sub, t, line); continue; }
      if (p.acceptW('DISABLE', 'ENABLE')) { p.acceptW('KEYS', 'TRIGGER', 'ROW'); while (!p.done() && !p.isP(',')) p.next(); continue; }
      if (p.acceptSeq('OWNER', 'TO')) { p.ident(); continue; }
      throw new ParseError('ALTER TABLE ' + t.name + ' 뒤 ' + p.what() + '을(를) 읽지 못했습니다');
    } while (p.acceptP(','));
    if (!p.done()) throw new ParseError('ALTER TABLE 끝에 남은 것: ' + p.what());
  };

  const createIndex = (p, line, unique, kind) => {
    p.acceptW('CONCURRENTLY'); p.acceptSeq('IF', 'NOT', 'EXISTS');
    let iname = null; if (!p.isW('ON')) iname = p.qname().name;
    const ix = { extra: [] }; indexTail(p, ix);
    p.expectW('ON'); p.acceptW('ONLY');
    const t = findTable(p.qname(), line, 'CREATE INDEX: ');
    indexTail(p, ix);
    const cols = keyCols(p, t, ix.extra); indexTail(p, ix);
    if (!p.done()) throw new ParseError('CREATE INDEX 끝에 남은 것: ' + p.what());
    const name = iname || lower(t.name, t.quoted) + '_' + cols.map(c => c.name.toLowerCase()).join('_') + '_idx';
    const g = { name, cols, method: ix.method, where: ix.where, comment: ix.comment, extra: ix.extra, line };
    if (unique) t.uks.push(Object.assign(g, { constraint: false })); else t.ixs.push(Object.assign(g, { fulltext: kind === 'FULLTEXT', spatial: kind === 'SPATIAL' }));
  };

  const commentOn = (p, line) => {
    const what = p.next().u;
    if (what === 'TABLE') { const t = findTable(p.qname(), line, 'COMMENT ON TABLE: '); p.expectW('IS'); t.comment = p.acceptW('NULL') ? undefined : p.str(); return; }
    if (what === 'COLUMN') {
      const parts = [p.ident()]; while (p.acceptP('.')) parts.push(p.ident());
      if (parts.length < 2) throw new ParseError('COMMENT ON COLUMN은 테이블.컬럼으로 적습니다');
      const t = findTable(parts[parts.length - 2], line, 'COMMENT ON COLUMN: ');
      const c = colOf(t, parts[parts.length - 1].name); if (!c) throw new ParseError("COMMENT ON COLUMN: " + t.name + "에 없는 컬럼 '" + parts[parts.length - 1].name + "'");
      p.expectW('IS'); c.comment = p.acceptW('NULL') ? undefined : p.str(); return;
    }
    if (what === 'CONSTRAINT' || what === 'INDEX') {
      const name = p.qname().name; let t = null;
      if (p.acceptW('ON')) t = findTable(p.qname(), line, 'COMMENT ON: ');
      p.expectW('IS'); const text = p.acceptW('NULL') ? undefined : p.str();
      const pick = (tb) => [tb.pk, ...tb.uks, ...tb.ixs, ...tb.fks, ...tb.checks].filter(Boolean).find(g => g.name && nk(g.name) === nk(name));
      const g = t ? pick(t) : out.tables.map(pick).find(Boolean);
      if (!g) throw new ParseError('COMMENT ON ' + what + ": 없는 이름 '" + name + "'");
      g.comment = text; return;
    }
    p.i = p.toks.length; warn(line, 'COMMENT ON ' + what + '은(는) ERD에 넣지 않았습니다');
  };

  const createSequence = (p, line) => {
    p.acceptSeq('IF', 'NOT', 'EXISTS');
    const q = p.qname(); const s = { name: q.name, line };
    while (!p.done()) {
      if (p.acceptW('AS')) { s.as = p.ident().name; continue; }
      if (p.acceptW('INCREMENT')) { p.acceptW('BY'); s.increment = num(p); continue; }
      if (p.acceptW('START')) { p.acceptW('WITH'); s.start = num(p); continue; }
      if (p.acceptW('MINVALUE')) { s.minValue = num(p); continue; }
      if (p.acceptW('MAXVALUE')) { s.maxValue = num(p); continue; }
      if (p.acceptSeq('NO', 'MINVALUE') || p.acceptSeq('NO', 'MAXVALUE') || p.acceptSeq('NO', 'CYCLE')) continue;
      if (p.acceptW('CACHE')) { s.cache = num(p); continue; }
      if (p.acceptW('CYCLE')) { s.cycle = true; continue; }
      if (p.acceptSeq('OWNED', 'BY')) { p.qname(); continue; }
      throw new ParseError('CREATE SEQUENCE 뒤 ' + p.what() + '을(를) 읽지 못했습니다');
    }
    out.sequences.push(s);
  };
  const num = (p) => { let sign = ''; if (p.isP('-')) { p.next(); sign = '-'; } const t = p.next(); if (t.t !== 'n') throw new ParseError('수가 와야 할 자리에 ' + p.sql.slice(t.s, t.e)); return sign + t.v; };

  const IGNORE_FIRST = new Set(['SET', 'USE', 'DROP', 'INSERT', 'UPDATE', 'DELETE', 'REPLACE', 'SELECT', 'ANALYZE', 'VACUUM', 'BEGIN', 'COMMIT', 'START', 'ROLLBACK', 'GRANT', 'REVOKE', 'LOCK', 'UNLOCK', 'TRUNCATE', 'FLUSH', 'OPTIMIZE', 'CALL', 'DO', 'SHOW', 'EXPLAIN', 'REINDEX', 'CLUSTER', 'REFRESH', 'NOTIFY', 'LISTEN', 'CHECKPOINT', 'DISCARD', 'RESET', 'SAVEPOINT', 'RELEASE']);
  for (const src of sources) {
  sql = src.sql; curFile = src.file || '';
  let toks;
  try { toks = tokenize(sql, dialect); } catch (e) { if (e instanceof ParseError) { err(1, e.message); continue; } throw e; }
  const stmts = []; let cur = [];
  for (const t of toks) { if (t.t === 'end') { if (cur.length) stmts.push(cur); cur = []; } else cur.push(t); }
  if (cur.length) stmts.push(cur);
  for (const st of stmts) {
    const p = new P(sql, st); const first = st[0]; const line = at(first.line);
    const text = sql.slice(first.s, st[st.length - 1].e);
    try {
      if (first.t !== 'w') throw new ParseError('문장 첫머리를 읽지 못했습니다');
      const u = first.u;
      if (IGNORE_FIRST.has(u)) { ignore(u === 'START' || u === 'BEGIN' || u === 'COMMIT' || u === 'ROLLBACK' ? 'TRANSACTION' : u); continue; }
      if (u === 'COMMENT') { p.next(); p.expectW('ON'); commentOn(p, line); continue; }
      if (u === 'ALTER') {
        p.next();
        if (p.acceptW('TABLE')) { alterTable(p, line); continue; }
        if (p.acceptW('SEQUENCE', 'DATABASE', 'SCHEMA', 'DEFAULT', 'ROLE', 'USER', 'EXTENSION')) { ignore('ALTER ' + p.toks[p.i - 1].u); continue; }
        if (p.acceptW('VIEW', 'FUNCTION', 'PROCEDURE', 'TRIGGER', 'EVENT', 'TYPE', 'DOMAIN', 'INDEX')) { warn(line, 'ALTER ' + p.toks[p.i - 1].u + '는 ERD에 넣지 않았습니다'); continue; }
        throw new ParseError('ALTER 뒤 ' + p.what() + '을(를) 읽지 못했습니다');
      }
      if (u === 'CREATE') {
        p.next(); p.acceptSeq('OR', 'REPLACE');
        while (p.isW('ALGORITHM', 'DEFINER', 'SQL') || p.isW('TEMPORARY', 'TEMP', 'UNLOGGED', 'GLOBAL', 'LOCAL')) {
          const w = p.next().u;
          if (w === 'ALGORITHM' || w === 'DEFINER') { p.expectP('='); p.next(); if (w === 'DEFINER' && p.peek() && p.peek().t === 'p' && p.peek().v.startsWith('@')) { p.next(); if (p.peek() && (p.peek().t === 'w' || p.peek().t === 'q' || p.peek().t === 's')) p.next(); } }
          else if (w === 'SQL') { p.expectW('SECURITY'); p.next(); }
          else if (w === 'TEMPORARY' || w === 'TEMP') throw new ParseError('임시 테이블은 ERD에 넣지 않습니다');
        }
        if (p.acceptW('TABLE')) { createTable(p, line); continue; }
        if (p.isW('UNIQUE', 'FULLTEXT', 'SPATIAL', 'INDEX')) {
          let unique = false, kind = '';
          if (p.acceptW('UNIQUE')) unique = true; else if (p.isW('FULLTEXT', 'SPATIAL')) kind = p.next().u;
          p.expectW('INDEX'); createIndex(p, line, unique, kind); continue;
        }
        if (p.acceptW('SEQUENCE')) { createSequence(p, line); continue; }
        if (p.isW('MATERIALIZED')) p.next();
        if (p.acceptW('VIEW')) { const q = p.qname(); out.views.push({ name: q.name, line }); continue; }
        if (p.isW('FUNCTION', 'PROCEDURE', 'TRIGGER', 'EVENT', 'TYPE', 'DOMAIN', 'RULE', 'AGGREGATE', 'OPERATOR', 'CAST')) { const k = p.next().u; let nm = ''; try { p.acceptSeq('IF', 'NOT', 'EXISTS'); nm = p.qname().name; } catch (_) { /* 이름 없이 둔다 */ } out.routines.push({ kind: k, name: nm, line }); continue; }
        if (p.isW('DATABASE', 'SCHEMA', 'EXTENSION', 'ROLE', 'USER', 'TABLESPACE', 'SERVER', 'PUBLICATION', 'SUBSCRIPTION', 'COLLATION', 'LANGUAGE')) { ignore('CREATE ' + p.next().u); continue; }
        throw new ParseError('CREATE 뒤 ' + p.what() + '을(를) 읽지 못했습니다');
      }
      throw new ParseError('읽지 못하는 문장입니다');
    } catch (e) {
      if (!(e instanceof ParseError)) throw e;
      err(line, e.message, text);
    }
  }
  }

  // ── 맞춰 보기: 키 · 인덱스 · FK가 가리키는 컬럼 · 테이블, 이름 겹침 ──
  // 식이 쓰는 컬럼(작은따옴표 글 · ::형식 · 함수 이름은 빼고)을 그 식 자리에 컬럼으로 넣는다(eXERD 역공학과 같게)
  const exprColumns = (t, g) => {
    const ex = g.cols.exprs; if (!ex || !ex.length) return;
    let added = 0;
    for (const e of ex) {
      const body = e.text.replace(/'(?:[^']|'')*'/g, "''");
      const re = /(::\s*)?"?([A-Za-z_\u00C0-\uFFFF][\w$\u00C0-\uFFFF]*)"?(\s*\()?/g; let m; const found = [];
      while ((m = re.exec(body))) { if (m[1] || m[3]) continue; const col = colOf(t, m[2]); if (col && !g.cols.some(c => nk(c.name) === nk(col.name)) && !found.some(c => c.name === col.name)) found.push({ name: col.name, order: '', fromExpr: true }); }
      g.cols.splice(e.pos + added, 0, ...found); added += found.length;
    }
  };
  for (const t of out.tables) {
    for (const g of [...(t.pk ? [t.pk] : []), ...t.uks, ...t.ixs]) exprColumns(t, g);
    const check = (what, cols) => { for (const c of cols) { const col = colOf(t, c.name || c); if (!col) err(t.line, t.name + ' ' + what + ": 없는 컬럼 '" + (c.name || c) + "'"); else if (c.name) c.name = col.name; } };
    if (t.pk) { check('PK ' + t.pk.name, t.pk.cols); for (const c of t.pk.cols) { const col = colOf(t, c.name); if (col) col.nn = true; } }   // PK 컬럼은 DB가 NOT NULL로 만든다
    for (const g of [...t.uks, ...t.ixs]) check(g.name, g.cols);
    let fkNo = 0;
    for (const fk of t.fks) {
      fkNo++;
      if (!fk.name) fk.name = my ? t.name + '_ibfk_' + fkNo : lower(t.name, t.quoted) + '_' + fk.cols.map(c => c.toLowerCase()).join('_') + '_fkey';
      fk.cols = fk.cols.map(c => { const col = colOf(t, c); if (!col) { err(fk.line, t.name + ' FK ' + fk.name + ": 없는 컬럼 '" + c + "'"); return c; } return col.name; });
      const pt = tableBy.get(nk(fk.parent));
      if (!pt) { err(fk.line, t.name + ' FK ' + fk.name + ": 없는 테이블 '" + fk.parent + "'을(를) 가리킵니다"); fk.bad = true; continue; }
      fk.parent = pt.name;
      if (!fk.refCols) { if (!pt.pk) { err(fk.line, t.name + ' FK ' + fk.name + ': 부모 ' + pt.name + '에 PK가 없는데 부모 컬럼을 적지 않았습니다'); fk.bad = true; continue; } fk.refCols = pt.pk.cols.map(c => c.name); }
      fk.refCols = fk.refCols.map(c => { const col = colOf(pt, c); if (!col) { err(fk.line, t.name + ' FK ' + fk.name + ': 부모 ' + pt.name + "에 없는 컬럼 '" + c + "'"); fk.bad = true; return c; } return col.name; });
      if (fk.refCols.length !== fk.cols.length) { err(fk.line, t.name + ' FK ' + fk.name + ': 자식 컬럼 수와 부모 컬럼 수가 다릅니다'); fk.bad = true; }
    }
    let ckNo = 0;
    for (const ck of t.checks) { ckNo++; if (!ck.name) ck.name = my ? (ck.column || 'CONSTRAINT_' + ckNo) : lower(t.name, t.quoted) + '_' + (ck.column ? ck.column.toLowerCase() + '_' : '') + 'check'; }
    // 한 테이블 안 키 · 인덱스 · FK 이름 겹침(MariaDB · MySQL은 FK가 만든 같은 이름 인덱스를 FK로 본다)
    const seen = new Map();
    const groups = [...(t.pk ? [['PK', t.pk]] : []), ...t.uks.map(g => ['UK', g]), ...t.ixs.map(g => ['IX', g]), ...t.fks.map(g => ['FK', g])];
    for (const [kind, g] of groups) {
      const k = nk(g.name);
      if (seen.has(k)) {
        const [k0, g0] = seen.get(k);
        if (my && ((k0 === 'IX' && kind === 'FK') || (k0 === 'FK' && kind === 'IX'))) { const ix = k0 === 'IX' ? g0 : g; const fk = k0 === 'FK' ? g0 : g; ix.fkIndexOf = fk; continue; }
        err(g.line, t.name + "에 키 · 인덱스 이름 '" + g.name + "'이(가) 두 번 나옵니다");
      } else seen.set(k, [kind, g]);
    }
    // MariaDB · MySQL은 FK 컬럼과 꼭 같은 인덱스를 그 FK의 인덱스로 쓴다: eXERD 역공학처럼 FK 그룹 이름을 그 인덱스 이름으로 하고 인덱스는 따로 두지 않는다
    if (my) for (const fk of t.fks) {
      if (fk.bad) continue;
      const ix = t.ixs.find(x => x.fkIndexOf === fk) || t.ixs.find(x => !x.fkIndexOf && !x.fulltext && !x.spatial && !(x.extra && x.extra.length) && x.cols.length === fk.cols.length && x.cols.every((c, i) => nk(c.name) === nk(fk.cols[i]) && c.order !== 'DESC'));
      if (ix) { ix.fkIndexOf = fk; fk.indexName = ix.name; }
    }
    const ckSeen = new Set();
    for (const ck of t.checks) { if (ckSeen.has(nk(ck.name))) err(ck.line, t.name + "에 CHECK 이름 '" + ck.name + "'이(가) 두 번 나옵니다"); ckSeen.add(nk(ck.name)); }
  }
  // PostgreSQL: 이름 공간이 스키마 전체라 서로 다른 테이블 사이에서도 제약 · 인덱스 이름이 겹치면 안 된다
  if (!my) {
    const all = new Map();
    for (const t of out.tables) for (const g of [t.pk, ...t.uks, ...t.ixs].filter(Boolean)) {
      const k = nk(g.name); if (all.has(k) && all.get(k) !== t) err(g.line, "인덱스 · 키 이름 '" + g.name + "'이(가) " + all.get(k).name + '와 ' + t.name + '에 두 번 나옵니다'); all.set(k, t);
    }
  }
  return out;
}
