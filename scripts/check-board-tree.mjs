// Optional integration checks. Run with Node 22+, Playwright and Chromium installed.
// Use a disposable SQLite file and the project's real planning and numbering code.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createServer } from "vite";
import { AgentTaskDb } from "../agent/db.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
let server, browser;
before(async () => {
  server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false } });
  await server.listen();
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  await server?.close();
});

async function board(t, seed, width = 1280) {
  const dir = mkdtempSync(join(tmpdir(), "matrix-tree-"));
  const path = join(dir, "tree.sqlite");
  let db = new AgentTaskDb(path);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  seed(db);
  const page = await browser.newPage({ viewport: { width, height: 1100 }, hasTouch: width <= 720, reducedMotion: "reduce", locale: "zh-CN" });
  t.after(() => page.close());
  page.setDefaultTimeout(5000);
  const errors = [], writes = [];
  page.on("pageerror", e => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.exposeFunction("callBoard", (command, args) => {
    switch (command) {
      case "get_tasks_delta": return { full: true, generation: 1, watermark: 1, tasks: db.getTasks(), removed: [] };
      case "create_task": return db.createTask(args.input);
      case "update_task": return db.patchTask(args.input.id, args.input);
      case "toggle_task_done": return db.toggleDoneWithNext(args.id).next_task;
      case "reorder_tasks": writes.push(args.moves); return db.reorderTasks(args.moves);
      case "task_workspace": return { groups: [], events: [], notes: [] };
      case "platform": return "linux";
      case "get_settings": return { theme: "light", daily_triage_prompt: false };
      default: return null;
    }
  });
  await page.addInitScript(() => {
    const callbacks = new Map();
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    window.__TAURI_INTERNALS__ = {
      transformCallback(fn) { callbacks.set(callbacks.size, fn); return callbacks.size - 1; },
      invoke(command, args) {
        if (command === "plugin:event|listen") {
          if (args.event === "tasks-changed") window.refreshBoard = callbacks.get(args.handler);
          return Promise.resolve(args.handler);
        }
        return window.callBoard(command, args);
      },
    };
  });
  await page.goto(server.resolvedUrls.local[0]);
  await page.locator("[data-task-id]").first().waitFor();
  const column = q => page.locator(".quadrant").nth(q - 1);
  const card = id => page.locator(`[data-task-id="${id}"]`);
  const order = (q = 1) => column(q).locator("[data-task-id]").evaluateAll(nodes => nodes.map(n => Number(n.dataset.taskId)));
  const focused = id => page.waitForFunction(id => Number(document.activeElement.dataset.taskId) === id, id);
  const restart = async () => {
    db.close();
    db = new AgentTaskDb(path);
    await page.reload();
    await page.locator("[data-task-id]").first().waitFor();
  };
  return { page, column, card, order, focused, writes, restart, db: () => db };
}

function seedTree(db) {
  db.createTasksBatch([
    { title: "准备发布", priority: 80, quadrant: 1 },
    { title: "校对公告", priority: 20, quadrant: 1, parent_id: 1 },
    { title: "安装验收", priority: 90, quadrant: 1, parent_id: 1 },
    { title: "整理反馈", priority: 65, quadrant: 1 },
  ]);
}

test("add through level five, fold independently and reopen the database", async t => {
  const { page, card, order, focused, restart, db } = await board(t, seedTree);
  const notice = page.getByText("层数过多可能会影响任务", { exact: true });
  for (const [parent, title] of [[3, "检查更新"], [5, "下载测试包"], [6, "核对文件"]]) {
    await card(parent).locator(".add-child").click();
    const input = page.getByRole("textbox", { name: "子任务标题" });
    await input.fill(title);
    const nextId = db().getTasks().length + 1;
    await input.press("Enter");
    await focused(nextId);
    if (parent === 3) {
      await notice.waitFor();
      await page.locator(".toast .close").click();
      await notice.waitFor({ state: "detached" });
    } else assert.equal(await notice.count(), 0);
  }
  const numbers = () => page.locator(".task-number").allTextContents();
  const expected = ["#1", "#1.2", "#1.2.1", "#1.2.1.1", "#1.2.1.1.1", "#1.1", "#4"];
  assert.deepEqual(await numbers(), expected);
  const indents = await page.locator("[data-task-id]").evaluateAll(els => els.map(el => el.offsetLeft));
  assert.ok(indents.slice(1, 5).every((left, i) => left > indents[i]));
  assert.equal(indents[1], indents[5]);
  assert.equal(indents[0], indents[6]);
  await card(3).locator(".tree-toggle").click();
  assert.deepEqual(await order(), [1, 3, 2, 4]);
  await card(1).locator(".title").click();
  await card(3).waitFor({ state: "detached" });
  assert.deepEqual(await order(), [1, 4]);
  await card(1).press("ArrowRight");
  assert.deepEqual(await order(), [1, 3, 2, 4]);
  assert.equal(await card(3).locator(".tree-toggle").getAttribute("aria-expanded"), "false");
  assert.equal(await page.getByRole("dialog").count(), 0);
  db().patchTask(2, { title: "校对正式公告" });
  await page.evaluate(() => window.refreshBoard());
  await card(2).getByText("校对正式公告").waitFor();
  assert.deepEqual(await order(), [1, 3, 2, 4]);
  await restart();
  assert.deepEqual(await numbers(), expected);
});

async function drag(page, source, target, cancel = false) {
  await source.scrollIntoViewIfNeeded();
  const from = await source.boundingBox();
  const x = from.x + from.width * 0.35, y = from.y + from.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 10, y);
  await page.locator(".drag-ghost").waitFor();
  const to = await target.boundingBox();
  await page.mouse.move(to.x + to.width * 0.35, to.y + to.height * 0.8, { steps: 6 });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  if (cancel) await page.keyboard.press("Escape");
  await page.mouse.up();
  await page.locator(".drag-ghost").waitFor({ state: "detached" });
}

test("keyboard and pointer target siblings, skip hidden branches and leave other quadrants alone", async t => {
  const { card, page, column, order, focused, writes, restart, db } = await board(t, db => {
    seedTree(db);
    db.createTask({ title: "检查更新", quadrant: 1, parent_id: 3, priority: 99 });
  });
  await card(1).press("ArrowRight");
  await focused(3);
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowDown");
  await focused(2);
  await page.keyboard.press("Alt+ArrowUp");
  await focused(2);
  assert.deepEqual(await order(), [1, 2, 3, 4]);
  await card(3).press("ArrowRight");
  await drag(page, card(2), card(3));
  assert.deepEqual(await order(), [1, 3, 5, 2, 4]);
  await drag(page, card(1), card(4));
  assert.deepEqual(await order(), [4, 1, 3, 5, 2]);
  await card(1).press("ArrowLeft");
  await card(1).press("Alt+ArrowUp");
  assert.deepEqual(await order(), [1, 4]);
  await card(1).press("ArrowRight");
  await card(3).press("2");
  await focused(3);
  assert.deepEqual(await order(2), [3]);
  assert.deepEqual(await order(), [5, 1, 2, 4]);
  assert.equal(await card(5).getAttribute("data-depth"), "0");
  await card(1).press("ArrowLeft");
  await drag(page, card(3), column(1).locator(".q-body"), true);
  assert.deepEqual(await order(), [5, 1, 4]);
  await drag(page, card(3), column(1).locator(".q-body"));
  assert.deepEqual(await order(), [1, 2, 3, 5, 4]);
  assert.deepEqual(writes.map(moves => moves.map(m => m.id)), [[2], [2], [1], [1], [3], [3]]);
  await restart();
  assert.deepEqual(await order(), [1, 2, 3, 5, 4]);
  assert.equal(db().getTask(5).display_id, "1.2.1");
  assert.equal(db().getTask(5).priority, 99);
  await card(1).dblclick();
  await page.getByRole("dialog").waitFor();
  await page.keyboard.press("Escape");
  await focused(1);
  assert.deepEqual(await order(), [1, 2, 3, 5, 4]);
});

test("a filtered parent, a completed parent and an attempted cycle", async t => {
  const { page, card, order, db } = await board(t, seedTree);
  await page.keyboard.press("Control+k");
  const search = page.getByLabel("搜索任务关键词");
  await search.fill("安装");
  assert.deepEqual(await order(), [3]);
  assert.equal(await card(3).getAttribute("data-depth"), "0");
  await card(3).locator(".add-child").click();
  await page.getByLabel("子任务标题").fill("安装后核对");
  await page.locator(".inline-add [type=submit]").click();
  await page.getByText("层数过多可能会影响任务").waitFor();
  assert.deepEqual(await order(), [3, 5]);
  assert.equal(await card(5).locator(".task-number").textContent(), "#1.2.1");
  await search.press("Escape");
  await card(1).press("Enter");
  await page.getByLabel("查找要关联的任务").fill("#1.2.1");
  await page.locator(".links .matches button").click();
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "循环" }).waitFor();
  await page.keyboard.press("Escape");
  assert.equal(db().getTask(1).plan.parent_id, null);
  page.once("dialog", dialog => dialog.accept());
  await card(1).press("Space");
  await page.locator(".done-toggle").waitFor();
  assert.deepEqual(await order(), [3, 5, 4, 2]);
  assert.equal(await card(3).getAttribute("data-depth"), "0");
  assert.equal(await card(5).getAttribute("data-depth"), "1");
});

test("a virtual branch crosses 200 rows, scrolls to the end and accepts a deep drag", async t => {
  const { page, card, column, order, focused, restart } = await board(t, db => {
    db.createTask({ title: "里程碑", quadrant: 1, priority: 60 });
    db.createTasksBatch(Array.from({ length: 300 }, (_, i) => ({
      title: "验收 " + i, quadrant: 1, priority: 100 - i / 4, parent_id: 1,
      description: i % 3 === 0 ? "检查第 " + i + " 项" : "",
    })));
    db.createTask({ title: "下个里程碑", quadrant: 1, priority: 0 });
  });
  const body = column(1).locator(".q-body");
  const length = async () => (await order()).length;
  await body.locator(".v-pad").first().waitFor({ state: "attached" });
  assert.ok(await length() < 40);
  await card(1).locator(".title").dblclick();
  await page.getByRole("dialog").waitFor();
  await page.keyboard.press("Escape");
  await focused(1);
  await card(1).locator(".tree-toggle").press("Enter");
  assert.ok(await card(1).locator(".tree-toggle").evaluate(b => b === document.activeElement));
  assert.deepEqual(await order(), [1, 302]);
  assert.equal(await body.locator(".v-pad").count(), 0);
  await page.keyboard.press("Enter");
  await card(2).waitFor();
  await card(1).press("Alt+ArrowDown");
  await focused(1);
  assert.deepEqual((await order()).slice(0, 3), [302, 1, 2]);
  await card(302).press("Alt+ArrowDown");
  await focused(302);
  await card(302).waitFor();
  assert.ok(await length() < 40);
  assert.deepEqual((await order()).slice(-3), [300, 301, 302]);
  await page.keyboard.press("ArrowUp");
  await focused(301);
  await drag(page, card(300), card(301));
  assert.deepEqual((await order()).slice(-3), [301, 300, 302]);
  await restart();
  await body.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await card(302).waitFor();
  assert.deepEqual((await order()).slice(-3), [301, 300, 302]);
  await drag(page, card(300), column(2).locator(".q-body"));
  assert.deepEqual(await order(2), [300]);
  assert.equal(await card(300).locator(".task-number").textContent(), "#1.299");
});

test("a 501-level chain stays operable in narrow columns", async t => {
  const { page, column, card, focused, db } = await board(t, db => {
    db.createTasksBatch(Array.from({ length: 501 }, (_, i) => ({
      title: "第 " + (i + 1) + " 层任务", quadrant: 1, parent_id: i || null,
    })));
  }, 768);
  const body = column(1).locator(".q-body");
  for (const width of [768, 360]) {
    await page.setViewportSize({ width, height: 900 });
    await body.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await card(501).scrollIntoViewIfNeeded();
    const fits = await body.evaluate(el => el.scrollWidth === el.clientWidth &&
      [...el.querySelectorAll(".task-card")].every(c =>
        c.querySelector(".title").clientWidth > 40 &&
        [...c.querySelectorAll("button")].every(b => b.offsetLeft + b.offsetWidth <= c.clientWidth)));
    assert.ok(fits);
    assert.equal(await card(501).getAttribute("data-depth"), "500");
  }
  await card(501).locator(".add-child").click();
  await page.getByLabel("子任务标题").fill("继续拆分");
  await page.getByLabel("子任务标题").press("Enter");
  await focused(502);
  assert.equal(db().getTask(502).display_id, "1" + ".1".repeat(501));
  assert.equal(await page.locator(".toast").count(), 0);
  await page.keyboard.press("ArrowLeft");
  await focused(501);
  await page.keyboard.press("ArrowLeft");
  await card(502).waitFor({ state: "detached" });
});

test("filtered reordering leaves hidden siblings untouched, and reparenting warns only on a new link", async t => {
  const { page, card, order, writes, focused, db } = await board(t, db => {
    seedTree(db);
    db.patchTask(1, { title: "校对发布" });
    db.createTask({ title: "校对术语", quadrant: 1, parent_id: 1, priority: 85 });
  });
  await card(5).locator(".add-child").click();
  await page.getByLabel("子任务标题").fill("校对章节");
  await page.getByLabel("子任务标题").press("Enter");
  await focused(6);
  await page.locator(".toast .close").click();
  const notice = page.getByText("层数过多可能会影响任务", { exact: true });
  await notice.waitFor({ state: "detached" });
  await page.keyboard.press("Control+k");
  const search = page.getByLabel("搜索任务关键词");
  await search.fill("校对");
  assert.deepEqual(await order(), [1, 5, 6, 2]);
  await drag(page, card(5), card(2));
  assert.deepEqual(await order(), [1, 2, 5, 6]);
  await card(5).press("Alt+ArrowUp");
  await focused(5);
  assert.deepEqual(await order(), [1, 5, 6, 2]);
  await search.press("Escape");
  await card(5).press("ArrowLeft");
  assert.deepEqual(writes.flat().map(m => m.id), [5, 5]);
  assert.equal(db().getTask(3).priority, 90);
  await card(4).press("Enter");
  await page.locator(".links summary").click();
  await page.getByLabel("查找要关联的任务").fill("#1.3");
  await page.locator(".links .matches button").click();
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await focused(4);
  await notice.waitFor();
  assert.equal(await card(4).locator(".task-number").textContent(), "#1.3.2");
  await page.locator(".toast .close").click();
  await notice.waitFor({ state: "detached" });
  await card(4).press("Enter");
  await page.getByLabel("标题", { exact: true }).fill("反馈归档");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await focused(4);
  assert.equal(await notice.count(), 0);
});

test("search reveals matches under folded parents without changing the board's folds", async t => {
  const { page, card, order } = await board(t, db => {
    seedTree(db);
    db.createTask({ title: "安装后验证", quadrant: 1, parent_id: 3 });
  });
  await card(3).press("ArrowLeft");
  await card(1).press("ArrowLeft");
  await page.keyboard.press("Control+k");
  const search = page.getByLabel("搜索任务关键词");
  await search.fill("安装");
  assert.deepEqual(await order(), [3, 5]);
  await card(3).press("ArrowLeft");
  assert.deepEqual(await order(), [3]);
  await search.fill("#1.");
  assert.deepEqual(await order(), [3, 5, 2]);
  await search.press("Escape");
  assert.deepEqual(await order(), [1, 4]);
  await card(1).press("ArrowRight");
  assert.deepEqual(await order(), [1, 3, 2, 4]);
});

test("canceling a large branch drag returns the parent to its original screen position", async t => {
  const { page, column, card, writes } = await board(t, db => {
    db.createTasksBatch(Array.from({ length: 152 }, (_, i) => ({
      title: "项目 " + i, quadrant: 1, priority: 80,
    })));
    db.createTasksBatch(Array.from({ length: 233 }, (_, i) => ({
      title: "子任务 " + i, quadrant: 1, parent_id: 151,
    })));
  });
  const parent = card(151);
  await column(1).locator(".q-body").evaluate(el => { el.scrollTop = el.scrollHeight * 0.38; });
  await parent.evaluate(el => el.scrollIntoView({ block: "center" }));
  const top = () => parent.evaluate(el => el.getBoundingClientRect().top);
  const before = await top();
  await drag(page, parent.locator(".title"), column(2).locator(".q-body"), true);
  await card(153).waitFor();
  assert.ok(Math.abs(await top() - before) < 3);
  assert.deepEqual(writes, []);
});

test("child drafts stay with their parent until submitted or dismissed", async t => {
  const { page, card, focused, db } = await board(t, seedTree);
  const input = page.getByLabel("子任务标题");
  await card(3).locator(".add-child").click();
  await input.fill("待核对");
  await card(2).locator(".add-child").click();
  assert.equal(await input.inputValue(), "");
  await input.fill("取消这条");
  await input.press("Escape");
  await focused(2);
  await card(3).locator(".add-child").click();
  assert.equal(await input.inputValue(), "待核对");
  await input.press("Enter");
  await focused(5);
  assert.equal(db().getTask(5).plan.parent_id, 3);
  for (const id of [2, 3]) {
    await card(id).locator(".add-child").click();
    assert.equal(await input.inputValue(), "");
  }
});

test("touch gestures distinguish scrolling, dragging and folding", async t => {
  const { page, column, card, order, writes } = await board(t, db => {
    db.createTask({ title: "项目", quadrant: 1 });
    db.createTasksBatch(Array.from({ length: 231 }, (_, i) => ({
      title: "验收 " + i, quadrant: 1, parent_id: 1,
    })));
  }, 390);
  const cdp = await page.context().newCDPSession(page);
  const touch = (type, x, y) => cdp.send("Input.dispatchTouchEvent", {
    type, touchPoints: type === "touchEnd" ? [] : [{ x, y }],
  });
  const body = column(1).locator(".q-body");
  const title = card(1).locator(".title");
  const r = await title.boundingBox();
  const x = r.x + r.width / 2, y = r.y + r.height / 2;
  await touch("touchStart", x, y);
  for (const dy of [4, 10, 20, 35, 50, 60]) await touch("touchMove", x, y - dy);
  await touch("touchEnd");
  assert.ok(await body.evaluate(el => el.scrollTop >= 30));
  const source = await card(2).locator(".title").boundingBox();
  await touch("touchStart", source.x + 10, source.y + 10);
  await page.locator(".drag-ghost").waitFor();
  const to = await column(2).locator(".q-body").boundingBox();
  await touch("touchMove", to.x + 50, to.y + 90);
  await column(2).locator(".drop-slot").waitFor();
  await touch("touchEnd");
  await page.locator(".drag-ghost").waitFor({ state: "detached" });
  assert.deepEqual(await order(2), [2]);
  assert.deepEqual(writes.flat().map(move => move.id), [2]);
  await body.evaluate(el => { el.scrollTop = 0; });
  await title.tap();
  await card(3).waitFor({ state: "detached" });
  assert.deepEqual(await order(), [1]);
  await card(1).locator(".tree-toggle").tap();
  await card(3).waitFor();
});
