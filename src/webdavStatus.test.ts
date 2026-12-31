import { describe, expect, it } from "vitest";
import { webdavStatus } from "./webdavStatus";

describe("WebDAV status in settings", () => {
  it("offers a merge retry for conflicts and failures", () => {
    expect(webdavStatus("conflict")).toMatchObject({ label: "冲突", retry: true });
    expect(webdavStatus("failed")).toMatchObject({ label: "同步失败", retry: true });
  });

  it("distinguishes pending edits from a completed or first sync", () => {
    expect(webdavStatus("pending")).toMatchObject({ label: "待上传", retry: false });
    expect(webdavStatus("synced")).toMatchObject({ label: "已同步", retry: false });
    expect(webdavStatus(null).label).toBe("尚未同步");
    expect(webdavStatus(undefined)).toEqual(webdavStatus(null));
  });
});
