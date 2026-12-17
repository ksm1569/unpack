// eXERD .exerd 코덱: 컨테이너(머리 + zip 둘) · EMF 이진(binary-content) · XMI(xml-content.xml) · 형식표 읽기.
// 형식 지식만 쓴다(클래스 · 피처 이름 · 종류 · 기본값). Node 내장 모듈만 쓴다.
import fs from 'node:fs';
import zlib from 'node:zlib';

// zip CRC-32(IEEE). zlib.crc32는 Node 20.15 · 22.2부터 있어 직접 셈한다
const CRC_TABLE = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; return c; });
const crc32 = (buf) => { let c = -1; for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8); return (c ^ -1) >>> 0; };

// ── 형식표 ───────────────────────────────────────────
// 형식표(exerd-format.json: 클래스 · 피처 이름 · 차례 · 종류 · 기본값 · 열거 리터럴)를 읽어 찾기 쉽게 만든다.

/** 바이너리에서 쓰지 않는 피처: transient 이거나, 프록시를 풀지 않는 컨테이너 참조 */
export function isBinTransient(f) {
  return f.transient || (f.ref && f.container && !f.resolveProxies);
}

export function loadFormat(path) {
  const raw = JSON.parse(fs.readFileSync(path, 'utf8'));
  const byUri = new Map();      // nsURI -> package
  const byPrefix = new Map();   // nsPrefix -> package
  for (const p of raw.packages) {
    const pkg = { nsURI: p.nsURI, nsPrefix: p.nsPrefix, name: p.name, classes: new Map(), enums: new Map(), datatypes: new Map() };
    for (const c of p.classifiers) {
      if (c.kind === 'class') {
        const cls = { pkg, name: c.name, qname: p.nsPrefix + ':' + c.name, abstract: c.abstract, interface: c.interface, superTypes: c.superTypes || [], features: c.features, write: !!c.write, byName: new Map(), classifierId: c.id };
        for (const f of c.features) cls.byName.set(f.name, f);
        pkg.classes.set(c.name, cls);
      } else if (c.kind === 'enum') pkg.enums.set(c.name, c);
      else pkg.datatypes.set(c.name, c);
    }
    byUri.set(p.nsURI, pkg);
    byPrefix.set(p.nsPrefix, pkg);
  }
  const meta = {
    byUri, byPrefix,
    /** 'prefix:Name' 또는 'nsURI#Name'으로 클래스를 찾는다 */
    cls(q) {
      let pkg, name;
      const h = q.lastIndexOf('#');
      if (h > 0) { pkg = byUri.get(q.slice(0, h)); name = q.slice(h + 1); }
      else { const i = q.indexOf(':'); pkg = byPrefix.get(q.slice(0, i)); name = q.slice(i + 1); }
      const c = pkg && pkg.classes.get(name);
      if (!c) throw new Error('메타모델에 없는 클래스: ' + q);
      return c;
    },
    /** c가 q(또는 그 하위 타입)인지 */
    isA(c, q) {
      const target = typeof q === 'string' ? meta.cls(q) : q;
      const seen = new Set();
      const walk = (k) => {
        if (k === target) return true;
        if (seen.has(k)) return false; seen.add(k);
        return k.superTypes.some(s => walk(meta.cls(s)));
      };
      return walk(c);
    },
  };
  return meta;
}

// ── 컨테이너 ─────────────────────────────────────────
// .exerd = 머리 47바이트(가변) + zip 스트림 2개(xml-content.xml, binary-content).
// zip마다 항목 하나, 데이터 설명자(flags 0x808) 사용, 중앙 디렉터리 없음 (Java ZipOutputStream을 finish하지 않은 꼴).

export const MAGIC = Buffer.from('eXERD File', 'latin1');

/** 머리 읽기: 'eXERD File' + int major + int minor + int micro + int 한정자길이 + 한정자 + long(첫 zip 길이) */
export function readHeader(b) {
  if (!b.subarray(0, 10).equals(MAGIC)) return null;
  const major = b.readInt32BE(10), minor = b.readInt32BE(14), micro = b.readInt32BE(18), qlen = b.readInt32BE(22);
  const qualifier = b.subarray(26, 26 + qlen).toString('latin1');
  const xmlZipLength = Number(b.readBigInt64BE(26 + qlen));
  return { major, minor, micro, qualifier, xmlZipLength, size: 26 + qlen + 8, version: major + '.' + minor + '.' + micro + (qualifier ? '.' + qualifier : '') };
}

export function writeHeader(ver, xmlZipLength) {
  const q = Buffer.from(ver.qualifier || '', 'latin1');
  const h = Buffer.alloc(26 + q.length + 8);
  MAGIC.copy(h, 0);
  h.writeInt32BE(ver.major, 10); h.writeInt32BE(ver.minor, 14); h.writeInt32BE(ver.micro, 18); h.writeInt32BE(q.length, 22);
  q.copy(h, 26);
  h.writeBigInt64BE(BigInt(xmlZipLength), 26 + q.length);
  return h;
}

/** ZipInputStream처럼 로컬 헤더를 차례로 읽는다. 항목마다 {name, flags, method, data, crcOk, used} */
export function readLocalZip(buf) {
  const out = []; let q = 0;
  while (q + 30 <= buf.length && buf.readUInt32LE(q) === 0x04034b50) {
    const flags = buf.readUInt16LE(q + 6), method = buf.readUInt16LE(q + 8);
    const crcHdr = buf.readUInt32LE(q + 14), csizeHdr = buf.readUInt32LE(q + 18);
    const nlen = buf.readUInt16LE(q + 26), xlen = buf.readUInt16LE(q + 28);
    const name = buf.subarray(q + 30, q + 30 + nlen).toString('utf8');
    const ds = q + 30 + nlen + xlen;
    let data, used;
    if (method === 8) {
      const r = zlib.inflateRawSync(buf.subarray(ds), { info: true });
      data = r.buffer; used = r.engine.bytesWritten;
    } else { used = csizeHdr; data = Buffer.from(buf.subarray(ds, ds + used)); }
    let next = ds + used; let crc = crcHdr;
    if (flags & 8) {
      if (buf.readUInt32LE(next) === 0x08074b50) next += 4;
      crc = buf.readUInt32LE(next); next += 12;
    }
    out.push({ name, flags, method, data, crcOk: crc32(data) === (crc >>> 0), start: q, end: next });
    q = next;
  }
  return { entries: out, end: q };
}

// zip 항목 시각은 1980-01-01 00:00으로 고정한다(같은 입력이면 같은 파일 바이트). DOS 날짜: (년-1980)<<9 | 월<<5 | 일
const DOS_TIME = 0, DOS_DATE = (1 << 5) | 1;

/** Java ZipOutputStream이 finish 없이 남기는 꼴: 로컬 헤더(크기 0, flags 0x808) + deflate + 데이터 설명자 */
export function writeLocalZip(name, data) {
  const nameB = Buffer.from(name, 'utf8');
  const comp = zlib.deflateRawSync(data, { level: 9 });
  const crc = crc32(data);
  const lh = Buffer.alloc(30);
  lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0808, 6); lh.writeUInt16LE(8, 8);
  lh.writeUInt16LE(DOS_TIME, 10); lh.writeUInt16LE(DOS_DATE, 12);
  lh.writeUInt32LE(0, 14); lh.writeUInt32LE(0, 18); lh.writeUInt32LE(0, 22);
  lh.writeUInt16LE(nameB.length, 26); lh.writeUInt16LE(0, 28);
  const dd = Buffer.alloc(16);
  dd.writeUInt32LE(0x08074b50, 0); dd.writeUInt32LE(crc, 4); dd.writeUInt32LE(comp.length, 8); dd.writeUInt32LE(data.length, 12);
  return Buffer.concat([lh, nameB, comp, dd]);
}

/** .exerd 읽기 → {header, xml, bin, xmlEntry, binEntry} */
export function readExerd(b) {
  const header = readHeader(b);
  if (!header) throw new Error('eXERD 파일이 아닙니다(머리 \'eXERD File\'이 없음)');
  const xz = b.subarray(header.size, header.size + header.xmlZipLength);
  const bz = b.subarray(header.size + header.xmlZipLength);
  const x = readLocalZip(xz), y = readLocalZip(bz);
  return {
    header,
    xmlEntry: x.entries[0], binEntry: y.entries[0],
    xml: x.entries[0] ? x.entries[0].data : null,
    bin: y.entries[0] ? y.entries[0].data : null,
    tail: { xml: xz.length - x.end, bin: bz.length - y.end },
  };
}

export const MODEL_VERSION = { major: 3, minor: 0, micro: 0, qualifier: '20190111-1604' };

/** .exerd 쓰기 */
export function writeExerd({ xml, bin, version = MODEL_VERSION }) {
  const xz = writeLocalZip('xml-content.xml', xml);
  const bz = writeLocalZip('binary-content', bin);
  return Buffer.concat([writeHeader(version, xz.length), xz, bz]);
}

// ── binary-content: EMF 이진 형식(판 VERSION_1_0) 해독기 · 부호기 ──────────
// 형식은 EMF BinaryResourceImpl(EPL 공개 소스)과 같다. eXERD에서 다른 점: 판 1.0만 쓴다, 패키지 URI를 조각까지 붙여 쓴다,
// 1바이트 구간의 0x80~0xFF 글자를 부호 확장해 읽는다(그래서 새 파일은 그런 글자를 2바이트 구간으로 쓴다).

export const SIGNATURE = Buffer.from([0x89, 0x65, 0x6d, 0x66, 0x0a, 0x0d, 0x1a, 0x0a]);

const OBJ_KINDS = new Set(['EOBJECT', 'EOBJECT_PROXY_RESOLVING', 'EOBJECT_CONTAINMENT', 'EOBJECT_CONTAINMENT_PROXY_RESOLVING', 'EOBJECT_CONTAINER', 'EOBJECT_CONTAINER_PROXY_RESOLVING']);
const LIST_KINDS = new Set(['EOBJECT_LIST', 'EOBJECT_LIST_PROXY_RESOLVING', 'EOBJECT_CONTAINMENT_LIST', 'EOBJECT_CONTAINMENT_LIST_PROXY_RESOLVING']);
const isContainmentKind = (k) => k.startsWith('EOBJECT_CONTAINMENT');

// ───────────── 읽기 ─────────────
class Reader {
  constructor(b) { this.b = b; this.p = 0; }
  u8() { if (this.p >= this.b.length) throw new Error('끝을 넘어 읽음 @' + this.p); return this.b[this.p++]; }
  cint() {
    const b0 = this.u8(); const t = b0 >> 6;
    if (t === 0) return b0 - 1;
    if (t === 1) return (((b0 & 0x3f) << 8) | this.u8()) - 1;
    if (t === 2) { const a = this.u8(), c = this.u8(); return (((b0 & 0x3f) << 16) | (a << 8) | c) - 1; }
    const a = this.u8(), c = this.u8(), d = this.u8();
    return (((b0 & 0x3f) * 0x1000000) + (a << 16) + (c << 8) + d) - 1;
  }
  /** 문자열: 길이(압축 정수) 뒤에 글자. 0이나 0xFF보다 큰 글자를 만나면 0 바이트를 두고 나머지를 2바이트(UTF-16BE)로 쓴다 */
  str(stats) {
    const n = this.cint(); if (n === -1) return null;
    const codes = new Array(n); let i = 0, wide = false, high = false;
    while (i < n) {
      const c = this.u8();
      if (c === 0) { wide = true; while (i < n) { codes[i++] = this.b.readUInt16BE(this.p); this.p += 2; } break; }
      if (c >= 0x80) high = true;
      codes[i++] = c;
    }
    if (stats) { stats.strings++; if (wide) stats.wide++; if (high) stats.latin1High++; }
    let s = ''; for (let k = 0; k < n; k += 8192) s += String.fromCharCode.apply(null, codes.slice(k, k + 8192));
    return s;
  }
}

/**
 * binary-content 바이트를 흐름 그대로의 표(패키지 · 클래스 · 객체)로 푼다.
 * 객체 값: 참조는 객체 번호(oid), 목록은 번호 배열, 데이터는 JS 값.
 */
export function decodeStream(buf, meta) {
  const r = new Reader(buf);
  const sig = buf.subarray(0, 8);
  if (!sig.equals(SIGNATURE)) throw new Error('EMF 이진 서명이 아님');
  r.p = 8;
  const version = r.u8();
  const st = { version, pkgs: [], uris: [], objs: [], roots: [], stats: { strings: 0, wide: 0, latin1High: 0, proxies: 0, idxMismatch: [] } };

  const readURI = () => {
    const id = r.cint(); if (id === -1) return null;
    let base;
    if (id >= st.uris.length) { base = r.str(st.stats); st.uris.push(base); } else base = st.uris[id];
    const frag = r.str(st.stats);
    return { id, base, frag };
  };
  const readEPackage = () => {
    const pid = r.cint();
    if (pid >= st.pkgs.length) {
      const nsURI = r.str(st.stats); const uri = readURI();
      const mp = meta.byUri.get(nsURI);
      if (!mp) throw new Error('형식표에 없는 패키지: ' + nsURI);
      st.pkgs.push({ nsURI, uri, mp, classes: [] });
    }
    return st.pkgs[pid];
  };
  const readEClass = () => {
    const pk = readEPackage(); const cid = r.cint();
    if (!pk.classes[cid]) {
      const name = r.str(st.stats);
      const mc = pk.mp.classes.get(name);
      if (!mc) throw new Error('형식표에 없는 클래스: ' + pk.nsURI + '#' + name);
      pk.classes[cid] = { name, mc, fdata: [] };
    }
    return pk.classes[cid];
  };
  const featureData = (cd, fid) => {
    if (!cd.fdata[fid]) {
      const name = r.str(st.stats);
      const f = cd.mc.byName.get(name);
      if (!f) throw new Error('형식표에 없는 피처: ' + cd.mc.qname + '.' + name);
      if (f.index !== fid) st.stats.idxMismatch.push(cd.mc.qname + '.' + name + ' 파일=' + fid + ' 메타=' + f.index);
      cd.fdata[fid] = f;
    }
    return cd.fdata[fid];
  };
  const loadEObject = () => {
    const id = r.cint();
    if (id === -1) return null;
    if (id < st.objs.length) return id;
    if (id !== st.objs.length) throw new Error('객체 번호가 건너뜀: ' + id + ' / ' + st.objs.length);
    const cd = readEClass();
    const o = { id, cd, feats: [] };
    st.objs.push(o);
    for (;;) {
      const fid = r.cint() - 1;
      if (fid === -1) break;
      if (fid === -2) { o.proxy = readURI(); st.stats.proxies++; break; } // eXERD 판독기도 프록시 URI 뒤에서 멈춘다
      const f = featureData(cd, fid);
      o.feats.push({ f, v: loadValue(f) });
    }
    return id;
  };
  const loadValue = (f) => {
    const k = f.binKind;
    if (OBJ_KINDS.has(k)) return loadEObject();
    if (LIST_KINDS.has(k)) { const n = r.cint(); const a = new Array(n); for (let i = 0; i < n; i++) a[i] = loadEObject(); return a; }
    switch (k) {
      case 'STRING': case 'DATA': return r.str(st.stats);
      case 'DATA_LIST': { const n = r.cint(); const a = []; for (let i = 0; i < n; i++) a.push(r.str(st.stats)); return a; }
      case 'BOOLEAN': return r.u8() !== 0;
      case 'BYTE': { const v = r.u8(); return v > 127 ? v - 256 : v; }
      case 'CHAR': { const v = buf.readUInt16BE(r.p); r.p += 2; return String.fromCharCode(v); }
      case 'SHORT': { const v = buf.readInt16BE(r.p); r.p += 2; return v; }
      case 'INT': { const v = buf.readInt32BE(r.p); r.p += 4; return v; }
      case 'LONG': { const v = buf.readBigInt64BE(r.p); r.p += 8; return v.toString(); }
      case 'FLOAT': { const v = buf.readFloatBE(r.p); r.p += 4; return v; }
      case 'DOUBLE': { const v = buf.readDoubleBE(r.p); r.p += 8; return v; }
      default: throw new Error('다루지 않는 피처 종류: ' + k);
    }
  };

  const n = r.cint();
  for (let i = 0; i < n; i++) st.roots.push(loadEObject());
  st.end = r.p;
  if (r.p !== buf.length) throw new Error('남은 바이트가 있음: ' + r.p + ' / ' + buf.length);
  return st;
}

/** 흐름 표를 사람이 보기 쉬운 포함 트리로 바꾼다. 비포함 참조는 {"$ref": 번호} */
export function streamToTree(st) {
  const containedBy = new Array(st.objs.length).fill(-1);
  for (const o of st.objs) for (const { f, v } of o.feats) {
    if (!f.ref || !isContainmentKind(f.binKind)) continue;
    for (const c of Array.isArray(v) ? v : [v]) if (c != null) containedBy[c] = o.id;
  }
  const nodes = new Array(st.objs.length);
  const build = (id) => {
    if (nodes[id]) return nodes[id];
    const o = st.objs[id];
    const n = { $id: id, $class: o.cd.mc.qname };
    nodes[id] = n;
    if (o.proxy) n.$proxy = o.proxy.base + (o.proxy.frag != null ? '|' + o.proxy.frag : '');
    for (const { f, v } of o.feats) {
      if (f.ref) {
        const cont = isContainmentKind(f.binKind);
        const conv = (x) => x == null ? null : (cont ? build(x) : { $ref: x });
        n[f.name] = Array.isArray(v) ? v.map(conv) : conv(v);
      } else n[f.name] = v;
    }
    return n;
  };
  const roots = st.roots.map(id => id == null ? null : build(id));
  const rootSet = new Set(st.roots);
  const detached = [];
  for (const o of st.objs) if (containedBy[o.id] === -1 && !rootSet.has(o.id)) detached.push(build(o.id));
  return {
    format: 'exerd-binary-tree/1',
    binaryVersion: st.version,
    packages: st.pkgs.map(p => ({ nsURI: p.nsURI, uri: p.uri && p.uri.base, fragment: p.uri && p.uri.frag })),
    roots, detached,
  };
}

// ───────────── 쓰기 ─────────────
class Writer {
  constructor() { this.buf = Buffer.alloc(1 << 20); this.p = 0; }
  ensure(n) { if (this.p + n > this.buf.length) { const nb = Buffer.alloc(Math.max(this.buf.length * 2, this.p + n)); this.buf.copy(nb, 0, 0, this.p); this.buf = nb; } }
  u8(v) { this.ensure(1); this.buf[this.p++] = v & 0xff; }
  cint(v) {
    v = v + 1;
    if (v < 0 || v > 0x3fffffff) throw new Error('압축 정수 범위 밖: ' + (v - 1));
    if (v <= 0x3f) this.u8(v);
    else if (v <= 0x3fff) { this.u8(0x40 | (v >> 8)); this.u8(v); }
    else if (v <= 0x3fffff) { this.u8(0x80 | (v >> 16)); this.u8(v >> 8); this.u8(v); }
    else { this.u8(0xc0 | Math.floor(v / 0x1000000)); this.u8(v >> 16); this.u8(v >> 8); this.u8(v); }
  }
  /** safeHigh: 0x80~0xFF 글자를 1바이트로 쓰지 않고 2바이트 구간으로 넘긴다(eXERD 판독기가 그 바이트를 부호 확장해 글자가 깨지는 것을 피함) */
  str(s, safeHigh = false) {
    if (s == null) { this.cint(-1); return; }
    const n = s.length; this.cint(n);
    for (let i = 0; i < n; i++) {
      const c = s.charCodeAt(i);
      if (c === 0 || c > 0xff || (safeHigh && c >= 0x80)) {
        this.u8(0); this.ensure((n - i) * 2);
        for (let j = i; j < n; j++) { this.buf.writeUInt16BE(s.charCodeAt(j), this.p); this.p += 2; }
        return;
      }
      this.u8(c);
    }
  }
  bytes() { return Buffer.from(this.buf.subarray(0, this.p)); }
}

/**
 * 트리를 binary-content 바이트로 쓴다. EMF 쓰기 순서를 그대로 따른다:
 * 객체는 처음 만나는 자리(포함이든 참조든)에서 통째로 쓰고, 그 뒤로는 번호만 쓴다.
 * opts.safeHigh: 새로 만드는 파일에서 0x80~0xFF 글자를 안전하게 쓴다(왕복 시험에서는 끈다)
 */
export function encodeTree(tree, meta, opts = {}) {
  const w = new Writer();
  for (const b of SIGNATURE) w.u8(b);
  w.u8(tree.binaryVersion ?? 0);
  // $id -> 노드 색인 (포함 트리 + 떨어진 객체)
  const index = new Map();
  const visit = (n) => {
    if (n == null || typeof n !== 'object' || n.$ref !== undefined) return;
    if (n.$id !== undefined) { if (index.has(n.$id) && index.get(n.$id) !== n) throw new Error('$id 중복: ' + n.$id); index.set(n.$id, n); }
    const c = meta.cls(n.$class);
    for (const f of c.features) {
      if (!f.ref || !isContainmentKind(f.binKind)) continue;
      const v = n[f.name]; if (v == null) continue;
      for (const x of Array.isArray(v) ? v : [v]) visit(x);
    }
  };
  for (const r of tree.roots) visit(r);
  for (const d of tree.detached || []) visit(d);
  const pkgUri = new Map((tree.packages || []).map(p => [p.nsURI, p]));
  const resolve = (x) => {
    if (x == null) return null;
    if (x.$ref !== undefined) { const n = index.get(x.$ref); if (!n) throw new Error('없는 객체를 참조: ' + x.$ref); return n; }
    return x;
  };

  const pkgData = new Map(); const uriIds = new Map(); const objIds = new Map();
  const writeURI = (base, frag) => {
    if (base == null) { w.cint(-1); return; }
    if (uriIds.has(base)) w.cint(uriIds.get(base));
    else { const id = uriIds.size; uriIds.set(base, id); w.cint(id); w.str(base); }
    w.str(frag);
  };
  const writeEPackage = (mp) => {
    let pd = pkgData.get(mp.nsURI);
    if (!pd) {
      pd = { id: pkgData.size, classes: new Map() }; pkgData.set(mp.nsURI, pd);
      w.cint(pd.id); w.str(mp.nsURI);
      // eXERD는 패키지 URI를 조각까지 붙은 채 쓰고 조각을 한 번 더 쓴다 (EMF는 조각을 떼고 씀)
      const pu = pkgUri.get(mp.nsURI);
      writeURI(pu ? pu.uri : mp.nsURI + '#/', pu ? pu.fragment : '/');
    } else w.cint(pd.id);
    return pd;
  };
  const writeEClass = (mc) => {
    const pd0 = pkgData.get(mc.pkg.nsURI);
    let cd = pd0 && pd0.classes.get(mc.name);
    if (!cd) {
      const pd = writeEPackage(mc.pkg);
      cd = { id: pd.classes.size, named: new Set() }; pd.classes.set(mc.name, cd);
      w.cint(cd.id); w.str(mc.name);
    } else { w.cint(pd0.id); w.cint(cd.id); }
    return cd;
  };
  const saveObjects = (list, check) => { w.cint(list.length); for (const x of list) saveEObject(resolve(x), check); };
  const saveEObject = (n, check) => {
    if (n == null) { w.cint(-1); return; }
    if (objIds.has(n)) { w.cint(objIds.get(n)); return; }
    const oid = objIds.size; objIds.set(n, oid); w.cint(oid);
    const mc = meta.cls(n.$class);
    const cd = writeEClass(mc);
    if (n.$proxy !== undefined && (check === 'DIRECT_RESOURCE' || check === 'RESOURCE')) {
      const [base, frag] = n.$proxy.split('|');
      w.cint(-1); writeURI(base, frag ?? null);
      return; // eXERD 판독기는 프록시 URI 뒤를 읽지 않는다. 프록시는 새 파일에 만들지 않는다
    }
    for (const f of mc.features) {
      if (isBinTransient(f)) continue;
      if (f.binKind === 'EOBJECT_CONTAINER_PROXY_RESOLVING' && check !== 'CONTAINER') continue;
      if (!Object.prototype.hasOwnProperty.call(n, f.name)) continue;
      const v = n[f.name];
      w.cint(f.index + 1);
      if (!cd.named.has(f.index)) { w.str(f.name); cd.named.add(f.index); }
      saveValue(f, v);
    }
    w.cint(0);
  };
  const saveValue = (f, v) => {
    const k = f.binKind;
    switch (k) {
      case 'EOBJECT': case 'EOBJECT_CONTAINMENT': saveEObject(resolve(v), 'NOTHING'); return;
      case 'EOBJECT_CONTAINER_PROXY_RESOLVING': case 'EOBJECT_CONTAINMENT_PROXY_RESOLVING': saveEObject(resolve(v), 'DIRECT_RESOURCE'); return;
      case 'EOBJECT_PROXY_RESOLVING': saveEObject(resolve(v), 'RESOURCE'); return;
      case 'EOBJECT_LIST': case 'EOBJECT_CONTAINMENT_LIST': saveObjects(v, 'NOTHING'); return;
      case 'EOBJECT_CONTAINMENT_LIST_PROXY_RESOLVING': saveObjects(v, 'DIRECT_RESOURCE'); return;
      case 'EOBJECT_LIST_PROXY_RESOLVING': saveObjects(v, 'RESOURCE'); return;
      case 'STRING': case 'DATA': w.str(v, opts.safeHigh); return;
      case 'DATA_LIST': w.cint(v.length); for (const s of v) w.str(s, opts.safeHigh); return;
      case 'BOOLEAN': w.u8(v ? 1 : 0); return;
      case 'BYTE': w.u8(v); return;
      case 'CHAR': w.ensure(2); w.buf.writeUInt16BE(v.charCodeAt(0), w.p); w.p += 2; return;
      case 'SHORT': w.ensure(2); w.buf.writeInt16BE(v, w.p); w.p += 2; return;
      case 'INT': w.ensure(4); w.buf.writeInt32BE(v, w.p); w.p += 4; return;
      case 'LONG': w.ensure(8); w.buf.writeBigInt64BE(BigInt(v), w.p); w.p += 8; return;
      case 'FLOAT': w.ensure(4); w.buf.writeFloatBE(v, w.p); w.p += 4; return;
      case 'DOUBLE': w.ensure(8); w.buf.writeDoubleBE(v, w.p); w.p += 8; return;
      default: throw new Error('다루지 않는 피처 종류: ' + k);
    }
  };
  w.cint(tree.roots.length);
  for (const r of tree.roots) saveEObject(r, 'CONTAINER');
  return w.bytes();
}

// ── xml-content.xml: 트리를 eXERD와 같은 꼴의 XMI로 쓴다 ────────────
// EMF XMISaveImpl 규칙: 들여쓰기 없음, 속성 먼저 · 포함 요소 나중, ID 참조는 UUID.

/** EMF XMLSaveImpl.Escape와 같은 규칙: & < " 와 줄바꿈 · 탭 · 제어문자만 바꾼다 ('>'는 그대로) */
export function escAttr(s) {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x26) out += '&amp;';
    else if (c === 0x3c) out += '&lt;';
    else if (c === 0x22) out += '&quot;';
    else if (c === 0x0a) out += '&#xA;';
    else if (c === 0x0d) out += '&#xD;';
    else if (c === 0x09) out += '&#x9;';
    else if (c < 0x20 || (c >= 0x7f && c <= 0x9f)) out += '&#x' + c.toString(16).toUpperCase() + ';';
    else out += s[i];
  }
  return out;
}

/** Java Float/Double.toString 꼴 (흔한 값 기준) */
export function javaNum(v, isFloat) {
  if (Number.isNaN(v)) return 'NaN';
  if (v === Infinity) return 'Infinity';
  if (v === -Infinity) return '-Infinity';
  if (v === 0) return Object.is(v, -0) ? '-0.0' : '0.0';
  let digits;
  if (isFloat) {
    const f = Math.fround(v);
    for (let p = 1; p <= 9; p++) { const s = f.toPrecision(p); if (Math.fround(parseFloat(s)) === f) { digits = parseFloat(s); break; } }
  } else digits = v;
  const a = Math.abs(digits);
  if (a >= 1e-3 && a < 1e7) {
    let s = String(digits);
    if (s.includes('e')) s = digits.toFixed(20).replace(/0+$/, '');
    if (!s.includes('.')) s += '.0';
    return s;
  }
  // 과학 표기: d.dddE±n
  let [m, e] = digits.toExponential().split('e');
  if (!m.includes('.')) m += '.0';
  return m + 'E' + (e.startsWith('+') ? e.slice(1) : e);
}

function dataToString(f, v) {
  switch (f.binKind) {
    case 'BOOLEAN': return v ? 'true' : 'false';
    case 'FLOAT': return javaNum(v, true);
    case 'DOUBLE': return javaNum(v, false);
    default: return String(v);
  }
}

/**
 * tree: emfbin의 트리 꼴. 반환: XML 문자열.
 * opts.lineSep: eXERD(Windows)는 '\r\n'
 */
export function writeXmi(tree, meta, opts = {}) {
  const lineSep = opts.lineSep ?? '\r\n';
  const index = new Map();
  const visit = (n) => {
    if (n == null || typeof n !== 'object' || n.$ref !== undefined) return;
    if (n.$id !== undefined) index.set(n.$id, n);
    for (const f of meta.cls(n.$class).features) {
      if (!f.ref || !f.containment) continue;
      const v = n[f.name]; if (v == null) continue;
      for (const x of Array.isArray(v) ? v : [v]) visit(x);
    }
  };
  for (const r of tree.roots) visit(r);
  for (const d of tree.detached || []) visit(d);
  const resolve = (x) => (x && x.$ref !== undefined) ? index.get(x.$ref) : x;
  const idref = (x) => {
    const n = resolve(x);
    if (!n) throw new Error('참조 대상을 찾지 못함: ' + JSON.stringify(x));
    if (n.UUID == null) throw new Error('UUID 없는 객체를 참조함: ' + n.$class);
    return n.UUID;
  };
  const prefixes = new Map(); // prefix -> nsURI
  let declareXSI = false;
  const out = [];
  const writeObj = (n, elemName, featureType, isRoot) => {
    const mc = meta.cls(n.$class);
    prefixes.set(mc.pkg.nsPrefix, mc.pkg.nsURI);
    let s = '<' + elemName;
    if (isRoot) s += '\u0000NS\u0000';
    else if (featureType !== mc.pkg.nsURI + '#' + mc.name) { s += ' xsi:type="' + mc.qname + '"'; declareXSI = true; }
    const elems = [];
    for (const f of mc.features) {
      if (f.transient || (f.ref && f.container)) continue;
      if (!Object.prototype.hasOwnProperty.call(n, f.name)) continue;
      const v = n[f.name];
      if (f.ref) {
        if (f.containment) { if (v != null && (!Array.isArray(v) || v.length)) elems.push([f, v]); continue; }
        if (f.many) { if (v.length) s += ' ' + f.name + '="' + escAttr(v.map(idref).join(' ')) + '"'; }
        else if (v != null) s += ' ' + f.name + '="' + escAttr(idref(v)) + '"';
        continue;
      }
      if (f.many) { if (v.length) elems.push([f, v]); continue; }
      if (v == null) continue;
      s += ' ' + f.name + '="' + escAttr(dataToString(f, v)) + '"';
    }
    if (!elems.length) { out.push(s + '/>'); return; }
    out.push(s + '>');
    for (const [f, v] of elems) {
      if (f.ref) { for (const c of Array.isArray(v) ? v : [v]) writeObj(c, f.name, f.type, false); }
      else for (const x of v) out.push('<' + f.name + '>' + escAttr(dataToString(f, x)) + '</' + f.name + '>');
    }
    out.push('</' + elemName + '>');
  };
  const root = tree.roots[0];
  const rmc = meta.cls(root.$class);
  writeObj(root, rmc.qname, null, true);
  // 이름공간 선언: xmi, (xsi), 그 뒤 패키지 접두어를 사전 순으로 (EMF XMLHelperImpl이 TreeMap으로 정렬)
  let ns = ' xmi:version="2.0" xmlns:xmi="http://www.omg.org/XMI"';
  if (declareXSI) ns += ' xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"';
  for (const p of [...prefixes.keys()].sort()) ns += ' xmlns:' + p + '="' + prefixes.get(p) + '"';
  out[0] = out[0].replace('\u0000NS\u0000', ns);
  return '<?xml version="1.1" encoding="utf-8"?>' + lineSep + out.join('') + lineSep;
}
