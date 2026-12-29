/**
 * Numbers for docs/performance.md: how much of a large board is actually mounted, and what a
 * drag on it costs. Run after browser-setup.js (it installs the Tauri fixture).
 *
 * The current build is served on 1421; the baseline on 1422 is measured too when
 * it is running, and skipped otherwise.
 */
async (page) => {
  const COUNT = 10_000;

  async function measure(port) {
    const started = Date.now();
    await page.goto(`http://127.0.0.1:${port}/?count=${COUNT}`);
    await page.locator('[data-task-id]').first().waitFor();
    const firstCardMs = Date.now() - started;
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.waitForFunction(() => !document.querySelector('.task-card.entering'));
    const mounted = await page.evaluate(() => ({
      tasks: perfFixture.tasks.length,
      cards: document.querySelectorAll('[data-task-id]').length,
      elements: document.querySelectorAll('.board *').length,
      listHeight: Math.round(document.querySelector('.q-list').getBoundingClientRect().height),
      viewport: document.querySelector('.q-body').clientHeight,
    }));

    // Measure from the change event until Vue patches the visible title. The
    // fixture provides the IPC response, so this excludes native query time.
    const titleEditMs = await page.evaluate(async () => {
      const title = document.querySelector('[data-task-id="1"] .title');
      const original = title.textContent;
      const samples = [];
      for (let i = 0; i < 9; i++) {
        await new Promise(requestAnimationFrame);
        const next = i === 8 ? original : '更新任务 ' + i;
        perfFixture.edit(1, { title: next });
        const ms = await new Promise((resolve, reject) => {
          const observer = new MutationObserver(() => {
            if (title.textContent !== next) return;
            observer.disconnect();
            clearTimeout(timeout);
            resolve(performance.now() - start);
          });
          const timeout = setTimeout(() => {
            observer.disconnect();
            reject(new Error('Remote title edit did not reach the same card'));
          }, 5000);
          observer.observe(title, { childList: true, characterData: true, subtree: true });
          const start = performance.now();
          perfFixture.emit();
        });
        if (i >= 2) samples.push(ms);
      }
      return +samples.sort((a, b) => a - b)[3].toFixed(2);
    });

    await page.evaluate(() => {
      window.__mutations = 0;
      const observer = new MutationObserver((records) => { window.__mutations += records.length; });
      observer.observe(document.querySelector('.board'), { subtree: true, childList: true, attributes: true, characterData: true });
    });
    const card = await page.locator('[data-task-id]').first().boundingBox();
    const body = await page.locator('.q-body').first().boundingBox();
    await page.mouse.move(card.x + card.width / 2, card.y + 20);
    await page.mouse.down();
    await page.mouse.move(card.x + card.width / 2 - 20, card.y + 20, { steps: 3 });
    await page.locator('.drag-ghost').waitFor();
    const slots = 12;
    for (let i = 0; i < slots; i++) {
      await page.mouse.move(body.x + body.width / 2, body.y + 40 + i * 24, { steps: 2 });
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    }
    await page.mouse.up();
    await page.locator('.drag-ghost').waitFor({ state: 'hidden' });
    const drag = await page.evaluate(() => ({
      mutations: window.__mutations,
      cards: document.querySelectorAll('[data-task-id]').length,
    }));

    // Scrolling a long column: windowed lists mount and drop cards while the list moves.
    const scroll = await page.evaluate(async () => {
      window.__scrollMutations = 0;
      const observer = new MutationObserver((records) => { window.__scrollMutations += records.length; });
      const body = document.querySelectorAll('.q-body')[0];
      observer.observe(body, { subtree: true, childList: true, attributes: true, characterData: true });
      const steps = 20;
      const mark = performance.now();
      for (let i = 0; i < steps; i++) {
        body.scrollTop += body.scrollHeight / steps;
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      }
      const ms = performance.now() - mark;
      observer.disconnect();
      return { steps, ms: +(ms / steps).toFixed(1), mutations: window.__scrollMutations,
        cards: document.querySelectorAll('[data-task-id]').length,
        atEnd: body.scrollTop + body.clientHeight >= body.scrollHeight - 2 };
    });

    return {
      firstCardMs,
      titleEditMs,
      mounted,
      drag: { ...drag, slots, mutationsPerSlot: +(drag.mutations / slots).toFixed(1) },
      scroll,
    };
  }

  const current = await measure(1421);
  let baseline = null;
  try {
    baseline = await measure(1422);
  } catch (error) {
    baseline = { unavailable: String(error).split('\n')[0] };
  }
  return { current, baseline };
}
