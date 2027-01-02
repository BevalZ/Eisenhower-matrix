import { invoke } from "@tauri-apps/api/core";
import type {
  AiConfig,
  AutoBackupInfo,
  PeerSyncStatus,
  SyncResult,
  TailscaleStatus,
  WebdavConfig,
  WebdavInfo,
  WebdavSchedule,
} from "../types";
import { useTasks } from "./useTasks";

export function useSettingsActions() {
  const { loadSettings, applyTheme, reloadTasksFully } = useTasks();

  async function saveAiConfig(config: AiConfig) {
    await invoke("save_ai_config", { config });
    await loadSettings();
  }

  async function setSyncAiKey(enabled: boolean) {
    await invoke("set_sync_ai_key", { enabled });
    await loadSettings();
  }

  async function setDailyTriagePrompt(enabled: boolean) {
    await invoke("set_daily_triage_prompt", { enabled });
    await loadSettings();
  }

  async function setDesktopNotifications(enabled: boolean) {
    await invoke("set_desktop_notifications", { enabled });
    await loadSettings();
  }

  async function getAutoBackupInfo(): Promise<AutoBackupInfo> {
    return await invoke<AutoBackupInfo>("get_auto_backup_info");
  }

  async function openBackupDir(): Promise<void> {
    await invoke("open_backup_dir");
  }

  async function setTheme(theme: string) {
    await invoke("set_theme", { theme });
    applyTheme(theme);
  }

  async function exportToFile(): Promise<string | null> {
    return await invoke<string | null>("export_to_file");
  }

  async function saveWebdav(config: WebdavConfig) {
    await invoke("save_webdav", { config });
    await loadSettings();
  }

  async function getWebdavConfig(): Promise<WebdavInfo> {
    return await invoke<WebdavInfo>("get_webdav_config");
  }

  async function setWebdavAutoSync(schedule: WebdavSchedule) {
    await invoke("set_webdav_auto_sync", { schedule });
    await loadSettings();
  }

  async function syncToWebdav(): Promise<SyncResult> {
    const result = await invoke<SyncResult>("sync_to_webdav").catch(async (error) => {
      // A failed upload can follow a committed download. Show the merged board
      // and keep the original sync error even if a refresh also fails.
      await Promise.allSettled([reloadTasksFully(), loadSettings()]);
      throw error;
    });
    await Promise.all([reloadTasksFully(), loadSettings()]);
    return result;
  }

  async function restoreFromWebdav(confirmRestore: () => boolean): Promise<SyncResult | null> {
    const expectedVersion = await invoke<string>("webdav_restore_version");
    if (!confirmRestore()) return null;
    const result = await invoke<SyncResult>("restore_from_webdav", { expectedVersion });
    await Promise.all([reloadTasksFully(), loadSettings()]);
    return result;
  }

  async function getTailscaleStatus(): Promise<TailscaleStatus> {
    return await invoke<TailscaleStatus>("tailscale_status");
  }

  async function getPeerSyncStatus(): Promise<PeerSyncStatus> {
    return await invoke<PeerSyncStatus>("peer_sync_status");
  }

  async function savePeerSyncConfig(secret: string, port: number) {
    await invoke("save_peer_sync", { config: { secret, port } });
  }

  async function revealSyncSecret(): Promise<string> {
    return await invoke<string>("reveal_sync_secret");
  }

  async function setPeerSyncListening(enabled: boolean): Promise<string> {
    return await invoke<string>("set_peer_sync_listening", { enabled });
  }

  async function syncWithPeer(ip: string): Promise<SyncResult> {
    const result = await invoke<SyncResult>("sync_with_peer", { ip });
    await Promise.all([reloadTasksFully(), loadSettings()]);
    return result;
  }

  async function syncAllPeers(): Promise<SyncResult> {
    const result = await invoke<SyncResult>("sync_all_peers");
    await Promise.all([reloadTasksFully(), loadSettings()]);
    return result;
  }

  return {
    saveAiConfig,
    setSyncAiKey,
    setDailyTriagePrompt,
    setDesktopNotifications,
    getAutoBackupInfo,
    openBackupDir,
    setTheme,
    exportToFile,
    saveWebdav,
    setWebdavAutoSync,
    getWebdavConfig,
    syncToWebdav,
    restoreFromWebdav,
    getTailscaleStatus,
    getPeerSyncStatus,
    savePeerSyncConfig,
    revealSyncSecret,
    setPeerSyncListening,
    syncWithPeer,
    syncAllPeers,
  };
}
