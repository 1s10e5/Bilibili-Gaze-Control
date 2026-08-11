/**
 * content.js — 隔离世界
 * 职责：
 *   1. 识别 B 站评论区（Shadow DOM 内），读取 data-bcr-* 属性（由 content-main.js 在主世界写入）
 *   2. 在评论操作区插入 "+" 标签按钮，点击弹出标签选择菜单
 *   3. 显示评论级标签（最多 4 个，按数量排序）与质疑数
 *   4. 显示作者历史标签统计（用户级）
 *   5. 信誉排序增强（默认关闭，点击页面右下角开关启用）
 * 数据读写全部通过 chrome.runtime 消息转发给 background（IndexedDB），完全本地。
 */
'use strict';
(() => {
  if (window.__bcrContentLoaded) return;
  window.__bcrContentLoaded = true;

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

  function getVideoId() {
    const m = location.pathname.match(/\/video\/(BV[0-9A-Za-z]+)/);
    return m ? m[1] : location.pathname;
  }

  /* ---------------- 状态 ---------------- */

  const state = {
    currentUid: '',
    enabled: false, // 主开关：默认关闭，开启后才显示评论标签 UI
    feed: null,           // bili-comments.shadowRoot > #feed
    seen: new WeakSet(),  // 已处理的评论元素（防重复处理）
    pending: new Map(),   // rpid -> data（待批量查询）
    elByRpid: new Map(),  // rpid -> {el, data, isRoot}
    cache: new Map(),     // rpid -> QUERY_COMMENTS 结果
    userCache: new Map(), // mid -> QUERY_USERS 结果
    tags: null,           // 全部标签定义
    sortEnabled: false,
    menuEl: null,
    flushScheduled: false
  };

  const flushPending = debounce(() => { state.flushScheduled = false; doFlush(); }, 400);

  /* ---------------- 评论识别 ---------------- */

  function readData(el) {
    const rpid = el.getAttribute('data-bcr-rpid');
    if (!rpid) return null;
    return {
      rpid,
      mid: el.getAttribute('data-bcr-mid') || '',
      uname: el.getAttribute('data-bcr-uname') || '',
      avatar: el.getAttribute('data-bcr-avatar') || '',
      content: el.getAttribute('data-bcr-content') || ''
    };
  }

  async function readDataWithRetry(el) {
    const delays = [0, 200, 600, 1500, 3000];
    for (const d of delays) {
      if (d) await sleep(d);
      const data = readData(el);
      if (data) return data;
    }
    return null;
  }

  function ensureCommentsRoot() {
    if (state.feed && !state.feed.isConnected) state.feed = null; // SPA 导航后重建
    if (state.feed) {
      showSortBar();
      return;
    }
    const host = document.querySelector('#commentapp bili-comments') || document.querySelector('bili-comments');
    if (!host || !host.shadowRoot) return;
    const feed = host.shadowRoot.querySelector('#feed');
    if (!feed) return;
    state.feed = feed;
    new MutationObserver(debouncedHandleFeedChange).observe(feed, { childList: true, subtree: true });
    showSortBar();
    handleFeedChange();
  }

  function watchThread(thread) {
    if (thread.__bcrWatched) return;
    thread.__bcrWatched = true;
    if (thread.shadowRoot) {
      new MutationObserver(debouncedHandleFeedChange).observe(thread.shadowRoot, { childList: true, subtree: true });
    }
  }

  const debouncedHandleFeedChange = debounce(handleFeedChange, 250);

  function handleFeedChange() {
    if (!state.feed) return;
    state.feed.querySelectorAll('bili-comment-thread-renderer').forEach((thread) => {
      watchThread(thread);
      processThread(thread);
    });
  }

  function processThread(thread) {
    const sr = thread.shadowRoot;
    if (!sr) return;
    const commentEl = sr.querySelector('bili-comment-renderer');
    if (commentEl) processCommentEl(commentEl, true);
    const repliesHost = sr.querySelector('bili-comment-replies-renderer');
    if (repliesHost && repliesHost.shadowRoot) {
      const exp = repliesHost.shadowRoot.querySelector('#expander-contents');
      if (exp) {
        exp.querySelectorAll('bili-comment-reply-renderer').forEach((r) => processCommentEl(r, false));
      }
    }
  }

  async function processCommentEl(el, isRoot) {
    if (state.seen.has(el)) return;
    state.seen.add(el);
    const data = await readDataWithRetry(el);
    if (!data) {
      state.seen.delete(el); // 数据暂不可用，允许后续重试
      return;
    }
    state.elByRpid.set(data.rpid, { el, data, isRoot });
    state.pending.set(data.rpid, data);
    if (!state.flushScheduled) { state.flushScheduled = true; flushPending(); }
  }

  async function doFlush() {
    if (!state.pending.size) return;
    const dataList = [...state.pending.values()];
    state.pending.clear();
    const rpids = [...new Set(dataList.map((d) => d.rpid))];
    const mids = [...new Set(dataList.map((d) => d.mid).filter(Boolean))];
    const [cRes, uRes] = await Promise.all([
      send({ type: 'QUERY_COMMENTS', ids: rpids, uid: state.currentUid }),
      send({ type: 'QUERY_USERS', ids: mids })
    ]);
    if (cRes.error || uRes.error) {
      console.warn('[BCR] 查询失败:', cRes.error || uRes.error);
      return;
    }
    const comments = cRes.comments || {};
    const users = uRes.users || {};
    for (const d of dataList) {
      if (comments[d.rpid]) state.cache.set(d.rpid, comments[d.rpid]);
      if (d.mid) state.userCache.set(d.mid, users[d.mid] || { mid: d.mid, tags: [] });
      const entry = state.elByRpid.get(d.rpid);
      if (entry) renderComment(entry.el, entry.data, entry.isRoot);
    }
    if (state.sortEnabled) applySort();
  }

  /* ---------------- 渲染 ---------------- */

  // 注入到各 shadowRoot 的 UI 样式（一次注入，多处复用）
  const UI_CSS = `
    .bcr-plus-btn {
      display:inline-flex; align-items:center; justify-content:center;
      min-width:20px; height:20px; padding:0 6px; margin-left:8px;
      border:1px solid #d3d5d9; background:#fff; color:#fb7299;
      font-size:14px; line-height:1; border-radius:10px; cursor:pointer; vertical-align:middle;
    }
    .bcr-plus-btn:hover { background:#fb7299; color:#fff; border-color:#fb7299; }
    .bcr-tags { display:flex; flex-wrap:wrap; gap:6px; margin:4px 0 2px; }
    .bcr-chip {
      display:inline-flex; align-items:center; gap:4px; padding:2px 8px; border-radius:10px;
      font-size:11px; line-height:1.6; background:#f1f2f3; color:#61666d; cursor:pointer; user-select:none;
    }
    .bcr-chip.pos { background:#e8f7ee; color:#00a95c; }
    .bcr-chip.neg { background:#fdeeee; color:#e13e3e; }
    .bcr-chip.neu { background:#f4f4f5; color:#61666d; }
    .bcr-chip:hover { box-shadow:0 0 0 1px currentColor; }
    .bcr-challenge { font-size:10px; color:#f25d8e; }
    .bcr-more { color:#9499a0; font-size:11px; }
    .bcr-user-stats { display:flex; flex-wrap:wrap; gap:4px; margin:2px 0 0; }
    .bcr-stat {
      font-size:11px; color:#61666d; background:#f4f4f5; border:1px solid #e9e9eb;
      border-radius:8px; padding:0 6px; line-height:1.7;
    }
    .bcr-stat.pos { color:#00a95c; background:#f1f9f6; border-color:#d9f0e4; }
    .bcr-stat.neg { color:#e13e3e; background:#fdf1f1; border-color:#f5dcdc; }
  `;

  function ensureUiStyles(shadowRoot) {
    if (!shadowRoot || shadowRoot.querySelector('style.bcr-ui')) return;
    const st = document.createElement('style');
    st.className = 'bcr-ui';
    st.textContent = UI_CSS;
    shadowRoot.appendChild(st);
  }

  function renderComment(el, data, isRoot) {
    const sr = el.shadowRoot;
    if (!sr) return;
    if (!state.enabled) {
      // 功能关闭：移除已注入的 UI（＋按钮、标签行、用户统计）
      closeMenu();
      const ab = sr.querySelector('#footer bili-comment-action-buttons-renderer');
      if (ab && ab.shadowRoot) {
        const btn = ab.shadowRoot.querySelector('.bcrf-plus-btn');
        if (btn) btn.remove();
      }
      const main = (sr.querySelector('#body') || sr).querySelector('#main');
      if (main) {
        const tagsRow = main.querySelector('.bcrf-tags');
        if (tagsRow) tagsRow.remove();
        const statsRow = main.querySelector('.bcrf-user-stats');
        if (statsRow) statsRow.remove();
      }
      return;
    }
    ensureUiStyles(sr);
    const body = sr.querySelector('#body') || sr;
    const main = body.querySelector('#main');
    const tagsInfo = state.cache.get(data.rpid);

    // 1. "+" 标签按钮（操作区）
    const ab = sr.querySelector('#footer bili-comment-action-buttons-renderer');
    injectPlusButton(ab, el, data, tagsInfo);

    // 2. 评论级标签
    if (main) {
      let tagsRow = main.querySelector('.bcr-tags');
      if (!tagsRow) {
        tagsRow = document.createElement('div');
        tagsRow.className = 'bcr-tags';
        if (isRoot) tagsRow.style.marginLeft = '52px';
        main.appendChild(tagsRow);
      }
      renderChips(tagsRow, tagsInfo, el, data);
    }

    // 3. 用户级统计（仅根评论，靠近作者信息）
    if (isRoot && main) {
      let statsRow = main.querySelector('.bcr-user-stats');
      if (!statsRow) {
        statsRow = document.createElement('div');
        statsRow.className = 'bcr-user-stats';
        main.insertBefore(statsRow, main.querySelector('#content') || main.firstChild);
      }
      renderUserStats(statsRow, data);
    }
  }

  function injectPlusButton(ab, el, data, tagsInfo) {
    if (!ab || !ab.shadowRoot) return;
    const sr = ab.shadowRoot;
    ensureUiStyles(sr);
    if (sr.querySelector('.bcr-plus-btn')) return;
    const btn = document.createElement('button');
    btn.className = 'bcr-plus-btn';
    btn.type = 'button';
    btn.textContent = '+';
    btn.title = '标记评论';
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openTagMenu(btn, el, data);
    });
    sr.appendChild(btn);
  }

  function renderChips(tagsRow, tagsInfo, el, data) {
    tagsRow.innerHTML = '';
    if (!tagsInfo || !tagsInfo.tags || !tagsInfo.tags.length) return;
    const sorted = tagsInfo.tags.slice().sort((a, b) => (b.count - a.count) || 0);
    const top = sorted.slice(0, 4); // 最多显示 4 个
    const restCount = sorted.length - top.length;
    for (const t of top) {
      const chip = document.createElement('span');
      chip.className = 'bcr-chip ' + (t.category === 'positive' ? 'pos' : t.category === 'negative' ? 'neg' : 'neu');
      chip.textContent = t.name + ' ×' + t.count;
      if (t.challenge > 0) {
        const q = document.createElement('span');
        q.className = 'bcr-challenge';
        q.textContent = '质疑' + t.challenge;
        chip.appendChild(q);
      }
      chip.title = '点击查看 / 标记 / 质疑';
      chip.addEventListener('click', (e) => {
        e.stopPropagation();
        openTagMenu(chip, el, data);
      });
      tagsRow.appendChild(chip);
    }
    if (restCount > 0) {
      const more = document.createElement('span');
      more.className = 'bcr-more';
      more.textContent = '…';
      more.title = '还有 ' + restCount + ' 个标签';
      tagsRow.appendChild(more);
    }
  }

  function renderUserStats(statsRow, data) {
    statsRow.innerHTML = '';
    const st = state.userCache.get(data.mid);
    if (!st || !st.tags || !st.tags.length) return;
    const top = st.tags.slice(0, 4);
    statsRow.title = '该用户历史标签统计：\n' + st.tags.slice(0, 10).map((t) => t.name + ' ×' + t.count).join('\n');
    for (const t of top) {
      const s = document.createElement('span');
      s.className = 'bcr-stat ' + (t.category === 'positive' ? 'pos' : t.category === 'negative' ? 'neg' : '');
      s.textContent = t.name + ' ×' + t.count;
      statsRow.appendChild(s);
    }
  }

  /* ---------------- 标签菜单 ---------------- */

  async function openTagMenu(anchor, el, data) {
    if (!state.enabled) return;
    closeMenu();
    // 每次打开都拉取最新标签列表（导入的新标签立即可用）
    const r = await send({ type: 'GET_TAGS' });
    if (r.error || !r.tags || !r.tags.length) return;
    state.tags = r.tags;
    const tagsInfo = state.cache.get(data.rpid);
    const myApplied = new Set((tagsInfo && tagsInfo.myApplied) || []);
    const myChallenged = new Set((tagsInfo && tagsInfo.myChallenged) || []);
    const tagCount = new Map((tagsInfo && tagsInfo.tags || []).map((t) => [t.tag_id, t]));

    const menu = document.createElement('div');
    menu.className = 'bcr-menu';

    const head = document.createElement('div');
    head.className = 'bcr-menu-head';
    const title = document.createElement('span');
    title.textContent = '标记评论';
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'bcr-menu-close';
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', closeMenu);
    head.append(title, closeBtn);
    menu.appendChild(head);

    const groups = [['positive', '正向'], ['neutral', '中性'], ['negative', '负向']];
    for (const [cat, catName] of groups) {
      const list = state.tags.filter((t) => t.category === cat);
      if (!list.length) continue;
      const gTitle = document.createElement('div');
      gTitle.className = 'bcr-menu-group-title';
      gTitle.textContent = catName;
      menu.appendChild(gTitle);
      const gRow = document.createElement('div');
      gRow.className = 'bcr-menu-group';
      for (const t of list) {
        const item = document.createElement('div');
        item.className = 'bcr-menu-item' + (myApplied.has(t.tag_id) ? ' applied' : '');
        const name = document.createElement('span');
        name.className = 'bcr-menu-name';
        name.textContent = t.name;
        item.appendChild(name);
        if (tagCount.has(t.tag_id)) {
          const cnt = document.createElement('span');
          cnt.className = 'bcr-menu-count';
          cnt.textContent = '×' + tagCount.get(t.tag_id).count;
          item.appendChild(cnt);
        }
        item.title = myApplied.has(t.tag_id) ? '点击取消你的标记' : '点击添加标签';
        item.addEventListener('click', async () => {
          const r = await send({
            type: 'ADD_RECORD',
            uid: state.currentUid,
            rpid: data.rpid,
            tagId: t.tag_id,
            videoId: getVideoId(),
            comment: { mid: data.mid, uname: data.uname, avatar: data.avatar, content: data.content }
          });
          if (r.error) { console.warn('[BCR]', r.error); return; }
          closeMenu();
          await refreshAfterChange(data);
        });
        gRow.appendChild(item);
      }
      menu.appendChild(gRow);
    }

    // 质疑区：仅对当前评论已有记录的标签显示（用户不能删除他人标签，只能质疑）
    if (tagCount.size) {
      const gTitle = document.createElement('div');
      gTitle.className = 'bcr-menu-group-title';
      gTitle.textContent = '质疑（仅标记存疑，不删除标签）';
      menu.appendChild(gTitle);
      const gRow = document.createElement('div');
      gRow.className = 'bcr-menu-group';
      for (const [tid, t] of tagCount) {
        const item = document.createElement('div');
        item.className = 'bcr-menu-item challenge';
        const name = document.createElement('span');
        name.className = 'bcr-menu-name';
        name.textContent = '质疑「' + t.name + '」';
        const st = document.createElement('span');
        st.className = 'bcr-chal-state';
        st.textContent = myChallenged.has(tid) ? '已质疑 ✓' : '质疑';
        item.append(name, st);
        item.addEventListener('click', async () => {
          const r = await send({ type: 'TOGGLE_CHALLENGE', uid: state.currentUid, rpid: data.rpid, tagId: tid });
          if (r.error) { console.warn('[BCR]', r.error); return; }
          closeMenu();
          await refreshAfterChange(data);
        });
        gRow.appendChild(item);
      }
      menu.appendChild(gRow);
    }

    document.body.appendChild(menu);
    state.menuEl = menu;

    // 定位（避免超出视口）
    const rect = anchor.getBoundingClientRect();
    const menuW = 264;
    const left = Math.min(rect.left, window.innerWidth - menuW - 8);
    let top = rect.bottom + 6;
    if (top + menu.offsetHeight > window.innerHeight - 8) top = Math.max(8, rect.top - menu.offsetHeight - 6);
    menu.style.left = Math.max(8, left) + 'px';
    menu.style.top = top + 'px';

    setTimeout(() => document.addEventListener('click', onDocClick, true), 0);
    document.addEventListener('keydown', onEsc, true);
  }

  function closeMenu() {
    if (state.menuEl) {
      state.menuEl.remove();
      state.menuEl = null;
    }
    document.removeEventListener('click', onDocClick, true);
    document.removeEventListener('keydown', onEsc, true);
  }

  function onDocClick(e) {
    if (state.menuEl && !state.menuEl.contains(e.target)) closeMenu();
  }

  function onEsc(e) {
    if (e.key === 'Escape') closeMenu();
  }

  async function refreshAfterChange(data) {
    const [cRes, uRes] = await Promise.all([
      send({ type: 'QUERY_COMMENTS', ids: [data.rpid], uid: state.currentUid }),
      send({ type: 'QUERY_USERS', ids: [data.mid] })
    ]);
    if (!cRes.error && cRes.comments && cRes.comments[data.rpid]) {
      state.cache.set(data.rpid, cRes.comments[data.rpid]);
    }
    if (!uRes.error && uRes.users && uRes.users[data.mid]) {
      state.userCache.set(data.mid, uRes.users[data.mid]);
    }
    const entry = state.elByRpid.get(data.rpid);
    if (entry) renderComment(entry.el, entry.data, entry.isRoot);
    // 同步该用户其他评论的统计显示
    for (const [rpid, e] of state.elByRpid) {
      if (rpid !== data.rpid && e.data.mid === data.mid) renderComment(e.el, e.data, e.isRoot);
    }
    if (state.sortEnabled) applySort();
  }

  /* ---------------- 信誉排序增强 ---------------- */

  function scoreOf(data) {
    const tags = state.cache.get(data.rpid);
    let s = 0;
    if (tags && tags.tags) {
      for (const t of tags.tags) {
        const w = t.weight || (t.category === 'positive' ? 2 : t.category === 'negative' ? -2 : 0);
        s += (t.count - (t.challenge || 0)) * w;
      }
    }
    const u = state.userCache.get(data.mid);
    if (u && u.tags) {
      for (const t of u.tags) {
        const w = t.category === 'positive' ? 2 : t.category === 'negative' ? -2 : 0;
        s += t.count * w * 0.5;
      }
    }
    return s;
  }

  function applySort() {
    if (!state.sortEnabled || !state.feed) return;
    const threads = [...state.feed.querySelectorAll('bili-comment-thread-renderer')];
    if (threads.length < 2) return;
    const scored = threads.map((th) => {
      const cr = th.shadowRoot && th.shadowRoot.querySelector('bili-comment-renderer');
      const d = cr && readData(cr);
      return { th, score: d ? scoreOf(d) : -Infinity };
    });
    scored.sort((a, b) => b.score - a.score);
    for (const s of scored) state.feed.appendChild(s.th); // appendChild 移动节点实现排序
  }

  let sortBar = null;

  function showSortBar() {
    if (sortBar) sortBar.style.display = '';
  }

  function setupSortBar() {
    const bar = document.createElement('div');
    bar.className = 'bcr-sort-bar';
    bar.style.display = 'none';
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'bcr-sort-toggle';
    toggle.textContent = '信誉排序：关';
    toggle.title = '按本地标签统计增强排序（不替换 B 站原生排序）';
    toggle.addEventListener('click', () => {
      state.sortEnabled = !state.sortEnabled;
      toggle.textContent = '信誉排序：' + (state.sortEnabled ? '开' : '关');
      toggle.classList.toggle('on', state.sortEnabled);
      if (state.sortEnabled) applySort();
    });
    const info = document.createElement('span');
    info.className = 'bcr-sort-info';
    info.textContent = '本地标签增强排序';
    bar.append(toggle, info);
    document.body.appendChild(bar);
    sortBar = bar;
  }

  /* ---------------- 初始化 ---------------- */

  async function resolveCurrentUser() {
    let uid = '';
    const m = document.cookie.match(/(?:^|;\s*)DedeUserID=(\d+)/);
    if (m) uid = m[1];
    if (!uid) {
      const r = await send({ type: 'GET_OR_CREATE_ANON_ID' });
      if (!r.error) uid = r.uid;
    }
    const r = await send({ type: 'SET_CURRENT_USER', uid });
    return r.error ? '' : uid;
  }

  async function init() {
    state.currentUid = await resolveCurrentUser();
    const fs = await send({ type: 'GET_FILTER_STATE' });
    if (!fs.error && fs.settings) state.enabled = !!(fs.settings && fs.settings.enabled);
    // 监听轻 DOM：等待评论区容器挂载 / SPA 重建
    new MutationObserver(debounce(ensureCommentsRoot, 300)).observe(document.body || document.documentElement, { childList: true, subtree: true });
    ensureCommentsRoot();
    setInterval(ensureCommentsRoot, 3000); // 兜底轮询（懒加载/自定义元素升级）
    setupSortBar();
  }

  // 主开关变化：开启后渲染已有评论标签，关闭后隐藏
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.bcrf_settings) return;
    const s = changes.bcrf_settings.newValue;
    state.enabled = !!(s && s.enabled);
    for (const [, e] of state.elByRpid) {
      renderComment(e.el, e.data, e.isRoot);
    }
    if (sortBar) sortBar.style.display = state.enabled ? '' : 'none';
  });

  init();
})();
