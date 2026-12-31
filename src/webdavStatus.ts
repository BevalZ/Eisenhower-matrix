import type { Settings } from "./types";

export function webdavStatus(status: Settings["webdav_status"]) {
  switch (status) {
    case "synced":
      return { label: "已同步", hint: "本机没有待上传的修改。", retry: false };
    case "pending":
      return { label: "待上传", hint: "本机有修改尚未上传。", retry: false };
    case "conflict":
      return { label: "冲突", hint: "无法安全写入远端。请检查强 ETag 支持，确认其他设备已停止写入再重试。", retry: true };
    case "failed":
      return { label: "同步失败", hint: "请检查网络和配置后重试。已合并的内容保留在本机。", retry: true };
    default:
      return { label: "尚未同步", hint: "首次同步会合并本机和远端数据。", retry: false };
  }
}
