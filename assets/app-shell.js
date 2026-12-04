import { initAuthBadge, initTheme, toast } from "./ui.js";

initTheme();
initAuthBadge();

const frame = document.getElementById("appFrame");
const loading = document.getElementById("appLoading");
const appName = document.getElementById("appName");
const appDesc = document.getElementById("appDesc");
const appIcon = document.getElementById("appIcon");
const openApp = document.getElementById("openApp");
const reloadApp = document.getElementById("reloadApp");
const focusApp = document.getElementById("focusApp");
const shellHint = document.getElementById("shellHint");
const shellFrame = document.getElementById("shellFrame");

const params = new URLSearchParams(window.location.search);
const id = params.get("id");

const escapeHtml = (value) =>
  String(value).replace(/[&<>"']/g, (character) => {
    const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
    return entities[character];
  });

function showError(title, message) {
  appName.textContent = "没有找到这个小程序";
  appDesc.textContent = "它可能被移动、改名，或者还没上架。";
  appIcon.textContent = "🫥";
  loading.remove();

  shellFrame.innerHTML = `
    <div class="shell-error">
      <div>
        <div class="error-emoji" aria-hidden="true">🗂️</div>
        <h2>${escapeHtml(title)}</h2>
        <p>${escapeHtml(message)}</p>
        <a class="btn btn-primary" href="./index.html">回到一隅</a>
      </div>
    </div>
  `;
  document.title = "没有找到小程序 · 一隅";
}

function setFrameHeight() {
  // The iframe itself is 100% tall; this only helps mobile browsers
  // recover after the address bar expands or collapses.
  if (!frame) return;
  frame.style.height = "100%";
}

function enterFocus() {
  document.body.classList.add("is-focus");
  if (shellHint) shellHint.textContent = "Esc 退出专注模式";

  if (document.fullscreenElement) return;
  const request = document.documentElement.requestFullscreen?.();
  if (request && typeof request.catch === "function") {
    request.catch(() => {
      /* Focus mode still works when the Fullscreen API is unavailable. */
    });
  }
}

function exitFocus() {
  document.body.classList.remove("is-focus");
  if (document.fullscreenElement && document.exitFullscreen) {
    document.exitFullscreen().catch(() => {});
  }
  if (shellHint) shellHint.textContent = "Esc 退出专注模式";
}

async function boot() {
  if (!id) {
    showError("链接里少了一个名字", "地址应该长这样：app.html?id=pomodoro");
    return;
  }

  try {
    const response = await fetch("./apps/apps.json", { cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const apps = await response.json();
    const app = Array.isArray(apps) ? apps.find((item) => item.id === id) : null;

    if (!app) {
      showError(`「${id}」不在小抽屉里`, "检查一下 apps/apps.json 里的 id，或者回首页重新点进来。");
      return;
    }

    document.title = `${app.name} · 一隅`;
    appName.textContent = app.name;
    appDesc.textContent = app.description || "来自一隅的小程序";
    appIcon.textContent = app.icon || "✦";

    const source = `./apps/${encodeURIComponent(app.id)}/index.html`;
    openApp.href = source;
    frame.title = `${app.name} 小程序`;
    setFrameHeight();

    const hideLoading = () => {
      loading.classList.add("is-hidden");
    };

    // Persistent rather than once: the reload button reuses this iframe.
    frame.addEventListener("load", hideLoading);
    frame.src = source;

    window.setTimeout(() => {
      if (!loading.classList.contains("is-hidden")) {
        loading.querySelector(".loader span:last-child").textContent = "如果一直停在这里，点右上角刷新试试";
      }
    }, 7000);
  } catch (error) {
    console.error("Could not open app:", error);
    showError("小程序抽屉打不开", "请确认本地预览服务已经启动，然后刷新页面。");
  }
}

reloadApp?.addEventListener("click", () => {
  if (!frame.src || frame.src === "about:blank") return;
  loading.classList.remove("is-hidden");
  try {
    frame.contentWindow.location.reload();
  } catch (error) {
    frame.src = frame.src;
  }
  toast("正在重新载入");
});

focusApp?.addEventListener("click", () => {
  if (document.body.classList.contains("is-focus")) {
    exitFocus();
  } else {
    enterFocus();
  }
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && document.body.classList.contains("is-focus")) {
    exitFocus();
  }
});

document.addEventListener("fullscreenchange", () => {
  if (!document.fullscreenElement && document.body.classList.contains("is-focus")) {
    document.body.classList.remove("is-focus");
  }
});

window.addEventListener("resize", setFrameHeight);
boot();
