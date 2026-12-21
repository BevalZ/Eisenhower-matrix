<script setup lang="ts">
import { computed, ref } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { errorText } from "../composables/useToast";
import type { UpdateInfo } from "../types";

const props = defineProps<{ update: UpdateInfo }>();
const emit = defineEmits<{ close: [] }>();

const busy = ref(false);
const errMsg = ref("");

const publishedDate = computed(() => {
  if (!props.update.published_at) return "";
  const d = new Date(props.update.published_at);
  return Number.isNaN(d.getTime()) ? props.update.published_at : d.toLocaleDateString("zh-CN");
});

async function openUrl(url: string) {
  errMsg.value = "";
  try {
    await invoke("open_release_url", { url });
  } catch (err) {
    errMsg.value = errorText(err);
  }
}

async function dismissThisVersion() {
  busy.value = true;
  errMsg.value = "";
  try {
    await invoke("dismiss_update", { version: props.update.latest_version });
    emit("close");
  } catch (err) {
    errMsg.value = errorText(err);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="overlay" @click.self="emit('close')">
    <div class="modal" role="dialog" aria-modal="true" aria-labelledby="update-title">
      <div class="head">
        <div class="badge">新版本可用</div>
        <h3 id="update-title">
          发现新版本 v{{ update.latest_version }}
        </h3>
        <p class="sub">
          当前版本 v{{ update.current_version }}
          <span v-if="publishedDate"> · 发布于 {{ publishedDate }}</span>
        </p>
      </div>

      <div class="body">
        <div v-if="update.notes" class="notes">{{ update.notes }}</div>
        <p v-else class="hint">官方发布页已提供新版本安装包，可点击下方按钮直接下载。</p>
        <p v-if="update.asset_name" class="asset-hint">
          匹配安装包：<code>{{ update.asset_name }}</code>
        </p>
        <p v-if="errMsg" class="err-msg">{{ errMsg }}</p>
      </div>

      <div class="foot">
        <button class="btn btn-ghost btn-sm" :disabled="busy" @click="dismissThisVersion">
          忽略此版本
        </button>
        <div class="foot-right">
          <button class="btn btn-ghost btn-sm" @click="emit('close')">下次再提醒</button>
          <button
            v-if="update.download_url && update.download_url !== update.release_url"
            class="btn btn-ghost btn-sm"
            @click="openUrl(update.release_url)"
          >
            打开发布页
          </button>
          <button
            class="btn btn-primary btn-sm"
            @click="openUrl(update.download_url || update.release_url)"
          >
            {{ update.download_url && update.download_url !== update.release_url ? "立即下载" : "前往发布页" }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.45);
  backdrop-filter: blur(4px);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 120;
  padding: 16px;
}
.modal {
  width: 460px;
  max-width: 100%;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-lg);
  overflow: hidden;
  display: flex;
  flex-direction: column;
}
.head {
  padding: 20px 22px 12px;
}
.badge {
  display: inline-block;
  font-size: 11px;
  font-weight: 600;
  color: var(--primary);
  background: var(--primary-light);
  padding: 2px 8px;
  border-radius: 999px;
  margin-bottom: 8px;
}
h3 {
  font-size: 17px;
  font-weight: 700;
  color: var(--text);
}
.sub {
  margin-top: 4px;
  font-size: 12.5px;
  color: var(--text-muted);
}
.body {
  padding: 0 22px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.notes {
  max-height: 220px;
  overflow-y: auto;
  white-space: pre-wrap;
  word-break: break-word;
  background: var(--surface-2);
  border: 1px solid var(--border-light);
  border-radius: var(--radius);
  padding: 10px 12px;
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--text-secondary);
}
.hint,
.asset-hint {
  font-size: 12px;
  color: var(--text-muted);
}
.err-msg {
  font-size: 12px;
  color: var(--q1);
}
.foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 12px 22px 16px;
  border-top: 1px solid var(--border-light);
  flex-wrap: wrap;
}
.foot-right {
  display: flex;
  align-items: center;
  gap: 8px;
}
</style>
