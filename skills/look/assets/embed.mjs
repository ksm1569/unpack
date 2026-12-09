import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
let file = "";
const cleanDirs = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--clean" && args[i + 1]) {
    cleanDirs.push(args[++i]);
  } else if (!file) {
    file = args[i];
  }
}

if (!file) {
  console.error("사용법: node embed.mjs <파일.html> [--clean <임시캡처폴더>]");
  process.exit(2);
}

const MIME = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
};

const htmlPath = resolve(file);
const htmlDir = dirname(htmlPath);
let html = readFileSync(htmlPath, "utf8");

// 1. DATA JSON 안의 로컬 이미지 경로를 base64 data URI로 바꾸고 < 를 \u003c 로 이스케이프한다
const dataMatch = html.match(/<script[^>]*\bid="data"[^>]*>([\s\S]*?)<\/script>/);
if (!dataMatch) {
  console.error('DATA 블록(<script type="application/json" id="data">)을 찾지 못했다');
  process.exit(1);
}

let data;
try {
  data = JSON.parse(dataMatch[1]);
} catch (e) {
  console.error("DATA JSON 파싱 실패: " + e.message);
  process.exit(1);
}

let embeddedImages = 0;
function toDataUri(ref) {
  if (!ref || typeof ref !== "string") return ref;
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith("data:image/")) return trimmed;
  if (/^(https?:)?\/\//i.test(trimmed)) {
    console.error("외부 이미지 주소는 쓸 수 없다(로컬 파일 경로로 넣어야 한다): " + trimmed);
    process.exit(1);
  }
  const candidates = isAbsolute(trimmed)
    ? [trimmed]
    : [resolve(process.cwd(), trimmed), resolve(htmlDir, trimmed)];
  const found = candidates.find(p => existsSync(p));
  if (!found) {
    console.error("이미지 파일을 찾지 못했다: " + trimmed);
    process.exit(1);
  }
  const ext = extname(found).toLowerCase();
  const mime = MIME[ext];
  if (!mime) {
    console.error("지원하지 않는 이미지 확장자다(" + Object.keys(MIME).join(", ") + "): " + found);
    process.exit(1);
  }
  const b64 = readFileSync(found).toString("base64");
  embeddedImages++;
  return "data:" + mime + ";base64," + b64;
}

if (Array.isArray(data.looks)) {
  for (const item of data.looks) {
    if (!item || typeof item !== "object") continue;
    if (item.src) item.src = toDataUri(item.src);
    if (item.beforeSrc) item.beforeSrc = toDataUri(item.beforeSrc);
    if (item.afterSrc) item.afterSrc = toDataUri(item.afterSrc);
    if (Array.isArray(item.items)) {
      for (const crop of item.items) {
        if (crop && crop.src) crop.src = toDataUri(crop.src);
      }
    }
  }
}
if (Array.isArray(data.gallery)) {
  for (const g of data.gallery) {
    if (g && g.src) g.src = toDataUri(g.src);
  }
}

const serialized = JSON.stringify(data, null, 2).replace(/</g, "\\u003c");
html = html.replace(
  /<script[^>]*\bid="data"[^>]*>[\s\S]*?<\/script>/,
  () => '<script type="application/json" id="data">\n' + serialized + "\n</script>"
);

// 2. visual 스킬과 같은 SUIT Variable 글꼴을 넣는다 (글꼴 바이너리는 한 벌만 유지)
const selfDir = dirname(fileURLToPath(import.meta.url));
const fontPath = join(selfDir, "..", "..", "visual", "assets", "fonts", "SUIT-Variable.woff2");
if (!existsSync(fontPath)) {
  console.error("SUIT 글꼴 파일을 찾지 못했다: " + fontPath);
  process.exit(1);
}
const font = readFileSync(fontPath).toString("base64");
const fontBlock = '<style id="font">\n'
  + "/* SUIT Variable. Copyright (c) 2022, SUNN, with Reserved Font Name SUIT. SIL Open Font License 1.1 (openfontlicense.org) */\n"
  + '@font-face { font-family: "SUIT Variable"; src: url(data:font/woff2;base64,' + font + ') format("woff2"); font-weight: 100 900; font-display: block; }\n'
  + "</style>";

const slot = /<style id="font">[\s\S]*?<\/style>/;
if (slot.test(html)) html = html.replace(slot, () => fontBlock);
else if (html.includes("</body>")) html = html.replace("</body>", () => fontBlock + "\n</body>");
else {
  console.error("</body>가 없어 글꼴을 넣을 자리를 못 찾았다");
  process.exit(1);
}

writeFileSync(htmlPath, html, "utf8");

// 3. 임시 캡처 폴더 정리(--clean)
for (const dir of cleanDirs) {
  const target = resolve(dir);
  const cwd = resolve(process.cwd());
  if (target !== cwd && target.length > 8 && existsSync(target)) {
    rmSync(target, { recursive: true, force: true });
  }
}

console.log("임베드 완료: 이미지 " + embeddedImages + "장 + SUIT 글꼴 -> " + file);
