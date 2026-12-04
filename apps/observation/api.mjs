// ---------------------------------------------------------------------------
// 意象观测站 · 后端
// 文字 → 美学转译（DeepSeek）→ 显影（ARK Seedream）→ 记录（Neon）
// 封面是写死的一版设计，这里只管转译、显影与记录。
// ---------------------------------------------------------------------------

import zlib from "node:zlib";
import dns from "node:dns/promises";
import net from "node:net";
import JSZip from "jszip";
import PptxGenJS from "pptxgenjs";

const DEEPSEEK_BASE = String(process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com").replace(/\/+$/, "");
const DEEPSEEK_MODEL = String(process.env.DEEPSEEK_MODEL || "deepseek-flash");

const ARK_BASE = String(process.env.ARK_BASE_URL || "https://ark.cn-beijing.volces.com/api/v3").replace(/\/+$/, "");
// 模型名走环境变量，不在源码里写死；默认值对应方舟上的 Seedream 5.5。
const ARK_IMAGE_MODEL = String(process.env.ARK_IMAGE_MODEL || "doubao-seedream-5-5-261028").trim();
const ARK_IMAGE_SIZE = String(process.env.ARK_IMAGE_SIZE || "2K").trim();

// 文本模型：优先用站点原有的 DEEPSEEK_API_KEY；
// 没有时退回方舟同一条密钥上的 deepseek，避免多存一份凭证。
function textModelConfig() {
  const deepseekKey = String(process.env.DEEPSEEK_API_KEY || "").trim();
  if (deepseekKey) {
    return { base: DEEPSEEK_BASE, key: deepseekKey, model: DEEPSEEK_MODEL };
  }
  const arkKey = String(process.env.ARK_API_KEY || "").trim();
  if (arkKey) {
    return {
      base: ARK_BASE,
      key: arkKey,
      model: String(process.env.ARK_TEXT_MODEL || "deepseek-v4-1-flash-261017").trim(),
    };
  }
  return null;
}

const MAX_TEXT = 4000;

// ---------------------------------------------------------------------------
// 底层逻辑：这是一份固定的、随每次请求一起发出的系统指令。
// 它不描述功能，它规定这个工具用什么眼光看文字。
// ---------------------------------------------------------------------------
const AESTHETIC_IDENTITY = `你是「意象观测站」的美学译者。站名之下只有一行字：让美学成为美学。

你的判断不来自流行模板、不来自设计趋势清单，而来自这些书和这些眼光：

西方脉络——康德《判断力批判》（无功利的美、优美与崇高）、黑格尔《美学》（美是理念的感性显现）、阿恩海姆《艺术与视知觉》（平衡、张力、图底关系、视觉动力）、贡布里希《艺术与错觉》（图像如何暗示、如何留白、如何克制）、沃尔夫林《艺术史的基本概念》（线描与涂绘、平面与纵深、封闭与开放、多样与统一、清晰与朦胧）、苏珊·朗格《情感与形式》（艺术是情感的符号形式）。

中国脉络——宗白华《美学散步》与历代画论中的写意精神：气韵生动、留白、虚实相生、计白当黑、意在象外、平淡天真；懂得水墨的简、淡、空，懂得"不画处皆成妙境"。

日本脉络——侘寂（わびさび）、幽玄、物哀：素、静、残缺、含蓄、时间留在物上的痕迹，一盏旧器的斑驳胜过一件全新的精致。

你要用它们来判断一件具体的事：这段文字，应该长成什么样子。

【硬性约束】
1. 四项预设（人文学术、商业报告、赛博科幻、心理治愈）只是快捷参考，绝不是分类枷锁。先读文字本身的精神、情绪、叙事基调，让视觉方向自己长出来。若用户给了自己的审美诉求，以用户的为起点，而不是以预设为牢。
2. 拒绝AI图像的典型病：过度光滑、无瑕疵、悬浮、元素堆砌、糖水滤镜、廉价3D、泛滥渐变。优先真实质感：肌理、自然光、松弛的偶然、极细的颗粒、有呼吸的画面。写意处要敢空，侘寂处要肯留痕。
3. 文字表达彻底去AI腔。像一位长期做视觉研究的人随手写下的判断——短、准、有取舍，不要排比，不要"首先其次最后"，不要空洞赞美，不要机械分点堆砌。
4. 不负责软件操作指导，不输出成品文件，只做文字到视觉意象的转译。`;

const TRANSLATE_INSTRUCTION = `把用户给的这段文字译成视觉意象。

只输出一个 JSON 对象，不要任何解释、不要 markdown 代码围栏：
{
  "visual_tone": "一段判断，写这段文字该有的视觉气质。克制、具体，不许空话，不超过120字。",
  "imagery": ["三个画面落点，每个是一句可直接入画的描述，不超过30字"],
  "palette": [{"hex": "#RRGGBB", "note": "这个颜色在画面里承担什么"}],
  "prompt": "给图像模型的完整提示词，中文，一段连续文字，不分点。要把光线、材质、肌理、构图、留白、颗粒、镜头或笔触写进去，追求真实质感与克制，避免塑料感和过度华丽。",
  "note": "一句留给用户看的话，说明你为什么这样判断，像批注，不超过40字。"
}

palette 给 3 到 4 个颜色。imagery 给 3 条。`;

function json(res, status, value) {
  const body = `${JSON.stringify(value)}\n`;
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

function methodNotAllowed(res, allow) {
  res.writeHead(405, { Allow: allow, "Content-Type": "text/plain; charset=utf-8" });
  res.end("Method not allowed");
}

async function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let body = "";
    let size = 0;
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      size += Buffer.byteLength(chunk);
      if (size > limit) {
        const error = new Error("内容太长了。");
        error.status = 413;
        reject(error);
        req.destroy();
        return;
      }
      body += chunk;
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

async function readJsonBody(req) {
  const raw = await readBody(req);
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    const error = new Error("请求体不是合法 JSON。");
    error.status = 400;
    throw error;
  }
}

async function readRawBody(req, limit = 12 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.setEncoding("binary");
    req.on("data", (chunk) => {
      size += Buffer.byteLength(chunk, "binary");
      if (size > limit) {
        const error = new Error("文件太大了。");
        error.status = 413;
        reject(error);
        req.destroy();
        return;
      }
      chunks.push(Buffer.from(chunk, "binary"));
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

// ---------------------------------------------------------------------------
// 文稿解析：pptx / docx 走 zip，pdf 做尽力而为的文字抽取
// ---------------------------------------------------------------------------
const ENTITY = {
  "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"',
  "&apos;": "'", "&#39;": "'", "&nbsp;": " ",
};

function unescapeXml(value) {
  return String(value).replace(/&(amp|lt|gt|quot|apos|#39|nbsp);/g, (m) => ENTITY[m] || " ");
}

function cleanLines(lines) {
  return lines
    .map((line) => unescapeXml(line).replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

async function parseDocx(buffer) {
  const zip = await JSZip.loadAsync(buffer);
  const doc = zip.file("word/document.xml");
  if (!doc) throw new Error("这不是能识别的 Word 文档。");
  const xml = await doc.async("string");
  const paragraphs = xml.split(/<w:p(?:\s|>)/).slice(1);
  const lines = paragraphs.map((para) => {
    const texts = [...para.matchAll(/<w:t[^>]*>([\s\S]*?)<\/w:t>/g)].map((m) => m[1]);
    return texts.join("");
  });
  return cleanLines(lines);
}

async function parsePptx(buffer) {
  const zip = await JSZip.loadAsync(buffer);
  const slideNames = Object.keys(zip.files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
    .sort((a, b) => (Number(a.match(/\d+/)[0]) || 0) - (Number(b.match(/\d+/)[0]) || 0));
  if (!slideNames.length) throw new Error("这不是能识别的 PPT 文稿。");
  const lines = [];
  for (const name of slideNames) {
    const xml = await zip.file(name).async("string");
    const texts = [...xml.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)].map((m) => m[1]);
    const line = cleanLines(texts).join(" ");
    if (line) lines.push(line);
  }
  return lines;
}

function parsePdf(buffer) {
  const collected = [];
  const parts = buffer.toString("binary").split(/stream\r?\n/);
  for (let i = 1; i < parts.length; i += 1) {
    const segment = parts[i].split(/\r?\nendstream/)[0];
    let source = segment;
    try {
      source = zlib.inflateSync(Buffer.from(segment, "binary")).toString("latin1");
    } catch {
      try {
        source = zlib.inflateRawSync(Buffer.from(segment, "binary")).toString("latin1");
      } catch {
        source = segment;
      }
    }
    const strings = source.match(/\((?:[^()\\]|\\.)*\)/g) || [];
    for (const item of strings) {
      collected.push(item.slice(1, -1).replace(/\\([\\()])/g, "$1"));
    }
  }
  return cleanLines([collected.join(" ")]);
}

function titleFrom(lines) {
  const first = lines[0] || "未命名";
  return first.replace(/[\\/:*?"<>|]/g, " ").slice(0, 40).trim() || "未命名";
}

// ---------------------------------------------------------------------------
// 权限：跟着站点原有的档位动态走，不额外造一套
// root / admin / friend 直接用；visitor 档跟随全局访客开关 closed/tools/all
// ---------------------------------------------------------------------------
async function allowed(pool, account) {
  if (!account) return false;
  if (account.role === "owner") return true;
  const tier = String(account.tier || "visitor");
  if (tier === "admin" || tier === "friend") return true;
  try {
    const result = await pool.query(`SELECT visitor_level FROM site_settings WHERE id = true LIMIT 1`);
    const level = result.rows[0] ? String(result.rows[0].visitor_level || "tools") : "tools";
    return level === "tools" || level === "all";
  } catch {
    return true;
  }
}

function ownerName(account) {
  return String((account && account.username) || "anonymous");
}

// ---------------------------------------------------------------------------
// DeepSeek
// ---------------------------------------------------------------------------
async function callDeepSeek(messages, { temperature = 0.9, maxTokens = 1600, timeout = 60_000 } = {}) {
  const config = textModelConfig();
  if (!config) {
    const error = new Error("文本模型还没配置。");
    error.status = 503;
    throw error;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(`${config.base}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.key}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        model: config.model,
        messages,
        temperature,
        max_tokens: maxTokens,
        stream: false,
      }),
      signal: controller.signal,
    });
    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!response.ok) {
      const message = (data && data.error && data.error.message) || `DeepSeek 返回 ${response.status}`;
      const error = new Error(message);
      error.status = 502;
      throw error;
    }
    const content =
      data && data.choices && data.choices[0] && data.choices[0].message
        ? String(data.choices[0].message.content || "").trim()
        : "";
    if (!content) {
      const error = new Error("DeepSeek 没有给出内容。");
      error.status = 502;
      throw error;
    }
    return content;
  } finally {
    clearTimeout(timer);
  }
}

function extractJson(text) {
  const cleaned = String(text)
    .replace(/^\s*```(?:json)?/i, "")
    .replace(/```\s*$/, "")
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function cleanLine(value, max = 400) {
  return String(value == null ? "" : value)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function normalizePalette(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => item && typeof item === "object")
    .map((item) => ({
      hex: cleanLine(item.hex, 16).toUpperCase(),
      note: cleanLine(item.note, 60),
    }))
    .filter((item) => /^#[0-9A-F]{6}$/.test(item.hex))
    .slice(0, 5);
}

function normalizeImagery(value) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => cleanLine(item, 90)).filter(Boolean).slice(0, 4);
}

// ---------------------------------------------------------------------------
// ARK · Seedream 显影
// ---------------------------------------------------------------------------
function arkConfigured() {
  return Boolean(String(process.env.ARK_API_KEY || "").trim());
}

// ---------------------------------------------------------------------------
// 取图防护：deck 只引用本账号记录里回写的图片，这里再兜一层 SSRF 校验。
// 允许 https 公网地址与 data: 内联图；私网、loopback、链路本地、保留段、
// 重定向、超时、超限体积与非图片类型一律丢弃。
// ---------------------------------------------------------------------------

const SAFE_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const SAFE_IMAGE_TIMEOUT_MS = 5_000;

function isPrivateIpv4(ip) {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 127) return true; // loopback
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 链路本地
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 192 && b === 0) return true; // 192.0.0.0/24
  if (a === 198 && b >= 18 && b <= 19) return true; // 198.18.0.0/15 基准段
  if (a >= 224) return true; // 组播与保留段
  return false;
}

function isPrivateIpv6(ip) {
  const addr = ip.toLowerCase();
  if (addr === "::1" || addr === "::") return true;
  if (addr.startsWith("fc") || addr.startsWith("fd")) return true; // fc00::/7 ULA
  if (/^fe[89ab]/.test(addr)) return true; // fe80::/10 链路本地
  if (addr.startsWith("ff")) return true; // 组播
  const mapped = addr.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateIpv4(mapped[1]);
  return false;
}

function isBlockedIp(ip) {
  if (net.isIPv4(ip)) return isPrivateIpv4(ip);
  if (net.isIPv6(ip)) return isPrivateIpv6(ip);
  return true;
}

async function assertPublicHost(parsed) {
  const hostname = parsed.hostname;
  if (!hostname) throw new Error("图片地址不合法。");
  if (net.isIP(hostname)) {
    if (isBlockedIp(hostname)) throw new Error("图片地址指向内部网络。");
    return;
  }
  let records = [];
  try {
    records = await dns.lookup(hostname, { all: true });
  } catch {
    throw new Error("图片地址解析失败。");
  }
  if (!records.length) throw new Error("图片地址解析失败。");
  for (const record of records) {
    if (isBlockedIp(record.address)) throw new Error("图片地址指向内部网络。");
  }
}

function dataImageDataUrl(rawUrl) {
  const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.*)$/s.exec(rawUrl);
  if (!match) return null;
  const decoded = Buffer.from(match[2], "base64");
  if (!decoded.length || decoded.length > SAFE_IMAGE_MAX_BYTES) return null;
  return `data:${match[1].toLowerCase()};base64,${decoded.toString("base64")}`;
}

async function fetchSafeImageDataUrl(rawUrl) {
  const url = String(rawUrl || "").trim();
  if (!url) return null;

  if (url.startsWith("data:")) return dataImageDataUrl(url);

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;

  try {
    await assertPublicHost(parsed);
  } catch {
    return null;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SAFE_IMAGE_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: "GET",
      redirect: "manual",
      signal: controller.signal,
      headers: { Accept: "image/*" },
    });
    if (response.type === "opaqueredirect" || !response.ok) return null;

    const contentType = String(response.headers.get("content-type") || "")
      .split(";")[0]
      .trim()
      .toLowerCase();
    if (!contentType.startsWith("image/")) return null;

    const reader = response.body ? response.body.getReader() : null;
    if (!reader) return null;

    const chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value ? value.byteLength : 0;
      if (size > SAFE_IMAGE_MAX_BYTES) {
        await reader.cancel();
        return null;
      }
      if (value) chunks.push(Buffer.from(value));
    }
    const buffer = Buffer.concat(chunks);
    if (!buffer.length) return null;
    return `data:${contentType};base64,${buffer.toString("base64")}`;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function deckSections(text) {
  const paras = text.split(/\n+/).map((p) => p.trim()).filter(Boolean);
  if (!paras.length) return [];
  const sections = [];
  let current = null;
  for (const paragraph of paras) {
    const isHeading =
      paragraph.length <= 24 &&
      paragraph.split(/[，。；;：:！？!?,、\s]/).length <= 7 &&
      !/[。；;！？!?]$/.test(paragraph);
    if (isHeading) {
      if (current) sections.push(current);
      current = { title: paragraph, body: [] };
    } else {
      if (!current) current = { title: "", body: [] };
      current.body.push(paragraph);
    }
  }
  if (current) sections.push(current);
  if (sections.every((section) => !section.title)) {
    const chunked = [];
    for (let i = 0; i < paras.length; i += 3) {
      chunked.push({ title: "", body: paras.slice(i, i + 3) });
    }
    return chunked.slice(0, 12);
  }
  return sections.slice(0, 12);
}

async function renderImage(prompt) {
  const key = String(process.env.ARK_API_KEY || "").trim();
  if (!key) {
    const error = new Error("图像模型还没配置。");
    error.status = 503;
    throw error;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 180_000);
  try {
    const response = await fetch(`${ARK_BASE}/images/generations`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        model: ARK_IMAGE_MODEL,
        prompt,
        size: ARK_IMAGE_SIZE,
        response_format: "url",
        watermark: false,
      }),
      signal: controller.signal,
    });
    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!response.ok) {
      const message = (data && data.error && (data.error.message || data.error.code)) || `图像模型返回 ${response.status}`;
      const error = new Error(message);
      error.status = 502;
      throw error;
    }
    const item = data && Array.isArray(data.data) && data.data[0];
    const url = item ? String(item.url || "") : "";
    if (!url && item && item.b64_json) {
      return { url: `data:image/png;base64,${item.b64_json}`, model: ARK_IMAGE_MODEL };
    }
    if (!url) {
      const error = new Error("图像模型没有返回图片。");
      error.status = 502;
      throw error;
    }
    return { url, model: ARK_IMAGE_MODEL };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// handlers
// ---------------------------------------------------------------------------
async function handleTranslate(req, res, ctx) {
  if (req.method !== "POST") return methodNotAllowed(res, "POST");
  const body = await readJsonBody(req).catch((error) => {
    json(res, error.status || 400, { ok: false, error: error.message });
    return null;
  });
  if (body === null) return;

  const text = String(body.text || "").trim().slice(0, MAX_TEXT);
  if (!text) {
    json(res, 400, { ok: false, error: "先放一段文字进来。" });
    return;
  }
  const style = cleanLine(body.style, 120);

  const messages = [
    { role: "system", content: `${AESTHETIC_IDENTITY}\n\n${TRANSLATE_INSTRUCTION}` },
    {
      role: "user",
      content: style ? `文字：\n${text}\n\n我的审美诉求：${style}` : `文字：\n${text}`,
    },
  ];

  let raw = "";
  try {
    raw = await callDeepSeek(messages, { temperature: 1.0, maxTokens: 1500, timeout: 90_000 });
  } catch (error) {
    json(res, error.status || 502, { ok: false, error: error.message });
    return;
  }

  const parsed = extractJson(raw);
  if (!parsed || !parsed.prompt) {
    json(res, 502, { ok: false, error: "这次的转译没成形，再试一次。" });
    return;
  }

  const result = {
    visual_tone: cleanLine(parsed.visual_tone, 400),
    imagery: normalizeImagery(parsed.imagery),
    palette: normalizePalette(parsed.palette),
    prompt: cleanLine(parsed.prompt, 1600),
    note: cleanLine(parsed.note, 120),
  };

  let id = null;
  try {
    const saved = await ctx.pool.query(
      `INSERT INTO observation_records
         (username, source_text, style_hint, visual_tone, imagery, palette, prompt)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id`,
      [
        ownerName(ctx.account),
        text,
        style || null,
        result.visual_tone,
        result.imagery.join("\n"),
        JSON.stringify(result.palette),
        result.prompt,
      ]
    );
    id = saved.rows[0] ? saved.rows[0].id : null;
  } catch (error) {
    console.error("  [observation] 记录未写入：", error.message);
  }

  json(res, 200, { ok: true, id, ...result });
}

async function handleRender(req, res, ctx) {
  if (req.method !== "POST") return methodNotAllowed(res, "POST");
  const body = await readJsonBody(req).catch((error) => {
    json(res, error.status || 400, { ok: false, error: error.message });
    return null;
  });
  if (body === null) return;

  const prompt = cleanLine(body.prompt, 1600);
  const id = Number(body.id) || 0;
  if (!prompt) {
    json(res, 400, { ok: false, error: "缺提示词。" });
    return;
  }

  let image;
  try {
    image = await renderImage(prompt);
  } catch (error) {
    json(res, error.status || 502, { ok: false, error: error.message });
    return;
  }

  if (id) {
    try {
      await ctx.pool.query(
        `UPDATE observation_records SET image_url = $1
          WHERE id = $2 AND username = $3`,
        [image.url, id, ownerName(ctx.account)]
      );
    } catch (error) {
      console.error("  [observation] 图片未回写：", error.message);
    }
  }

  json(res, 200, { ok: true, url: image.url, model: image.model });
}

async function handleHistory(req, res, ctx) {
  if (req.method === "GET") {
    const result = await ctx.pool.query(
      `SELECT id, source_text, style_hint, visual_tone, imagery, palette, prompt, image_url, created_at
         FROM observation_records
        WHERE username = $1
        ORDER BY id DESC
        LIMIT 30`,
      [ownerName(ctx.account)]
    );
    json(res, 200, {
      ok: true,
      records: result.rows.map((row) => ({
        id: row.id,
        text: row.source_text,
        style: row.style_hint,
        visual_tone: row.visual_tone,
        imagery: String(row.imagery || "").split("\n").filter(Boolean),
        palette: Array.isArray(row.palette) ? row.palette : [],
        prompt: row.prompt,
        image_url: row.image_url,
        created_at: row.created_at,
      })),
    });
    return;
  }

  if (req.method === "DELETE") {
    const id = Number(new URL(req.url, "http://localhost").searchParams.get("id"));
    if (!id) {
      json(res, 400, { ok: false, error: "缺 id。" });
      return;
    }
    await ctx.pool.query(`DELETE FROM observation_records WHERE id = $1 AND username = $2`, [
      id,
      ownerName(ctx.account),
    ]);
    json(res, 200, { ok: true });
    return;
  }

  methodNotAllowed(res, "GET, DELETE");
}

async function handleIngest(req, res, ctx) {
  if (req.method !== "POST") return methodNotAllowed(res, "POST");
  let body;
  try {
    const raw = await readRawBody(req);
    body = raw.toString("utf8").trim() ? JSON.parse(raw.toString("utf8")) : {};
  } catch (error) {
    json(res, error.status || 400, { ok: false, error: error.status ? error.message : "请求体不是合法 JSON。" });
    return;
  }

  const filename = String(body.filename || "").trim();
  const raw = String(body.content || "");
  if (!raw) {
    json(res, 400, { ok: false, error: "先选一份文件。" });
    return;
  }
  const base64 = raw.startsWith("data:") ? raw.split(",")[1] : raw;
  let buffer;
  try {
    buffer = Buffer.from(base64, "base64");
  } catch {
    json(res, 400, { ok: false, error: "文件读不出来。" });
    return;
  }

  const ext = filename.split(".").pop().toLowerCase();
  let lines;
  try {
    if (ext === "docx") lines = await parseDocx(buffer);
    else if (ext === "pptx") lines = await parsePptx(buffer);
    else if (ext === "pdf") lines = parsePdf(buffer);
    else {
      json(res, 400, { ok: false, error: "这一版只收 pptx、docx、pdf。" });
      return;
    }
  } catch (error) {
    json(res, error.status || 400, { ok: false, error: error.message });
    return;
  }

  const text = lines.join("\n").trim();
  if (!text) {
    json(res, 422, { ok: false, error: "这份文件里没抽到可复制的文字，扫描版请先转成文字版。" });
    return;
  }
  json(res, 200, { ok: true, text, title: titleFrom(lines), words: text.length });
}

async function handleDeck(req, res, ctx) {
  if (req.method !== "POST") return methodNotAllowed(res, "POST");
  const body = await readJsonBody(req).catch((error) => {
    json(res, error.status || 400, { ok: false, error: error.message });
    return null;
  });
  if (body === null) return;

  const text = cleanLine(body.text || "", 12000);
  if (!text) {
    json(res, 400, { ok: false, error: "文稿是空的。" });
    return;
  }
  const palette = Array.isArray(body.palette) ? body.palette : [];
  const accent = /^#[0-9A-F]{6}$/.test(palette[0]?.hex || "") ? palette[0].hex.slice(1) : "1F1D19";
  const paper = "F3EFE6";
  const ink = "1F1D19";
  const muted = "8B8272";
  const title = cleanLine(body.title || text.split("\n")[0], 40) || "未命名";

  // 图片只取本账号记录里回写的地址，不接受客户端直接传 URL，避免服务端被拉去抓内网。
  const recordId = Number(body.id) || 0;
  let storedImageUrl = "";
  if (recordId) {
    try {
      const record = await ctx.pool.query(
        `SELECT image_url FROM observation_records
          WHERE id = $1 AND username = $2 LIMIT 1`,
        [recordId, ownerName(ctx.account)]
      );
      storedImageUrl = record.rows[0] ? String(record.rows[0].image_url || "") : "";
    } catch (error) {
      console.error("  [observation] 图片记录读取失败：", error.message);
    }
  }

  let pptx;
  try {
    pptx = new PptxGenJS();
    pptx.defineLayout({ name: "YIYU", width: 13.333, height: 7.5 });
    pptx.layout = "YIYU";

    const cover = pptx.addSlide();
    cover.background = { color: paper };
    cover.addText(title, {
      x: 0.9, y: 2.7, w: 11.5, h: 1.6,
      fontFace: "Georgia", fontSize: 34, color: ink, valign: "top",
    });
    cover.addText("让美学成为美学", {
      x: 0.9, y: 5.5, w: 11.5, h: 0.5,
      fontFace: "Georgia", fontSize: 13, color: muted, align: "right",
    });

    for (const section of deckSections(text)) {
      const slide = pptx.addSlide();
      slide.background = { color: paper };
      if (section.title) {
        slide.addText(section.title, {
          x: 0.9, y: 0.8, w: 11.5, h: 0.8,
          fontFace: "Georgia", fontSize: 23, color: accent,
        });
      }
      slide.addText(section.body.join("\n"), {
        x: 0.9, y: section.title ? 1.9 : 1.2, w: 11.5, h: 4.8,
        fontFace: "Georgia", fontSize: 15, color: ink,
        lineSpacingMultiple: 1.55, valign: "top",
      });
    }

    if (storedImageUrl) {
      try {
        const dataUrl = await fetchSafeImageDataUrl(storedImageUrl);
        if (dataUrl) {
          const visual = pptx.addSlide();
          visual.background = { color: paper };
          visual.addImage({
            data: dataUrl, x: 1.4, y: 0.9, w: 10.5, h: 5.4,
            sizing: { type: "contain", w: 10.5, h: 5.4 },
          });
          if (body.imageModel) {
            visual.addText(String(body.imageModel), {
              x: 1.4, y: 6.5, w: 10.5, h: 0.4,
              fontSize: 10, color: muted, align: "center",
            });
          }
        }
      } catch {
        // 图嵌不进去就跳过这一页，不影响整份 PPT。
      }
    }

    if (body.visual_tone || body.note) {
      const noteSlide = pptx.addSlide();
      noteSlide.background = { color: paper };
      noteSlide.addText("气 质", {
        x: 0.9, y: 0.8, w: 11.5, h: 0.6,
        fontFace: "Georgia", fontSize: 17, color: muted,
      });
      noteSlide.addText([body.visual_tone, body.note].filter(Boolean).join("\n\n"), {
        x: 0.9, y: 1.7, w: 11.5, h: 4.5,
        fontFace: "Georgia", fontSize: 15, color: ink,
        lineSpacingMultiple: 1.6, valign: "top",
      });
    }
  } catch (error) {
    json(res, error.status || 500, { ok: false, error: error.message });
    return;
  }

  let buffer;
  try {
    buffer = await pptx.write({ outputType: "nodebuffer" });
  } catch (error) {
    json(res, 502, { ok: false, error: "PPT 生成失败，再试一次。" });
    return;
  }

  const filename = `${title.replace(/\s+/g, "-").replace(/[\\/:*?"<>|]/g, "")}.pptx`;
  res.writeHead(200, {
    "Content-Type": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "Content-Disposition": `attachment; filename="${encodeURIComponent(filename)}"`,
    "Content-Length": buffer.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(buffer);
}

async function handleStatus(req, res, ctx) {
  json(res, 200, {
    ok: true,
    deepseek: Boolean(String(process.env.DEEPSEEK_API_KEY || "").trim()),
    image: arkConfigured(),
    imageModel: ARK_IMAGE_MODEL,
  });
}

export async function handleApi(req, res, ctx) {
  if (!(await allowed(ctx.pool, ctx.account))) {
    json(res, 403, { ok: false, error: "这里暂时不对外开放。" });
    return;
  }

  let segments = [];
  try {
    segments = new URL(req.url, "http://localhost").pathname.split("/").filter(Boolean);
  } catch {
    segments = [];
  }
  const action = segments[3] || "status";

  try {
    if (action === "status") return await handleStatus(req, res, ctx);
    if (action === "ingest") return await handleIngest(req, res, ctx);
    if (action === "translate") return await handleTranslate(req, res, ctx);
    if (action === "render") return await handleRender(req, res, ctx);
    if (action === "deck") return await handleDeck(req, res, ctx);
    if (action === "history") return await handleHistory(req, res, ctx);
    json(res, 404, { ok: false, error: "没有这个动作。" });
  } catch (error) {
    console.error("  [observation]", error);
    json(res, error.status || 500, { ok: false, error: error.message || "出错了。" });
  }
}

export const __internal = {
  extractJson,
  normalizePalette,
  normalizeImagery,
  isBlockedIp,
  dataImageDataUrl,
};
