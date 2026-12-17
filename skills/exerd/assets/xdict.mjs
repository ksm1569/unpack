// eXERD 사전 읽기: 공통표준도메인(.xdmn) · 공통표준용어(.xdic). Node 내장 모듈만 쓴다.

// ── 작은 XML 읽기: 요소 · 속성 · 글자만 다룬다(xdmn · xdic처럼 EMF가 쓴 단순한 XML용) ──
function end(idx, n) { if (idx < 0) throw new Error('XML이 중간에 끝남'); return idx + n; }
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function decode(s) {
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (m, e) =>
    e[0] === '#' ? String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : ENT[e]);
}
/** 반환: 최상위 요소 { name, attrs, children, text } */
export function parseXml(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const root = { name: '#document', attrs: {}, children: [], text: '' };
  const stack = [root];
  let i = 0;
  while (i < text.length) {
    const lt = text.indexOf('<', i);
    if (lt < 0) break;
    if (lt > i) stack[stack.length - 1].text += decode(text.slice(i, lt));
    if (text.startsWith('<?', lt)) { i = end(text.indexOf('?>', lt), 2); continue; }
    if (text.startsWith('<!--', lt)) { i = end(text.indexOf('-->', lt), 3); continue; }
    if (text.startsWith('<![CDATA[', lt)) { const e = end(text.indexOf(']]>', lt), 0); stack[stack.length - 1].text += text.slice(lt + 9, e); i = e + 3; continue; }
    if (text.startsWith('<!', lt)) { i = end(text.indexOf('>', lt), 1); continue; }
    if (text[lt + 1] === '/') {
      const gt = end(text.indexOf('>', lt), 0);
      const name = text.slice(lt + 2, gt).trim();
      const top = stack.pop();
      if (!top || top.name !== name) throw new Error('닫는 태그가 맞지 않음: ' + (top && top.name) + ' / ' + name);
      i = gt + 1; continue;
    }
    // 시작 태그: 따옴표 안의 '>'는 건너뛰며 끝을 찾는다
    let j = lt + 1, q = null;
    for (; j < text.length; j++) { const c = text[j]; if (q) { if (c === q) q = null; } else if (c === '"' || c === "'") q = c; else if (c === '>') break; }
    if (j >= text.length) throw new Error('XML이 중간에 끝남');
    let body = text.slice(lt + 1, j);
    const selfClose = body.endsWith('/'); if (selfClose) body = body.slice(0, -1);
    const name = body.match(/^[^\s/>]+/)[0];
    const el = { name, attrs: {}, children: [], text: '' };
    // 속성 값 안의 날 줄바꿈 · 탭은 XML 규칙대로 빈칸으로 (문자 참조 &#xA;는 그대로 살림)
    for (const a of body.slice(name.length).matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) el.attrs[a[1]] = decode((a[2] ?? a[3]).replace(/[\t\n\r]/g, ' '));
    stack[stack.length - 1].children.push(el);
    if (!selfClose) stack.push(el);
    i = j + 1;
  }
  if (stack.length !== 1) throw new Error('닫히지 않은 요소: ' + stack[stack.length - 1].name);
  if (root.children.length !== 1) throw new Error('최상위 요소가 하나가 아님');
  return root.children[0];
}

// ── 도메인(.xdmn) · 용어 사전(.xdic) ──────────────────

const SKIP_ATTR = /^(xmlns(:.*)?|xmi:.*|xsi:.*)$/;

/** .xdmn: EMF XMI로 쓴 e:DomainDefinition. 도메인 나무를 그대로 돌려준다 */
export function readDomains(text) {
  const root = parseXml(text);
  if (!/(^|:)DomainDefinition$/.test(root.name)) throw new Error('xdmn 최상위가 DomainDefinition이 아님: ' + root.name);
  const all = []; const ignored = [];
  const conv = (el) => {
    const attrs = {};
    for (const [k, v] of Object.entries(el.attrs)) if (k !== 'UUID' && !SKIP_ATTR.test(k)) attrs[k] = v;
    const d = { uuid: el.attrs.UUID, name: el.attrs.name, attrs, children: [] };
    for (const c of el.children) { if (c.name === 'domain') d.children.push(conv(c)); else ignored.push(el.attrs.name + '/' + c.name); }
    all.push(d);
    return d;
  };
  const top = [];
  for (const c of root.children) { if (c.name === 'domain') top.push(conv(c)); else ignored.push('(최상위)/' + c.name); }
  const byName = new Map(); const dup = [];
  for (const d of all) { if (byName.has(d.name)) dup.push(d.name); else byName.set(d.name, d); }
  return { uuid: root.attrs.UUID, productId: root.attrs.productId, version: root.attrs.version, top, all, byName, dup, ignored };
}

/** .xdic: tm:TermDictionary. term의 tag="//@tag.N"은 N번째 tag 요소(이름 = 도메인 이름)를 가리킨다 */
export function readTerms(text) {
  const root = parseXml(text);
  if (!/(^|:)TermDictionary$/.test(root.name)) throw new Error('xdic 최상위가 TermDictionary가 아님: ' + root.name);
  const tags = root.children.filter(c => c.name === 'tag').map(c => c.attrs.name);
  const terms = []; const byName = new Map(); const byPhysical = new Map(); const bySyn = new Map(); const dupNames = []; const badRefs = [];
  for (const el of root.children) {
    if (el.name !== 'term') continue;
    const refs = (el.attrs.tag || '').split(/\s+/).filter(Boolean);
    const tagNames = refs.map(r => { const m = r.match(/^\/\/@tag\.(\d+)$/); if (!m || tags[+m[1]] === undefined) { badRefs.push(el.attrs.name + ' ' + r); return null; } return tags[+m[1]]; });
    const t = { name: (el.attrs.name || '').trim(), physicalName: (el.attrs.physicalName || '').trim(), tags: tagNames, synonyms: el.children.filter(c => c.name === 'synonyms').map(c => c.text.trim()).filter(Boolean) };
    terms.push(t);
    if (byName.has(t.name)) dupNames.push(t.name); else byName.set(t.name, t);
    // 물리명은 대소문자를 가리지 않고 모은다(하나뿐일 때만 찾기에 쓴다). 이음동의어도 여러 용어에 있으면 쓰지 않는다
    if (t.physicalName) { const k = t.physicalName.toUpperCase(); if (!byPhysical.has(k)) byPhysical.set(k, []); byPhysical.get(k).push(t); }
    for (const s of new Set(t.synonyms)) { if (!bySyn.has(s)) bySyn.set(s, []); bySyn.get(s).push(t); }
  }
  return { tags, terms, byName, byPhysical, bySyn, dupNames, badRefs };
}
