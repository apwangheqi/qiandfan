import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

const TONES = new Set(["clay", "sage", "butter", "sky"]);

function cleanText(value, fallback, maxLength = 160) {
  if (typeof value !== "string") return fallback;
  const text = value.replace(/\s+/g, " ").trim();
  return text ? text.slice(0, maxLength) : fallback;
}

/**
 * Scan each app folder's app.json and return the public catalogue.
 * A folder is only listed when it has both app.json and index.html,
 * and when app.json is valid JSON. Set "hidden": true to keep a
 * work-in-progress app out of the catalogue.
 */
export async function scanApps(rootDir) {
  const appsDir = path.join(rootDir, "apps");
  let entries = [];

  try {
    entries = await readdir(appsDir, { withFileTypes: true });
  } catch (error) {
    return [];
  }

  const apps = [];

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name.startsWith("_")) continue;

    const dir = path.join(appsDir, entry.name);
    let meta;

    try {
      meta = JSON.parse(await readFile(path.join(dir, "app.json"), "utf8"));
    } catch (error) {
      continue;
    }

    try {
      const indexFile = await stat(path.join(dir, "index.html"));
      if (!indexFile.isFile()) continue;
    } catch (error) {
      continue;
    }

    if (!meta || typeof meta !== "object" || meta.hidden === true || meta.draft === true) continue;

    const tags = Array.isArray(meta.tags)
      ? meta.tags.filter((tag) => typeof tag === "string" && tag.trim()).map((tag) => tag.trim().slice(0, 12)).slice(0, 6)
      : [];

    const category = cleanText(meta.category, tags[0] || "小程序", 12);

    apps.push({
      id: entry.name,
      name: cleanText(meta.name, entry.name, 24),
      description: cleanText(meta.description, "一个来自一隅的小程序。", 120),
      icon: cleanText(meta.icon, "✦", 8),
      tone: TONES.has(meta.tone) ? meta.tone : "clay",
      category,
      tags: tags.length ? tags : [category],
      order: Number.isFinite(meta.order) ? meta.order : 999,
      added: typeof meta.added === "string" ? meta.added : null,
      private: meta.private === true,
      dynamic: meta.dynamic === true,
    });
  }

  return apps.sort((a, b) => {
    if (a.order !== b.order) return a.order - b.order;
    return a.name.localeCompare(b.name, "zh-Hans-CN");
  });
}
