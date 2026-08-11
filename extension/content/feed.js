/**
 * feed.js — 隔离世界：B 站首页推荐流过滤器（学习过滤器 V0.1）
 *
 * 职责：
 *   1. 识别首页推荐流视频卡片（优先 data-bcrf-* 属性，兜底轻 DOM 解析）
 *   2. 按本地规则判断：UP 主黑名单 / 拒绝标签 / 广告
 *   3. 静默隐藏（display:none，不删除 DOM）；观察模式只记录不隐藏
 *   4. 卡片悬浮操作：＋标签 / 拉黑UP / 隐藏
 *   5. 底部控制条：模式切换、打开设置
 *   6. 事件批量上报（统计 + 观察日志）
 * 数据读写全部通过 chrome.runtime 消息转发给 background，完全本地。
 */
'use strict';
(() => {
  if (window.__bcrFeedLoaded) return;
  window.__bcrFeedLoaded = true;

  // V0.1 仅处理首页推荐流
  const IS_HOME = /^https:\/\/(www\.)?bilibili\.com\/?(\?.*)?$/.test(location.href);

  const state = {
    settings: null,
    stats: null,
    processed: new WeakSet(),
    cardInfo: new Map(), // card -> {info, hidden, eventSent}
    eventQueue: [],
    eventTimer: null,
    wouldHideCount: 0,
    seenThisSession: new Set(), // 按 bvid+action 去重，避免重复计数
    pill: null,
    menu: null
  };

  /* ---------------- 基础工具 ---------------- */

  const debounce = (fn, ms) => {
    let t = null;
    return (...args) => { clearTimeout(t); t = setTimeout(() => { t = null; fn(...args); }, ms); };
  };

  function send(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (resp) => {
          if (chrome.runtime.lastError) resolve({ error: chrome.runtime.lastError.message });
          else resolve(resp);
        });
      } catch (e) { resolve({ error: String(e) }); }
    });
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /* ---------------- 状态 ---------------- */

  async function loadState() {
    const r = await send({ type: 'GET_FILTER_STATE' });
    if (!r.error) {
      state.settings = r.settings;
      state.stats = r.stats;
    }
  }

  /* ---------------- 卡片收集与信息提取 ---------------- */

  function cardFromLink(a) {
    let el = a.parentElement;
    let best = null;
    for (let i = 0; i < 8 && el && el !== document.body; i++) {
      if (looksLikeCard(el)) {
        best = el;
      }
      if (el.id === 'i_cecream' || el.tagName === 'MAIN' || el.id === 'app' || el.id === 'home-container') break;
      el = el.parentElement;
    }
    return best;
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

  function collectCards() {
    const cards = new Set();
    document.querySelectorAll('bili-video-card, bili-feed-card, .bili-video-card, .feed-card, .video-card, [data-bvid]').forEach((el) => {
      if (!looksLikeCard(el)) return;
      if (el.getAttribute && el.getAttribute('data-bcrf-bvid')) cards.add(el);
      else if (el.querySelector && el.querySelector('a[href*="/video/BV"]')) cards.add(el);
    });
    document.querySelectorAll('a[href*="/video/BV"]').forEach((a) => {
      const c = cardFromLink(a);
      if (c) cards.add(c);
    });
    // 只保留最外层卡片，避免同时处理包装层与内部卡片导致重复
    const list = [...cards];
    return list.filter((c) => !list.some((o) => o !== c && o.contains(c)));
  }

  function extractInfo(card) {
    const ga = (n) => (card.getAttribute ? card.getAttribute(n) : '') || '';
    let bvid = ga('data-bcrf-bvid');
    let title = ga('data-bcrf-title');
    let mid = ga('data-bcrf-mid');
    let uname = ga('data-bcrf-uname');
    let cover = ga('data-bcrf-cover');
    let duration = ga('data-bcrf-duration');
    let playText = ga('data-bcrf-play');
    let isAd = ga('data-bcrf-ad') === '1';
    const nativeTags = (ga('data-bcrf-native-tags') || '').split(',').map((s) => s.trim()).filter(Boolean);

    const link = card.querySelector ? card.querySelector('a[href*="/video/BV"]') : null;
    if (!bvid && link && link.href) {
      const m = String(link.href).match(/\/video\/(BV[0-9A-Za-z]+)/);
      if (m) bvid = m[1];
    }
    if (!title) {
      const h3 = card.querySelector ? card.querySelector('h3.bili-video-card__info--tit') : null;
      const tAttr = h3 ? (h3.getAttribute('title') || '') : '';
      title = link ? (link.getAttribute('title') || '') : '';
      title = title || tAttr || (h3 && h3.textContent ? h3.textContent.trim() : '') || (link ? link.textContent.trim() : '');
    }
    if (!mid) {
      const a = card.querySelector ? card.querySelector('a[href*="space.bilibili.com"], a[href*="/space/"]') : null;
      if (a) {
        const m = String(a.href).match(/(?:space\.bilibili\.com\/|\/space\/)(\d+)/);
        if (m) mid = m[1];
      }
    }
    if (!uname) {
      const a = card.querySelector ? card.querySelector('a[href*="space.bilibili.com"], a[href*="/space/"]') : null;
      if (a) {
        const clone = a.cloneNode(true);
        clone.querySelectorAll('svg').forEach((s) => s.remove());
        uname = (clone.textContent || '').trim().replace(/\s*·\s*(?:\d{1,2}-\d{1,2}|昨天|前天|\d+\s*(?:分钟|小时|天)前|刚刚)\s*$/, '');
      }
    }
    if (!isAd) {
      const text = (card.textContent || '').slice(0, 300);
      if (/(推广|广告|商业|赞助)/.test(text)) isAd = true;
      else if (card.querySelector && card.querySelector('a[href*="cm.bilibili.com"], a[href*="mall.bilibili.com"], a[href*="live.bilibili.com"]')) isAd = true;
      else if (!link && /\b(ad|promo)\b/.test(String(card.className || ''))) isAd = true;
    }
    if (!duration) {
      const d = card.querySelector ? card.querySelector('.bili-video-card__stats__duration') : null;
      if (d) duration = d.textContent.trim();
    }
    if (!playText) {
      const p = card.querySelector ? card.querySelector('.bili-video-card__stats--text') : null;
      if (p) playText = p.textContent.trim();
    }
    if (!cover) {
      const img = card.querySelector ? card.querySelector('img') : null;
      if (img) cover = img.getAttribute('data-src') || img.src || '';
    }
    return {
      bvid, title, mid, uname, cover, duration, playText, isAd, nativeTags
    };
  }

  /* ---------------- 规则判断 ---------------- */

  function isBlocked(info) {
    if (!info.mid && !info.uname) return false;
    return (state.settings.blockedCreators || []).some((c) => {
      if (c.mid && info.mid && String(c.mid) === String(info.mid)) return true;
      if (!c.mid && c.name && info.uname && String(c.name) === String(info.uname)) return true;
      return false;
    });
  }

  function hitRejectTags(info) {
    if (!info.bvid || !info.title) return false;
    // 首页卡片无空间上下文：只应用"全局（所有空间）"的拒绝标签；空间级标签在学习空间/视频页生效
    const rt = (state.settings.rejectTags || [])
      .map((t) => {
        const e = typeof t === 'string' ? { tag: t, scope: 'global' } : t;
        return (e && e.scope !== 'space' && e.tag) ? String(e.tag).toLowerCase() : '';
      })
      .filter(Boolean);
    const vt = ((state.settings.videoTags || {})[info.bvid] || {}).tags || [];
    const title = info.title.toLowerCase();
    if (vt.some((t) => rt.includes(String(t).toLowerCase()))) return true; // 视频标签命中拒绝标签
    return rt.some((t) => title.includes(t)); // 标题关键词命中
  }

  function reasonsOf(info) {
    const reasons = [];
    if (!state.settings.enabled) return reasons;
    if (info.isAd && state.settings.hideAds) reasons.push('ad');
    if (isBlocked(info) && state.settings.hideBlockedCreators) reasons.push('creator');
    if (info.bvid && hitRejectTags(info) && state.settings.hideRejectedTags) reasons.push('tag');
    return reasons;
  }

  /* ---------------- 处理与隐藏 ---------------- */

  function processCards(cards) {
    for (const card of cards) {
      if (!card || !card.isConnected) continue;
      const info = extractInfo(card);
      if (!info.bvid && !info.isAd) {
        // 暂未识别（内容可能懒加载）：不标记为已处理，允许后续扫描重试
        continue;
      }
      const prev = state.cardInfo.get(card);
      if (state.processed.has(card) && prev) {
        if (prev.info.bvid === info.bvid) {
          const hadTags = prev.info.nativeTags && prev.info.nativeTags.length;
          prev.info = info; // 更新信息（标题/UP 名可能后加载）
          if (!hadTags && info.nativeTags && info.nativeTags.length && !prev.hidden) {
            saveNativeTags(info); // 主世界预取到标签后补写入学习记录
          }
          continue;
        }
        resetCard(card); // 卡片被 B 站复用（无限滚动虚拟化）：重置后重新判断
      }
      state.processed.add(card);
      state.cardInfo.set(card, { info, hidden: false, eventSent: false });
      decide(card, info, false);
    }
  }

  function decide(card, info, isReapply) {
    if (!state.settings.enabled) {
      // 功能关闭：恢复显示、移除操作与标记，不做任何处理
      if (card.style.display === 'none') {
        card.style.display = '';
        card.removeAttribute('data-bcrf-hidden');
        card.classList.remove('bcrf-hidden');
      }
      removeActions(card);
      clearWouldHide(card);
      return;
    }
    const reasons = reasonsOf(info);
    const observation = !!state.settings.observationMode;
    const shouldHide = reasons.length > 0 && !observation;
    const entry = state.cardInfo.get(card) || { hidden: false, eventSent: false };

    if (shouldHide) {
      hideCard(card, reasons);
      if (!isReapply || !entry.hidden) {
        entry.hidden = true;
        queueEvent({ bvid: info.bvid, title: info.title, creatorMid: info.mid, creatorName: info.uname, cover: info.cover, duration: info.duration, playText: info.playText, reasons, action: 'hidden' });
      }
    } else {
      showCard(card, reasons);
      if (entry.hidden) {
        // 之前隐藏，现在规则变化改为保留（少见），不计入事件
        entry.hidden = false;
      }
      if (!isReapply || reasons.length) {
        if (!entry.eventSent) {
          entry.eventSent = true;
          queueEvent({ bvid: info.bvid, title: info.title, creatorMid: info.mid, creatorName: info.uname, cover: info.cover, duration: info.duration, playText: info.playText, reasons, action: 'kept' });
          if (reasons.length === 0) saveNativeTags(info);
        }
      }
    }
    state.cardInfo.set(card, entry);
    if (isReapply) updatePill();
  }

  function hideCard(card, reasons) {
    if (card.style.display !== 'none') {
      card.style.display = 'none';
      card.setAttribute('data-bcrf-hidden', reasons.join(','));
      card.classList.add('bcrf-hidden');
    }
    removeActions(card);
    clearWouldHide(card);
  }

  function saveNativeTags(info) {
    if (!info.bvid || !info.nativeTags || !info.nativeTags.length) return;
    send({ type: 'SAVE_VIDEO_NATIVE_TAGS', bvid: info.bvid, tags: info.nativeTags });
  }

  function showCard(card, reasons) {
    if (card.style.display === 'none') {
      card.style.display = '';
      card.removeAttribute('data-bcrf-hidden');
      card.classList.remove('bcrf-hidden');
    }
    if (reasons.length) markWouldHide(card, reasons);
    else clearWouldHide(card);
    attachActions(card);
  }

  function resetCard(card) {
    if (card.style.display === 'none') card.style.display = '';
    card.removeAttribute('data-bcrf-hidden');
    card.removeAttribute('data-bcrf-would-reasons');
    card.classList.remove('bcrf-hidden', 'bcrf-would-hide');
    removeActions(card);
    clearWouldHide(card);
    state.processed.delete(card);
    state.cardInfo.delete(card);
  }

  /* ---------------- 观察模式标记 ---------------- */

  function ensureCardPositioned(card) {
    try {
      if (getComputedStyle(card).position === 'static') card.style.position = 'relative';
    } catch (e) { /* 忽略 */ }
  }

  function markWouldHide(card, reasons) {
    card.classList.add('bcrf-would-hide');
    card.setAttribute('data-bcrf-would-reasons', reasons.join(','));
    ensureCardPositioned(card);
    const host = card.shadowRoot || card;
    if (host.querySelector && !host.querySelector('.bcrf-would-chip')) {
      const chip = document.createElement('div');
      chip.className = 'bcrf-would-chip';
      chip.textContent = '将被过滤';
      chip.title = '原因：' + reasons.map((r) => ({ ad: '疑似广告', creator: 'UP 主黑名单', tag: '拒绝标签', manual: '手动隐藏' }[r] || r)).join('、');
      host.appendChild(chip);
    }
  }

  function clearWouldHide(card) {
    const host = card.shadowRoot || card;
    const chip = host.querySelector && host.querySelector('.bcrf-would-chip');
    if (chip) chip.remove();
    card.classList.remove('bcrf-would-hide');
    card.removeAttribute('data-bcrf-would-reasons');
  }

  /* ---------------- 卡片悬浮操作 ---------------- */

  const UI_CSS = `
    .bcrf-actions {
      position:absolute; top:8px; right:8px; z-index:9999;
      display:none; align-items:center; gap:4px;
      background:rgba(255,255,255,.96); border:1px solid #e5e6eb; border-radius:8px;
      padding:3px; box-shadow:0 2px 8px rgba(0,0,0,.15); font-size:12px;
    }
    .bcrf-act {
      border:1px solid #d3d5d9; background:#fff; color:#61666d;
      border-radius:6px; padding:2px 7px; cursor:pointer; font-size:12px; line-height:1.6;
    }
    .bcrf-act:hover { border-color:#fb7299; color:#fb7299; }
    .bcrf-would-chip {
      position:absolute; top:6px; right:6px; z-index:9998;
      background:rgba(250,120,120,.92); color:#fff; font-size:11px;
      border-radius:8px; padding:1px 7px; line-height:1.7;
      box-shadow:0 1px 4px rgba(0,0,0,.2); pointer-events:none;
    }
  `;

  function ensureUiStyle(host) {
    if (!host || !host.querySelector) return;
    if (host.querySelector('style.bcrf-ui')) return;
    const st = document.createElement('style');
    st.className = 'bcrf-ui';
    st.textContent = UI_CSS;
    host.appendChild(st);
  }

  function removeActions(card) {
    if (card.__bcrfActions) {
      card.__bcrfActions.remove();
      card.__bcrfActions = null;
    }
    if (card.__bcrfHandlers) {
      const { show, hide } = card.__bcrfHandlers;
      card.removeEventListener('mouseenter', show);
      card.removeEventListener('mouseleave', hide);
      card.__bcrfHandlers = null;
    }
  }

  function attachActions(card) {
    if (card.__bcrfActions) return;
    const host = card.shadowRoot || card;
    if (!host || !host.appendChild) return;
    ensureUiStyle(host);
    ensureCardPositioned(card);

    const bar = document.createElement('div');
    bar.className = 'bcrf-actions';
    const mk = (act, label) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'bcrf-act';
      b.dataset.act = act;
      b.textContent = label;
      return b;
    };
    bar.appendChild(mk('tag', '＋标签'));
    bar.appendChild(mk('block', '拉黑UP'));
    bar.appendChild(mk('hide', '隐藏'));

    bar.addEventListener('click', async (e) => {
      const btn = e.target.closest && e.target.closest('button');
      if (!btn) return;
      e.preventDefault();
      e.stopPropagation();
      const info = (state.cardInfo.get(card) || {}).info;
      if (!info) return;
      const act = btn.dataset.act;
      if (act === 'tag') openTagMenu(card, info);
      else if (act === 'block') await blockCreator(card, info);
      else if (act === 'hide') manualHide(card, info);
    });

    const show = () => { if (bar.isConnected) bar.style.display = 'flex'; };
    const hide = () => { if (bar.isConnected) bar.style.display = 'none'; };
    card.addEventListener('mouseenter', show);
    card.addEventListener('mouseleave', hide);
    bar.addEventListener('mouseenter', show);
    bar.addEventListener('mouseleave', hide);
    card.__bcrfHandlers = { show, hide };
    bar.style.display = 'none';
    host.appendChild(bar);
    card.__bcrfActions = bar;
  }

  async function blockCreator(card, info) {
    if (!info.mid && !info.uname) return;
    const r = await send({ type: 'ADD_BLOCKED_CREATOR', mid: info.mid, name: info.uname, reason: 'B 站页面拉黑' });
    if (r.error) return;
    hideCard(card, ['creator']);
    const entry = state.cardInfo.get(card);
    if (entry) {
      entry.hidden = true;
      entry.eventSent = true;
      state.cardInfo.set(card, entry);
    }
    queueEvent({ bvid: info.bvid, title: info.title, creatorMid: info.mid, creatorName: info.uname, cover: info.cover, duration: info.duration, playText: info.playText, reasons: ['creator', 'manual'], action: 'hidden' });
  }

  function manualHide(card, info) {
    hideCard(card, ['manual']);
    const entry = state.cardInfo.get(card);
    if (entry) {
      entry.hidden = true;
      entry.eventSent = true;
      state.cardInfo.set(card, entry);
    }
    queueEvent({ bvid: info.bvid, title: info.title, creatorMid: info.mid, creatorName: info.uname, cover: info.cover, duration: info.duration, playText: info.playText, reasons: ['manual'], action: 'hidden' });
  }

  /* ---------------- 视频标签菜单 ---------------- */

  function closeMenu() {
    if (state.menu) {
      state.menu.remove();
      state.menu = null;
    }
    document.removeEventListener('click', onDocClick, true);
    document.removeEventListener('keydown', onEsc, true);
  }

  function onDocClick(e) {
    if (state.menu && !state.menu.contains(e.target)) closeMenu();
  }

  function onEsc(e) {
    if (e.key === 'Escape') closeMenu();
  }

  async function openTagMenu(card, info) {
    closeMenu();
    await sleep(0);
    const menu = document.createElement('div');
    menu.className = 'bcrf-tag-menu';

    const head = document.createElement('div');
    head.className = 'bcrf-tag-menu-head';
    const t = document.createElement('span');
    t.textContent = '视频标签：' + (info.bvid || '未知');
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'bcrf-tag-menu-close';
    x.textContent = '×';
    x.addEventListener('click', closeMenu);
    head.append(t, x);
    menu.appendChild(head);

    const list = document.createElement('div');
    list.className = 'bcrf-tag-menu-list';
    menu.appendChild(list);

    const row = document.createElement('div');
    row.className = 'bcrf-tag-menu-row';
    const input = document.createElement('input');
    input.type = 'text';
    input.placeholder = '输入标签，回车添加';
    input.maxLength = 20;
    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'bcrf-act';
    addBtn.textContent = '添加';
    row.append(input, addBtn);
    menu.appendChild(row);

    const hint = document.createElement('div');
    hint.className = 'bcrf-tag-menu-hint';
    hint.textContent = '标签完全本地保存；若与拒绝标签相同，该视频会被过滤。';
    menu.appendChild(hint);

    const refresh = async () => {
      const r = await send({ type: 'GET_FILTER_STATE' });
      if (r.error || !r.settings) return;
      state.settings = r.settings;
      const tags = ((r.settings.videoTags || {})[info.bvid] || {}).tags || [];
      list.innerHTML = '';
      if (!tags.length) {
        const empty = document.createElement('div');
        empty.className = 'bcrf-tag-menu-empty';
        empty.textContent = '暂无标签';
        list.appendChild(empty);
      }
      for (const tag of tags) {
        const chip = document.createElement('span');
        chip.className = 'bcrf-tag-chip';
        chip.textContent = tag + ' ×';
        chip.title = '点击移除';
        chip.addEventListener('click', async () => {
          await send({ type: 'SET_VIDEO_TAG', bvid: info.bvid, tag, action: 'remove' });
          refresh();
        });
        list.appendChild(chip);
      }
    };

    const addTag = async () => {
      const tag = input.value.trim();
      if (!tag) return;
      await send({ type: 'SET_VIDEO_TAG', bvid: info.bvid, tag, action: 'add' });
      input.value = '';
      refresh();
    };
    addBtn.addEventListener('click', addTag);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') addTag(); });
    refresh();

    document.body.appendChild(menu);
    state.menu = menu;
    const rect = card.getBoundingClientRect();
    const w = 280;
    const left = Math.min(rect.left, window.innerWidth - w - 8);
    let top = rect.bottom + 6;
    if (top + 260 > window.innerHeight - 8) top = Math.max(8, rect.top - 260);
    menu.style.left = Math.max(8, left) + 'px';
    menu.style.top = top + 'px';
    setTimeout(() => document.addEventListener('click', onDocClick, true), 0);
    document.addEventListener('keydown', onEsc, true);
  }

  /* ---------------- 事件上报 ---------------- */

  function queueEvent(ev) {
    const key = ev.action + ':' + (ev.bvid || '');
    if (state.seenThisSession.has(key)) return;
    state.seenThisSession.add(key);
    state.eventQueue.push(ev);
    if (!state.eventTimer) state.eventTimer = setTimeout(flushEvents, 2000);
    if (state.eventQueue.length >= 30) flushEvents();
  }

  async function flushEvents() {
    state.eventTimer = null;
    if (!state.eventQueue.length) return;
    const evs = state.eventQueue.splice(0, state.eventQueue.length);
    const r = await send({ type: 'RECORD_FILTER_EVENTS', events: evs });
    if (!r.error && r.stats) {
      state.stats = r.stats;
      updatePill();
    }
  }

  /* ---------------- 左下角悬浮边缘控件 ---------------- */

  function setupPill() {
    const pill = document.createElement('div');
    pill.className = 'bcrf-edge';
    pill.innerHTML =
      '<div class="bcrf-edge-tab">学习过滤</div>' +
      '<div class="bcrf-edge-panel">' +
        '<div class="bcrf-edge-state"></div>' +
        '<div class="bcrf-edge-stats"></div>' +
        '<div class="bcrf-edge-btns">' +
          '<button type="button" class="bcrf-pill-btn" data-act="toggle"></button>' +
          '<button type="button" class="bcrf-pill-btn" data-act="learn">学习</button>' +
          '<button type="button" class="bcrf-pill-btn" data-act="settings">设置</button>' +
        '</div>' +
      '</div>';
    pill.querySelector('[data-act="toggle"]').addEventListener('click', onToggleBtn);
    pill.querySelector('[data-act="learn"]').addEventListener('click', () => { send({ type: 'OPEN_LEARNING_PAGE' }); });
    pill.querySelector('[data-act="settings"]').addEventListener('click', () => { send({ type: 'OPEN_OPTIONS_PAGE' }); });
    document.body.appendChild(pill);
    state.pill = pill;
    updatePill();
  }

  async function onToggleBtn() {
    if (!state.settings) return;
    if (!state.settings.enabled) {
      const r = await send({ type: 'UPDATE_FILTER_SETTINGS', patch: { enabled: true } });
      if (!r.error) state.settings = r.settings;
    } else {
      const observationMode = !state.settings.observationMode;
      const r = await send({ type: 'UPDATE_FILTER_SETTINGS', patch: { observationMode } });
      if (!r.error) state.settings = r.settings;
    }
    reapplyAll();
  }

  function updatePill() {
    if (!state.pill) return;
    const s = state.settings;
    const st = state.stats;
    const stateEl = state.pill.querySelector('.bcrf-edge-state');
    const statsEl = state.pill.querySelector('.bcrf-edge-stats');
    const toggleBtn = state.pill.querySelector('[data-act="toggle"]');
    if (!s) return;
    if (!s.enabled) {
      stateEl.textContent = '学习过滤：已关闭';
      statsEl.textContent = '默认不启用；开启后才检查视频与过滤';
      toggleBtn.textContent = '开启';
      toggleBtn.title = '开启学习过滤器（过滤 + 卡片操作）';
    } else if (s.observationMode) {
      stateEl.textContent = '学习过滤：观察中';
      toggleBtn.textContent = '改为过滤';
      toggleBtn.title = '切换为过滤模式（静默隐藏命中规则的视频）';
      let text = '发现 ' + (st ? st.discovered : 0) + ' · 已过滤 ' + (st ? st.hidden : 0);
      if (state.wouldHideCount > 0) text += ' · 将过滤 ' + state.wouldHideCount;
      statsEl.textContent = text;
    } else {
      stateEl.textContent = '学习过滤：过滤中';
      toggleBtn.textContent = '改为观察';
      toggleBtn.title = '切换为观察模式（只记录不隐藏）';
      statsEl.textContent = '发现 ' + (st ? st.discovered : 0) + ' · 已过滤 ' + (st ? st.hidden : 0);
    }
  }

  function reapplyAll() {
    for (const [card, entry] of state.cardInfo) {
      if (!card.isConnected) continue;
      decide(card, entry.info, true);
    }
    // 重新统计观察模式下"将过滤"数量
    state.wouldHideCount = 0;
    for (const [card, entry] of state.cardInfo) {
      if (!card.isConnected || entry.hidden) continue;
      if (reasonsOf(entry.info).length) state.wouldHideCount++;
    }
    updatePill();
  }

  /* ---------------- 扫描 ---------------- */

  function scan() {
    if (!state.settings) return;
    if (!state.settings.enabled) {
      updatePill();
      return; // 功能关闭：不检查任何卡片
    }
    processCards(collectCards());
    // 维护观察模式"将过滤"计数
    state.wouldHideCount = 0;
    for (const [card, entry] of state.cardInfo) {
      if (!card.isConnected || entry.hidden) continue;
      if (reasonsOf(entry.info).length) state.wouldHideCount++;
    }
    updatePill();
  }

  /* ---------------- 设置变更 ---------------- */

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.bcrf_settings) {
      state.settings = changes.bcrf_settings.newValue;
      reapplyAll();
    }
    if (changes.bcrf_stats) {
      state.stats = changes.bcrf_stats.newValue;
      updatePill();
    }
  });

  /* ---------------- 初始化 ---------------- */

  async function init() {
    if (!IS_HOME) return;
    await loadState();
    if (!state.settings) return;
    setupPill();
    scan();
    new MutationObserver(debounce(scan, 300)).observe(document.body || document.documentElement, { childList: true, subtree: true });
    window.addEventListener('scroll', debounce(scan, 300), { passive: true }); // 滚动兜底（B 站懒加载/虚拟化场景）
    setInterval(scan, 3000); // 兜底轮询
    setInterval(flushEvents, 5000); // 兜底上报
  }

  init();
})();
