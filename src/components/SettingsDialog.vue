<script setup lang="ts">
import { ref, onMounted, onBeforeUnmount, reactive, computed } from "vue";
import { invoke } from "@tauri-apps/api/core";
import AgentAccessSettings from "./AgentAccessSettings.vue";
import { buildMcpConfigSnippet } from "../agentBridge";
import { useTasks } from "../composables/useTasks";
import { useTaskMutations } from "../composables/useTaskMutations";
import { useSettingsActions } from "../composables/useSettingsActions";
import { webdavStatus } from "../webdavStatus";
import { errorText } from "../composables/useToast";
import { usePlatform } from "../composables/usePlatform";
import { useAppEvent } from "../composables/useAppEvent";
import type {
  AgentBindingsOverview,
  AgentBridgeStatus,
  AiProvider,
  AiProviderProfile,
  AutoBackupInfo,
  ClassificationResult,
  PeerSyncStatus,
  TailscaleStatus,
  UpdateInfo,
  UpdateStatus,
  WebdavConfig,
  WebdavSchedule,
} from "../types";

const emit = defineEmits<{ close: [] }>();
const dialog = ref<HTMLDialogElement | null>(null);
// 手机端没有 `tailscale` 命令，列不出其他设备，所以那边改成手动填对端地址
const { isMobile } = usePlatform();
const { settings, loadSettings } = useTasks();
const { importData } = useTaskMutations();
const {
  saveAiConfig, setTheme, exportToFile,
  saveWebdav, setWebdavAutoSync, getWebdavConfig, syncToWebdav, restoreFromWebdav,
  getTailscaleStatus, getPeerSyncStatus, savePeerSyncConfig,
  setPeerSyncListening, syncWithPeer, syncAllPeers, revealSyncSecret, setSyncAiKey,
  setDailyTriagePrompt, setDesktopNotifications, getAutoBackupInfo, openBackupDir,
} = useSettingsActions();

/** Inline status text that clears itself unless a newer message replaced it first. */
function flash(target: { value: string }, text: string, ms = 2000) {
  target.value = text;
  setTimeout(() => {
    if (target.value === text) target.value = "";
  }, ms);
}

type Tab = "general" | "data" | "sync" | "tailscale" | "agent";
const activeTab = ref<Tab>("general");

const agentBridge = ref<AgentBridgeStatus | null>(null);
const agentBindings = ref<AgentBindingsOverview | null>(null);
const agentBusy = ref(false);
const bindingBusy = ref(false);
const agentMsg = ref("");

const updateStatus = ref<UpdateStatus | null>(null);
const updateChecked = ref<UpdateInfo | null>(null);
const updateBusy = ref(false);
const updateMsg = ref("");
const backupInfo = ref<AutoBackupInfo | null>(null);
const notifyMsg = ref("");

async function toggleDesktopNotifications(enabled: boolean) {
  notifyMsg.value = "";
  try {
    if (enabled && typeof Notification !== "undefined" && Notification.permission === "default") {
      const perm = await Notification.requestPermission();
      if (perm !== "granted") {
        notifyMsg.value = "系统通知权限未授予，请在系统设置中允许通知";
      }
    }
    await setDesktopNotifications(enabled);
    if (!notifyMsg.value) {
      flash(notifyMsg, enabled ? "已开启后台截止时间桌面通知" : "已关闭系统桌面通知");
    }
  } catch (err) {
    notifyMsg.value = `保存失败: ${errorText(err)}`;
  }
}

async function doOpenBackupDir() {
  try {
    await openBackupDir();
  } catch (err) {
    dataMsg.value = `打开备份目录失败: ${errorText(err)}`;
  }
}

const mcpSnippet = computed(() => {
  const mcpPath = agentBindings.value?.mcp_script;
  if (!mcpPath) return buildMcpConfigSnippet();
  const env = agentBindings.value?.app_bin
    ? { EISENHOWER_APP_BIN: agentBindings.value.app_bin }
    : undefined;
  return JSON.stringify(
    {
      mcpServers: {
        "eisenhower-matrix": {
          command: "node",
          args: [mcpPath],
          ...(env ? { env } : {}),
        },
      },
    },
    null,
    2,
  );
});

async function refreshUpdateStatus() {
  try {
    updateStatus.value = await invoke<UpdateStatus>("get_update_status");
  } catch {
    /* optional on non-tauri preview */
  }
}

async function toggleAutoCheckUpdate(enabled: boolean) {
  try {
    await invoke("set_auto_check_update", { enabled });
    if (updateStatus.value) updateStatus.value.auto_check = enabled;
    flash(updateMsg, enabled ? "已开启自动检查（新版本将在下次启动时提示）" : "已关闭自动检查更新");
  } catch (err) {
    updateMsg.value = `保存失败: ${errorText(err)}`;
  }
}

async function checkUpdateNow() {
  updateBusy.value = true;
  updateMsg.value = "";
  try {
    const info = await invoke<UpdateInfo>("check_update_now");
    updateChecked.value = info;
    await refreshUpdateStatus();
    if (info.has_update) {
      updateMsg.value = `发现新版本 v${info.latest_version}（已缓存，下次启动也会提示）`;
    } else {
      flash(updateMsg, `当前 v${info.current_version} 已是最新版本`);
    }
  } catch (err) {
    updateMsg.value = `检查更新失败: ${errorText(err)}`;
  } finally {
    updateBusy.value = false;
  }
}

async function openReleaseUrl(url: string) {
  try {
    await invoke("open_release_url", { url });
  } catch (err) {
    updateMsg.value = errorText(err);
  }
}

async function openAgentTab() {
  activeTab.value = "agent";
  await Promise.all([refreshAgentBridge(), refreshAgentBindings()]);
}

async function refreshAgentBridge() {
  try {
    agentBridge.value = await invoke<AgentBridgeStatus>("get_agent_bridge_status");
  } catch (err) {
    agentMsg.value = `读取 Agent 状态失败: ${errorText(err)}`;
  }
}

async function refreshAgentBindings() {
  try {
    agentBindings.value = await invoke<AgentBindingsOverview>("get_agent_bindings");
  } catch (err) {
    agentMsg.value = `读取绑定状态失败: ${errorText(err)}`;
  }
}

async function bindTarget(target: string) {
  bindingBusy.value = true;
  agentMsg.value = "";
  try {
    agentBindings.value = await invoke<AgentBindingsOverview>("bind_agent_target", { target });
    flash(agentMsg, target === "all" ? "已完成 MCP 与 Skill 绑定，重启对应客户端即可生效" : "已绑定，重启对应客户端即可生效", 3200);
  } catch (err) {
    agentMsg.value = `绑定失败: ${errorText(err)}`;
  } finally {
    bindingBusy.value = false;
  }
}

async function unbindTarget(target: string) {
  bindingBusy.value = true;
  agentMsg.value = "";
  try {
    agentBindings.value = await invoke<AgentBindingsOverview>("unbind_agent_target", { target });
    flash(agentMsg, "已解除绑定");
  } catch (err) {
    agentMsg.value = `解除绑定失败: ${errorText(err)}`;
  } finally {
    bindingBusy.value = false;
  }
}

async function toggleAgentBridge() {
  if (!agentBridge.value) return;
  agentBusy.value = true;
  agentMsg.value = "";
  try {
    agentBridge.value = await invoke<AgentBridgeStatus>("set_agent_bridge_enabled", {
      enabled: !agentBridge.value.enabled,
    });
    flash(agentMsg, agentBridge.value.running ? "本地 Agent 服务已开启" : "本地 Agent 服务已关闭");
  } catch (err) {
    agentMsg.value = `切换失败: ${errorText(err)}`;
  } finally {
    agentBusy.value = false;
  }
}

async function clearReviews() {
  if (!confirm("清除本机审核结果和当前桌面小窗消息记录？已生效的任务会保留，旧审核不能重提。")) return;
  agentBusy.value = true;
  try {
    const count = await invoke<number>("clear_agent_review_history");
    flash(agentMsg, `已清除 ${count} 条审核结果`);
  } catch (err) {
    agentMsg.value = errorText(err);
  } finally {
    agentBusy.value = false;
  }
}

async function testAgentPopup() {
  try {
    await invoke("open_agent_popup", {
      payload: {
        session_id: "",
        mode: "board",
        title: "四象限 · Agent 迷你窗",
        message: "这是 Agent 迷你交互窗口预览。通过 MCP 或 CLI，Agent 可以直接带着对话提案和筛选条件弹出此窗口与你交互。",
        quadrant: null,
        task_ids: [],
        include_done: false,
        proposals: [],
        always_on_top: true,
        waiting: false,
        created_at: Date.now(),
      },
    });
  } catch (err) {
    agentMsg.value = `无法弹出小窗口: ${errorText(err)}`;
  }
}

async function copyMcpConfig() {
  try {
    await navigator.clipboard.writeText(mcpSnippet.value);
    flash(agentMsg, "已复制 MCP 配置 JSON");
  } catch {
    agentMsg.value = "无法访问剪贴板，请手动复制下方配置";
  }
}

const showKey = ref(false);
const theme = ref("light");

const webdav = reactive<WebdavConfig>({ url: "", username: "", password: "" });
const webdavHasPassword = ref(false);
const webdavSaved = ref(false);
const syncMsg = ref("");
const dataMsg = ref("");
const importFile = ref<HTMLInputElement | null>(null);
const webdavState = computed(() => webdavStatus(settings.value.webdav_status));
const schedule = reactive<WebdavSchedule>({
  enabled: false, interval_minutes: 60, on_startup: true, on_change: true,
});
const scheduleMsg = ref("");
const savingSchedule = ref(false);
const validInterval = computed(() => Number.isInteger(schedule.interval_minutes)
  && schedule.interval_minutes >= 1 && schedule.interval_minutes <= 1440);

async function saveSchedule() {
  if (savingSchedule.value || (schedule.enabled && !validInterval.value)) return;
  if (!validInterval.value) schedule.interval_minutes = settings.value.webdav_auto_sync?.interval_minutes ?? 60;
  savingSchedule.value = true;
  try {
    await setWebdavAutoSync({ ...schedule });
    flash(scheduleMsg, "自动同步设置已保存");
  } catch (err) {
    scheduleMsg.value = "保存失败 " + errorText(err);
  } finally {
    savingSchedule.value = false;
  }
}

const webdavAction = ref<"sync" | "restore" | null>(null);
const syncing = computed(() => webdavAction.value !== null);
const tailscale = ref<TailscaleStatus | null>(null);
const peerSync = ref<PeerSyncStatus | null>(null);
const peerSecret = ref("");
const peerPort = ref(47321);
// 手机端列不出设备，手动填对端 Tailscale 地址
const peerIp = ref("");
const showPeerSecret = ref(false);
const peerMsg = ref("");
const peerBusy = ref(false);

const ai = reactive<{
  provider: AiProvider;
  base_url: string;
  model: string;
  capabilities: string;
  api_key: string;
}>({
  provider: "openai",
  base_url: "",
  model: "",
  capabilities: "",
  api_key: "",
});
const aiProfiles = reactive<Record<AiProvider, AiProviderProfile>>({
  openai: { base_url: "", model: "" },
  anthropic: { base_url: "", model: "" },
  jevai: { base_url: "", model: "" },
});
const aiMsg = ref("");
const aiTesting = ref(false);

function syncAiFormFromSettings() {
  const provider: AiProvider = settings.value.ai_provider ?? "openai";
  const savedProfiles = settings.value.ai_profiles;
  for (const p of ["openai", "anthropic", "jevai"] as const) {
    const profile = savedProfiles?.[p];
    aiProfiles[p] = {
      base_url: profile?.base_url ?? (p === provider ? (settings.value.ai_base_url ?? "") : ""),
      model: profile?.model ?? (p === provider ? (settings.value.ai_model ?? "") : ""),
    };
  }
  ai.provider = provider;
  ai.base_url = aiProfiles[provider].base_url;
  ai.model = aiProfiles[provider].model;
  ai.capabilities = settings.value.ai_capabilities ?? "";
}

function switchAiProvider(next: AiProvider) {
  if (ai.provider === next) return;
  aiProfiles[ai.provider] = {
    base_url: ai.base_url,
    model: ai.model,
  };
  ai.provider = next;
  ai.base_url = aiProfiles[next].base_url;
  ai.model = aiProfiles[next].model;
  ai.api_key = "";
}

useAppEvent("settings-changed", () => {
  void loadSettings().then(syncAiFormFromSettings).catch(() => {});
});
useAppEvent("tasks-changed", () => {
  if (activeTab.value === "sync") void loadSettings().catch(() => {});
});
useAppEvent("webdav-status-changed", () => {
  // A background retry can succeed while the previous manual error is still on screen.
  if (!syncing.value) syncMsg.value = "";
});

async function saveAi() {
  aiMsg.value = "";
  try {
    await saveAiConfig({ ...ai });
    aiProfiles[ai.provider] = {
      base_url: ai.base_url.trim(),
      model: ai.model.trim(),
    };
    ai.api_key = "";
    flash(aiMsg, "已保存");
  } catch (err) {
    aiMsg.value = `保存失败: ${errorText(err)}`;
  }
}

async function testAiModel() {
  aiTesting.value = true;
  aiMsg.value = "";
  try {
    await saveAiConfig({ ...ai });
    aiProfiles[ai.provider] = {
      base_url: ai.base_url.trim(),
      model: ai.model.trim(),
    };
    ai.api_key = "";
    const res = await invoke<ClassificationResult>("classify_task", {
      description: "测试任务：明天上午发布核心服务安全补丁",
    });
    aiMsg.value = `测试通过：Q${res.quadrant}（重要性 ${res.importance_score.toFixed(1)} / 紧急性 ${res.urgency_score.toFixed(1)}）`;
  } catch (err) {
    aiMsg.value = `测试失败: ${errorText(err)}`;
  } finally {
    aiTesting.value = false;
  }
}

function useOllama() {
  switchAiProvider("openai");
  ai.base_url = "http://127.0.0.1:11434/v1";
  if (!ai.model) ai.model = "qwen3:8b";
}

onMounted(async () => {
  dialog.value?.showModal();
  await loadSettings();
  Object.assign(schedule, settings.value.webdav_auto_sync);
  theme.value = settings.value.theme || "light";
  syncAiFormFromSettings();

  try {
    const saved = await getWebdavConfig();
    webdav.url = saved.url;
    webdav.username = saved.username;
    webdavHasPassword.value = saved.has_password;
  } catch {
    /* form stays empty */
  }
  await refreshUpdateStatus();
  try {
    backupInfo.value = await getAutoBackupInfo();
  } catch {
    /* optional on non-tauri preview */
  }
});

onBeforeUnmount(() => dialog.value?.close());

// Basic Auth over plain http sends the password readable to anyone on the path.
const webdavInsecure = computed(() => {
  try {
    const u = new URL(webdav.url.trim());
    return u.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  } catch {
    return false;
  }
});

async function switchTheme(t: string) {
  theme.value = t;
  await setTheme(t);
}

async function doExport() {
  try {
    const path = await exportToFile();
    if (path) dataMsg.value = `已导出到 ${path}`;
  } catch (err) {
    dataMsg.value = `导出失败: ${errorText(err)}`;
  }
}

async function doImport(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  if (!confirm("导入会覆盖当前所有任务，确定继续？")) {
    input.value = "";
    return;
  }
  const text = await file.text();
  try {
    const count = await importData(text);
    dataMsg.value = `成功导入 ${count} 个任务`;
    setTimeout(() => {
      if (dataMsg.value.startsWith("成功导入")) dataMsg.value = "";
    }, 3000);
  } catch (err) {
    dataMsg.value = `导入失败: ${errorText(err)}`;
  }
  input.value = "";
}

async function saveWd() {
  if (!webdav.url.trim()) return;
  try {
    await saveWebdav({ ...webdav });
    Object.assign(schedule, settings.value.webdav_auto_sync);
  } catch (err) {
    syncMsg.value = `保存失败: ${errorText(err)}`;
    return;
  }
  if (webdav.password) webdavHasPassword.value = true;
  webdav.password = "";
  syncMsg.value = "";
  webdavSaved.value = true;
  setTimeout(() => (webdavSaved.value = false), 2000);
}

/** 这个开关只控制本机是否随同步数据发送 AI 密钥。 */
async function toggleAiKeySync(enabled: boolean) {
  try {
    await setSyncAiKey(enabled);
    flash(syncMsg, enabled ? "同步时将发送 API Key" : "同步时将不再发送 API Key");
  } catch (err) {
    syncMsg.value = `设置失败: ${errorText(err)}`;
  }
}

async function doSync() {
  if (syncing.value) return;
  webdavAction.value = "sync";
  syncMsg.value = "";
  try {
    const r = await syncToWebdav();
    syncMsg.value = r.message;
  } catch (e) {
    syncMsg.value = `同步失败: ${errorText(e)}`;
  } finally {
    webdavAction.value = null;
  }
}

function randomSecret() {
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function refreshTailscale() {
  peerSync.value = await getPeerSyncStatus();
  peerPort.value = peerSync.value.port || 47321;
  tailscale.value = await getTailscaleStatus();
}

// The saved secret stays in the backend until the user asks to see it; an empty input then
// means "keep the saved one", so saving the port never needs the secret typed again.
const canUsePeerSync = computed(
  () => !!peerSync.value?.secret_set || peerSecret.value.trim().length >= 8,
);

async function toggleSecret() {
  if (!peerSecret.value && peerSync.value?.secret_set) {
    try {
      peerSecret.value = await revealSyncSecret();
    } catch (err) {
      peerMsg.value = `读取已保存的密钥失败: ${errorText(err)}`;
      return;
    }
  }
  showPeerSecret.value = !showPeerSecret.value;
}

async function openTailscale() {
  activeTab.value = "tailscale";
  peerMsg.value = "";
  try {
    await refreshTailscale();
  } catch (err) {
    peerMsg.value = `读取 Tailscale 状态失败: ${errorText(err)}`;
  }
}

async function savePeer() {
  peerBusy.value = true;
  peerMsg.value = "";
  try {
    await savePeerSyncConfig(peerSecret.value.trim(), Number(peerPort.value));
    await refreshTailscale();
    // The value is saved; keep it out of the form until the user asks to see it again.
    peerSecret.value = "";
    showPeerSecret.value = false;
    flash(peerMsg, "同步配置已保存");
  } catch (err) {
    peerMsg.value = `保存失败: ${errorText(err)}`;
  } finally {
    peerBusy.value = false;
  }
}

async function togglePeerListen() {
  peerBusy.value = true;
  peerMsg.value = "";
  try {
    await savePeerSyncConfig(peerSecret.value.trim(), Number(peerPort.value));
    const addr = await setPeerSyncListening(!peerSync.value?.listening);
    await refreshTailscale();
    peerSecret.value = "";
    showPeerSecret.value = false;
    peerMsg.value = addr ? `已开始接受同步：${addr}` : "已停止接受同步";
  } catch (err) {
    peerMsg.value = `操作失败: ${errorText(err)}`;
    await refreshTailscale().catch(() => {});
  } finally {
    peerBusy.value = false;
  }
}

// The sync commands already reload the board before resolving, so don't load twice.
async function syncPeer(ip: string) {
  peerBusy.value = true;
  peerMsg.value = "";
  try {
    const result = await syncWithPeer(ip);
    peerMsg.value = result.message;
  } catch (err) {
    peerMsg.value = `同步失败: ${errorText(err)}`;
  } finally {
    peerBusy.value = false;
  }
}

async function syncPeers() {
  peerBusy.value = true;
  peerMsg.value = "";
  try {
    const result = await syncAllPeers();
    peerMsg.value = result.message;
  } catch (err) {
    peerMsg.value = `同步失败: ${errorText(err)}`;
  } finally {
    peerBusy.value = false;
  }
}

async function doRestore() {
  if (syncing.value) return;
  webdavAction.value = "restore";
  syncMsg.value = "";
  try {
    const r = await restoreFromWebdav(() =>
      confirm("「恢复」会丢弃本机所有任务，完全替换为 WebDAV 上的版本（日常同步请用「与 WebDAV 同步」）。确定继续？"),
    );
    if (r) syncMsg.value = r.message;
  } catch (e) {
    syncMsg.value = `恢复失败: ${errorText(e)}`;
  } finally {
    webdavAction.value = null;
  }
}
</script>

<template>
  <dialog ref="dialog" class="overlay" aria-labelledby="settings-title"
          @click.self="emit('close')" @cancel.prevent="emit('close')" @keydown.stop>
    <div class="dialog anim-popIn">
      <div class="dialog-head">
        <div class="head-icon">
          <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5">
            <circle cx="10" cy="10" r="3"/>
            <path d="M10 2v2M10 16v2M2 10h2M16 10h2M4.5 4.5l1.4 1.4M14.1 14.1l1.4 1.4M4.5 15.5l1.4-1.4M14.1 5.9l1.4-1.4"/>
          </svg>
        </div>
        <div>
          <h3 id="settings-title">管理设置</h3>
          <p class="head-sub">主题、数据与同步</p>
        </div>
        <button class="close-btn" aria-label="关闭" @click="emit('close')">
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
            <path d="M3 3l8 8M11 3l-8 8"/>
          </svg>
        </button>
      </div>

      <div class="tabs" role="group" aria-label="设置分类">
        <button class="tab" :aria-pressed="activeTab === 'general'" @click="activeTab = 'general'">常规</button>
        <button class="tab" :aria-pressed="activeTab === 'data'" @click="activeTab = 'data'">数据</button>
        <button class="tab" :aria-pressed="activeTab === 'sync'" @click="activeTab = 'sync'">WebDAV</button>
        <button class="tab" :aria-pressed="activeTab === 'tailscale'" @click="openTailscale">多端</button>
        <button v-if="!isMobile" class="tab" :aria-pressed="activeTab === 'agent'" @click="openAgentTab">Agent</button>
      </div>

      <div :key="activeTab" class="tab-content">
        <div v-if="activeTab === 'general'" class="pane">
          <p v-if="settings.secrets_stored_in_plaintext" class="plaintext-warn" role="alert">
            ⚠ 系统凭据库不可用，API Key 与 WebDAV 密码目前以明文保存在本机数据库中，请勿在公共电脑上使用。
          </p>
          <div class="section">
            <label class="section-label">外观主题</label>
            <div class="theme-row">
              <button class="theme-btn" :class="{ active: theme === 'light' }" @click="switchTheme('light')">
                <span class="theme-preview light-preview"></span>浅色
              </button>
              <button class="theme-btn" :class="{ active: theme === 'dark' }" @click="switchTheme('dark')">
                <span class="theme-preview dark-preview"></span>深色
              </button>
            </div>
          </div>
          <div class="section">
            <label class="section-label">AI 决策模型协议（无硬编码，支持 Agent 自然语言配置）</label>
            <div class="provider-row" role="radiogroup" aria-label="AI 服务">
              <button class="theme-btn" :class="{ active: ai.provider === 'openai' }" role="radio" :aria-checked="ai.provider === 'openai'" @click="switchAiProvider('openai')">OpenAI 兼容 / 本地端口</button>
              <button class="theme-btn" :class="{ active: ai.provider === 'anthropic' }" role="radio" :aria-checked="ai.provider === 'anthropic'" @click="switchAiProvider('anthropic')">Anthropic / Claude</button>
              <button class="theme-btn" :class="{ active: ai.provider === 'jevai' }" role="radio" :aria-checked="ai.provider === 'jevai'" @click="switchAiProvider('jevai')">SystemOne (JevAI)</button>
            </div>
            <p class="hint">你也可以直接用自然语言对 Agent 说“把四象限模型改成本地 11434 端口的 qwen3:8b”或指定任意接口、模型和偏好。</p>
          </div>
          <div class="section">
            <label class="section-label">
              {{
                ai.provider === "openai"
                  ? "OpenAI 兼容接口与模型"
                  : ai.provider === "anthropic"
                    ? "Anthropic Messages 接口与模型"
                    : "SystemOne / JevAI 接口与模型"
              }}
            </label>
            <input
              v-model="ai.base_url"
              type="text"
              :placeholder="
                ai.provider === 'openai'
                  ? '接口地址或本地端口，如 http://127.0.0.1:11434/v1、https://api.deepseek.com/v1'
                  : ai.provider === 'anthropic'
                    ? '接口地址（留空默认 https://api.anthropic.com，可填自定义代理端口）'
                    : '接口地址（留空默认 https://api.typesafe.ai/v1/systemone，可填自定义地址）'
              "
              aria-label="接口地址"
            />
            <input
              v-model="ai.model"
              type="text"
              :placeholder="
                ai.provider === 'openai'
                  ? '模型名称，如 deepseek-chat、qwen3:8b、gpt-4o-mini'
                  : ai.provider === 'anthropic'
                    ? '模型名称，如 claude-sonnet-5-5'
                    : '模型名称（留空默认 jev-latest，可自定义）'
              "
              aria-label="模型名称"
            />
            <div class="key-row">
              <input
                v-model="ai.api_key"
                :type="showKey ? 'text' : 'password'"
                :placeholder="
                  (ai.provider === 'openai' && settings.openai_key_configured) ||
                  (ai.provider === 'anthropic' && settings.anthropic_key_configured) ||
                  (ai.provider === 'jevai' && settings.jevai_key_configured)
                    ? '已保存 Key（留空则不修改）'
                    : 'API Key（本地模型可留空；保存在系统凭据管理器）'
                "
                aria-label="API Key"
              />
              <button class="btn btn-ghost btn-sm" @click="showKey = !showKey">{{ showKey ? "隐藏" : "显示" }}</button>
            </div>
            <textarea
              v-model="ai.capabilities"
              rows="2"
              class="cap-input"
              placeholder="模型功能与决策偏好说明（可选自然语言，如：偏向研发与核心交付，琐事与例会倾向 Q3/Q4）"
              aria-label="模型功能与决策偏好"
            ></textarea>
            <p class="hint">
              支持 DeepSeek、Qwen、OpenAI、Claude、OpenRouter、vLLM、LM Studio 及任意本地端口服务。
              <button class="link-btn" @click="useOllama">填入本机 Ollama (11434)</button>
            </p>
            <div class="status" :class="settings.api_key_configured ? 'ok' : 'warn'">
              <span class="dot"></span>{{ settings.api_key_configured ? "当前决策模型已就绪" : "尚未完整配置当前决策模型" }}
            </div>
            <div class="sync-row">
              <button
                class="btn btn-primary btn-sm"
                :disabled="(ai.provider === 'openai' && (!ai.base_url.trim() || !ai.model.trim())) || (ai.provider === 'anthropic' && !ai.model.trim())"
                @click="saveAi"
              >
                保存配置
              </button>
              <button
                class="btn btn-ghost btn-sm"
                :disabled="aiTesting || (ai.provider === 'openai' && (!ai.base_url.trim() || !ai.model.trim())) || (ai.provider === 'anthropic' && !ai.model.trim())"
                @click="testAiModel"
              >
                {{ aiTesting ? "测试中…" : "测试决策模型" }}
              </button>
              <span v-if="aiMsg" class="hint">{{ aiMsg }}</span>
            </div>
          </div>

          <div class="section">
            <label class="section-label">提醒与聚焦</label>
            <label class="save-opt">
              <input
                type="checkbox"
                :checked="settings.daily_triage_prompt !== false"
                @change="setDailyTriagePrompt(($event.target as HTMLInputElement).checked)"
              />
              每日首次打开时，若有临近截止或逾期任务则轻提醒进入「今日聚焦」
            </label>
            <label class="save-opt">
              <input
                type="checkbox"
                :checked="settings.desktop_notifications !== false"
                @change="toggleDesktopNotifications(($event.target as HTMLInputElement).checked)"
              />
              窗口在后台时，对 1 小时内截止或已逾期的任务发送系统桌面通知
            </label>
            <p v-if="notifyMsg" class="hint">{{ notifyMsg }}</p>
          </div>
          <div class="section">
            <label class="section-label">自动更新</label>
            <p class="hint">
              当前版本：<code>v{{ updateStatus?.current_version || "..." }}</code> · 官方发布页：
              <button
                class="link-btn"
                @click="openReleaseUrl(updateStatus?.release_page_url || 'https://github.com/BevalZ/Eisenhower-matrix/releases/latest')"
              >
                GitHub Releases
              </button>
            </p>
            <label class="save-opt">
              <input
                type="checkbox"
                :checked="updateStatus?.auto_check !== false"
                @change="toggleAutoCheckUpdate(($event.target as HTMLInputElement).checked)"
              />
              后台自动检查新版本，并在下一次启动时提醒
            </label>
            <div class="sync-row">
              <button class="btn btn-ghost btn-sm" :disabled="updateBusy" @click="checkUpdateNow">
                {{ updateBusy ? "检查中…" : "立即检查更新" }}
              </button>
              <button
                v-if="(updateChecked || updateStatus?.pending)?.has_update"
                class="btn btn-primary btn-sm"
                @click="openReleaseUrl((updateChecked || updateStatus?.pending)?.download_url || (updateChecked || updateStatus?.pending)?.release_url || 'https://github.com/BevalZ/Eisenhower-matrix/releases/latest')"
              >
                下载 v{{ (updateChecked || updateStatus?.pending)?.latest_version }}
              </button>
            </div>
            <p v-if="updateMsg" class="hint">{{ updateMsg }}</p>
          </div>
        </div>

        <div v-else-if="activeTab === 'data'" class="pane">
          <div class="section">
            <label class="section-label">每日自动快照</label>
            <p class="hint">
              每次启动应用时自动保存一份本地 JSON 快照，滚动保留最近 7 天，防止误操作或同步冲突丢数据。
            </p>
            <p v-if="backupInfo" class="hint">
              已保留 <strong>{{ backupInfo.count }}</strong> 份快照
              <template v-if="backupInfo.latest"> · 最新：<code>{{ backupInfo.latest }}</code></template>
            </p>
            <button class="btn btn-ghost btn-sm" @click="doOpenBackupDir">打开快照目录</button>
          </div>
          <div class="section">
            <label class="section-label">导出备份</label>
            <p class="hint">将所有任务导出为 JSON 文件，可用于备份或迁移。</p>
            <button class="btn btn-primary" @click="doExport">导出 JSON</button>
          </div>
          <div class="section">
            <label class="section-label">导入恢复</label>
            <p class="hint">从 JSON 备份文件恢复任务（将覆盖当前所有数据）。</p>
            <input ref="importFile" type="file" accept=".json" @change="doImport" hidden />
            <button type="button" class="btn btn-ghost import-btn" @click="importFile?.click()">选择文件导入</button>
            <p v-if="dataMsg" class="sync-msg">{{ dataMsg }}</p>
          </div>
        </div>

        <div v-else-if="activeTab === 'sync'" class="pane">
          <div class="section">
            <label class="section-label">WebDAV 服务器配置</label>
            <input v-model="webdav.url" type="text" placeholder="https://dav.example.com/eisenhower/backup.json" aria-label="WebDAV 地址" />
            <input v-model="webdav.username" type="text" placeholder="用户名" aria-label="用户名" />
            <input
              v-model="webdav.password"
              type="password"
              :placeholder="webdavHasPassword ? '已保存密码（留空则不修改）' : '密码'"
              aria-label="密码"
            />
            <p v-if="webdavInsecure" class="hint warn-text">⚠ 这是 http 地址，密码会以明文传输。建议改用 https。</p>
            <div class="status" :class="settings.webdav_configured ? 'ok' : 'warn'">
              <span class="dot"></span>{{ settings.webdav_configured ? "WebDAV 已配置" : "未配置 WebDAV" }}
            </div>
            <button class="btn btn-primary btn-sm" :disabled="syncing || !webdav.url.trim() || webdavSaved" @click="saveWd">
              {{ webdavSaved ? "已保存 ✓" : "保存配置" }}
            </button>
          </div>
          <div class="section">
            <label class="section-label">同步操作</label>
            <div v-if="settings.webdav_configured" role="status">
              <strong :class="{ 'warn-text': webdavState.retry }">{{ webdavState.label }}</strong>
              <p class="hint">{{ webdavState.hint }}</p>
              <p v-if="settings.webdav_last_success_at" class="hint">
                本机上次同步成功时间 {{ new Date(settings.webdav_last_success_at).toLocaleString("zh-CN") }}
              </p>
            </div>
            <div class="sync-row">
              <button class="btn" :class="webdavState.retry ? 'btn-primary' : 'btn-ghost'"
                      :disabled="syncing || !settings.webdav_configured" @click="doSync">
                {{ webdavAction === "sync" ? "同步中…" : webdavState.retry ? "重试同步" : "⇅ 与 WebDAV 同步" }}
              </button>
              <button class="btn btn-ghost" :disabled="syncing || !settings.webdav_configured" @click="doRestore">
                {{ webdavAction === "restore" ? "恢复中…" : "↓ 用 WebDAV 覆盖本机" }}
              </button>
            </div>
            <label class="save-opt">
              <input
                type="checkbox"
                :checked="settings.sync_ai_key !== false"
                @change="toggleAiKeySync(($event.target as HTMLInputElement).checked)"
              />
              同步时发送当前 AI 服务的 API Key
            </label>
            <p class="hint">
              适用于 WebDAV 和多端同步。开启后，API Key 会以<b>明文</b>写入 WebDAV 文件。
              关闭后仍会同步模型和接口地址，已上传的密钥不会自动删除。
            </p>
            <p v-if="syncMsg" class="sync-msg" role="status">{{ syncMsg }}</p>
          </div>
          <div v-if="settings.webdav_configured" class="section">
            <label class="save-opt">
              <input v-model="schedule.enabled" type="checkbox" />
              在本机自动同步 WebDAV
            </label>
            <p class="hint">应用运行时使用已保存的服务器配置。更换地址或账号后需重新开启。</p>
            <template v-if="schedule.enabled">
              <label for="webdav-interval" class="section-label">同步间隔（分钟）</label>
              <input id="webdav-interval" v-model.number="schedule.interval_minutes"
                     type="number" min="1" max="1440" step="1" :aria-invalid="!validInterval" />
              <p v-if="!validInterval" class="hint warn-text">请输入 1 至 1440 的整数。</p>
              <label class="save-opt"><input v-model="schedule.on_startup" type="checkbox" />启动时同步</label>
              <label class="save-opt"><input v-model="schedule.on_change" type="checkbox" />本机修改停止约 5 至 7 秒后同步</label>
              <p v-if="settings.sync_ai_key !== false" class="hint warn-text">当前已开启同步 AI 密钥。自动同步也会按此设置发送。</p>
            </template>
            <button class="btn btn-primary btn-sm" :disabled="savingSchedule || syncing || (schedule.enabled && !validInterval)" @click="saveSchedule">
              保存自动同步设置
            </button>
            <p v-if="scheduleMsg" class="hint" role="status">{{ scheduleMsg }}</p>
          </div>
        </div>

        <div v-else-if="activeTab === 'tailscale'" class="pane">
          <div class="section">
            <label class="section-label">Tailscale 同步</label>
            <p class="hint">两端登录同一个 tailnet，填写相同密钥和端口，并都点击「开始接受同步」。之后大约每 45 秒自动对齐，也可以手动同步。任务按修改时间合并，不会整库覆盖。系统时间需要大致准确。</p>
            <div class="status" role="status" :class="tailscale?.running ? 'ok' : 'warn'">
              <span class="dot"></span>
              <span v-if="tailscale?.running">本机 {{ tailscale.hostname }} · {{ tailscale.ip }}</span>
              <span v-else>{{ tailscale?.message || "尚未检查 Tailscale" }}</span>
            </div>
            <button class="btn btn-ghost btn-sm" :disabled="peerBusy" @click="refreshTailscale">刷新设备</button>
          </div>
          <div class="section">
            <label class="section-label">同步密钥与端口</label>
            <div class="key-row">
              <input
                v-model="peerSecret"
                :type="showPeerSecret ? 'text' : 'password'"
                :placeholder="peerSync?.secret_set ? '已保存密钥（留空则不修改）' : '两端相同的密钥'"
              />
              <button class="btn btn-ghost btn-sm" title="显示已保存的密钥，或切换明文显示" @click="toggleSecret">显示</button>
              <button class="btn btn-ghost btn-sm" @click="peerSecret = randomSecret()">生成</button>
            </div>
            <input v-model.number="peerPort" type="number" min="1024" max="65535" placeholder="47321" />
            <p class="hint">默认端口 47321。Tailscale ACL 需要允许设备之间访问这个 TCP 端口。</p>
            <p class="hint">密钥只保存在本机，输入框留空表示继续使用已保存的密钥；点「显示」可以读出当前密钥，方便填到另一台设备。</p>
            <div class="sync-row">
              <button class="btn btn-primary btn-sm" :disabled="peerBusy || !canUsePeerSync" @click="savePeer">保存</button>
              <button class="btn btn-ghost btn-sm" :disabled="peerBusy || !canUsePeerSync" @click="togglePeerListen">
                {{ peerSync?.listening ? "停止接受同步" : "开始接受同步" }}
              </button>
            </div>
            <p v-if="peerSync?.listening" class="hint">正在监听 {{ peerSync.address }}，并自动同步在线设备。</p>
            <p v-if="peerSync?.last_error" class="hint">{{ peerSync.last_error }}</p>
          </div>
          <div class="section">
            <label class="section-label">在线设备</label>
            <p class="hint">第一次同步前，历史任务会各自生成 uid。如果两边本来就有任务，可能出现重复，删掉多余的即可。也可以先用 JSON 把一台设备的数据导入另一台。</p>
            <!-- 手机端列不出设备：手动填对端 Tailscale 地址 -->
            <template v-if="isMobile">
              <p class="hint">手机端无法自动列出设备，请在上方设备状态里查看本机地址，并在这里填写对方的 Tailscale 地址（100.x.y.z）。</p>
              <div class="key-row">
                <input v-model="peerIp" type="text" placeholder="对方 Tailscale 地址，如 100.64.0.5" aria-label="对方 Tailscale 地址" />
                <button class="btn btn-primary btn-sm" :disabled="peerBusy || !peerIp.trim()" @click="syncPeer(peerIp.trim())">同步</button>
              </div>
            </template>
            <template v-else>
              <div v-if="!tailscale?.peers.length" class="hint">没有发现其他 Tailscale 设备。</div>
              <div v-else class="peer-list">
                <div v-for="peer in tailscale.peers" :key="peer.ip" class="peer">
                  <div>
                    <div class="peer-name">{{ peer.hostname }}</div>
                    <div class="peer-meta">{{ peer.ip }} · {{ peer.os || "未知系统" }} · {{ peer.online ? "在线" : "离线" }}</div>
                  </div>
                  <button class="btn btn-ghost btn-sm" :disabled="peerBusy || !peer.online" @click="syncPeer(peer.ip)">同步</button>
                </div>
              </div>
              <button class="btn btn-primary btn-sm" :disabled="peerBusy || !tailscale?.peers.some((peer) => peer.online)" @click="syncPeers">
                {{ peerBusy ? "同步中…" : "同步所有在线设备" }}
              </button>
            </template>
          </div>
          <p v-if="peerMsg" class="sync-msg peer-msg">{{ peerMsg }}</p>
        </div>

        <div v-if="activeTab === 'agent'" class="pane">
          <div class="section">
            <label class="section-label">本地 Agent Bridge</label>
            <p class="hint">
              仅监听本机回环地址（127.0.0.1）并使用随机 Bearer Token 鉴权，供 Claude Code、Cursor 等 Agent 通过 MCP / CLI 读写四象限数据并直接弹出交互小窗口。
            </p>
            <div class="sync-row">
              <button class="btn btn-primary btn-sm" :disabled="agentBusy" @click="toggleAgentBridge">
                {{ agentBridge?.running ? "停止本地服务" : "启动本地服务" }}
              </button>
              <button class="btn btn-ghost btn-sm" @click="testAgentPopup">弹出迷你交互窗</button>
              <button class="btn btn-ghost btn-sm" @click="refreshAgentBridge">刷新状态</button>
            </div>
            <p v-if="agentBridge?.running" class="hint">
              运行中：<code>{{ agentBridge.url }}</code><br />
              发现文件：<code>{{ agentBridge.discovery_path }}</code>
            </p>
            <p v-else class="hint">当前未监听（桌面版默认开启，无桌面端时 MCP 也会自动回退到本地 SQLite + 独立弹窗）。</p>
            <p v-if="agentBridge?.last_error" class="hint">{{ agentBridge.last_error }}</p>
          </div>

          <div class="section">
            <AgentAccessSettings />
          </div>
          <div class="section">
            <label class="section-label">审核结果</label>
            <p class="hint">本机保留最近 30 天的操作结果和编号，方便中断后核对。结果摘要不含任务正文和附言，不参与同步。</p>
            <button class="btn btn-ghost btn-sm" :disabled="agentBusy" @click="clearReviews">清除审核结果</button>
          </div>

          <div class="section">
            <label class="section-label">一键绑定到 MCP 与 Skill（全局复用）</label>
            <p class="hint">
              自动将本软件内置的 MCP Server（含当前可执行文件路径）与标准 Skill（<code>SKILL.md</code>）写入已安装的 Agent 宿主配置，之后在任意会话/目录都可直接调用四象限与迷你交互窗。
            </p>
            <div class="sync-row">
              <button class="btn btn-primary btn-sm" :disabled="bindingBusy" @click="bindTarget('all')">
                {{ bindingBusy ? "处理中…" : "一键绑定全部（MCP + Skill）" }}
              </button>
              <button class="btn btn-ghost btn-sm" :disabled="bindingBusy" @click="refreshAgentBindings">刷新绑定</button>
            </div>
            <div v-if="agentBindings?.targets.length" class="peer-list">
              <div v-for="item in agentBindings.targets" :key="item.id" class="peer">
                <div class="bind-info">
                  <div class="peer-name">
                    {{ item.label }}
                    <span class="bind-tag" :class="item.bound ? 'bound' : ''">{{ item.bound ? "已绑定" : "未绑定" }}</span>
                    <span class="bind-kind">{{ item.kind.toUpperCase() }}</span>
                  </div>
                  <div class="peer-meta">{{ item.path }}</div>
                </div>
                <button
                  v-if="item.bound"
                  class="btn btn-ghost btn-sm"
                  :disabled="bindingBusy"
                  @click="unbindTarget(item.id)"
                >
                  解绑
                </button>
                <button
                  v-else
                  class="btn btn-primary btn-sm"
                  :disabled="bindingBusy"
                  @click="bindTarget(item.id)"
                >
                  绑定
                </button>
              </div>
            </div>
            <p v-if="agentBindings?.mcp_script" class="hint">
              已释放 MCP：<code>{{ agentBindings.mcp_script }}</code><br />
              已释放 Skill：<code>{{ agentBindings.skill_source }}</code>
            </p>
          </div>

          <div class="section">
            <label class="section-label">手动 MCP 接入配置（JSON 片段）</label>
            <p class="hint">如需手动接入其他支持 MCP 的客户端，可直接复制以下配置：</p>
            <pre class="code-box">{{ mcpSnippet }}</pre>
            <div class="sync-row">
              <button class="btn btn-ghost btn-sm" @click="copyMcpConfig">复制 MCP 配置</button>
              <span v-if="agentMsg" class="hint">{{ agentMsg }}</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  </dialog>
</template>

<style scoped>
.overlay {
  position: fixed;
  inset: 0;
  width: 100%;
  height: 100%;
  max-width: none;
  max-height: none;
  border: 0;
  color: inherit;
  background: transparent;
}
.overlay[open] {
  display: flex;
  align-items: center;
  justify-content: center;
}
.overlay::backdrop {
  background: rgba(0, 0, 0, 0.45);
  backdrop-filter: blur(4px);
}
.dialog {
  width: 560px;
  max-height: 85vh;
  background: var(--surface);
  border-radius: var(--radius-lg);
  display: flex;
  flex-direction: column;
  box-shadow: var(--shadow-lg);
  overflow: hidden;
}
.dialog-head {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 20px 24px 16px;
}
.head-icon {
  width: 36px;
  height: 36px;
  background: var(--primary-light);
  border-radius: var(--radius);
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--primary);
}
h3 { font-size: 16px; font-weight: 700; }
.head-sub { font-size: 12px; color: var(--text-muted); margin-top: 2px; }
.close-btn {
  margin-left: auto;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: var(--radius-sm);
  color: var(--text-muted);
}
.close-btn:hover { background: var(--surface-2); color: var(--text); }
.tabs {
  display: flex;
  flex-shrink: 0;
  gap: 2px;
  margin: 0 24px;
  padding: 2px;
  overflow-x: auto;
  background: rgba(0, 0, 0, 0.045);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
}
.tab {
  flex: 1 0 0;
  min-height: 32px;
  padding: 4px 9px;
  white-space: nowrap;
  border-radius: 4px;
  font-size: 13px;
  color: var(--text-secondary);
  transition: background-color var(--dur-fast) var(--ease), color var(--dur-fast) var(--ease);
}
.tab:hover { color: var(--text); }
.tab[aria-pressed="true"] {
  background: var(--surface);
  color: var(--text);
  box-shadow: var(--shadow-sm), 0 0 0 1px var(--border);
}
.tab:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: -2px;
}
[data-theme="dark"] .tabs { background: rgba(0, 0, 0, 0.18); }
[data-theme="dark"] .tab[aria-pressed="true"] { background: var(--surface-2); }
@media (forced-colors: active) {
  .tab[aria-pressed="true"] { text-decoration: underline; }
}
@media (max-width: 420px) {
  .tab { padding-inline: 4px; }
}
.tab-content {
  flex: 1;
  overflow-y: auto;
  padding: 20px 24px;
}
.code-box {
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: 10px 12px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11.5px;
  line-height: 1.5;
  overflow-x: auto;
  color: var(--text);
}
.pane { display: flex; flex-direction: column; gap: 20px; }
.section { display: flex; flex-direction: column; gap: 8px; }
.section-label { font-size: 13px; font-weight: 600; color: var(--text-secondary); }
.theme-row { display: flex; gap: 10px; }
.provider-row { display: flex; gap: 8px; }
.provider-row .theme-btn {
  flex: auto;
  justify-content: center;
  padding: 8px 12px;
  line-height: 20px;
  border-radius: var(--radius-sm);
}
@media (max-width: 560px) {
  .provider-row { flex-direction: column; }
}
.theme-btn {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 16px;
  border: 1.5px solid var(--border);
  border-radius: var(--radius);
  font-size: 13px;
  color: var(--text);
  transition: all var(--dur-fast) var(--ease);
}
.theme-btn:hover { border-color: var(--text-muted); }
.theme-btn.active {
  border-color: var(--primary);
  background: var(--primary-light);
  color: var(--primary);
}
.theme-preview {
  width: 24px;
  height: 16px;
  border-radius: 4px;
  border: 1px solid var(--border);
}
.light-preview { background: #fff; }
.dark-preview { background: #252830; }
.key-row { display: flex; gap: 8px; }
.hint, .sync-msg { overflow-wrap: anywhere; }
.hint {
  font-size: 12px;
  color: color-mix(in srgb, var(--text-muted) 35%, var(--text-secondary));
  line-height: 1.5;
}
.plaintext-warn {
  font-size: 12px;
  line-height: 1.6;
  color: color-mix(in srgb, var(--danger) 60%, var(--text));
  background: var(--danger-light);
  border-radius: var(--radius-sm);
  padding: 9px 11px;
}
.hint a { color: var(--primary); text-decoration: none; }
.hint a:hover { text-decoration: underline; }
.link-btn { color: var(--primary); padding: 0; font-size: inherit; }
.link-btn:hover { text-decoration: underline; }
.status {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  padding: 7px 10px;
  border-radius: var(--radius-sm);
}
.status .dot { width: 6px; height: 6px; border-radius: 50%; }
.status.ok {
  background: var(--success-light);
  color: color-mix(in srgb, var(--success) 52%, var(--text));
}
.status.ok .dot { background: var(--success); }
.status.warn { background: var(--warning-light); }
.status.warn, .warn-text { color: color-mix(in srgb, var(--warning) 54%, var(--text)); }
.status.warn .dot { background: var(--warning); }
.import-btn { width: fit-content; scroll-margin-block: 8px; }
.import-btn:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
.sync-row { display: flex; gap: 8px; flex-wrap: wrap; }
.sync-msg {
  font-size: 12px;
  color: var(--primary);
  padding: 8px 10px;
  background: var(--primary-light);
  border-radius: var(--radius-sm);
  white-space: pre-wrap;
}
.peer-list { display: flex; flex-direction: column; gap: 8px; }
.peer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border: 1px solid var(--border-light);
  border-radius: var(--radius-sm);
}
.peer-name { font-size: 13px; font-weight: 600; display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.peer-meta { font-size: 11px; color: var(--text-muted); word-break: break-all; }
.cap-input {
  width: 100%;
  resize: vertical;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface);
  color: var(--text);
  font-family: inherit;
  font-size: 12.5px;
  line-height: 1.45;
}
.bind-info { min-width: 0; flex: 1; }
.bind-tag {
  font-size: 10.5px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--surface-2);
  color: var(--text-muted);
}
.bind-tag.bound {
  background: var(--success-light);
  color: var(--success);
}
.bind-kind {
  font-size: 10px;
  font-weight: 600;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--primary-light);
  color: var(--primary);
}
/* 复选框行 */
.save-opt {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  color: var(--text-secondary);
  cursor: pointer;
}
.save-opt input {
  accent-color: var(--primary);
}
</style>
