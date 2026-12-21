// TikTok 原生驱动：不依赖麦田发布助手商店插件，直接通过专用 Chrome（chrome-shim.mjs）
// 完成登录体检、视频上传与配文填写（停在「待你点发布」）、作品链接回传，以及校验和数据解析。
import path from 'node:path';
import { chrome } from './chrome-shim.mjs';

export const TIKTOK_UPLOAD_URL = 'https://www.tiktok.com/tiktokstudio/upload';
export const TIKTOK_CONTENT_URL = 'https://www.tiktok.com/tiktokstudio/content';
export const TIKTOK_STUDIO_URL = 'https://www.tiktok.com/tiktokstudio';
export const TIKTOK_LOGIN_RE = /\/login(?:\b|\/|\?)|passport\.tiktok\.com|\/signup\b/i;

export const TIKTOK_SPEC = {
  name: 'TikTok',
  fields: { caption: [1, 2200] },
  links: true,
  maxHashtags: 30,
  maxSec: 3600,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const charLen = (s) => [...(s || '')].length;

export function parseTiktokCount(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.round(v);
  if (v == null) return null;
  const s = String(v).replace(/,/g, '').trim();
  const m = s.match(/^([\d.]+)\s*(万|萬|亿|K|M|B|w)?$/i);
  if (!m) return null;
  const k = { 万: 1e4, 萬: 1e4, w: 1e4, 亿: 1e8, k: 1e3, m: 1e6, b: 1e9 }[(m[2] || '').toLowerCase()] || 1;
  return Math.round(parseFloat(m[1]) * k);
}

// 校验 publish.json 里的 platforms.tiktok，补齐商店版 bundle.js 不认识 tiktok 的缺口
export function validateTiktok(b, files = null) {
  const errors = [], warnings = [];
  const p = b?.platforms?.tiktok;
  if (!p) return { errors, warnings };
  const has = (rel) => !files || files.has(rel);
  if (p.skip) {
    warnings.push(`TikTok：跳过（${p.skip}）`);
    return { errors, warnings };
  }
  for (const c of p.covers || []) {
    if (!(b.covers || {})[c]) errors.push(`TikTok：封面 ${c} 没有在 covers 里定义`);
  }
  if (p.video && !has(p.video)) errors.push(`TikTok：找不到这个平台单独指定的视频 ${p.video}`);
  for (const [f, [min, max]] of Object.entries(TIKTOK_SPEC.fields)) {
    const n = charLen(p[f]);
    if (n < min) errors.push(`TikTok：${f} ${n ? `只有 ${n} 字，至少 ${min} 字` : '为空'}`);
    if (n > max) errors.push(`TikTok：${f} ${n} 字，超过上限 ${max}`);
  }
  const caption = p.caption || '';
  const tags = caption.match(/#[^\s#]+/g) || [];
  if (tags.length > TIKTOK_SPEC.maxHashtags) {
    errors.push(`TikTok：话题标签 ${tags.length} 个，最多 ${TIKTOK_SPEC.maxHashtags} 个`);
  }
  if (!p.video && b.durationSec > TIKTOK_SPEC.maxSec) {
    errors.push(`TikTok：视频 ${Math.round(b.durationSec / 60)} 分钟，网页上传最长 ${TIKTOK_SPEC.maxSec / 60} 分钟`);
  }
  if (/https?:\/\//.test(caption)) {
    warnings.push('TikTok：配文里的链接点不了，可以改成「主页简介里的链接」');
  }
  if (b.schedule) {
    warnings.push('TikTok：网页版定时请核对后在上传页开启 Schedule 并手动点发布');
  }
  return { errors, warnings };
}

export function tiktokSummaryLine(b) {
  const p = b?.platforms?.tiktok;
  if (!p || p.skip) return null;
  return `  TikTok：caption ${charLen(p.caption)}/${TIKTOK_SPEC.fields.caption[1]}；封面 ${(p.covers || []).join('+') || '无'}`;
}

export function tiktokVideoId(url) {
  return (String(url || '').match(/\/(?:video|photo)\/(\d+)/) || [])[1] || '';
}

// TikTok Studio 作品管理页（/tiktokstudio/content）按作品 ID 读观看次数、赞、评论
// 公开视频页在部分网络环境会返回 HTTP 403，走自己已登录的 Studio 后台更稳定。
export function readTiktokStudioContentMetrics(document, videoId) {
  if (!videoId) return null;
  const links = [...document.querySelectorAll('a[href*="/video/"], a[href*="/photo/"]')];
  const hit = links.find((a) => new RegExp(`/(?:video|photo)/${videoId}(?:\\b|\\?|#|$)`).test(a.getAttribute('href') || ''));
  if (!hit) return null;
  let box = hit;
  while (box.parentElement && box.parentElement !== document.body) {
    const p = box.parentElement;
    const vids = new Set([...p.querySelectorAll('a[href*="/video/"], a[href*="/photo/"]')].map((x) => (x.getAttribute('href') || '').split('?')[0]));
    if (vids.size > 1) break;
    box = p;
  }
  const row = (box.querySelector && box.querySelector('[data-tt="components_RowLayout_FlexRow"]')) || box;
  const isNum = (s) => /^[\d,.]+\s*[万萬KMB]?$/i.test(s || '');
  const cols = [...(row.children || [])].map((c) => (c.innerText || c.textContent || '').trim());
  // 优先按表头列索引读取（中英文通用）
  const rows = [...document.querySelectorAll('[data-tt="components_RowLayout_FlexRow"]')];
  const header = rows.find((r) => /观看次数|Views/i.test(r.innerText || r.textContent || '') && /评论|Comments/i.test(r.innerText || r.textContent || ''));
  if (header) {
    const hCols = [...(header.children || [])].map((c) => (c.innerText || c.textContent || '').trim());
    const idx = (re) => hCols.findIndex((t) => re.test(t));
    const vi = idx(/观看次数|Views/i);
    const li = idx(/^(?:赞|点赞|Likes?)$/i);
    const ci = idx(/评论|Comments/i);
    if (vi >= 0 && isNum(cols[vi])) {
      return {
        views: cols[vi],
        likes: li >= 0 && isNum(cols[li]) ? cols[li] : null,
        comments: ci >= 0 && isNum(cols[ci]) ? cols[ci] : null,
        favorites: null,
        shares: null,
      };
    }
  }
  // 兜底：跳过第 0 列文案，取行里纯数字列（观看次数、赞、评论）
  const nums = cols.slice(1).filter(isNum);
  if (nums.length >= 3) {
    return { views: nums[0], likes: nums[1], comments: nums[2], favorites: null, shares: null };
  }
  // 最后兜底：行文本末尾连续 3 行数字
  const tail = (box.innerText || box.textContent || '').split('\n').map((s) => s.trim()).filter(Boolean);
  const tailNums = [];
  for (let i = tail.length - 1; i >= 0 && tailNums.length < 3; i--) {
    if (isNum(tail[i])) tailNums.unshift(tail[i]);
    else if (tailNums.length) break;
  }
  if (tailNums.length === 3) {
    return { views: tailNums[0], likes: tailNums[1], comments: tailNums[2], favorites: null, shares: null };
  }
  return null;
}

// 作品页数据读取：优先读内嵌 JSON（精确整数、不依赖界面语言），兜底读 DOM data-e2e
export function readTiktokVideoStats(document, videoId = '') {
  const parseJson = (id) => {
    const el = document.getElementById && document.getElementById(id);
    if (!el || !el.textContent) return null;
    try { return JSON.parse(el.textContent); } catch { return null; }
  };
  const uni = parseJson('__UNIVERSAL_DATA_FOR_REHYDRATION__');
  const scope = uni && uni.__DEFAULT_SCOPE__;
  const item = scope && scope['webapp.video-detail'] && scope['webapp.video-detail'].itemInfo && scope['webapp.video-detail'].itemInfo.itemStruct;
  if (item && (!videoId || String(item.id || '') === String(videoId))) {
    const st = item.stats || item.statsV2;
    if (st) {
      return {
        views: st.playCount ?? null,
        likes: st.diggCount ?? null,
        comments: st.commentCount ?? null,
        favorites: st.collectCount ?? null,
        shares: st.shareCount ?? null,
      };
    }
  }
  const sigi = parseJson('SIGI_STATE');
  const mod = sigi && sigi.ItemModule;
  const sigiItem = mod && (videoId ? mod[videoId] : Object.values(mod)[0]);
  if (sigiItem && sigiItem.stats) {
    const st = sigiItem.stats;
    return {
      views: st.playCount ?? null,
      likes: st.diggCount ?? null,
      comments: st.commentCount ?? null,
      favorites: st.collectCount ?? null,
      shares: st.shareCount ?? null,
    };
  }
  const txt = (sel) => {
    const el = document.querySelector && document.querySelector(sel);
    return el ? (el.textContent || '').trim() : null;
  };
  const views = txt('[data-e2e="video-views"]') ?? txt('[data-e2e="browse-video-views"]');
  const likes = txt('[data-e2e="like-count"]') ?? txt('[data-e2e="browse-like-count"]');
  const comments = txt('[data-e2e="comment-count"]') ?? txt('[data-e2e="browse-comment-count"]');
  const favorites = txt('[data-e2e="undefined-count"]') ?? txt('[data-e2e="collect-count"]');
  const shares = txt('[data-e2e="share-count"]');
  if ([views, likes, comments, favorites, shares].every((v) => v == null || v === '')) return null;
  return { views, likes, comments, favorites, shares };
}

export function tiktokMetricsFromStats(stats) {
  if (!stats || typeof stats !== 'object') return null;
  const out = {
    views: parseTiktokCount(stats.views),
    likes: parseTiktokCount(stats.likes),
    comments: parseTiktokCount(stats.comments),
    favorites: parseTiktokCount(stats.favorites),
    shares: parseTiktokCount(stats.shares),
  };
  if (Object.values(out).every((v) => v == null)) return null;
  return out;
}

// 粉丝数读取：优先读主页/Studio 内嵌 JSON，兜底读 data-e2e 与页面文字
export function readTiktokFollowers(document) {
  const el = document.getElementById && document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__');
  if (el && el.textContent) {
    try {
      const uni = JSON.parse(el.textContent);
      const st = uni?.__DEFAULT_SCOPE__?.['webapp.user-detail']?.userInfo?.stats
        || uni?.__DEFAULT_SCOPE__?.['webapp.user-detail']?.userInfo?.statsV2;
      if (st && st.followerCount != null) return st.followerCount;
    } catch {}
  }
  const e2e = document.querySelector && document.querySelector('[data-e2e="followers-count"]');
  if (e2e && e2e.textContent && e2e.textContent.trim()) return e2e.textContent.trim();
  const bodyText = (document.body && (document.body.innerText || document.body.textContent)) || '';
  const m = bodyText.match(/([\d,.]+\s*[万萬KMB]?)\s*(?:Followers|粉丝|粉絲)\b/i)
    || bodyText.match(/(?:Followers|粉丝|粉絲)\s*[:：]?\s*([\d,.]+\s*[万萬KMB]?)/i);
  return m ? m[1].trim() : null;
}

const normText = (s) => String(s || '').replace(/\s+/g, '').toLowerCase();
const stripTags = (s) => String(s || '').replace(/#[^\s#]+/g, '');

export function matchTiktokContentRow(rows, caption) {
  if (!Array.isArray(rows) || !rows.length || !caption) return null;
  const firstLine = String(caption).split('\n').map((l) => l.trim()).find(Boolean) || '';
  const heads = [
    normText([...firstLine].slice(0, 28).join('')),
    normText([...stripTags(firstLine).trim()].slice(0, 20).join('')),
    normText([...stripTags(caption).trim()].slice(0, 20).join('')),
  ].filter((h) => h.length >= 4);
  if (!heads.length) return null;

  const hit = rows.find((r) => {
    if (!r) return false;
    const hay = normText(`${r.title || ''} ${r.text || ''}`);
    return heads.some((h) => hay.includes(h));
  });
  if (!hit) return null;

  const meta = `${hit.status || ''} ${hit.text || ''}`;
  const status = /scheduled|定时/i.test(meta)
    ? '定时'
    : /under review|processing|审核|处理中/i.test(meta)
      ? '审核中'
      : '已发布';
  return {
    status,
    url: hit.url || '',
    ...(hit.time ? { time: hit.time } : {}),
  };
}

// ---------- 极简 CDP 辅助（仅依赖 chrome-shim.mjs，与商店插件零耦合） ----------

async function cdpSend(tabId, method, params = {}) {
  await chrome.debugger.attach({ tabId });
  await chrome.debugger.sendCommand({ tabId }, 'Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

async function cdpEval(tabId, expression) {
  const r = await cdpSend(tabId, 'Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
}

async function cdpWaitFor(tabId, expression, timeoutMs = 20000, intervalMs = 500) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const v = await cdpEval(tabId, expression);
      if (v) return v;
    } catch {}
    await sleep(intervalMs);
  }
  return null;
}

async function cdpSetFiles(tabId, expr, files) {
  const r = await cdpSend(tabId, 'Runtime.evaluate', { expression: expr });
  if (!r.result || !r.result.objectId) throw new Error('找不到视频上传框（input[type=file]）');
  await cdpSend(tabId, 'DOM.setFileInputFiles', { objectId: r.result.objectId, files });
}

async function cdpClick(tabId, expr) {
  const rect = await cdpEval(tabId, `(()=>{const e=${expr};if(!e)return null;e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return r.width&&r.height?{x:r.x+r.width/2,y:r.y+r.height/2}:null})()`);
  if (!rect) return false;
  await cdpSend(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x, y: rect.y, button: 'none' });
  await cdpSend(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
  await cdpSend(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
  return true;
}

async function cdpKey(tabId, key, code, keyCode, modifiers = 0, text = '') {
  await cdpSend(tabId, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers, ...(text ? { text } : {}) });
  if (text) await cdpSend(tabId, 'Input.dispatchKeyEvent', { type: 'char', key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers, text });
  await cdpSend(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers });
}

const FILE_INPUT_EXPR = `document.querySelector('input[type=file][accept*="video"]') || document.querySelector('input[type=file]')`;
const CAPTION_EDITOR_EXPR = `[...document.querySelectorAll('[contenteditable="true"]')].find(e => e.offsetParent !== null && !e.closest('[role="dialog"]')) || document.querySelector('.public-DraftEditor-content[contenteditable="true"]') || document.querySelector('[contenteditable="true"]')`;
const LOGIN_PROMPT_EXPR = `(() => {
  if (document.querySelector('input[type=file]')) return false;
  const t = (document.body && document.body.innerText) || '';
  return /Log in to TikTok|登录\\s*TikTok|Use QR code|扫码登录/i.test(t) && !/Select video|选择视频|Drop video/i.test(t);
})()`;

// 登录预检：后台打开 TikTok Studio 上传页，确认是否已登录
export async function checkTiktokLogin() {
  let tab;
  const started = Date.now();
  try {
    tab = await chrome.tabs.create({ url: TIKTOK_UPLOAD_URL, active: false });
    const end = started + 60000;
    let res = null;
    while (!res && Date.now() < end) {
      await sleep(1000);
      const t = await chrome.tabs.get(tab.id).catch(() => null);
      if (!t) { res = { ok: false, reason: '页面被关掉了' }; break; }
      if (TIKTOK_LOGIN_RE.test(t.url || '')) { res = { ok: false, reason: 'TikTok没有登录（跳到了登录页）' }; break; }
      if (await cdpEval(tab.id, LOGIN_PROMPT_EXPR).catch(() => false)) { res = { ok: false, reason: 'TikTok没有登录（页面要求登录）' }; break; }
      const ready = await cdpEval(tab.id, `!!(${FILE_INPUT_EXPR})`).catch(() => false);
      if (ready) { res = { ok: true }; break; }
    }
    return { ...(res || { ok: false, reason: '上传页 60 秒没打开（可能没登录、网络慢或被风控拦截）' }), tabId: tab.id, secs: Math.round((Date.now() - started) / 1000) };
  } catch (e) {
    return { ok: false, reason: e.message, tabId: tab && tab.id };
  } finally {
    if (tab) {
      await chrome.debugger.detach({ tabId: tab.id }).catch(() => {});
      chrome.tabs.remove(tab.id).catch(() => {});
    }
  }
}

// 原生发布填写：传视频、填配文、等上传完成，停在「待你发布」（保留标签页由人核对后点 Post）
export async function runTiktokPublish(project, { rootPath, onChange } = {}) {
  const st = { id: 'tiktok', name: 'TikTok', status: '等待', logs: [], tabId: null, failed: false };
  const emit = () => onChange && onChange({ id: st.id, name: st.name, status: st.status, logs: st.logs, tabId: st.tabId });
  const push = (kind, msg) => { st.logs.push({ kind, msg }); emit(); };
  const setStatus = (s) => { st.status = s; emit(); };

  const p = project?.data?.platforms?.tiktok;
  if (!p || p.skip) {
    setStatus('跳过');
    return st;
  }
  const relVideo = p.video || project.data.video;
  const videoPath = path.resolve(rootPath, project.dir, relVideo);

  try {
    setStatus('打开上传页');
    const tab = await chrome.tabs.create({ url: TIKTOK_UPLOAD_URL, active: false });
    st.tabId = tab.id;
    emit();

    const end = Date.now() + 60000;
    let ready = false;
    while (Date.now() < end) {
      await sleep(1000);
      const t = await chrome.tabs.get(tab.id).catch(() => null);
      if (!t) throw new Error('TikTok 上传页被关掉了');
      if (TIKTOK_LOGIN_RE.test(t.url || '') || await cdpEval(tab.id, LOGIN_PROMPT_EXPR).catch(() => false)) {
        push('err', 'TikTok 没有登录，请先在专用 Chrome 登录');
        setStatus('未登录');
        return st;
      }
      if (await cdpEval(tab.id, `!!(${FILE_INPUT_EXPR})`).catch(() => false)) {
        ready = true;
        break;
      }
    }
    if (!ready) throw new Error('TikTok 上传页 60 秒未就绪（可能网络慢或选择器需校准）');

    setStatus('上传视频');
    await cdpSetFiles(tab.id, FILE_INPUT_EXPR, [videoPath]);
    push('ok', `已选择视频：${relVideo}`);

    const editorReady = await cdpWaitFor(tab.id, `!!(${CAPTION_EDITOR_EXPR})`, 60000, 1000);
    if (!editorReady) throw new Error('上传后 60 秒未出现配文编辑框，请检查页面');
    await sleep(1500);

    setStatus('填写配文');
    await cdpClick(tab.id, CAPTION_EDITOR_EXPR);
    await sleep(300);
    // 清空 TikTok 自动填入的视频文件名
    await cdpEval(tab.id, `(()=>{const e=${CAPTION_EDITOR_EXPR};if(!e)return false;e.focus();const s=getSelection();s.selectAllChildren(e);return true})()`);
    await cdpKey(tab.id, 'Backspace', 'Backspace', 8);
    await sleep(300);

    const lines = String(p.caption || '').split('\n');
    for (const [i, line] of lines.entries()) {
      if (line) await cdpSend(tab.id, 'Input.insertText', { text: line });
      if (i < lines.length - 1) await cdpKey(tab.id, 'Enter', 'Enter', 13, 0, '\r');
      await sleep(60);
    }
    await sleep(600);
    const got = await cdpEval(tab.id, `((${CAPTION_EDITOR_EXPR})?.innerText || '').trim()`).catch(() => '');
    push('ok', `已填入配文（页面 ${charLen(got)} 字 / 素材 ${charLen(p.caption)} 字）`);

    if (project.data.schedule) {
      push('info', `这期有定时（${project.data.schedule.replace('T', ' ').slice(0, 16)}）：请在 TikTok 上传页核对并手动开启 Schedule`);
    }

    setStatus('等待上传完成');
    const upReady = await cdpWaitFor(tab.id, `(() => {
      const t = (document.body && document.body.innerText) || '';
      if (/Uploading\\s*\\d+%|上传中\\s*\\d+%|还剩\\s*\\d+\\s*[秒分]|\\b\\d{1,2}(?:\\.\\d+)?%\\b/i.test(t)) return false;
      if (/Uploaded|已上传|Replace|替换/i.test(t)) return true;
      return false;
    })()`, 600000, 2000);
    if (!upReady) {
      push('err', '视频上传 10 分钟仍未完成，请到页面查看');
      setStatus('上传超时');
      return st;
    }
    push('ok', '视频上传完成，等待你核对后点发布');
    setStatus('待你发布');
    return st;
  } catch (e) {
    st.failed = true;
    push('err', e.message || String(e));
    setStatus('异常');
    return st;
  }
}

// 发布后回传链接：打开 TikTok Studio 作品管理页，按配文开头匹配作品
export async function collectTiktokLink(project) {
  const p = project?.data?.platforms?.tiktok;
  if (!p || p.skip) return null;
  let tab;
  try {
    tab = await chrome.tabs.create({ url: TIKTOK_CONTENT_URL, active: false });
    await sleep(6000);
    const t = await chrome.tabs.get(tab.id).catch(() => null);
    if (!t || TIKTOK_LOGIN_RE.test(t.url || '')) return null;
    await cdpWaitFor(tab.id, `document.querySelectorAll('a[href*="/video/"], a[href*="/photo/"]').length > 0`, 20000, 1000);
    const rows = await cdpEval(tab.id, `(() => {
      const seen = new Set(), out = [];
      for (const a of document.querySelectorAll('a[href*="/video/"], a[href*="/photo/"]')) {
        const href = a.getAttribute('href') || '';
        const url = (href.startsWith('http') ? href : new URL(href, location.origin).href).split('?')[0];
        if (!url || seen.has(url)) continue;
        seen.add(url);
        let box = a;
        while (box.parentElement && box.parentElement !== document.body) {
          const p = box.parentElement;
          const vids = new Set([...p.querySelectorAll('a[href*="/video/"], a[href*="/photo/"]')].map((x) => (x.getAttribute('href') || '').split('?')[0]));
          if (vids.size > 1) break;
          box = p;
        }
        const title = (a.innerText || '').trim();
        const text = (box.innerText || title).trim();
        out.push({ title: title || text.split('\\n')[0] || '', text, url });
      }
      return out;
    })()`).catch(() => []);
    return matchTiktokContentRow(rows, p.caption);
  } finally {
    if (tab) {
      await chrome.debugger.detach({ tabId: tab.id }).catch(() => {});
      chrome.tabs.remove(tab.id).catch(() => {});
    }
  }
}
