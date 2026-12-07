// batch.js —— 批量抓取编排（P0.1）
// 两种模式：
//   1) urls 列表模式：逐个打开网址抓取
//   2) followNext 翻页模式：从当前页开始，抓一页 → 点「下一页」→ 再抓，直到上限或没有下一页
// 设计：串行执行 + 随机延迟（模拟真人节奏，降低触发反爬的概率）；
//       所有浏览器能力由调用方注入（deps），因此本文件可脱离 Electron 单测。

const rand = (min, max) => Math.floor(min + Math.random() * (max - min + 1));

/**
 * @param {object} spec
 *   urls?: string[]        网址列表
 *   followNext?: boolean   是否自动翻页
 *   maxPages?: number      最大页数（默认 10，硬上限 100）
 *   delayMs?: [number, number]  页间随机延迟区间（默认 [1200, 3200]）
 *   vision?: boolean       抓取时是否做图片多模态转写
 * @param {object} deps
 *   navigate(url), waitLoad(), extract({vision}),
 *   findNext() -> Promise<boolean>,          // 点下一页，成功返回 true
 *   save({title,url,markdown}) -> Promise<{status,file}>,  // status: added|updated|unchanged
 *   emit(ev), sleep(ms), isStopped()
 */
async function runBatch(spec = {}, deps) {
  const {
    urls = [], followNext = false, maxPages = 10, delayMs = [1200, 3200], vision = false,
  } = spec;
  const cap = Math.max(1, Math.min(Number(maxPages) || 10, 100));
  const [dMin, dMax] = Array.isArray(delayMs) && delayMs.length === 2 ? delayMs : [1200, 3200];

  const summary = { total: 0, added: 0, updated: 0, unchanged: 0, failed: 0, pages: [] };
  const emit = deps.emit || (() => {});

  const scrapeCurrent = async (label) => {
    const r = await deps.extract({ vision });
    const saved = await deps.save({ title: r.title, url: r.url, markdown: r.markdown });
    summary.pages.push({ title: r.title, url: r.url, status: saved.status, file: saved.file });
    if (saved.status === 'added') summary.added++;
    else if (saved.status === 'updated') summary.updated++;
    else summary.unchanged++;
    emit({ type: 'page', label, title: r.title, url: r.url, status: saved.status, file: saved.file, index: summary.pages.length });
    return saved;
  };

  if (followNext) {
    // —— 翻页模式：当前页先抓，再逐页点「下一页」 ——
    for (let i = 0; i < cap; i++) {
      if (deps.isStopped && deps.isStopped()) { emit({ type: 'stopped', done: summary.pages.length }); break; }
      summary.total++;
      try {
        await scrapeCurrent(`第 ${i + 1} 页`);
      } catch (e) {
        summary.failed++;
        emit({ type: 'error', message: `第 ${i + 1} 页抓取失败：${e.message}` });
      }
      if (i === cap - 1) break;
      const more = await deps.findNext();
      if (!more) { emit({ type: 'no-more-pages', page: i + 1 }); break; }
      await deps.sleep(rand(dMin, dMax));
      if (deps.waitLoad) await deps.waitLoad();
    }
    emit({ type: 'done', summary });
    return summary;
  }

  // —— 列表模式 ——
  const list = (urls || []).map((u) => String(u).trim()).filter(Boolean).slice(0, cap);
  for (let i = 0; i < list.length; i++) {
    if (deps.isStopped && deps.isStopped()) { emit({ type: 'stopped', done: summary.pages.length }); break; }
    const url = list[i];
    summary.total++;
    emit({ type: 'progress', index: i + 1, total: list.length, url });
    try {
      await deps.navigate(url);
      if (deps.waitLoad) await deps.waitLoad();
      await deps.sleep(rand(600, 1200));        // 等 SPA 二次渲染
      await scrapeCurrent(url);
    } catch (e) {
      summary.failed++;
      summary.pages.push({ title: '(失败)', url, status: 'failed', error: e.message });
      emit({ type: 'error', message: `${url} 抓取失败：${e.message}` });
    }
    if (i < list.length - 1) await deps.sleep(rand(dMin, dMax));
  }
  emit({ type: 'done', summary });
  return summary;
}

module.exports = { runBatch };
