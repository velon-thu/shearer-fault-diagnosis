// 打包成一个 index.html：界面、样式、拼音词库全在里面，离线可用。
//   pnpm --filter @shearer/nfc-offline build
import { build } from "esbuild";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

const at = (path) => new URL(path, import.meta.url);
const read = (path) => readFileSync(at(path), "utf8");

const { outputFiles } = await build({
  entryPoints: [at("src/main.tsx").pathname],
  bundle: true,
  minify: true,
  write: false,
  outdir: "out",
  target: ["safari16", "chrome114"],
  jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"' },
  legalComments: "none",
  charset: "utf8",
});
const pick = (ext) => outputFiles.find((file) => file.path.endsWith(ext))?.text ?? "";

// 内联进 <script> 的内容里不能出现 </script
const safe = (text) => text.replaceAll("</script", "<\\/script");

const html = `<!doctype html>
<html lang="zh-CN" data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:">
<title>NFC 标签</title>
<style>${pick(".css")}</style>
</head>
<body>
<div id="root"></div>
<script type="text/plain" id="pinyin-dict">${safe(read("../tablet/public/pinyin-dict.txt"))}</script>
<script>${safe(pick(".js"))}</script>
</body>
</html>
`;

mkdirSync(at("dist/"), { recursive: true });
writeFileSync(at("dist/index.html"), html);
for (const file of ["nfc-offline.py", "nfc-offline.svg", "install.sh"]) {
  copyFileSync(at(`host/${file}`), at(`dist/${file}`));
}
copyFileSync(at("../tablet/public/pinyin-dict.NOTICE.txt"), at("dist/pinyin-dict.NOTICE.txt"));
console.log(`dist/index.html ${Math.round(html.length / 1024)} KB`);
