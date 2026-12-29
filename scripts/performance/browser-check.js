async (page) => {
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('http://127.0.0.1:1421/?count=1000');
  await page.locator('[data-task-id="1"]').waitFor();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.waitForFunction(() => !document.querySelector('.task-card.entering'));
  const layout = await page.evaluate(() => ({
    height: document.querySelector('.grid').clientHeight,
    scrollable: [...document.querySelectorAll('.q-body')].every((el) => el.scrollHeight > el.clientHeight),
  }));
  if (layout.height > 750 || !layout.scrollable) throw new Error(`Unbounded layout: ${JSON.stringify(layout)}`);
  const burst = await page.evaluate(async () => {
    let mutations = 0;
    const observer = new MutationObserver((records) => { mutations += records.length; });
    observer.observe(document.querySelector('.board'), { subtree: true, childList: true, attributes: true, characterData: true });
    const before = perfFixture.calls.filter((c) => c === 'get_tasks_delta').length;
    for (let i = 0; i < 100; i++) perfFixture.emit();
    await new Promise((resolve) => setTimeout(resolve, 100));
    observer.disconnect();
    return { reads: perfFixture.calls.filter((c) => c === 'get_tasks_delta').length - before, mutations };
  });
  if (burst.reads !== 1 || burst.mutations !== 0) throw new Error(JSON.stringify(burst));
  // An indexed update no longer replaces the rows array. A taller mounted
  // card still has to change the estimated height of its off-screen siblings.
  const resize = await page.evaluate(async () => {
    const card = document.querySelector('[data-task-id="1"]');
    const list = card.closest('.q-list');
    const original = perfFixture.tasks[0].description;
    const read = () => ({ height: card.offsetHeight, pad: list.querySelector('.v-pad').offsetHeight });
    async function resizeCard(description) {
      perfFixture.edit(1, { description });
      perfFixture.emit();
      for (let i = 0; i < 6; i++) await new Promise(requestAnimationFrame);
      return read();
    }
    const before = read();
    const expanded = await resizeCard('远端编辑后描述换行，虚拟列表应重新测量。'.repeat(8));
    const restored = await resizeCard(original);
    return { before, expanded, restored };
  });
  if (resize.expanded.height <= resize.before.height || resize.expanded.pad === resize.before.pad
    || resize.restored.height !== resize.before.height) throw new Error(`Stale measurements: ${JSON.stringify(resize)}`);
  for (let i = 0; i < 4; i++) {
    await page.getByRole('button', { name: '统计', exact: true }).click();
    await page.getByRole('heading', { name: '统计概览' }).waitFor();
    await page.getByRole('button', { name: '看板', exact: true }).click();
    await page.locator('[data-task-id="1"]').waitFor();
  }
  const listeners = await page.evaluate(() => [...perfFixture.listeners.values()].sort());
  if (listeners.join() !== 'open-quick-capture,tasks-changed') throw new Error(`Listener leak: ${listeners}`);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.locator('.overlay').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('.overlay').waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: '+ 新建', exact: true }).click();
  await page.locator('.wizard-overlay').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('.wizard-overlay').waitFor({ state: 'hidden' });
  const source = await page.locator('[data-task-id="1"]').boundingBox();
  const target = await page.locator('.quadrant').nth(1).locator('.q-body').boundingBox();
  await page.mouse.move(source.x + source.width / 2, source.y + 20);
  await page.mouse.down();
  await page.mouse.move(source.x + source.width / 2 - 20, source.y + 20, { steps: 3 });
  await page.locator('.drag-ghost').waitFor();
  await page.mouse.move(target.x + target.width / 2, target.y + 35, { steps: 8 });
  await page.mouse.up();
  await page.locator('.drag-ghost').waitFor({ state: 'hidden' });
  await page.waitForFunction(() => perfFixture.tasks[0].quadrant === 2);
  await page.locator('[data-task-id="1"]').focus();
  await page.keyboard.press('4');
  await page.waitForFunction(() => perfFixture.tasks[0].quadrant === 4);
  await page.locator('[data-task-id="1"]').press('Enter');
  await page.getByRole('dialog').waitFor();
  await page.getByLabel('标题', { exact: true }).fill('性能回归编辑');
  // A longer description changes the card's height, which a windowed column has to re-measure.
  const shortCard = await page.locator('[data-task-id="1"]').boundingBox();
  await page.getByLabel('描述').fill('用于检查卡片高度变化后虚拟列表是否重新测量。'.repeat(4));
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await page.waitForFunction(() => perfFixture.tasks[0].title === '性能回归编辑');
  await page.waitForFunction(() => !document.querySelector('.task-card.entering'));
  const tallCard = await page.locator('[data-task-id="1"]').boundingBox();
  if (!(tallCard.height > shortCard.height)) {
    throw new Error(`Card did not grow: ${JSON.stringify({ before: shortCard.height, after: tallCard.height })}`);
  }

  // ---- Windowing: a 1,000-task board must not mount 1,000 cards ----
  const windowed = await page.evaluate(() => ({
    tasks: perfFixture.tasks.length,
    mounted: document.querySelectorAll('[data-task-id]').length,
    pads: document.querySelectorAll('.v-pad').length,
  }));
  if (windowed.mounted > 200 || windowed.pads < 2) throw new Error(`Not windowed: ${JSON.stringify(windowed)}`);

  // Scrolling to the end of a column reaches its last card (quadrant 4 ends at id 1000).
  const deep = await page.evaluate(async () => {
    const body = document.querySelectorAll('.q-body')[3];
    for (let i = 0; i < 40; i++) {
      body.scrollTop = body.scrollHeight;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }
    const ids = [...body.querySelectorAll('[data-task-id]')].map((el) => Number(el.dataset.taskId));
    return { top: ids[0], last: ids[ids.length - 1], mounted: document.querySelectorAll('[data-task-id]').length };
  });
  if (deep.last !== 1000 || deep.mounted > 200) throw new Error(`Deep scroll: ${JSON.stringify(deep)}`);

  // A card that was only reachable by scrolling can still be dragged out of the column.
  const deepCard = await page.locator('[data-task-id="1000"]').boundingBox();
  const other = await page.locator('.quadrant').nth(1).locator('.q-body').boundingBox();
  await page.mouse.move(deepCard.x + deepCard.width / 2, deepCard.y + 20);
  await page.mouse.down();
  await page.mouse.move(deepCard.x + deepCard.width / 2 - 20, deepCard.y + 20, { steps: 3 });
  await page.mouse.move(other.x + other.width / 2, other.y + 40, { steps: 10 });
  await page.mouse.up();
  await page.locator('.drag-ghost').waitFor({ state: 'hidden' });
  await page.waitForFunction(() => perfFixture.tasks[999].quadrant === 2);

  // A remote edit reaches the board through the incremental read alone: the row is patched in
  // place, without a full reload of the 1,000 tasks.
  const remote = await page.evaluate(async () => {
    const before = perfFixture.calls.filter((c) => c === 'get_tasks_delta').length;
    const card = document.querySelector('[data-task-id]');
    const id = Number(card.dataset.taskId);
    perfFixture.edit(id, { title: '远端改的标题' });
    perfFixture.emit();
    await new Promise((resolve) => setTimeout(resolve, 200));
    const after = perfFixture.calls.filter((c) => c === 'get_tasks_delta').length;
    return {
      reads: after - before,
      patched: document.querySelector(`[data-task-id="${id}"]`)?.textContent?.includes('远端改的标题') ?? false,
      mounted: document.querySelectorAll('[data-task-id]').length,
    };
  });
  if (remote.reads !== 1 || !remote.patched) throw new Error(`Incremental refresh missed the edit: ${JSON.stringify(remote)}`);

  await page.screenshot({ path: 'output/playwright/performance-board.png' });
  // Changing a relationship forces a full read. Follow it with a title-only
  // delta on an unrelated card and verify the filtered board stays reactive.
  await page.goto('http://127.0.0.1:1421/?count=10000');
  await page.locator('[data-task-id="1"]').waitFor();
  await page.evaluate(() => {
    const plan = {
      parent_id: null, related_ids: [], depends_on_ids: [], dependent_ids: [],
      child_ids: [], blocked_by_ids: [],
    };
    perfFixture.edit(1, { plan: { ...plan, depends_on_ids: [2], blocked_by_ids: [2] } });
    perfFixture.edit(2, { plan: { ...plan, dependent_ids: [1] } });
    perfFixture.invalidate();
    perfFixture.emit();
  });
  await page.locator('[data-task-id="1"] .waiting').waitFor();
  if (await page.locator('.triage-pill').count()) throw new Error('Unexpected triage prompt for links alone');
  await page.evaluate(() => {
    perfFixture.edit(1, { due_at: Date.now() - 1000 });
    perfFixture.emit();
  });
  await page.locator('.triage-pill').click();
  const focus = page.getByRole('dialog').locator('.row-title');
  await focus.first().waitFor();
  const titles = await focus.allTextContents();
  if (titles.length !== 6 || titles[0] !== '测试任务 1' || titles.includes('测试任务 2')) {
    throw new Error(`Unexpected Q1 or overdue tasks: ${JSON.stringify(titles)}`);
  }
  await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).click();
  await page.keyboard.press('Control+k');
  await page.getByLabel('执行状态').selectOption('blocked');
  await page.getByText('1 / 10000', { exact: true }).waitFor();
  await page.getByLabel('执行状态').selectOption('all');
  await page.getByLabel('搜索任务关键词').fill('修改后的标题');
  await page.getByText('0 / 10000', { exact: true }).waitFor();
  await page.evaluate(() => {
    perfFixture.edit(3, { title: '修改后的标题' });
    perfFixture.emit();
  });
  await page.locator('[data-task-id="3"]').waitFor();
  await page.getByText('1 / 10000', { exact: true }).waitFor();
  if (errors.length) throw new Error(JSON.stringify(errors));
  return {
    layout, burst, resize, windowed, deep, remote, listenersAfterFourViewCycles: listeners,
    drag: 'passed', keyboard: 'passed', edit: 'passed', dialogs: 'passed', linkedFocus: titles, errors,
  };
}
