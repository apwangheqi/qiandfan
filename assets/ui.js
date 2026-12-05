/* Small shared utilities for every page of 一隅. */

const THEME_KEY = "yiyu.theme";

export function initTheme() {
  const root = document.documentElement;
  const button = document.querySelector(".theme-toggle");
  const meta = document.querySelector('meta[name="theme-color"]');

  const apply = (theme) => {
    root.dataset.theme = theme;
    if (meta) meta.setAttribute("content", theme === "dark" ? "#151411" : "#f7f3eb");
    if (button) {
      const next = theme === "dark" ? "切换到浅色模式" : "切换到深色模式";
      button.setAttribute("aria-label", next);
      button.setAttribute("title", next);
    }
  };

  apply(root.dataset.theme === "dark" ? "dark" : "light");

  if (!button) return;

  button.addEventListener("click", () => {
    const next = root.dataset.theme === "dark" ? "light" : "dark";
    apply(next);
    try {
      localStorage.setItem(THEME_KEY, next);
    } catch (error) {
      /* Private mode can refuse storage; the theme still works for this page. */
    }
  });
}

/**
 * Fill the current user chip, reveal owner-only links, and add a logout link.
 * Also rewrites the old "./index.html" links to the canonical /dashboard route.
 */
export async function initAuthBadge() {
  document.querySelectorAll("a[href]").forEach((link) => {
    const href = link.getAttribute("href");
    if (href && href.startsWith("./index.html")) {
      link.setAttribute("href", href.replace("./index.html", "/dashboard"));
    }
  });

  try {
    const response = await fetch("./api/session", {
      cache: "no-store",
      headers: { Accept: "application/json" },
    });
    if (!response.ok) return null;

    const data = await response.json();
    if (!data || data.authenticated !== true || !data.user) return null;

    const user = data.user;
    document.body.dataset.authRole = user.role;

    document.querySelectorAll("[data-session-user]").forEach((element) => {
      element.textContent = user.username;
      element.hidden = false;
      element.title = `已登录：${user.username}`;
    });

    const isOwner = user.role === "owner";
    const canBackend = isOwner || user.admin === true;

    if (canBackend) {
      document.querySelectorAll("[data-owner-only]").forEach((element) => {
        element.hidden = false;
      });
      document.querySelectorAll('a[href*="admin"]').forEach((element) => {
        element.hidden = false;
      });
    } else {
      document.querySelectorAll('a[href*="admin"]').forEach((element) => {
        element.hidden = true;
      });
    }

    // 管家页与工坊永远只给 qi / fan
    document.querySelectorAll('a[href*="workshop"]').forEach((element) => {
      element.hidden = !isOwner;
    });

    const makeLink = () => {
      const link = document.createElement("button");
      link.className = "auth-logout";
      link.type = "button";
      link.textContent = "退出";
      link.title = `退出 ${user.username} 的登录`;
      link.addEventListener("click", async () => {
        try {
          await fetch("/logout", { method: "POST", cache: "no-store" });
        } catch (error) {
          /* 网络失败也继续跳到登录页 */
        }
        window.location.href = "/login";
      });
      return link;
    };

    document.querySelectorAll(".footer-right").forEach((footer) => {
      if (footer.querySelector(".auth-logout")) return;
      footer.insertBefore(makeLink(), footer.firstChild);
    });

    document.querySelectorAll(".shell-foot").forEach((footer) => {
      if (footer.querySelector(".auth-logout")) return;
      footer.append(makeLink());
    });

    return user;
  } catch (error) {
    /* A network failure should not break the page chrome. */
    return null;
  }
}

export function initHeader() {
  const header = document.getElementById("siteHeader");
  if (!header) return;

  const update = () => {
    header.classList.toggle("is-scrolled", window.scrollY > 12);
  };

  update();
  window.addEventListener("scroll", update, { passive: true });
}

export function initClock(clockId, dateId, footerClockId) {
  const clock = document.getElementById(clockId);
  const date = document.getElementById(dateId);
  const footer = document.getElementById(footerClockId);
  if (!clock && !date && !footer) return;

  const pad = (value) => String(value).padStart(2, "0");
  const months = ["一月", "二月", "三月", "四月", "五月", "六月", "七月", "八月", "九月", "十月", "十一月", "十二月"];
  const weekdays = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];

  const tick = () => {
    const now = new Date();
    if (clock) clock.textContent = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
    if (date) {
      date.textContent = `${months[now.getMonth()]}${now.getDate()}日 · ${weekdays[now.getDay()]}`;
    }
    if (footer) {
      footer.textContent = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    }
  };

  tick();
  window.setInterval(tick, 1000);
}

export function initReveal(selector = "[data-reveal]") {
  const elements = Array.from(document.querySelectorAll(selector));
  if (!elements.length) return;

  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (reduced || !("IntersectionObserver" in window)) {
    elements.forEach((element) => element.classList.add("is-visible"));
    return;
  }

  const observer = new IntersectionObserver(
    (entries) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        entry.target.classList.add("is-visible");
        observer.unobserve(entry.target);
      });
    },
    { rootMargin: "0px 0px -8% 0px", threshold: 0.08 }
  );

  elements.forEach((element) => observer.observe(element));
}

let toastTimer = 0;

export function toast(message) {
  let node = document.querySelector(".toast");
  if (!node) {
    node = document.createElement("div");
    node.className = "toast";
    node.setAttribute("role", "status");
    document.body.append(node);
  }

  node.textContent = message;
  node.classList.add("is-visible");
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => node.classList.remove("is-visible"), 2100);
}

export async function copyText(text, button, restoreLabel = "复制") {
  let ok = false;
  try {
    await navigator.clipboard.writeText(text);
    ok = true;
  } catch (error) {
    const helper = document.createElement("textarea");
    helper.value = text;
    helper.style.position = "fixed";
    helper.style.opacity = "0";
    document.body.append(helper);
    helper.select();
    try {
      ok = document.execCommand("copy");
    } catch (fallbackError) {
      ok = false;
    }
    helper.remove();
  }

  if (button) {
    const original = button.dataset.original || button.textContent;
    button.dataset.original = original;
    button.textContent = ok ? "已复制 ✓" : "复制失败";
    button.classList.toggle("is-copied", ok);
    window.setTimeout(() => {
      button.textContent = original;
      button.classList.remove("is-copied");
    }, 1600);
  }

  if (ok) toast("已复制到剪贴板");
  return ok;
}
