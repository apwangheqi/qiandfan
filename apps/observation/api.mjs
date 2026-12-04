// ---------------------------------------------------------------------------
// 意象观测站 · 后端
// 文字 → 美学转译（DeepSeek）→ 显影（ARK Seedream）→ 记录（Neon）
// 封面不写死，由同一套美学底层逻辑现场生成整屏 HTML。
// ---------------------------------------------------------------------------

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

const COVER_INSTRUCTION = `为这个站点设计一版整屏封面。

只输出一段完整的 HTML（含内联 <style>），不要 markdown 围栏，不要解释。要求：
1. 整屏 100vh，单一纸感底色，不要容器卡片、不要多层嵌套、不要圆角面板堆叠、不要大色块渐变、不要 emoji、不要图标库。
2. 唯一的文字：主标题「意象观测站」，副题「——让美学成为美学」缩进另起。字号对比要极大，宋体或衬线，字距舒展。
3. 意境优先：靠留白、靠极细的线、靠一处极淡的晕染或颗粒质感说话。可以有一条从标题延伸出去的细线、一个几乎看不见的坐标、一处偏置的空白。要像一张安静的纸，而不是一个登录页。
4. 只用 CSS 做极克制的动效（缓慢的呼吸、线的延伸），总时长不超过 4 秒，循环要轻。
5. 不引用任何外部资源（不加载字体、图片、脚本），不写 <script>，不用 position:fixed 以外的大面积遮罩。
6. 正文区域保持半透明之外的空，让用户想往下滚。右下角可有一处极淡的"向下"暗示，用线不用字。
7. 移动端也要成立：窄屏下标题不断行错位。

配色只在纸色、墨色、一处极低饱和的辅助色之间取舍。让人第一眼觉得安静，第二眼觉得讲究。`;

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
async function handleCover(req, res, ctx) {
  if (req.method !== "POST") return methodNotAllowed(res, "POST");
  const body = await readJsonBody(req).catch((error) => {
    json(res, error.status || 400, { ok: false, error: error.message });
    return null;
  });
  if (body === null) return;

  const brief = cleanLine(body.brief, 300);
  const force = body.force === true;

  if (!force) {
    try {
      const saved = await ctx.pool.query(
        `SELECT html, created_at FROM observation_covers
          WHERE username = $1
          ORDER BY id DESC LIMIT 1`,
        [ownerName(ctx.account)]
      );
      if (saved.rows[0] && saved.rows[0].html) {
        json(res, 200, { ok: true, html: saved.rows[0].html, cached: true });
        return;
      }
    } catch {
      // 表还没建好时直接生成，不阻塞
    }
  }

  const messages = [
    { role: "system", content: `${AESTHETIC_IDENTITY}\n\n${COVER_INSTRUCTION}` },
    { role: "user", content: brief ? `这次的额外要求：${brief}` : "按你的判断来。" },
  ];

  let html = "";
  try {
    html = await callDeepSeek(messages, { temperature: 1.0, maxTokens: 3000, timeout: 90_000 });
  } catch (error) {
    json(res, error.status || 502, { ok: false, error: error.message });
    return;
  }

  html = html
    .replace(/^\s*```(?:html)?/i, "")
    .replace(/```\s*$/, "")
    .trim();
  if (!/<\w+/.test(html)) {
    json(res, 502, { ok: false, error: "封面没有生成成页面。" });
    return;
  }

  try {
    await ctx.pool.query(
      `INSERT INTO observation_covers (username, brief, html) VALUES ($1, $2, $3)`,
      [ownerName(ctx.account), brief, html]
    );
  } catch (error) {
    console.error("  [observation] 封面存档失败：", error.message);
  }

  json(res, 200, { ok: true, html, cached: false });
}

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
    if (action === "cover") return await handleCover(req, res, ctx);
    if (action === "translate") return await handleTranslate(req, res, ctx);
    if (action === "render") return await handleRender(req, res, ctx);
    if (action === "history") return await handleHistory(req, res, ctx);
    json(res, 404, { ok: false, error: "没有这个动作。" });
  } catch (error) {
    console.error("  [observation]", error);
    json(res, error.status || 500, { ok: false, error: error.message || "出错了。" });
  }
}

export const __internal = { extractJson, normalizePalette, normalizeImagery };
