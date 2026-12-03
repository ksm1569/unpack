import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const file = process.argv[2];
if (!file) {
  console.error("사용법: node embed-font.mjs <파일.html>");
  process.exit(2);
}
const fontPath = join(dirname(fileURLToPath(import.meta.url)), "fonts", "SUIT-Variable.woff2");
const font = readFileSync(fontPath).toString("base64");
// OFL은 글꼴을 함께 배포할 때 저작권 표시와 라이선스를 붙이라고 한다. 글꼴 파일 안에도 같은 문구가 있다
const block = '<style id="font">\n'
  + "/* SUIT Variable. Copyright (c) 2022, SUNN, with Reserved Font Name SUIT. SIL Open Font License 1.1 (openfontlicense.org) */\n"
  + '@font-face { font-family: "SUIT Variable"; src: url(data:font/woff2;base64,' + font + ') format("woff2"); font-weight: 100 900; font-display: block; }\n'
  + "</style>";

let html = readFileSync(file, "utf8");
const slot = /<style id="font">[\s\S]*?<\/style>/;
if (slot.test(html)) html = html.replace(slot, () => block);
else if (html.includes("</body>")) html = html.replace("</body>", () => block + "\n</body>");
else {
  console.error("</body>가 없어 글꼴을 넣을 자리를 못 찾았다");
  process.exit(1);
}
writeFileSync(file, html);
console.log("SUIT 글꼴을 넣었다: " + file);
