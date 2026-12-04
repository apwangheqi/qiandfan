import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const args = process.argv.slice(2);

function usage() {
  console.log(`
  用法：
    node tools/new-app.mjs <文件夹名> "<小程序名>" "<一句话简介>" ["emoji"]

  例子：
    node tools/new-app.mjs water "喝水提醒" "每天八杯水，轻轻提醒你。" "💧"

  · 文件夹名只能用小写字母、数字和连字符
  · 生成后编辑 apps/<文件夹名>/index.html，刷新页面即可看到
`);
}

if (args.length < 3) {
  usage();
  process.exitCode = 1;
  process.exit();
}

const slug = String(args[0])
  .trim()
  .toLowerCase()
  .replace(/[^a-z0-9-]+/g, "-")
  .replace(/-{2,}/g, "-")
  .replace(/^-+|-+$/g, "");

const name = String(args[1]).trim();
const description = String(args[2]).trim();
const icon = String(args[3] || "✦").trim();

if (!slug || !/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
  console.error("\n  文件夹名不合法：只能用 a-z、0-9、连字符，并以字母或数字开头。\n");
  process.exit(1);
}

if (!name || !description) {
  console.error("\n  名字和简介不能为空。\n");
  process.exit(1);
}

const targetDir = path.join(root, "apps", slug);

try {
  await access(targetDir);
  console.error(`\n  apps/${slug} 已经存在了，换一个名字，或者直接编辑它。\n`);
  process.exit(1);
} catch (error) {
  // Expected: the target should not exist.
}

const templateHtml = await readFile(path.join(root, "template", "index.html"), "utf8");
const templateJson = await readFile(path.join(root, "template", "app.json"), "utf8");

const escapeHtml = (value) =>
  String(value).replace(/[&<>"']/g, (character) => {
    const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
    return entities[character];
  });

const html = templateHtml
  .replaceAll("{{APP_NAME}}", escapeHtml(name))
  .replaceAll("{{APP_DESC}}", escapeHtml(description))
  .replaceAll("{{APP_ID}}", slug)
  .replaceAll("{{APP_ICON}}", escapeHtml(icon));

const meta = JSON.parse(templateJson);
meta.name = name;
meta.description = description;
meta.icon = icon;

await mkdir(targetDir, { recursive: true });
await writeFile(path.join(targetDir, "index.html"), html, "utf8");
await writeFile(path.join(targetDir, "app.json"), `${JSON.stringify(meta, null, 2)}\n`, "utf8");

console.log(`
  已创建 apps/${slug}/
    ├─ index.html   ← 编辑这里
    └─ app.json     ← 名字、图标、卡片配色

  下一步：
    1. 打开 apps/${slug}/index.html 改内容（或者让 AI 按工坊的提示词重写）
    2. 刷新网站首页，新卡片会自动出现
`);
