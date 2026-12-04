import { copyText, initAuthBadge, initClock, initHeader, initReveal, initTheme } from "./ui.js";

initTheme();
initHeader();
initClock(null, null, "footerClock");
initAuthBadge();
initReveal(".step, .faq, .aside-card");

const nameInput = document.getElementById("ideaName");
const slugInput = document.getElementById("ideaSlug");
const whatInput = document.getElementById("ideaWhat");
const output = document.getElementById("promptOutput");
const copyPrompt = document.getElementById("copyPrompt");
const resetPrompt = document.getElementById("resetPrompt");

const DEFAULTS = {
  name: "喝水提醒",
  slug: "water",
  what: "记录今天喝了几杯水，每完成一杯就点亮一个水滴；隔一段时间轻轻提醒我该喝水了，但不要打断我正在做的事。",
};

function cleanSlug(value) {
  return (
    String(value)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/-{2,}/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "my-app"
  );
}

function buildPrompt() {
  const name = nameInput.value.trim() || "我的小程序";
  const what = whatInput.value.trim() || "帮我解决一件生活里的小事。";
  const slug = cleanSlug(slugInput.value);

  return [
    "你是一名擅长做小工具的前端工程师，也懂一点视觉设计。请帮我为个人网站「一隅」做一个全新的单页小程序。",
    "",
    "## 这个小程序",
    `- 名称：${name}`,
    `- 要解决的问题：${what}`,
    `- 文件夹名（slug）：${slug}`,
    "- 使用场景：我会在电脑或手机上直接打开它，希望 3 秒内知道该点哪里。",
    "",
    "## 功能要求",
    "1. 围绕上面这件事，设计一个最小但完整的功能闭环：第一次打开知道怎么开始，用过之后知道当前状态，操作后立刻得到反馈。",
    "2. 合理的细节请自行补全，不要让用户配置一堆东西；页面里最多保留 2 个主要操作按钮。",
    "3. 要处理空状态、异常输入和重复点击，不要出现报错白屏。不需要登录，也不需要联网。",
    "",
    "## 技术约束（必须遵守）",
    "1. 只输出一个完整的 index.html 文件，HTML / CSS / JS 全部内联。不要引用任何 CDN、外部字体、外部图片或第三方库；图标用 emoji 或内联 SVG。",
    "2. 不使用构建工具，放在静态服务器下可以直接运行，断网也能用。",
    "3. 页面里不要做顶部导航栏、返回按钮或网站 Logo，因为外层网站已经有统一的应用外壳。",
    '4. 移动端优先：360px 宽起可用，内容区最大宽度 720px 居中；桌面端也不要只是简单拉伸。',
    '5. 所有需要保存的状态都放 localStorage，key 统一以 "yiyu.' + slug + '." 开头；每次读取都要 try/catch，解析失败时回退到初始状态。',
    "6. 不要用 alert / confirm 作为主要交互；用页面内提示、状态变化或轻量 toast。",
    "7. 交互元素使用 button 并带清晰的 :focus-visible 样式；支持 prefers-reduced-motion，减少动画。",
    "8. 代码整洁，关键逻辑写简短的中文注释。",
    "",
    "## 视觉方向",
    "- 温暖、安静的手作感，像一张米色纸上的小工具。",
    "- 底色 #f7f3eb，主要文字 #23211d，强调色 #e85b37；可少量使用低饱和的绿 #3d5b49 或蓝 #336e83。",
    '- 圆角 16–24px，细边框 rgba(35,33,29,.14)，留白充足；标题可用衬线字体（Georgia / "Songti SC" / serif）。',
    "- 不要紫色霓虹、玻璃拟态或堆叠的渐变光斑；动效克制，只服务于反馈。",
    "- 首屏就能看到主要操作；数字和状态要一眼可读。",
    "",
    "## 输出格式",
    "先用不超过 80 字说明设计思路，然后严格输出两个代码块：",
    "1. 一个 ```html 代码块，内容是完整的 index.html；",
    "2. 一个 ```json 代码块，内容是 app.json：",
    "{",
    `  "name": ${JSON.stringify(name)},`,
    '  "description": "一句不超过 40 字的中文简介",',
    '  "icon": "一个最合适的 emoji",',
    '  "tone": "clay | sage | butter | sky 里选一个",',
    '  "category": "两个字的中文分类",',
    '  "tags": ["分类", "另一个标签"]',
    "}",
    "最后用 3 步告诉我怎么放进 apps/" + slug + "/ 文件夹。",
  ].join("\n");
}

function updatePrompt() {
  if (!output) return;
  output.textContent = buildPrompt();
}

function reset() {
  nameInput.value = DEFAULTS.name;
  slugInput.value = DEFAULTS.slug;
  whatInput.value = DEFAULTS.what;
  updatePrompt();
}

[nameInput, slugInput, whatInput].forEach((input) => {
  input?.addEventListener("input", updatePrompt);
});

slugInput?.addEventListener("blur", () => {
  slugInput.value = cleanSlug(slugInput.value);
  updatePrompt();
});

copyPrompt?.addEventListener("click", () => {
  copyText(output.textContent, copyPrompt, "复制提示词 →");
});

resetPrompt?.addEventListener("click", () => {
  reset();
  nameInput?.focus();
});

document.querySelectorAll("[data-copy-target]").forEach((button) => {
  button.addEventListener("click", () => {
    const target = document.getElementById(button.dataset.copyTarget);
    if (!target) return;
    copyText(target.textContent, button);
  });
});

updatePrompt();
