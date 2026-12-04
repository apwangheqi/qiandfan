import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scanApps } from "./lib/apps.mjs";

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const apps = await scanApps(root);
const target = path.join(root, "apps", "apps.json");

await writeFile(target, `${JSON.stringify(apps, null, 2)}\n`, "utf8");

console.log(`\n  一隅 · 已生成 app 清单`);
console.log(`  ${apps.length} 个程序 → apps/apps.json`);
apps.forEach((app) => console.log(`  · ${app.icon}  ${app.name}  (${app.id})`));
console.log(`\n  现在可以把整个 yiyu 文件夹发布到静态托管了。\n`);
