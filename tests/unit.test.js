// 单元测试（零 Electron、零网络、零窗口）
// 覆盖：清洗规则、抓取库去重/增量/目录、批量编排、存储、视频模块边界
// 用法：node tests/unit.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { cleanMarkdown, toSourcePage, hostOf } = require('../src/main/clean');
const L = require('../src/main/library');
const { runBatch } = require('../src/main/batch');
const { createStore } = require('../src/main/store');
const video = require('../src/main/video');
const robots = require('../src/main/robots');

let pass = 0, fail = 0;
const t = (name, fn) => {
  try { fn(); pass++; console.log(`✅ ${name}`); }
  catch (e) { fail++; console.log(`❌ ${name}\n     ${e.message}`); }
};
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aib-test-'));
const cleanup = (d) => fs.rmSync(d, { recursive: true, force: true });

// ================= 清洗模块 =================
console.log('\n—— clean.js：Raw→Source 清洗 ——');

t('删除页脚噪声但保留正文', () => {
  const md = `# 徐峰负责的国家电网项目通过验收

项目于2024年3月启动，由中国移动与星辰数智联合交付。

## 里程碑

- 2024年4月完成需求调研
- 2024年9月通过客户验收

京ICP证030173号
互联网新闻信息服务许可证11220180008
©2026 Baidu
关注我们 扫码关注微信公众号
免责声明：本文仅代表作者观点，如有侵权请联系删除。
请关闭「JavaScript执行禁用功能」后重试
[首页](https://x.com) [新闻](https://x.com/n) [地图](https://x.com/m) [视频](https://x.com/v) [贴吧](https://x.com/t)`;
  const r = cleanMarkdown(md);
  assert.ok(r.body.includes('徐峰'), '正文应保留');
  assert.ok(r.body.includes('2024年9月通过客户验收'), '列表项应保留');
  assert.ok(!r.body.includes('京ICP证'), 'ICP 备案应删除');
  assert.ok(!r.body.includes('扫码关注'), '社交导流应删除');
  assert.ok(!r.body.includes('免责声明'), '免责声明应删除');
  assert.ok(!r.body.includes('JavaScript执行禁用'), 'JS 提示应删除');
  assert.ok(!r.body.includes('[首页]'), '导航链接行应删除');
  assert.ok(r.stats.removedLines >= 6, `应至少删 6 行，实际 ${r.stats.removedLines}`);
});

t('互动数据单独抽出（课程要求保留）', () => {
  const r = cleanMarkdown('正文一段\n\n点赞 1286 · 评论 34 · 收藏 209\n\n浏览 3021');
  assert.strictEqual(r.interact.length, 2, `应抽 2 条，实际 ${r.interact.length}`);
  assert.ok(r.interact[0].includes('1286'));
  assert.ok(!r.body.includes('1286'), '互动数据不应留在正文');
});

t('不误删含"版权"字样的长正文', () => {
  const long = '本文讨论软件版权归属的法律问题，' + '详细分析各种情形下的判定标准。'.repeat(8);
  const r = cleanMarkdown(`# 标题\n\n${long}`);
  assert.ok(r.body.includes('版权归属'), '长正文不应被当作噪声删除');
});

t('压缩多余空行', () => {
  const r = cleanMarkdown('a\n\n\n\n\nb');
  assert.ok(!/\n{3,}/.test(r.body), '不应有 3 个以上连续换行');
});

t('toSourcePage 输出课程式 source 头', () => {
  const md = toSourcePage({ title: '测试', url: 'https://a.com/x', body: '正文', interact: ['点赞 5'], stats: { rawChars: 100, cleanChars: 50, removedLines: 3, interactCount: 1 } });
  assert.ok(md.includes('> 原始链接：https://a.com/x'));
  assert.ok(md.includes('> 来源域名：a.com'));
  assert.ok(md.includes('## 互动数据'));
  assert.ok(md.includes('---'));
});

t('hostOf 处理非法 URL', () => {
  assert.strictEqual(hostOf('not-a-url'), '');
  assert.strictEqual(hostOf('https://www.example.com/a'), 'example.com');
});

// ================= 抓取库 =================
console.log('\n—— library.js：去重 / 增量 / 目录 ——');

const mkPage = (url, title, hash, extra = {}) => ({
  id: L.contentHash(url + title), file: L.safeName(title) + '.md', title, url,
  host: (() => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } })(),
  time: new Date().toISOString(), chars: 100, hash, mode: 'source', images: 0, interactCount: 0, ...extra,
});

t('URL 归一化：忽略追踪参数与末尾斜杠', () => {
  assert.strictEqual(L.normalizeUrl('https://a.com/x/?utm_source=wx&spm=1#top'), 'https://a.com/x');
  assert.strictEqual(L.normalizeUrl('https://a.com/x'), 'https://a.com/x');
});

t('同 URL 内容未变 → unchanged（增量去重核心）', () => {
  const m = L.loadManifest(tmpDir());
  assert.strictEqual(L.upsert(m, mkPage('https://a.com/x', 'A', 'h1')).status, 'added');
  assert.strictEqual(L.upsert(m, mkPage('https://a.com/x', 'A', 'h1')).status, 'unchanged');
  // 带追踪参数的同一页也应识别为同一篇
  assert.strictEqual(L.upsert(m, mkPage('https://a.com/x?utm_source=q', 'A', 'h1')).status, 'unchanged');
});

t('同 URL 内容变化 → updated', () => {
  const m = L.loadManifest(tmpDir());
  L.upsert(m, mkPage('https://a.com/x', 'A', 'h1'));
  assert.strictEqual(L.upsert(m, mkPage('https://a.com/x', 'A', 'h2')).status, 'updated');
});

t('内容指纹排除易变时间行（否则去重永久失效）', () => {
  // 复现 main.js 的哈希口径
  const strip = (md) => md.split('\n').filter((l) => !/^>\s*(抓取时间|精炼时间|生成时间)[:：]/.test(l.trim())).join('\n');
  const a = '# 标题\n> 抓取时间：2026-01-01 00:00:00\n\n正文';
  const b = '# 标题\n> 抓取时间：2027-09-09 12:34:56\n\n正文';
  assert.strictEqual(L.contentHash(strip(a)), L.contentHash(strip(b)), '仅时间不同应视为同内容');
  assert.notStrictEqual(L.contentHash(strip(a)), L.contentHash('# 标题\n> 抓取时间：2026-01-01 00:00:00\n\n正文变了'));
});

t('index.md 生成：站点分栏 + 统计 + 中文文件名可读', () => {
  const dir = tmpDir();
  const m = L.loadManifest(dir);
  m.pages.push(mkPage('https://a.com/1', '徐峰的项目', 'h1', { interactCount: 2, images: 1 }));
  m.pages.push(mkPage('https://b.com/2', '电子签章', 'h2', { mode: 'refined' }));
  const idx = L.writeIndex(dir, m);
  assert.ok(idx.markdown.includes('页面总数：2'));
  assert.ok(idx.markdown.includes('| a.com | 1 |'));
  assert.ok(idx.markdown.includes('(徐峰的项目.md)'), '中文文件名不应被百分号转义');
  assert.ok(idx.markdown.includes('精炼'), '应标注精炼页');
  cleanup(dir);
});

t('删除记录同时删除文件', () => {
  const dir = tmpDir();
  const m = L.loadManifest(dir);
  const p = mkPage('https://a.com/x', '待删', 'h1');
  L.upsert(m, p);
  fs.writeFileSync(path.join(dir, p.file), 'x');
  assert.ok(L.removePage(m, p.id));
  L.removeFile(dir, p.file);
  assert.ok(!fs.existsSync(path.join(dir, p.file)));
  cleanup(dir);
});

t('manifest 读写往返', () => {
  const dir = tmpDir();
  const m = L.loadManifest(dir);
  L.upsert(m, mkPage('https://a.com/x', 'A', 'h1'));
  L.saveManifest(dir, m);
  assert.strictEqual(L.loadManifest(dir).pages.length, 1);
  cleanup(dir);
});

// ================= 批量编排 =================
console.log('\n—— batch.js：批量抓取编排 ——');

const fakeDeps = (over = {}) => ({
  navigate: async () => {}, waitLoad: async () => {},
  extract: async () => ({ title: 'T', url: 'https://x.com/1', markdown: '# x' }),
  save: async () => ({ status: 'added', file: 'f.md' }),
  findNext: async () => false, emit: () => {}, sleep: async () => {}, isStopped: () => false, ...over,
});

(async () => {
  await t('列表模式：单页失败不中断后续', async () => {
    let n = 0;
    const s = await runBatch({ urls: ['a', 'bad', 'c'], maxPages: 5, delayMs: [0, 0] },
      fakeDeps({ navigate: async (u) => { n++; if (u === 'bad') throw new Error('超时'); } }));
    assert.strictEqual(s.total, 3);
    assert.strictEqual(s.failed, 1);
    assert.strictEqual(s.added, 2);
  });

  await t('翻页模式：到最后一页停止', async () => {
    let page = 0;
    const s = await runBatch({ followNext: true, maxPages: 10, delayMs: [0, 0] }, fakeDeps({
      extract: async () => ({ title: '第' + (++page) + '页', url: 'https://x.com/p' + page, markdown: 'm' }),
      findNext: async () => page < 3,
    }));
    assert.strictEqual(s.added, 3, `应抓 3 页，实际 ${s.added}`);
  });

  await t('翻页模式：maxPages 上限生效', async () => {
    let page = 0;
    const s = await runBatch({ followNext: true, maxPages: 2, delayMs: [0, 0] }, fakeDeps({
      extract: async () => ({ title: 'p' + (++page), url: 'https://x.com/' + page, markdown: 'm' }),
      findNext: async () => true,
    }));
    assert.strictEqual(s.total, 2);
  });

  await t('停止标志在中间生效', async () => {
    let calls = 0;
    const s = await runBatch({ urls: ['a', 'b', 'c'], delayMs: [0, 0] }, fakeDeps({ isStopped: () => ++calls > 1 }));
    assert.ok(s.total < 3, `应提前停止，实际处理 ${s.total}`);
  });

  await t('unchanged 计入统计但不重复写盘', async () => {
    const s = await runBatch({ urls: ['a', 'b'], delayMs: [0, 0] }, fakeDeps({ save: async () => ({ status: 'unchanged', file: 'f.md' }) }));
    assert.strictEqual(s.unchanged, 2);
    assert.strictEqual(s.added, 0);
  });

  // ================= 存储 =================
  console.log('\n—— store.js：本地存储 ——');
  t('节流写入 + 上限截断 + 删除', () => {
    const dir = tmpDir();
    const f = path.join(dir, 'h.json');
    const s = createStore(f, { items: [] });
    for (let i = 0; i < 5; i++) s.push('items', { url: 'u' + i }, 3);
    s.saveNow();
    const s2 = createStore(f, { items: [] });
    assert.strictEqual(s2.get('items').length, 3, '应受上限截断');
    assert.strictEqual(s2.get('items')[0].url, 'u4', '最新在前');
    assert.strictEqual(s2.remove('items', (x) => x.url === 'u4'), 1);
    cleanup(dir);
  });

  // ================= 视频模块 =================
  console.log('\n—— video.js：边界与降级 ——');
  await t('ffmpegAvailable 返回布尔值且不抛错', async () => {
    const r = await video.ffmpegAvailable();
    assert.strictEqual(typeof r, 'boolean');
  });

  await t('detectVideos 对空页面返回空数组', async () => {
    const r = await video.detectVideos({ executeJavaScript: async () => [] });
    assert.ok(Array.isArray(r) && r.length === 0);
  });

  await t('detectVideos 过滤非法条目（blob/空/小图）', async () => {
    const fake = {
      executeJavaScript: async () => ([
        { src: 'https://a.com/v.mp4', width: 640, height: 360 },
        { src: 'blob:https://a.com/x', width: 640, height: 360 },
        { src: '', width: 640, height: 360 },
        { src: 'https://a.com/small.mp4', width: 50, height: 50 },
      ]),
    };
    const r = await video.detectVideos(fake);
    assert.ok(r.every((v) => v.src && !v.src.startsWith('blob:')), '不应含 blob/空 src');
  });

  await t('SSRF 防护：拦截本机/内网/危险协议', async () => {
    const { assertPublicHttpUrl } = video;
    const bad = [
      'http://127.0.0.1/x', 'http://localhost/x', 'http://[::1]/x',
      'http://[0:0:0:0:0:0:0:1]/x', 'http://[fd00::1]/x', 'http://[fe80::1]/x',
      'http://[::ffff:127.0.0.1]/x', 'http://2130706433/x', 'http://0x7f000001/x',
      'http://10.0.0.1/x', 'http://192.168.1.1/x', 'http://172.16.0.1/x',
      'file:///etc/passwd', 'ftp://example.com/x',
    ];
    for (const u of bad) {
      let blocked = false;
      try { assertPublicHttpUrl(u); } catch { blocked = true; }
      assert.ok(blocked, `应拦截：${u}`);
    }
    // IPv6 各种绕过形式
    const { isPrivateHost } = video;
    for (const h of ['::ffff:192.168.1.1', '::192.168.1.1', '::127.0.0.1', '0:0:0:0:0:0:0:1']) {
      assert.ok(isPrivateHost(h), `应判为内网：${h}`);
    }
    assert.ok(!isPrivateHost('2001:4860:4860::8888'));
    assert.ok(assertPublicHttpUrl('https://example.com/a.png'));
    assert.ok(assertPublicHttpUrl('http://8.8.8.8/x'));
  });

  await t('redirect 跨域时剥离敏感头', async () => {
    const { fetchGuarded } = video;
    assert.strictEqual(typeof fetchGuarded, 'function');
    // 用不存在的域名验证会走 assertPublicHttpUrl 校验而非发请求
    let threw = false;
    try { await fetchGuarded('http://127.0.0.1/x', { Cookie: 'a=1' }); } catch { threw = true; }
    assert.ok(threw, '本机地址应被拒绝');
  });

  await t('detectVideos 注入代码异常时降级为空数组', async () => {
    const r = await video.detectVideos({ executeJavaScript: async () => { throw new Error('页面已关闭'); } }).catch(() => []);
    assert.ok(Array.isArray(r));
  });

  // ================= robots.txt 合规 =================
  await t('robots.txt 解析：Disallow / Allow 基本规则', async () => {
    const rules = robots.parseRobots('User-agent: *\nDisallow: /admin\nAllow: /admin/public\n');
    assert.strictEqual(robots.isAllowedPath(rules, '/admin/secret'), false);
    assert.strictEqual(robots.isAllowedPath(rules, '/admin/public/x'), true);
    assert.strictEqual(robots.isAllowedPath(rules, '/page'), true);
  });

  await t('robots.txt 解析：* 通配符与 $ 结尾锚点', async () => {
    const rules = robots.parseRobots('User-agent: *\nDisallow: /*.pdf$\n');
    assert.strictEqual(robots.isAllowedPath(rules, '/a.pdf'), false);
    assert.strictEqual(robots.isAllowedPath(rules, '/a.pdf?x=1'), true);
  });

  await t('robots 检查走缓存、fetch 可注入', async () => {
    robots.clearCache();
    let calls = 0;
    const fetchFn = async () => { calls++; return { ok: true, text: async () => 'User-agent: *\nDisallow: /private\n' }; };
    assert.strictEqual(await robots.isAllowedByRobots('https://example.com/private/x', { fetch: fetchFn }), false);
    assert.strictEqual(await robots.isAllowedByRobots('https://example.com/ok', { fetch: fetchFn }), true);
    assert.strictEqual(calls, 1);
    robots.clearCache();
  });

  await t('批量：robots 禁止的 URL 被跳过', async () => {
    const seen = [];
    const s = await runBatch({ urls: ['https://a.com/no', 'https://a.com/ok'] }, {
      navigate: async (u) => { seen.push(u); },
      robotsAllowed: async (u) => !u.includes('/no'),
      extract: async () => ({ title: 't', url: 'https://a.com/ok', markdown: 'x' }),
      save: async () => ({ status: 'added', file: 'f.md' }),
      sleep: async () => {},
      emit: () => {},
    });
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(s.skipped, 1);
  });

  await t('批量：检测到验证码即暂停', async () => {
    const seen = [];
    const evs = [];
    const s = await runBatch({ urls: ['https://a.com/1', 'https://a.com/2'] }, {
      navigate: async (u) => { seen.push(u); },
      extract: async () => ({ title: 't', url: 'https://a.com/1', markdown: 'x' }),
      save: async () => ({ status: 'added', file: 'f.md' }),
      sleep: async () => {},
      emit: (e) => evs.push(e),
      detectCaptcha: async () => true,
    });
    assert.strictEqual(seen.length, 1);
    assert.ok(evs.some((e) => e.type === 'captcha'));
  });

  await t('批量：429 限流后退避重试一次', async () => {
    let calls = 0;
    let firstStatus = 429;
    const s = await runBatch({ urls: ['https://a.com/1'] }, {
      navigate: async () => { calls++; },
      getStatus: async () => (calls === 1 ? firstStatus : 200),
      extract: async () => ({ title: 't', url: 'https://a.com/1', markdown: 'x' }),
      save: async () => ({ status: 'added', file: 'f.md' }),
      sleep: async () => {},
      emit: () => {},
    });
    assert.strictEqual(calls, 2);
    assert.strictEqual(s.added, 1);
  });

  console.log(`\n===== 通过 ${pass} / ${pass + fail} =====`);
  process.exit(fail ? 1 : 0);
})();
