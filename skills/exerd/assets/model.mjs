// DDL에서 읽은 테이블과 eXERD 사전(도메인 · 용어)으로 eXERD 문서 트리를 처음부터 만든다.
// 견본 파일을 틀로 쓰지 않는다: 형식표(클래스 · 피처 이름 · 종류 · 기본값)와, eXERD가 DB를 역공학해 만든 모델의 모양만 따른다.
import crypto from 'node:crypto';

export const EXERD_BUNDLE_VERSION = '3.3.10.20210202-0941';   // Document.version (eXERD 저장 때 번들 판)
export const EXERD_MODEL_VERSION = '3.0.0.20190111-1604';     // Document.modelVersion (머리의 판과 같다)
const UUID_SEED = 'unpack-exerd';                             // 고정 씨앗: 같은 이름이면 같은 UUID(모델 이름과 상관없다)

// 제품마다 다른 것. 기본값 꼴은 eXERD가 그 DBMS를 역공학한 모델과 같게 둔다
export const PRODUCTS = {
  my: { productId: 'com.tomato.db.mysql', prefix: 'mysql', label: 'MariaDB · MySQL' },
  pg: { productId: 'com.tomato.db.postgresql', prefix: 'postgreSQL', label: 'PostgreSQL' },
};
const PG_RULE = { 'NO ACTION': undefined, RESTRICT: 'RESTRICT', CASCADE: 'CASCADE', 'SET NULL': 'SET_NULL', 'SET DEFAULT': 'SET_DEFAULT' };
const PG_METHOD = new Set(['BTREE', 'HASH', 'GIST', 'SPGIST', 'GIN']);
const MY_ENGINE = ['FEDERATED', 'MRG_MYISAM', 'MyISAM', 'BLACKHOLE', 'CSV', 'MEMORY', 'ARCHIVE', 'InnoDB', 'PERFORMANCE_SCHEMA', 'NDBCLUSTER'];
const PG_SERIAL_MAX = { SMALLSERIAL: '32767', SERIAL2: '32767', SERIAL: '2147483647', SERIAL4: '2147483647', BIGSERIAL: '9223372036854775807', SERIAL8: '9223372036854775807', SMALLINT: '32767', INT2: '32767', INTEGER: '2147483647', INT: '2147483647', INT4: '2147483647', BIGINT: '9223372036854775807', INT8: '9223372036854775807' };

/** UUID 접두어: 클래스 이름의 마지막 단어 앞 단어들은 첫 글자만(ForeignKeyColumnGroup → FKCGroup) */
export function uuidPrefix(className) {
  const words = className.match(/[A-Z][a-z0-9]*/g) || [className];
  if (words.length === 1) return className;
  return words.slice(0, -1).map(w => w[0]).join('') + words[words.length - 1];
}
/** 결정적 UUID: 고정 씨앗 + 클래스 + 열쇠(물리명 등)의 sha256 앞 16바이트를 base64url 22자로 */
export function makeUuid() {
  const used = new Set();
  const gen = (className, key) => {
    const h = crypto.createHash('sha256').update(UUID_SEED + '\u0000' + className + '\u0000' + key, 'utf8').digest();
    const u = uuidPrefix(className) + '_' + h.subarray(0, 16).toString('base64url');
    if (used.has(u)) throw new Error('UUID가 겹칩니다(같은 열쇠를 두 번 씀): ' + className + ' ' + key);
    used.add(u);
    return u;
  };
  gen.reserve = (u) => { if (used.has(u)) return false; used.add(u); return true; };
  return gen;
}

export const normType = (s) => String(s == null ? '' : s).toUpperCase().replace(/\s+/g, '');
// 같은 형식의 다른 이름(NUMERIC = DECIMAL, INTEGER = INT 등)과 정수 표시 폭 INT(11)은 같은 형식으로 본다
const TYPE_SYN = { NUMERIC: 'DECIMAL', DEC: 'DECIMAL', FIXED: 'DECIMAL', INTEGER: 'INT', INT4: 'INT', INT8: 'BIGINT', INT2: 'SMALLINT', BOOL: 'BOOLEAN', CHARACTERVARYING: 'VARCHAR', CHARACTER: 'CHAR', FLOAT8: 'DOUBLEPRECISION', DOUBLE: 'DOUBLEPRECISION', FLOAT4: 'REAL', TIMESTAMPWITHOUTTIMEZONE: 'TIMESTAMP', TIMESTAMPWITHTIMEZONE: 'TIMESTAMPTZ', TIMEWITHOUTTIMEZONE: 'TIME', TIMEWITHTIMEZONE: 'TIMETZ' };
export const typeKey = (s) => {
  const m = normType(s).match(/^([A-Z][A-Z0-9_]*)(\([^)]*\))?(.*)$/); if (!m) return normType(s);
  let word = m[1], rest = m[3];
  if (/^WITH(OUT)?TIMEZONE$/.test(rest)) { word += rest; rest = ''; }   // TIMESTAMP(6) WITHOUT TIME ZONE = TIMESTAMP(6), TIMESTAMP(3) WITH TIME ZONE = TIMESTAMPTZ(3)
  const base = TYPE_SYN[word] || word; let args = m[2] || '';
  if (base === 'DECIMAL' && /^\(\d+\)$/.test(args)) args = args.slice(0, -1) + ',0)';
  if (/^(TINYINT|SMALLINT|MEDIUMINT|INT|BIGINT)$/.test(base) && /^\(\d+\)$/.test(args)) args = '';
  return base + args + rest;
};

/**
 * 도메인 붙이기(명세 결정 1 · 2). 용어 찾기 차례: ① 컬럼 주석 = 용어명(앞뒤 빈칸 정리) ② 컬럼 물리명 = 용어 물리명이고 그런 용어가 하나뿐
 * ③ 이음동의어. ② · ③으로 찾은 것과 못 찾은 것은 경고. 도메인 형식이 DDL과 다르면 도메인은 붙이고 형식은 DDL 값(dataType)으로 둔다.
 * 컬럼에 domain · dataType을 적고, 컬럼마다 한 줄씩 돌려준다.
 */
export function assignDomains(tables, domains, terms) {
  const rows = [];
  for (const t of tables) for (const c of t.cols) {
    const row = { table: t.name, column: c.name, comment: c.comment, type: c.type };
    const cm = (c.comment || '').trim();
    let term = null, how = null, reason = null;
    if (terms) {
      if (cm && terms.byName.has(cm)) { term = terms.byName.get(cm); how = 'name'; }
      if (!term) { const list = terms.byPhysical.get(c.name.toUpperCase()); if (list && list.length === 1) { term = list[0]; how = 'physical'; } else if (list && list.length > 1) reason = '물리명이 같은 용어가 ' + list.length + '개라 고르지 않음'; }
      if (!term && cm) { const list = terms.bySyn.get(cm); if (list && list.length === 1) { term = list[0]; how = 'synonym'; } else if (list && list.length > 1) reason = '이음동의어가 같은 용어가 ' + list.length + '개라 고르지 않음'; }
    }
    let domain = null;
    if (!domains) reason = '도메인 사전 없음';
    else if (!terms) reason = '용어 사전 없음';
    else if (!term) reason = reason || (cm ? '용어 사전에 없는 용어' : '컬럼 주석이 없고 물리명으로도 찾지 못함');
    else if (!term.tags.length || !term.tags[0]) reason = "용어 '" + term.name + "'에 도메인이 없음";
    else { domain = domains.byName.get(term.tags[0]) || null; if (!domain) reason = "도메인 사전에 없는 도메인 '" + term.tags[0] + "'"; }
    row.term = term ? term.name : null; row.how = how;
    c.domain = domain; c.dataType = undefined;
    if (domain) {
      row.domain = domain.name; row.domainType = domain.attrs.suggestedDataType || null;
      if (typeKey(domain.attrs.suggestedDataType) !== typeKey(c.type)) { c.dataType = c.type; row.override = true; }
    } else c.dataType = c.type;
    row.reason = reason;
    rows.push(row);
  }
  return rows;
}

/**
 * input: { product: 'my'|'pg', tables, sequences, domains, positions: Map(이름 → {location, columnFilter?, theme?}),
 *          names: { db, schema, area, diagram: {logical, physical} }, termFilePath?, viewSettings?, presets?, printSettings?, notes? }
 * 반환: { tree, built: { relations, sequences, notes, skipped: [...] } }
 */
export function buildDocument(input, meta) {
  const P = PRODUCTS[input.product]; const my = input.product === 'my';
  const uuid = makeUuid();
  let nextId = 1;
  const mk = (cls, key, props) => {
    const n = { $id: nextId++, $class: cls };
    if (key != null) n.UUID = uuid(cls.slice(cls.indexOf(':') + 1), key);
    if (props) for (const k of Object.keys(props)) if (props[k] !== undefined) n[k] = props[k];
    return n;
  };
  const ref = (n) => ({ $ref: n.$id });
  const pp = (cls, key, props) => mk(P.prefix + ':' + cls, key, props);
  const K = (s) => String(s).toUpperCase();
  const skipped = [];

  // 도메인 정의: xdmn 나무를 그대로 옮긴다(UUID 유지)
  const domainNode = new Map();
  const mkDomain = (d) => {
    if (d.uuid && !uuid.reserve(d.uuid)) throw new Error('도메인 UUID가 겹칩니다: ' + d.uuid + ' (' + d.name + ')');
    const n = { $id: nextId++, $class: 'e:Domain', UUID: d.uuid || uuid('Domain', 'D:' + d.name) };
    Object.assign(n, d.attrs);
    if (d.children.length) n.domain = d.children.map(mkDomain);
    domainNode.set(d, n);
    return n;
  };
  if (input.domains.uuid && !uuid.reserve(input.domains.uuid)) throw new Error('도메인 정의 UUID가 겹칩니다: ' + input.domains.uuid);
  const domainDef = { $id: nextId++, $class: 'e:DomainDefinition', UUID: input.domains.uuid || uuid('DomainDefinition', 'DD'), domain: input.domains.top.map(mkDomain) };

  // 1) 테이블 · 컬럼
  const T = new Map();
  for (const t of input.tables) {
    const tk = K(t.name);
    const tn = mk('e:Table', 'T:' + tk, { logicalName: t.comment || t.name, physicalName: t.name, comment: t.comment || undefined });
    if (my) {
      const engine = MY_ENGINE.find(e => e.toUpperCase() === String(t.engine || 'InnoDB').toUpperCase());
      tn.physicalProperties = pp('TableProperties', 'TP:' + tk, { engine, characterSet: t.charset, collation: t.collation,
        partition: pp('Partition', 'PT:' + tk, { partitionAlgorithm: pp('PartitionAlgorithm', 'PA1:' + tk), subpartitionAlgorithm: pp('PartitionAlgorithm', 'PA2:' + tk) }) });
    } else {
      tn.physicalProperties = pp('TableProperties', 'TP:' + tk, { tableVacuum: pp('TableVacuum', 'TV:' + tk), toastVacuum: pp('ToastVacuum', 'XV:' + tk) });
    }
    tn.columns = []; tn.columnGroups = []; tn.checkConstraints = [];
    const cols = new Map();
    for (const c of t.cols) {
      const key = tk + '.' + K(c.name);
      const cn = mk('e:Column', 'C:' + key, { logicalName: c.comment || c.name, physicalName: c.name, comment: c.comment || undefined });
      if (my) cn.physicalProperties = pp('ColumnProperties', 'CP:' + key, { autoIncrement: c.auto ? true : undefined });
      else if (c.collation) cn.physicalProperties = pp('ColumnProperties', 'CP:' + key, { collation: c.collation });
      cn.memberships = [];
      if (c.domain) cn.domain = ref(domainNode.get(c.domain));
      if (c.dataType) cn.dataType = c.dataType;
      if (c.def !== undefined && !c.serial) cn.defaultValue = c.def;
      cn.notNull = c.nn ? 'TRUE' : 'FALSE';
      tn.columns.push(cn); cols.set(K(c.name), cn);
    }
    T.set(tk, { t, node: tn, cols, pk: null, aks: [], ies: [], fks: [] });
  }

  // 2) 키 · 인덱스 그룹. 컬럼의 소속(membership)은 모아 두었다가 PK → FK → UK → IX 차례로 붙인다
  const members = new Map(); let seq = 0;
  const addMember = (rec, colName, group, cls, idx, rank, extra) => {
    const cn = rec.cols.get(K(colName));
    if (!cn) throw new Error(rec.t.name + '에 없는 컬럼: ' + colName + ' (' + group.physicalName + ')');
    if (!members.has(cn)) members.set(cn, []);
    members.get(cn).push({ rank, seq: seq++, group, cls, idx, extra });
  };
  const ixProps = (key, g, fulltext) => {
    if (my) return pp('IndexProperties', key, { indexType: fulltext ? 'FULLTEXT' : 'BTREE' });
    const m = g && g.method ? g.method.toUpperCase() : 'BTREE';
    return pp('IndexProperties', key, { methodKind: PG_METHOD.has(m) ? m : undefined, condition: g && g.where ? g.where : undefined });
  };
  // 넣지 못한 색인 정보(식 · 접두 길이 · INCLUDE · WITH · eXERD에 없는 방식)는 그룹 설명에 남긴다
  const groupComment = (g, unique) => {
    // PostgreSQL 식 인덱스 · eXERD에 없는 방식(hnsw 등)은 역공학처럼 키 전체를 설명에 적는다: [UNIQUE ]INDEX (…) · USING hnsw (…) WITH (…)
    const ex = g.cols && g.cols.exprs ? g.cols.exprs.map(e => e.text) : [];
    const odd = !my && g.method && !PG_METHOD.has(g.method.toUpperCase());
    if (!my && (ex.length || odd)) {
      const rest = (g.extra || []).filter(x => !ex.some(e => e.startsWith(x)) && !/ NULLS (FIRST|LAST)$/.test(x));
      const body = (odd ? 'USING ' + g.method.toLowerCase() + ' ' : '') + '(' + g.cols.parts.join(', ') + ')' + (rest.length ? ' ' + rest.join(' ') : '');
      return [g.comment, ex.length ? (unique ? 'UNIQUE INDEX ' : 'INDEX ') + body : body].filter(Boolean).join(' / ');
    }
    const extra = [...(g.extra || [])];
    if (!my && g.method && !PG_METHOD.has(g.method.toUpperCase())) extra.unshift('USING ' + g.method.toLowerCase());
    const parts = [g.comment, extra.length ? extra.join(' ') : null].filter(Boolean);
    return parts.length ? parts.join(' / ') : (my ? '' : undefined);
  };
  const memberExtra = (gkey, c) => {
    const o = { sortType: my ? (c.order === 'DESC' ? 'DESC' : '') : (c.order === 'DESC' ? 'DESC' : undefined) };
    if (!my) o.physicalProperties = pp('IndexableMembershipProperties', 'IMP:' + gkey + '.' + K(c.name), { opclass: c.opclass, collation: c.collation });
    return o;
  };
  for (const rec of T.values()) {
    const t = rec.t, tk = K(t.name);
    if (t.pk) {
      const nm = t.pk.name;
      const g = mk('e:PrimaryKeyColumnGroup', 'PK:' + tk, { logicalName: nm, physicalName: nm, comment: groupComment(t.pk), physicalProperties: ixProps('PKI:' + tk, t.pk),
        primaryKeyConstraint: mk('e:PrimaryKeyConstraint', 'PKC:' + tk, { logicalName: nm, physicalName: nm }) });
      rec.pk = { group: g, cols: t.pk.cols.map(c => K(c.name)) };
      t.pk.cols.forEach((c, i) => addMember(rec, c.name, g, 'e:PrimaryKeyMembership', i, 0, memberExtra('PK:' + tk, c)));
    }
    for (const uk of t.uks) {
      const k = tk + '.' + K(uk.name);
      const g = mk('e:AlternateKeyColumnGroup', 'AK:' + k, { logicalName: uk.name, physicalName: uk.name, comment: groupComment(uk, true), physicalProperties: ixProps('AKI:' + k, uk),
        uniqueConstraint: my || uk.constraint ? mk('e:UniqueConstraint', 'UC:' + k, { logicalName: uk.name, physicalName: uk.name }) : undefined });
      rec.aks.push({ group: g, cols: uk.cols.map(c => K(c.name)) });
      uk.cols.forEach((c, i) => addMember(rec, c.name, g, 'e:AlternateKeyMembership', i, 2, memberExtra('AK:' + k, c)));
    }
    for (const ix of t.ixs) {
      if (ix.fkIndexOf) continue;   // MariaDB · MySQL: FK와 이름이 같은 인덱스는 FK의 인덱스(useIndexing)다
      const k = tk + '.' + K(ix.name);
      const g = mk('e:InversionEntryColumnGroup', 'IE:' + k, { logicalName: ix.name, physicalName: ix.name, comment: groupComment(ix), physicalProperties: ixProps('IEI:' + k, ix, ix.fulltext) });
      rec.ies.push(g);
      ix.cols.forEach((c, i) => addMember(rec, c.name, g, 'e:InversionEntryMembership', i, 3, memberExtra('IE:' + k, c)));
    }
    for (const ck of t.checks) {
      if (my) continue;   // MariaDB · MySQL CHECK는 역공학 모델에 없다(경고는 exerd.mjs가 낸다)
      const k = tk + '.' + K(ck.name);
      rec.node.checkConstraints.push(mk('e:CheckConstraint', 'CK:' + k, { logicalName: ck.name, physicalName: ck.name, comment: ck.comment,
        physicalProperties: pp('CheckConstraintProperties', 'CKP:' + k, { validated: ck.notValid ? undefined : true, noInherit: ck.noInherit || undefined }), expression: ck.expr }));
    }
  }
  // 3) FK: 부모의 PK(컬럼이 맞지 않으면 같은 컬럼의 UK)를 가리킨다
  const sameSet = (a, b) => a.length === b.length && [...a].sort().join('\u0001') === [...b].sort().join('\u0001');
  const relations = [];
  for (const rec of T.values()) {
    const tk = K(rec.t.name);
    for (const fk of rec.t.fks) {
      if (fk.bad) continue;
      const prec = T.get(K(fk.parent));
      const refs = fk.refCols.map(K);
      const target = prec.pk && sameSet(prec.pk.cols, refs) ? prec.pk : prec.aks.find(a => sameSet(a.cols, refs));
      if (!target) { skipped.push({ table: rec.t.name, fk: fk.name, reason: '부모 ' + prec.t.name + '에 그 컬럼(' + fk.refCols.join(', ') + ')의 PK · UK가 없어 관계를 그릴 수 없음' }); continue; }
      const k = tk + '.' + K(fk.name);
      const rules = my
        ? { onDeleteRule: fk.onDelete || 'RESTRICT', onUpdateRule: fk.onUpdate || 'RESTRICT' }
        : { onDeleteRule: PG_RULE[fk.onDelete || 'NO ACTION'], onUpdateRule: PG_RULE[fk.onUpdate || 'NO ACTION'], validated: fk.notValid ? undefined : true, deferrable: fk.deferrable || undefined, deferred: fk.deferred || undefined };
      if (my && fk.match) rules.match = 'MATCH ' + fk.match; else if (!my && fk.match) rules.match = fk.match;
      const g = mk('e:ForeignKeyColumnGroup', 'FK:' + k, {
        logicalName: fk.indexName || fk.name, physicalName: fk.indexName || fk.name, comment: my ? (fk.comment || '') : fk.comment, physicalProperties: my ? ixProps('FKI:' + k) : undefined,
        parentColumnGroup: ref(target.group), useIndexing: my ? true : undefined,
        foreignKeyConstraint: mk('e:ForeignKeyConstraint', 'FKC:' + k, { logicalName: fk.name, physicalName: fk.name, physicalProperties: pp('ForeignKeyConstraintProperties', 'FKCP:' + k, rules) }),
      });
      fk.cols.forEach((cname, i) => {
        const pcol = prec.cols.get(K(fk.refCols[i]));
        addMember(rec, cname, g, 'e:ColumnReference', i, 1, { parentColumn: ref(pcol), sortType: my ? '' : undefined });
      });
      const identifying = !!rec.pk && fk.cols.every(c => rec.pk.cols.includes(K(c)));
      relations.push(mk('e:RelationEntry', null, { key: ref(g), value: mk('e:Relation', null, { foreignKeyColumnGroup: ref(g), identifying: identifying || undefined }) }));
      rec.fks.push(g);
    }
  }
  for (const [cn, list] of members) {
    list.sort((a, b) => a.rank - b.rank || a.seq - b.seq);
    for (const m of list) {
      const key = m.group.UUID + '/' + cn.UUID;
      cn.memberships.push(mk('e:MembershipEntry', 'ME:' + key, { key: ref(m.group),
        value: mk(m.cls, 'MV:' + key, Object.assign({ group: ref(m.group), entryIndex: m.idx }, m.extra || {})) }));
    }
  }
  for (const rec of T.values()) rec.node.columnGroups = [...(rec.pk ? [rec.pk.group] : []), ...rec.fks, ...rec.aks.map(a => a.group), ...rec.ies];

  // 4) PostgreSQL 시퀀스: SERIAL · IDENTITY 컬럼이 만드는 것(<테이블>_<컬럼>_seq, 따옴표 없는 이름은 소문자)과 CREATE SEQUENCE
  const seqNodes = [];
  if (!my) {
    const seen = new Set(); const list = [];
    for (const s of input.sequences || []) { seen.add(K(s.name)); list.push(s); }
    for (const t of input.tables) for (const c of t.cols) {
      if (!c.serial && !c.identity) continue;
      const name = (t.quoted ? t.name : t.name.toLowerCase()) + '_' + c.name.toLowerCase() + '_seq';
      if (seen.has(K(name))) continue; seen.add(K(name));
      const base = String(c.type).toUpperCase().replace(/\(.*$/, '').trim();
      list.push({ name, increment: '1', start: '1', minValue: '1', maxValue: PG_SERIAL_MAX[base] || '9223372036854775807', cache: '1' });
    }
    for (const s of list) seqNodes.push(pp('Sequence', 'SQ:' + K(s.name), { logicalName: s.name, physicalName: s.name, increment: s.increment || '1', start: s.start || s.minValue || '1',
      minValue: s.minValue || '1', maxValue: s.maxValue || (s.as ? PG_SERIAL_MAX[K(s.as)] : undefined) || '9223372036854775807', cache: s.cache || '1', cycle: s.cycle || undefined }));
  }

  // 5) 다이어그램 · 업무영역 · 데이터베이스 모델 · 문서
  const N = input.names;
  const tableDiagram = new Map();
  const entries = input.tables.map(t => {
    const p = input.positions.get(K(t.name));
    const td = mk('e:TableDiagram', 'TD:' + K(t.name), { location: p.location, table: ref(T.get(K(t.name)).node), columnFilter: p.columnFilter, theme: p.theme });
    tableDiagram.set(K(t.name), td);
    return td;
  });
  const notes = [];
  for (const [i, nt] of (input.notes || []).entries()) {
    const id = nt.UUID && uuid.reserve(nt.UUID) ? nt.UUID : uuid('Note', 'N:' + i);
    const n = { $id: nextId++, $class: 'e:Note', UUID: id };
    Object.assign(n, nt.props);
    if (nt.targetTable && tableDiagram.has(K(nt.targetTable))) n.target = ref(tableDiagram.get(K(nt.targetTable)));
    notes.push(n);
  }
  const D = '$';   // 인쇄 머리글 변수 글자(eXERD 기본값)
  const plain = (cls, obj) => mk(cls, null, obj);
  const diagram = mk('e:Diagram', 'DG', {
    logicalName: N.diagram.logical, physicalName: N.diagram.physical,
    diagramEntry: [...entries, ...notes],
    viewSettings: plain('e:ViewSettings', input.viewSettings || { cellsToShow: ['name', 'domain', 'dataType', 'oppositeModeName', 'nullable'], showColumnHeader: true, showAltTableName: false }),
    printSettings: plain('e:PrintSettings', input.printSettings || { marginTop: 10, marginRight: 10, marginBottom: 10, marginLeft: 10, paperKind: 'A4', paperOrientation: 'landscape',
      header: D + '{FILE} - ' + D + '{DIAGRAM} - ' + D + '{PAGENUM} / ' + D + '{FULLPAGE}', footter: D + '{YEAR}-' + D + '{MONTH}-' + D + '{DAY} ' + D + '{HOUR}:' + D + '{DAY}' }),
  });
  const tableNodes = input.tables.map(t => T.get(K(t.name)).node);
  const ba = mk('e:BusinessArea', 'BA', { logicalName: N.area.logical, physicalName: N.area.physical, diagrams: [diagram], tables: tableNodes.map(ref) });
  const schemaProps = my ? pp('SchemaProperties', 'SP', {})
    : pp('SchemaProperties', 'SP', { sequenceGroup: pp('SequenceGroup', 'SG', { sequences: seqNodes }), userDatatypeGroup: pp('UserDatatypeGroup', 'UG') });
  const schema = mk('e:Schema', 'SC', { logicalName: N.schema.logical, physicalName: N.schema.physical, physicalProperties: schemaProps, tables: tableNodes });
  const dbProps = my ? pp('DatabaseProperties', 'DP')
    : pp('DatabaseProperties', 'DP', { tablespaceGroup: pp('TablespaceGroup', 'TG', { tablespaces: ['pg_default', 'pg_global'].map(s => pp('Tablespace', 'TS:' + s, { logicalName: s, physicalName: s, location: '' })) }) });
  const dbm = mk('e:DatabaseModel', 'DM', { logicalName: N.db.logical, physicalName: N.db.physical, physicalProperties: dbProps, schema: [schema] });
  const presets = input.presets || [
    { cellsToShow: ['name', 'domain', 'dataType'], name: 'eXERD 기본', showAltTableName: false },
    { cellsToShow: ['name', 'domain'], name: '엔티티 모드', showAltTableName: false },
    { cellsToShow: ['name', 'domain', 'dataType'], name: 'E-R 개요 모드', columnFilter: 'tableOnly', showTableComment: true },
    { cellsToShow: ['name', 'oppositeModeName', 'domain', 'dataType', 'nullable'], showColumnHeader: true, name: '논리/물리 동시편집' },
  ];
  const doc = mk('e:Document', 'DOC', {
    relationManager: mk('e:RelationManager', null, { relation: relations }),
    activeBusinessArea: ref(ba), activeSchema: ref(schema),
    version: EXERD_BUNDLE_VERSION, modelVersion: EXERD_MODEL_VERSION, productId: P.productId,
    configuration: mk('e:Configuration', null, { domainDefinition: domainDef, viewSettingsPreset: presets.map(p => plain('e:ViewSettings', p)), termFilePath: input.termFilePath }),
    businessAreas: [ba], databaseModel: dbm, sharedIcons: mk('e:SharedIcons', 'SI'), openedDiagrams: [ref(diagram)],
  });
  canonicalize(doc, meta);
  return { tree: { format: 'exerd-binary-tree/1', binaryVersion: 0, roots: [doc], detached: [] }, built: { relations: relations.length, sequences: seqNodes.length, notes: notes.length, skipped } };
}

/** EMF가 '설정됨(eIsSet)'으로 보지 않는 값(기본값 · 빈 목록)을 지우고, 없는 피처 · 틀린 열거 값을 잡는다 */
export function canonicalize(n, meta) {
  if (n == null || typeof n !== 'object' || n.$ref !== undefined) return;
  const mc = meta.cls(n.$class);
  if (!mc.write) throw new Error('형식표에서 쓰기 클래스가 아닙니다: ' + n.$class);
  if (mc.byName.has('UUID') && !n.UUID) throw new Error(n.$class + '에 UUID가 없습니다(eXERD가 저장할 때 새로 만든다)');
  for (const k of Object.keys(n)) {
    if (k[0] === '$' || (k === 'UUID' && mc.byName.has('UUID'))) continue;
    const f = mc.byName.get(k);
    if (!f) throw new Error(n.$class + '에 없는 피처: ' + k);
    if (f.transient) throw new Error(n.$class + '.' + k + '는 저장되지 않는 피처');
  }
  for (const f of mc.features) {
    if (!Object.prototype.hasOwnProperty.call(n, f.name)) continue;
    const v = n[f.name];
    if (v == null) { delete n[f.name]; continue; }
    if (f.many) {
      if (!Array.isArray(v)) throw new Error(n.$class + '.' + f.name + '는 목록이어야 합니다');
      if (!v.length) { delete n[f.name]; continue; }
    }
    if (!f.ref && !f.many) {
      if (f.defaultValue != null && sameAsDefault(f, v)) { delete n[f.name]; continue; }
      checkEnum(meta, n, f, v);
    }
    if (!f.ref && f.many) for (const x of v) checkEnum(meta, n, f, x);
    if (f.ref && f.containment) for (const x of Array.isArray(v) ? v : [v]) canonicalize(x, meta);
  }
}
function sameAsDefault(f, v) {
  switch (f.binKind) {
    case 'BOOLEAN': return String(!!v) === f.defaultValue;
    case 'INT': case 'LONG': case 'SHORT': case 'BYTE': case 'FLOAT': case 'DOUBLE': return Number(f.defaultValue) === Number(v);
    default: return String(v) === f.defaultValue;
  }
}
function checkEnum(meta, n, f, v) {
  const h = f.type.lastIndexOf('#');
  const pkg = meta.byUri.get(f.type.slice(0, h));
  const en = pkg && pkg.enums.get(f.type.slice(h + 1));
  if (en && !en.literals.some(l => l.literal === v)) throw new Error(n.$class + '.' + f.name + ': 열거 값이 아님: ' + JSON.stringify(v) + ' (가능: ' + en.literals.map(l => JSON.stringify(l.literal)).join(' ') + ')');
}

/**
 * 명세 결정 4: U+0080~U+00FF 글자(가운뎃점 '·' 등)가 U+00FF를 넘는 첫 글자보다 앞에 있는 문자열(그런 글자가 없으면 어디에 있든).
 * 우리 파일은 바르게 읽히지만 eXERD가 한 번 저장하면 그 글자가 깨진다(eXERD 문제). 경고만 하고 바꾸지 않는다.
 */
// eXERD가 다시 저장하면 깨지는 글자: 0xFF를 넘는 글자보다 앞에 있는 U+0080~U+00FF. 그런 글자들(없으면 '')
export const latin1At = (v) => {
  const hit = new Set();
  for (const ch of String(v)) { const c = ch.codePointAt(0); if (c > 0xff) break; if (c >= 0x80) hit.add(ch); }
  return [...hit].join('');
};
export function latin1Risks(tree) {
  const out = [];
  const walk = (n, where) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach(x => walk(x, where)); return; }
    if (n.$ref !== undefined) return;
    const here = n.$class === 'e:Table' || n.$class === 'e:Column' || n.$class === 'e:Domain' ? (n.$class === 'e:Column' ? where + '.' : '') + (n.physicalName || n.name) : where;
    for (const [k, v] of Object.entries(n)) {
      if (k[0] === '$') continue;
      if (typeof v === 'string') {
        const chars = latin1At(v);
        if (chars) out.push({ where: here || n.$class, field: k, value: v, chars });
      } else if (v && typeof v === 'object') walk(v, n.$class === 'e:Table' ? n.physicalName : here);
    }
  };
  walk(tree.roots, '');
  return out;
}
