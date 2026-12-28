// TikTok 原生接入测试：
// 1. make-publish / validate 在发布助手 bundle.js 不含 tiktok 时仍能提取并校验（不报未知平台警告）
// 2. 流量与粉丝解析（__UNIVERSAL_DATA_FOR_REHYDRATION__、SIGI_STATE、DOM 兜底）
// 3. TikTok Studio 作品列表匹配（已发布 / 定时 / 审核中）
// 4. 网页大屏 API 启用与隐藏逻辑（batches 含 tiktok 时出现）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maitian-tiktok-test-'));
const pluginDir = path.join(tmpDir, 'plugin');
fs.mkdirSync(path.join(pluginDir, 'lib'), { recursive: true });
fs.writeFileSync(path.join(pluginDir, 'lib', 'publish.js'), 'export const ADAPTERS = {};');
// 故意不包含 tiktok，模拟商店版插件没有 tiktok 规则的场景
fs.writeFileSync(path.join(pluginDir, 'lib', 'bundle.js'), `
export const len = (s) => [...(s || '')].length;
export const PLATFORMS = {
  instagram: { name: 'Instagram', fields: { caption: [1, 2200] }, links: true, maxHashtags: 30, maxSec: 1200 },
};
export function validate(b, files = null) {
  const errors = [], warnings = [];
  const has = (p) => !files || files.has(p);
  if (b.version !== 1) errors.push('不认识的 version：' + b.version);
  if (!b.video) errors.push('缺少 video');
  else if (!has(b.video)) errors.push('找不到视频：' + b.video);
  for (const [id, p] of Object.entries(b.platforms || {})) {
    const spec = PLATFORMS[id];
    if (!spec) { warnings.push('未知平台 ' + id + '，会跳过'); continue; }
    if (p.skip) { warnings.push(spec.name + '：跳过（' + p.skip + '）'); continue; }
  }
  return { errors, warnings };
}
`);

const cfgPath = path.join(tmpDir, 'config.json');
const dbPath = path.join(tmpDir, 'hub.db');
fs.writeFileSync(cfgPath, JSON.stringify({
  name: 'TikTok 测试',
  plugin: 'local',
  pluginDir,
  rootPath: tmpDir,
  batches: [['instagram'], ['tiktok']],
  manual: ['tiktok'],
  auto: ['instagram'],
  disabled: [],
  web: { port: 0, key: 'tk-secret' },
}));

process.env.MAITIAN_CONFIG = cfgPath;
process.env.MAITIAN_DB = dbPath;

const {
  validateTiktok,
  tiktokVideoId,
  readTiktokVideoStats,
  readTiktokStudioContentMetrics,
  tiktokMetricsFromStats,
  readTiktokFollowers,
  parseTiktokCount,
  matchTiktokContentRow,
  isFutureTiktokTimestamp,
  parseTiktokScheduleLocal,
  parseTiktokMonthName,
  resolveTiktokCoverPath,
} = await import('../src/tiktok.mjs');
const { collectors } = await import('../src/metrics.mjs');
const { followerCollectors } = await import('../src/followers.mjs');
const { validateProject } = await import('../src/validate.mjs');

function runMakePublish(mdText, { covers = ['cover-3x4.png'], extraFiles = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(tmpDir, 'ep-'));
  fs.writeFileSync(path.join(dir, '发布素材.md'), mdText);
  // 写入最小合法 faststart mp4 头（ftyp + moov），避免 faststart 报错
  const moov = Buffer.alloc(16);
  moov.writeUInt32BE(8, 0); moov.write('moov', 4, 'latin1');
  moov.writeUInt32BE(8, 8); moov.write('mdat', 12, 'latin1');
  fs.writeFileSync(path.join(dir, '成片.mp4'), moov);
  for (const f of extraFiles) fs.writeFileSync(path.join(dir, f), moov);
  fs.mkdirSync(path.join(dir, '封面'));
  for (const c of covers) fs.writeFileSync(path.join(dir, '封面', c), '');
  const r = spawnSync(process.execPath, [path.join(ROOT, 'src/make-publish.mjs'), path.join(dir, '发布素材.md'), dir], {
    env: { ...process.env, MAITIAN_CONFIG: cfgPath, MAITIAN_DB: dbPath },
    encoding: 'utf8',
  });
  const pj = JSON.parse(fs.readFileSync(path.join(dir, 'publish.json'), 'utf8'));
  return { dir, status: r.status, out: `${r.stdout || ''}${r.stderr || ''}`, pj };
}

test('make-publish 和 validate 支持 TikTok，不依赖发布助手 bundle.js', async () => {
  const md = `# 测试｜TikTok 发布\n\n> 序号：9\n\n## 十二、TikTok\n> 说明行不会进配文\nHello TikTok! Check this demo.\n#ai #coding\n`;
  const r = runMakePublish(md, { covers: ['cover-3x4.png', 'cover-16x9.jpg'], extraFiles: ['成片-tt.mp4'] });
  assert.equal(r.status, 0, r.out);
  assert.doesNotMatch(r.out, /未知平台 tiktok/);
  assert.equal(r.pj.platforms.tiktok.caption, 'Hello TikTok! Check this demo.\n#ai #coding');
  assert.equal(r.pj.platforms.tiktok.video, '成片-tt.mp4');
  assert.deepEqual(r.pj.platforms.tiktok.covers, ['3x4']);

  const v = await validateProject(r.dir);
  assert.equal(v.ok, true, v.text);
  assert.doesNotMatch(v.text, /未知平台 tiktok/);
  assert.match(v.text, /TikTok：caption \d+\/2200；封面 3x4/);
});

test('validateTiktok 校验字数、标签数、时长和链接提醒', () => {
  const tooLong = validateTiktok({
    durationSec: 4200,
    platforms: {
      tiktok: {
        caption: 'a'.repeat(2201) + ' ' + Array.from({ length: 31 }, (_, i) => `#t${i}`).join(' ') + ' https://example.com',
      },
    },
  });
  assert.ok(tooLong.errors.some((e) => /超过上限 2200/.test(e)));
  assert.ok(tooLong.errors.some((e) => /最多 30 个/.test(e)));
  assert.ok(tooLong.errors.some((e) => /最长 60 分钟/.test(e)));
  assert.ok(tooLong.warnings.some((w) => /配文里的链接点不了/.test(w)));

  // 单独裁剪成片-tt.mp4 时，不按主视频时长报错
  const customVideo = validateTiktok({
    durationSec: 4200,
    platforms: { tiktok: { video: '成片-tt.mp4', caption: 'short caption #ai' } },
  }, new Set(['成片.mp4', '成片-tt.mp4']));
  assert.deepEqual(customVideo.errors, []);
});

test('TikTok 作品 ID 与指标解析（JSON 优先 + DOM 兜底）', () => {
  assert.equal(tiktokVideoId('https://www.tiktok.com/@favor/video/7456789012345678901'), '7456789012345678901');
  assert.equal(tiktokVideoId('https://www.tiktok.com/@favor/photo/7456789012345678902?is_from_webapp=1'), '7456789012345678902');
  assert.equal(tiktokVideoId('https://www.tiktok.com/@favor'), '');

  const jsonDoc = {
    getElementById(id) {
      if (id !== '__UNIVERSAL_DATA_FOR_REHYDRATION__') return null;
      return {
        textContent: JSON.stringify({
          __DEFAULT_SCOPE__: {
            'webapp.video-detail': {
              itemInfo: {
                itemStruct: {
                  id: '7456789012345678901',
                  stats: { playCount: 12345, diggCount: 678, commentCount: 45, collectCount: 90, shareCount: 12 },
                },
              },
            },
          },
        }),
      };
    },
    querySelector() { return null; },
  };
  assert.deepEqual(tiktokMetricsFromStats(readTiktokVideoStats(jsonDoc, '7456789012345678901')), {
    views: 12345,
    likes: 678,
    comments: 45,
    favorites: 90,
    shares: 12,
  });

  const domDoc = {
    getElementById() { return null; },
    querySelector(sel) {
      const map = {
        '[data-e2e="like-count"]': { textContent: '1.2K' },
        '[data-e2e="comment-count"]': { textContent: '0' },
        '[data-e2e="undefined-count"]': { textContent: '340' },
        '[data-e2e="share-count"]': { textContent: '2.5万' },
      };
      return map[sel] || null;
    },
  };
  assert.deepEqual(tiktokMetricsFromStats(readTiktokVideoStats(domDoc)), {
    views: null,
    likes: 1200,
    comments: 0,
    favorites: 340,
    shares: 25000,
  });

  // Studio 作品管理页行解析（表头列索引 + 零值保留）
  const headerRow = {
    innerText: '内容 (创建时间)\n隐私\n观看次数\n赞\n评论\n操作',
    children: [
      { innerText: '内容 (创建时间)' },
      { innerText: '隐私' },
      { innerText: '观看次数' },
      { innerText: '赞' },
      { innerText: '评论' },
      { innerText: '操作' },
    ],
  };
  const dataRow = {
    innerText: '05:05\nBack to 20\n所有人\n88\n0\n0',
    children: [
      { innerText: '05:05\nBack to 20' },
      { innerText: '所有人' },
      { innerText: '88' },
      { innerText: '0' },
      { innerText: '0' },
      { innerText: '' },
    ],
  };
  const linkEl = {
    getAttribute(k) { return k === 'href' ? '/@favor9958/video/7697301446714281236' : null; },
    parentElement: dataRow,
  };
  dataRow.parentElement = null;
  dataRow.querySelector = (sel) => (sel === '[data-tt="components_RowLayout_FlexRow"]' ? dataRow : null);
  dataRow.querySelectorAll = () => [linkEl];
  const studioDoc = {
    querySelectorAll(sel) {
      if (sel.includes('a[href*="/video/"]')) return [linkEl];
      if (sel.includes('components_RowLayout_FlexRow')) return [headerRow, dataRow];
      return [];
    },
  };
  assert.deepEqual(tiktokMetricsFromStats(readTiktokStudioContentMetrics(studioDoc, '7697301446714281236')), {
    views: 88,
    likes: 0,
    comments: 0,
    favorites: null,
    shares: null,
  });
  assert.equal(readTiktokStudioContentMetrics(studioDoc, '9999999999'), null);
  assert.equal(typeof collectors.tiktok, 'function');
});

test('TikTok 粉丝读取与作品列表匹配', () => {
  const jsonDoc = {
    getElementById(id) {
      if (id !== '__UNIVERSAL_DATA_FOR_REHYDRATION__') return null;
      return {
        textContent: JSON.stringify({
          __DEFAULT_SCOPE__: { 'webapp.user-detail': { userInfo: { stats: { followerCount: 4321 } } } },
        }),
      };
    },
    querySelector() { return null; },
    body: { innerText: '' },
  };
  assert.equal(parseTiktokCount(readTiktokFollowers(jsonDoc)), 4321);

  const textDoc = {
    getElementById() { return null; },
    querySelector() { return null; },
    body: { innerText: '120 Following  3.4K Followers  50K Likes' },
  };
  assert.equal(parseTiktokCount(readTiktokFollowers(textDoc)), 3400);
  assert.equal(typeof followerCollectors.tiktok, 'function');

  const rows = [
    { title: 'Another video', text: 'Another video Posted', url: 'https://www.tiktok.com/@me/video/111' },
    { title: 'Build an AI agent in 5 mins', text: 'Build an AI agent in 5 mins Scheduled', url: 'https://www.tiktok.com/@me/video/222' },
  ];
  assert.deepEqual(matchTiktokContentRow(rows, 'Build an AI agent in 5 mins #ai #dev'), {
    status: '定时',
    url: 'https://www.tiktok.com/@me/video/222',
  });
  assert.equal(matchTiktokContentRow(rows, 'Completely unrelated text'), null);
});

test('大屏 API 在 batches 启用 tiktok 时返回 TikTok 平台项', async () => {
  const { startWeb } = await import('../src/web.mjs');
  const srv = startWeb();
  await new Promise((r) => srv.once('listening', r));
  try {
    const port = srv.address().port;
    const headers = { cookie: 'mt_key=tk-secret' };
    const res = await fetch(`http://127.0.0.1:${port}/api/overview`, { headers });
    assert.equal(res.status, 200);
    const data = await res.json();
    const tt = data.health.platforms.find((p) => p.id === 'tiktok');
    assert.ok(tt, 'health.platforms 应包含 tiktok');
    assert.equal(tt.name, 'TikTok');
    assert.equal(tt.disabled, false);

    const [boardHtml, mtJs, mtCss] = await Promise.all([
      fetch(`http://127.0.0.1:${port}/board`, { headers }).then((r) => r.text()),
      fetch(`http://127.0.0.1:${port}/static/mt.js`, { headers }).then((r) => r.text()),
      fetch(`http://127.0.0.1:${port}/static/mt.css`, { headers }).then((r) => r.text()),
    ]);
    assert.match(boardHtml, /tiktok:\s*'TikTok'/);
    assert.match(mtJs, /tiktok:\s*'TikTok'/);
    assert.match(mtCss, /--p-tiktok:/);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('TikTok 定时本地时区换算、月份解析与封面路径解析', () => {
  // 北京时间 12-26 08:00 (+08:00) 在 PST (UTC-8, offset=+480) 为 12-25 16:00
  assert.deepEqual(parseTiktokScheduleLocal('2026-12-26T08:00:00+08:00', 480), {
    y: 2026, m: 12, d: 25, hh: 16, mm: 0, hhStr: '16', mmStr: '00', hm: '16:00', dateIso: '2026-12-25', rounded: false,
  });
  // 同时间在北京时区 (UTC+8, offset=-480) 为 12-26 08:00
  assert.deepEqual(parseTiktokScheduleLocal('2026-12-26T08:00:00+08:00', -480), {
    y: 2026, m: 12, d: 26, hh: 8, mm: 0, hhStr: '08', mmStr: '00', hm: '08:00', dateIso: '2026-12-26', rounded: false,
  });
  // 跨年边界与 5 分钟步进取整
  const crossYear = parseTiktokScheduleLocal('2027-01-01T08:03:00+08:00', 480);
  assert.equal(crossYear.dateIso, '2026-12-31');
  assert.equal(crossYear.hm, '16:05');
  assert.equal(crossYear.rounded, true);
  assert.equal(parseTiktokScheduleLocal('not-a-date', 480), null);

  assert.equal(parseTiktokMonthName('十二月'), 12);
  assert.equal(parseTiktokMonthName('1月'), 1);
  assert.equal(parseTiktokMonthName('December'), 12);
  assert.equal(parseTiktokMonthName('Sep'), 9);
  assert.equal(parseTiktokMonthName('invalid'), null);

  const resolved = resolveTiktokCoverPath({
    dir: 'AI数字人/07-test',
    data: {
      covers: { '3x4': '封面/cover-3x4.png', '16x9': '封面/cover-16x9.jpg' },
      platforms: { tiktok: { covers: ['3x4'] } },
    },
  }, '/tmp/root');
  assert.deepEqual(resolved, {
    key: '3x4',
    rel: '封面/cover-3x4.png',
    abs: '/tmp/root/AI数字人/07-test/封面/cover-3x4.png',
  });
});

test('TikTok 列表未来排期时间自动识别为定时，过去时间识别为已发布', () => {
  const nowBefore = Date.parse('2026-12-28T02:00:00-08:00');
  const nowAfter = Date.parse('2026-12-28T16:15:00-08:00');
  assert.equal(isFutureTiktokTimestamp('12月28日 16:00 (GMT-8) Los Angeles', nowBefore), true);
  assert.equal(isFutureTiktokTimestamp('12月28日 16:00 (GMT-8) Los Angeles', nowAfter), false);
  assert.equal(isFutureTiktokTimestamp('Dec 28, 16:00 (GMT-8)', nowBefore), true);

  const rows = [
    {
      title: '平时拿 AI 两小时就能写出一个小网页',
      text: '平时拿 AI 两小时就能写出一个小网页\n12月28日 16:00 (GMT-8) Los Angeles\n所有人',
      url: 'https://www.tiktok.com/@favor9958/video/7724288430842203398',
    },
  ];
  assert.equal(matchTiktokContentRow(rows, '平时拿 AI 两小时就能写出一个小网页 #AI工具', nowBefore).status, '定时');
  assert.equal(matchTiktokContentRow(rows, '平时拿 AI 两小时就能写出一个小网页 #AI工具', nowAfter).status, '已发布');
});

test('validateProject 拦截抖音超过 20 字符的标题（未跳过报错，已跳过警告）', async () => {
  const dir = fs.mkdtempSync(path.join(tmpDir, 'dy-'));
  const moov = Buffer.alloc(16);
  moov.writeUInt32BE(8, 0); moov.write('moov', 4, 'latin1');
  moov.writeUInt32BE(8, 8); moov.write('mdat', 12, 'latin1');
  fs.writeFileSync(path.join(dir, '成片.mp4'), moov);
  fs.writeFileSync(path.join(dir, 'publish.json'), JSON.stringify({
    version: 1, id: 'dy-test', name: '抖音字数测试', video: '成片.mp4',
    platforms: { douyin: { title: '这是一条超过二十个字符上限的测试抖音标题文字', body: '正文' } },
  }));
  const bad = await validateProject(dir);
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => /手机端上限为 20 字/.test(e)));

  fs.writeFileSync(path.join(dir, 'publish.json'), JSON.stringify({
    version: 1, id: 'dy-test', name: '抖音字数测试', video: '成片.mp4',
    platforms: { douyin: { title: '这是一条超过二十个字符上限的测试抖音标题文字', body: '正文', skip: '手动发' } },
  }));
  const skipped = await validateProject(dir);
  assert.equal(skipped.ok, true);
  assert.ok(skipped.warnings.some((w) => /手机端实际限制 20 字/.test(w)));
});

test.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
