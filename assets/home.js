import { initAuthBadge, initClock, initHeader, initReveal, initTheme, toast } from "./ui.js";

initTheme();
initHeader();
initClock("heroClock", "heroDate", "footerClock");
initAuthBadge();
initReveal(".section-head, .about-grid, .cta, .apps-footnote");

const grid = document.getElementById("appsGrid");
const filters = document.getElementById("appFilters");
const count = document.getElementById("appCount");
const factCount = document.querySelector(".facts .fact b");

const TAG_ORDER = ["全部"];

const escapeHtml = (value) =>
  String(value).replace(/[&<>"']/g, (character) => {
    const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
    return entities[character];
  });

function cardTemplate(app, index) {
  const number = String(index + 1).padStart(2, "0");
  const tags = Array.isArray(app.tags) ? app.tags : [];
  const kind = app.category || tags[0] || "小程序";
  const icon = app.icon || "✦";

  return `
    <a class="app-card" href="./app.html?id=${encodeURIComponent(app.id)}"
       data-tone="${escapeHtml(app.tone || "clay")}" data-tags="${escapeHtml(tags.join("|"))}"
       aria-label="打开小程序：${escapeHtml(app.name)}" data-reveal>
      <div class="app-card-top">
        <span class="app-index">NO. ${number}</span>
        <span class="app-kind">${escapeHtml(kind)}</span>
      </div>
      <div class="app-icon" aria-hidden="true">${escapeHtml(icon)}</div>
      <div class="app-body">
        <h3>${escapeHtml(app.name)}</h3>
        <p>${escapeHtml(app.description)}</p>
      </div>
      <div class="app-card-foot">
        <span class="launch">打开小程序</span>
        <span class="arrow" aria-hidden="true">↗</span>
      </div>
    </a>
  `;
}

function applyFilter(filter) {
  if (!grid) return;
  const cards = Array.from(grid.querySelectorAll(".app-card"));
  let visible = 0;

  cards.forEach((card) => {
    const tags = (card.dataset.tags || "").split("|");
    const show = filter === "all" || tags.includes(filter);
    card.hidden = !show;
    if (show) visible += 1;
  });

  const empty = grid.querySelector(".apps-empty");
  if (empty) empty.hidden = visible !== 0;
}

function renderFilters(apps) {
  if (!filters) return;
  const tags = [];
  apps.forEach((app) => {
    (app.tags || []).forEach((tag) => {
      if (!tags.includes(tag)) tags.push(tag);
    });
  });

  const ordered = [...TAG_ORDER, ...tags.filter((tag) => !TAG_ORDER.includes(tag))];
  filters.innerHTML = ordered
    .map(
      (tag, index) =>
        `<button class="filter-chip${index === 0 ? " is-active" : ""}" type="button" data-filter="${
          tag === "全部" ? "all" : escapeHtml(tag)
        }">${escapeHtml(tag)}</button>`
    )
    .join("");

  filters.addEventListener("click", (event) => {
    const button = event.target.closest(".filter-chip");
    if (!button) return;
    filters.querySelectorAll(".filter-chip").forEach((chip) => chip.classList.toggle("is-active", chip === button));
    applyFilter(button.dataset.filter || "all");
  });
}

function showError(message) {
  if (!grid) return;
  grid.innerHTML = `
    <div class="apps-empty">
      <p>${escapeHtml(message)}</p>
      <p style="margin-top:10px;font-size:12px">直接刷新一下，或者去 <a href="./workshop.html" style="color:var(--accent)">管家</a> 那里说说想法。</p>
    </div>
  `;
}

async function boot() {
  if (!grid) return;

  try {
    const response = await fetch("./apps/apps.json", { cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const apps = await response.json();

    if (!Array.isArray(apps) || apps.length === 0) {
      showError("小抽屉还是空的。");
      return;
    }

    grid.innerHTML = apps
      .map((app, index) => cardTemplate(app, index))
      .join("");

    if (count) count.textContent = String(apps.length).padStart(2, "0");
    if (factCount) factCount.textContent = String(apps.length).padStart(2, "0");
    renderFilters(apps);

    requestAnimationFrame(() => {
      const cards = grid.querySelectorAll(".app-card");
      cards.forEach((card, index) => {
        card.style.transitionDelay = `${Math.min(index * 55, 220)}ms`;
      });
      initReveal(".app-card");
    });
  } catch (error) {
    console.error("Could not load apps.json:", error);
    showError("没能打开小程序抽屉。");
  }
}

boot();

document.addEventListener("keydown", (event) => {
  if (event.key === "/" && !/INPUT|TEXTAREA/.test(document.activeElement.tagName)) {
    event.preventDefault();
    document.getElementById("apps")?.scrollIntoView({ behavior: "smooth" });
  }
});

// Small delight: double-click the footer mark to see a tiny note.
const footerMark = document.querySelector(".footer-mark");
if (footerMark) {
  footerMark.addEventListener("dblclick", () => {
    toast("你发现了一个隐藏彩蛋：这里真的只有四个小程序。");
  });
}
