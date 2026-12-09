import { readFileSync } from "node:fs";

const file = process.argv[2];
if (!file) {
  console.error("사용법: node check.mjs <파일.html>");
  process.exit(2);
}
const html = readFileSync(file, "utf8");
const problems = [];

const data = html.match(/<script[^>]*\bid="data"[^>]*>([\s\S]*?)<\/script>/);
if (!data) {
  problems.push('DATA 블록(<script type="application/json" id="data">)이 없다');
} else {
  if (data[1].includes("<")) problems.push("DATA 안에 < 가 그대로 있다. \\u003c 로 쓰거나 embed.mjs를 돌린다");
  try {
    const d = JSON.parse(data[1]);
    if (!d.title || !String(d.title).trim()) problems.push("DATA.title이 비어 있다");
    if (!d.conclusion || !String(d.conclusion).trim()) problems.push("DATA.conclusion(한 줄 결론)이 비어 있다");
    if (!d.brief || typeof d.brief !== "object") {
      problems.push("DATA.brief(첫머리 3줄 브리핑)가 없다");
    } else {
      if (!String(d.brief.changed || "").trim()) problems.push("DATA.brief.changed(바뀐 것)가 비어 있다");
      const checks = Array.isArray(d.brief.checks) ? d.brief.checks.filter(x => String(x || "").trim()) : String(d.brief.checks || "").trim();
      if (!checks || (Array.isArray(checks) && !checks.length)) problems.push("DATA.brief.checks(사람이 볼 곳)가 비어 있다");
      if (!String(d.brief.good || "").trim()) problems.push("DATA.brief.good(정상 기준)이 비어 있다");
    }
    if (!Array.isArray(d.looks)) problems.push("DATA.looks 배열이 없다");
    if (!Array.isArray(d.criteria) || !d.criteria.length) problems.push("DATA.criteria(완료 기준)에 최소 1개 항목이 있어야 한다");

    // 스크린샷 임베드 여부 및 무음 생략 방지 검사
    const refs = [];
    if (Array.isArray(d.looks)) {
      for (const it of d.looks) {
        if (!it || typeof it !== "object") continue;
        for (const k of ["src", "beforeSrc", "afterSrc"]) {
          if (it[k]) refs.push(it[k]);
        }
        if (Array.isArray(it.items)) {
          for (const c of it.items) if (c && c.src) refs.push(c.src);
        }
      }
    }
    if (Array.isArray(d.gallery)) {
      for (const g of d.gallery) if (g && g.src) refs.push(g.src);
    }
    for (const r of refs) {
      if (!String(r).startsWith("data:image/")) {
        problems.push("base64로 임베드되지 않은 이미지 경로가 남아 있다(embed.mjs를 돌린다): " + String(r).slice(0, 80));
      }
    }
    if (refs.length === 0 && !String(d.noScreenshot || "").trim()) {
      problems.push("스크린샷이 0장인데 DATA.noScreenshot 사유가 비어 있다. 화면을 캡처해 넣거나 구체적인 이유를 적는다");
    }
  } catch (e) {
    problems.push("DATA JSON 오류: " + e.message);
  }
}

const scripts = [...html.matchAll(/<script(?![^>]*\btype=)[^>]*>([\s\S]*?)<\/script>/g)];
if (!scripts.length) problems.push("실행 스크립트가 없다");
for (const [, src] of scripts) {
  try {
    new Function(src);
  } catch (e) {
    problems.push("스크립트 문법 오류: " + e.message);
  }
}

const external = [
  /<(script|link|img|iframe|source|video|audio)\b[^>]*\b(src|href)=["']?(https?:)?\/\//i,
  /url\(\s*["']?(https?:)?\/\//i,
  /@import/i,
];
if (external.some(re => re.test(html))) problems.push("외부 자원(CDN · 웹 글꼴 · 외부 이미지)을 불러온다");
if (/href=["']?\s*javascript:/i.test(html)) problems.push("javascript: 링크가 있다");
if (!/<style id="font">\s*\/\*[^*]*\*\/\s*@font-face/.test(html)) problems.push("SUIT 글꼴이 들어 있지 않다. embed.mjs를 먼저 돌린다");

if (problems.length) {
  for (const p of problems) console.log("실패: " + p);
  process.exit(1);
}
console.log("통과: look 브리핑 · 스크린샷 정책 · JSON · 스크립트 문법 · 오프라인 완결성 확인 완료.");
