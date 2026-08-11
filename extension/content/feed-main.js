/**
 * feed-main.js — 主世界（页面环境）桥接脚本：推荐流视频卡片
 *
 * B 站首页卡片可能是自定义元素 + Shadow DOM，隔离世界读不到页面脚本设置
 * 在组件实例上的数据。本脚本在主世界提取 `__data` / `data` 属性，并把
 * `data-bcrf-*` 写到 DOM 属性上（跨世界共享），供隔离世界的 feed.js 使用。
 * 本脚本不使用任何 chrome.* API。
 *
 * 识别策略：
 *   1. bili-video-card 等自定义元素上的组件数据（__data / data）
 *   2. 卡片内部的 a[href*="/video/BV"] 链接（含 Shadow DOM 内）
 *   3. 通用启发式：向上查找卡片祖先
 */
'use strict';
(() => {
  if (window.__bcrFeedBridgeLoaded) return;
  window.__bcrFeedBridgeLoaded = true;

  let timer = null;
  const stamped = new WeakSet();

  // 原生标签预取：主世界 fetch（页面上下文、带 Cookie，绕开 SW 风控）
  const tagQueue = [];
  const tagFetched = new Set();
  const TAG_FETCH_LIMIT = 60;
  let tagFetchCount = 0;
  let tagWorkerStarted = false;

  async function tagWorker() {
    while (tagQueue.length) {
      const { bvid, el } = tagQueue.shift();
      try {
        const resp = await fetch('https://api.bilibili.com/x/tag/archive/tags?bvid=' + encodeURIComponent(bvid), {
          credentials: 'include'
        });
        const ct = resp.headers.get('content-type') || '';
        if (!ct.includes('json')) continue;
        const data = await resp.json();
        if (data && data.code === 0 && Array.isArray(data.data)) {
          const names = data.data.map((t) => String(t.tag_name || '')).filter(Boolean).slice(0, 20);
          if (names.length && el && el.isConnected) {
            el.setAttribute('data-bcrf-native-tags', names.join(','));
          }
        }
      } catch (e) { /* 单个失败忽略 */ }
    }
  }

  function enqueueTagFetch(bvid, el) {
    if (!bvid || tagFetched.has(bvid) || tagFetchCount >= TAG_FETCH_LIMIT) return;
    tagFetched.add(bvid);
    tagFetchCount++;
    tagQueue.push({ bvid, el });
    if (!tagWorkerStarted) {
      tagWorkerStarted = true;
      tagWorker();
      tagWorker();
    }
  }

  function fmtPlay(n) {
    const v = Number(n);
    if (!Number.isFinite(v)) return '';
    if (v >= 100000000) return (v / 100000000).toFixed(1) + '亿';
    if (v >= 10000) return (v / 10000).toFixed(1) + '万';
    return String(v);
  }

  function componentData(el) {
    const d = el.__data || el.data;
    return d && typeof d === 'object' ? d : null;
  }

  function attrOr(el, name, fallback) {
    const v = el.getAttribute && el.getAttribute(name);
    return v || fallback || '';
  }

  function findBvid(el, root) {
    const viaAttr = attrOr(el, 'bvid') || attrOr(el, 'data-bvid');
    if (viaAttr) return viaAttr;
    if (el.href) {
      const m = String(el.href).match(/\/video\/(BV[0-9A-Za-z]+)/);
      if (m) return m[1];
    }
    const q = (scope) => {
      if (!scope || !scope.querySelectorAll) return '';
      const a = scope.querySelector('a[href*="/video/BV"]');
      if (a && a.href) {
        const m = String(a.href).match(/\/video\/(BV[0-9A-Za-z]+)/);
        if (m) return m[1];
      }
      return '';
    };
    const inEl = q(el);
    if (inEl) return inEl;
    if (root && root !== el) return q(root);
    return '';
  }

  function findMid(el, root) {
    const viaAttr = attrOr(el, 'mid') || attrOr(el, 'data-mid') || attrOr(el, 'data-uid');
    if (viaAttr) return viaAttr;
    const q = (scope) => {
      if (!scope || !scope.querySelectorAll) return '';
      const a = scope.querySelector('a[href*="space.bilibili.com"], a[href*="/space/"]');
      if (a && a.href) {
        const m = String(a.href).match(/(?:space\.bilibili\.com\/|\/space\/)(\d+)/);
        if (m) return m[1];
      }
      return '';
    };
    const inEl = q(el);
    if (inEl) return inEl;
    if (root && root !== el) return q(root);
    return '';
  }

  function findText(el, root, selectors) {
    for (const sel of selectors) {
      const node = el.querySelector ? el.querySelector(sel) : null;
      if (node && node.textContent) return node.textContent.trim();
    }
    if (root && root !== el && root.querySelector) {
      for (const sel of selectors) {
        const node = root.querySelector(sel);
        if (node && node.textContent) return node.textContent.trim();
      }
    }
    return '';
  }

  function findTitle(el, root) {
    const d = componentData(el);
    if (d && (d.title || d.name)) return String(d.title || d.name || '');
    const viaTitle = el.getAttribute && el.getAttribute('title');
    if (viaTitle) return viaTitle.trim();
    const t = findText(el, root, ['.bili-video-card__info--tit a', '.info a.title', '.title', 'a[title]']);
    if (t) return t;
    if (el.href) {
      const m = String(el.href).match(/\/video\/BV[0-9A-Za-z]+/);
      if (m) return '';
    }
    return '';
  }

  function findUname(el, root) {
    const d = componentData(el);
    if (d) {
      const owner = d.owner || d.up || {};
      if (owner.name) return String(owner.name);
      if (d.uname) return String(d.uname);
    }
    const t = findText(el, root, ['.bili-video-card__info--owner', '.bili-video-card__info--author a', '.up-name', '.name', 'a[href*="space.bilibili.com"]']);
    return t.replace(/\s*·\s*(?:\d{1,2}-\d{1,2}|昨天|前天|\d+\s*(?:分钟|小时|天)前|刚刚)\s*$/, '');
  }

  function findCover(el, root) {
    const d = componentData(el);
    if (d && (d.pic || d.cover)) return String(d.pic || d.cover || '');
    const q = (scope) => {
      if (!scope || !scope.querySelectorAll) return '';
      const img = scope.querySelector('img');
      return img ? (img.getAttribute('data-src') || img.src || '') : '';
    };
    return q(el) || (root && root !== el ? q(root) : '');
  }

  function findDuration(el, root) {
    const d = componentData(el);
    if (d && d.duration) return String(d.duration);
    return findText(el, root, ['.bili-video-card__stats--duration', '.duration', '.bili-video-card__stats--item .duration']);
  }

  function findPlay(el, root) {
    const d = componentData(el);
    if (d) {
      const st = d.stat || d.stats || {};
      if (st.view !== undefined) return fmtPlay(st.view);
    }
    return findText(el, root, ['.bili-video-card__stats--item .bili-video-card__stats--text', '.play', '.bili-video-card__stats--item']);
  }

  function isAdLike(el, root) {
    const d = componentData(el);
    if (d && (d.ad || d.is_ad || d.ad_info)) return true;
    const text = ((el.textContent || '') + ' ' + (root && root !== el ? (root.textContent || '') : '')).slice(0, 200);
    return /(推广|广告|商业|赞助)/.test(text);
  }

  function stamp(el, root) {
    if (!el || stamped.has(el)) return;
    const bvid = findBvid(el, root);
    if (!bvid) return;
    stamped.add(el);
    const mid = findMid(el, root);
    el.setAttribute('data-bcrf-bvid', bvid);
    el.setAttribute('data-bcrf-mid', mid);
    el.setAttribute('data-bcrf-uname', findUname(el, root).slice(0, 80));
    el.setAttribute('data-bcrf-title', findTitle(el, root).slice(0, 200));
    el.setAttribute('data-bcrf-cover', findCover(el, root));
    el.setAttribute('data-bcrf-duration', findDuration(el, root).slice(0, 30));
    el.setAttribute('data-bcrf-play', findPlay(el, root).slice(0, 30));
    if (isAdLike(el, root)) el.setAttribute('data-bcrf-ad', '1');
    enqueueTagFetch(bvid, el);
  }

  function looksLikeCard(el) {
    if (!el || !el.tagName) return false;
    if (el.tagName === 'BILI-VIDEO-CARD' || el.tagName === 'BILI-FEED-CARD') return true;
    const cl = el.classList;
    if (cl && (
      cl.contains('bili-video-card') ||
      cl.contains('feed-card') ||
      cl.contains('video-card') ||
      cl.contains('card')
    )) return true;
    return false;
  }

  function cardCandidates(root) {
    const out = [];
    const scope = root || document;
    if (!scope.querySelectorAll) return out;
    scope.querySelectorAll('bili-video-card, bili-feed-card, .bili-video-card, .feed-card, .video-card, [data-bvid], [data-bcrf-bvid]').forEach((el) => {
      if (el !== scope && looksLikeCard(el)) out.push(el);
    });
    scope.querySelectorAll('a[href*="/video/BV"]').forEach((a) => {
      let el = a.parentElement;
      for (let i = 0; i < 8 && el && el !== document.body; i++) {
        if (looksLikeCard(el)) {
          out.push(el);
          break;
        }
        el = el.parentElement;
      }
    });
    return out;
  }

  function scan() {
    const roots = [document, document.documentElement];
    for (const root of roots) {
      for (const el of cardCandidates(root)) {
        // 卡片自身或其 Shadow DOM 内的链接
        const sr = el.shadowRoot;
        stamp(el, sr || document);
      }
    }
  }

  function schedule() {
    if (timer) return;
    timer = setTimeout(() => { timer = null; scan(); }, 250);
  }

  new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });
  scan();
  setInterval(schedule, 3000); // 兜底轮询
})();
