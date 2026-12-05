import { initTheme, initHeader, initClock, initAuthBadge, initReveal } from "./ui.js";

initTheme();
initHeader();
initClock(null, null, "footerClock");
initAuthBadge();
initReveal(".butler-chat, .aside-card");

const form = document.getElementById("chatForm");
const input = document.getElementById("chatInput");
const list = document.getElementById("chatMessages");
const status = document.getElementById("butlerStatus");
const suggest = document.getElementById("chatSuggest");
const proposeButton = document.getElementById("proposeButton");

const messages = [
  {
    role: "assistant",
    text: "你好，我在这里。想聊聊今天的心情，还是先记一个想放进一隅的小东西？"
  }
];

let sending = false;

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/[&<>"']/g, (char) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;"
    })[char]);
}

function render() {
  if (!list) return;
  list.innerHTML = messages
    .map((message) => {
      const roleClass = message.role === "user" ? "user" : "assistant";
      return `<div class="bubble ${roleClass}">${escapeHtml(message.text)}</div>`;
    })
    .join("");
  list.scrollTop = list.scrollHeight;
}

function addMessage(role, text) {
  messages.push({ role, text });
  render();
}

function replaceLastAssistant(text) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === "assistant") {
      messages[index].text = text;
      break;
    }
  }
  render();
}

async function refreshStatus() {
  if (!status) return;
  try {
    const response = await fetch("./api/butler/status", { cache: "no-store" });
    if (!response.ok) throw new Error("status unavailable");
    const data = await response.json();
    status.textContent = data.configured ? "已接入 DeepSeek Flash" : "本地等候，模型接口待配置";
  } catch (error) {
    status.textContent = "本地等候，模型接口待接入";
  }
}

async function sendMessage(text) {
  if (!text || sending) return;
  sending = true;
  addMessage("user", text);
  addMessage("assistant", "正在听…");

  try {
    const response = await fetch("./api/butler/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        message: text,
        history: messages.slice(-8).map(({ role, text: content }) => ({ role, content }))
      })
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "暂时连不上管家接口");

    replaceLastAssistant(data.reply || "我听到了，先把这句话留在当前页面里。");
  } catch (error) {
    replaceLastAssistant(
      `管家接口还没有完全接上。现在只能先把这句话留在当前页面；${error.message ? `（${error.message}）` : ""}配置好后端代理后，再由模型回复你。`
    );
  } finally {
    sending = false;
  }
}

async function sendProposal(text) {
  if (!text || sending) return;
  sending = true;
  addMessage("user", text);
  addMessage("assistant", "正在整理改动提案…");

  try {
    const response = await fetch("./api/butler/propose", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        message: text,
        history: messages.slice(-8).map(({ role, text: content }) => ({ role, content }))
      })
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "暂时连不上管家接口");

    const proposals = data.proposals || [];
    if (!proposals.length) {
      replaceLastAssistant("没有整理出可落地的改动，先回到对话里再说说看。");
      return;
    }
    const lines = proposals.map((item) =>
      item.channel === "draft"
        ? `文案草稿：${item.label || item.slot}`
        : `补丁草稿：${item.fileCount} 个文件（${item.target}）`
    );
    replaceLastAssistant(`提案已留在后台「站点改动」里，需要你或 fan 逐条批准后才生效。\n${lines.join("\n")}`);
  } catch (error) {
    replaceLastAssistant(`提案没有生成：${error.message || "暂时连不上管家接口"}`);
  } finally {
    sending = false;
  }
}

proposeButton?.addEventListener("click", () => {
  const text = input.value.trim();
  if (!text) return;
  input.value = "";
  sendProposal(text);
  input.focus();
});

form?.addEventListener("submit", (event) => {
  event.preventDefault();
  const text = input.value.trim();
  if (!text) return;
  input.value = "";
  sendMessage(text);
  input.focus();
});

suggest?.addEventListener("click", (event) => {
  const chip = event.target.closest(".chip");
  if (!chip || !input) return;
  input.value = chip.textContent.trim();
  input.focus();
});

input?.addEventListener("keydown", (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
    event.preventDefault();
    form?.requestSubmit();
  }
});

render();
refreshStatus();
