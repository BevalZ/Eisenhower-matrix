// Optional browser checks. Run with Playwright and its Chromium installed.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { EisenhowerBridgeClient } from "../agent/bridge-client.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");

async function setup(t) {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const client = new EisenhowerBridgeClient({ dbPath: ":memory:", preferStandalone: true });
  t.after(() => client.close());
  await client.ensureConnected();
  const app = client.standalone;
  app.distDir = mkdtempSync(join(tmpdir(), "matrix-popup-"));
  t.after(() => rmSync(app.distDir, { recursive: true, force: true }));
  const page = await browser.newPage({ viewport: { width: 320, height: 568 }, locale: "zh-CN" });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));

  async function open(body) {
    const { session_id } = await client.call("/v1/popup", { method: "POST", body: { ...body, no_browser: true } });
    // Keep the private browser URL out of test reports, including on timeout.
    await page.goto(app.popupUrl()).catch(() => { throw new Error("独立小窗加载失败"); });
    await page.locator("#cancel:enabled").waitFor();
    return async () => {
      await page.locator("#list .feedback.ok").waitFor();
      return app.submissions.get(session_id);
    };
  }
  async function checkLayout() {
    const fits = await page.evaluate(() => {
      const containers = document.querySelectorAll("main, header, footer, .mode-bar, .mini-card, .proposal-card, #preview");
      return document.documentElement.scrollWidth === innerWidth &&
        [...containers].every(e => e.scrollWidth <= e.clientWidth + 1) &&
        document.querySelector("footer").getBoundingClientRect().bottom <= innerHeight;
    });
    assert.ok(fits);
  }
  return { page, db: app.db, open, checkLayout };
}

test("pick retains Agent ordering, notes and literal titles across bulk selection and theme changes", async t => {
  const { db, page, open, checkLayout } = await setup(t);
  db.executeBatchOps([
    { action: "create", title: "确认名单", quadrant: 1, ref: "list" },
    { action: "create", title: "发邀请", quadrant: 2, depends_on_ids: ["@list"] },
    { action: "create", title: "核对 <b>时间</b>", quadrant: 3 },
    { action: "create", title: "旧模板", quadrant: 4 },
  ]);
  const result = await open({ mode: "pick", task_ids: [3, 2], task_notes: { 2: "先确认名单" } });
  const list = page.locator("#list");
  assert.match(await list.innerText(), /核对 <b>时间<\/b>[\s\S]*先确认名单[\s\S]*等待 #1/);
  for (const colorScheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme });
    await page.locator("html[data-theme=" + colorScheme + "]").waitFor();
    const colors = await page.locator(".q-tag").evaluateAll(tags => tags.map(el => getComputedStyle(el).color));
    assert.equal(new Set(colors).size, 4);
    await checkLayout();
  }
  await page.getByText("全选", { exact: true }).click();
  assert.equal(await list.locator(":checked").count(), 4);
  await page.getByText("全不选", { exact: true }).click();
  await list.locator('input[data-t="2"]').check();
  await list.locator('input[data-t="3"]').check();
  const note = page.getByRole("textbox");
  await note.fill("确认后再发");
  await note.press("Control+Enter");
  const reply = await result();
  assert.deepEqual(reply.selected_task_ids, [3, 2]);
  assert.equal(reply.note, "确认后再发");
  assert.equal(db.getTasks().length, 4);
});

test("a changed selection discards a partial preview and checks missing prerequisites before writing", async t => {
  const { db, page, open, checkLayout } = await setup(t);
  const proposals = Array.from({ length: 41 }, (_, i) => ({ action: "create", title: "新任务 " + i }));
  proposals[0].ref = "first";
  proposals[1].depends_on_ids = ["@first"];
  const result = await open({ mode: "review", proposals, message: "请核对".repeat(80), title: "LongTitle".repeat(30) });
  await checkLayout();
  const submit = page.locator("#submit");
  await submit.click();
  await page.getByText("查看下一页").waitFor();
  assert.equal(db.getTasks().length, 0);
  await page.locator('input[data-p="0"]').uncheck();
  assert.ok(await submit.isDisabled());
  assert.match(await page.locator("#feedback").innerText(), /@first/);
  assert.ok(await page.locator("#preview").isHidden());
  await page.getByText("全选", { exact: true }).click();
  await page.locator('input[data-p="40"]').uncheck();
  assert.equal(await submit.innerText(), "预演变更");
  await submit.click();
  await page.getByText("确认应用并回复").waitFor();
  await checkLayout();
  assert.equal(db.getTasks().length, 0);
  await submit.click();
  const reply = await result();
  assert.equal(reply.applied_count, 40);
  assert.equal(reply.rejected_count, 1);
  assert.equal(db.getTasks().length, 40);
  assert.ok(!db.getTasks().some(t => t.title === "新任务 40"));
});
