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
  if (data[1].includes("<")) problems.push("DATA 안에 < 가 그대로 있다. \\u003c 로 쓴다");
  try {
    const d = JSON.parse(data[1]);
    for (const k of ["title", "lede", "sections", "steps", "questions"]) {
      if (!(k in d)) problems.push("DATA에 " + k + " 가 없다");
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
if (!/<style id="font">\s*\/\*[^*]*\*\/\s*@font-face/.test(html)) problems.push("SUIT 글꼴이 들어 있지 않다. embed-font.mjs를 먼저 돌린다");

if (problems.length) {
  for (const p of problems) console.log("실패: " + p);
  process.exit(1);
}
console.log("통과: DATA JSON · 스크립트 문법 · 외부 자원 없음. 화면 동작은 브라우저로 따로 확인한다.");
