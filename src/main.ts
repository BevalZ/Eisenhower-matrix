import { createApp } from "vue";
import "./style.css";

// Apply the last theme before the first paint; the saved setting is re-applied after load.
try {
  const theme = localStorage.getItem("theme");
  if (theme === "light" || theme === "dark") document.documentElement.setAttribute("data-theme", theme);
} catch {
  /* storage unavailable */
}

// The ball and agent popup have their own small entries: no task store or board in the ball,
// and the popup stays out of the main window's initial bundle budget.
// Mobile always renders the main app, even if an older config gives it another label.
const isMobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
const queryMode = new URLSearchParams(window.location.search).get("mode");
// Read the same label as getCurrentWindow() without loading the whole
// window management API on the board. The ball imports it when needed.
const runtime = window as Window & {
  __TAURI_INTERNALS__?: { metadata?: { currentWindow?: { label?: string } } };
};
const windowLabel = runtime.__TAURI_INTERNALS__?.metadata?.currentWindow?.label ?? "main";
const isBall = !isMobile && windowLabel === "floating-ball";
const isAgentPopup = !isMobile && (windowLabel === "agent-popup" || queryMode === "agent-popup");
if (isBall) {
  for (const el of [document.documentElement, document.body, document.getElementById("app")]) {
    if (el) el.style.background = "transparent";
  }
}
const loadEntry = isBall
  ? () => import("./components/FloatingBall.vue")
  : isAgentPopup
    ? () => import("./components/AgentPopup.vue")
    : () => import("./App.vue");
void loadEntry().then(({ default: component }) => createApp(component).mount("#app"));
