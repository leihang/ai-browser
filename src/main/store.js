// store.js —— 轻量 JSON 文件存储（历史 / 书签 / 下载 / 用量统计共用）
// 小数据量场景够用；写入做节流，避免高频导航时反复落盘。
const fs = require('fs');
const path = require('path');

function createStore(file, defaults = {}) {
  let data = { ...defaults };
  let timer = null;

  const load = () => {
    try { data = { ...defaults, ...JSON.parse(fs.readFileSync(file, 'utf8')) }; }
    catch { data = { ...defaults }; }
    return data;
  };

  const flush = () => {
    timer = null;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
    } catch (e) { console.error('[store 写入失败]', file, e.message); }
  };

  // 节流落盘：300ms 内多次写入合并成一次
  const save = () => { if (!timer) timer = setTimeout(flush, 300); };
  const saveNow = () => { if (timer) { clearTimeout(timer); timer = null; } flush(); };

  load();

  return {
    get data() { return data; },
    load,
    save,
    saveNow,
    set(key, val) { data[key] = val; save(); },
    get(key) { return data[key]; },
    push(key, item, limit) {
      if (!Array.isArray(data[key])) data[key] = [];
      data[key].unshift(item);
      if (limit && data[key].length > limit) data[key].length = limit;
      save();
      return item;
    },
    remove(key, predicate) {
      if (!Array.isArray(data[key])) return 0;
      const before = data[key].length;
      data[key] = data[key].filter((x) => !predicate(x));
      save();
      return before - data[key].length;
    },
    clear(key) { data[key] = []; save(); },
  };
}

module.exports = { createStore };
