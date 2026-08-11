/**
 * learning.js — 学习空间（V0.2）
 * 展示经过本地过滤规则筛选的视频池（bcrf_videos）：
 *   - 浅色/深色主题（跟随系统 + 手动切换，持久化到 bcrf_settings.theme）
 *   - 搜索（标题/UP 主/BV）+ 按视频标签分类
 *   - 本地评分（1-5 星）与一句话笔记（V1.0 服务器简评/评分之前的本地形态）
 *   - 详情弹窗、移除
 * 数据通过 chrome.runtime 消息读写，完全本地。
 */
'use strict';

const $ = (sel) => document.querySelector(sel);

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

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

const state = {
  videos: [],
  hiddenCount: 0,
  spaceHiddenCount: 0,
  query: '',
  activeTag: '全部',
  activeSpace: 'all',
  spaces: [],
  theme: 'auto',
  appliedTheme: 'light',
  settings: null,
  currentBvid: null
};

function videoUrl(bv) {
  return 'https://www.bilibili.com/video/' + encodeURIComponent(bv);
}

const DEFAULT_BLOCK_REASONS = ['营销号', '虚假信息', '传播不良情绪', '引战', '低质内容'];

function starsHtml(rating) {
  let html = '';
  for (let i = 1; i <= 5; i++) {
    html += '<span class="star' + (rating && i <= rating ? ' on' : '') + '" data-v="' + i + '">★</span>';
  }
  return html;
}

function displayTags(v) {
  return [...new Set([...(v.tags || []), ...(v.nativeTags || [])])];
}

/* ---------------- 主题 ---------------- */

function systemDark() {
  return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
}

function applyTheme() {
  const t = state.theme === 'auto' ? (systemDark() ? 'dark' : 'light') : state.theme;
  state.appliedTheme = t;
  document.documentElement.setAttribute('data-theme', t);
  $('#theme-btn').textContent = t === 'dark' ? '☀' : '☾';
  $('#theme-btn').title = t === 'dark' ? '切换到浅色主题' : '切换到深色主题';
}

async function toggleTheme() {
  const next = state.appliedTheme === 'dark' ? 'light' : 'dark';
  const r = await send({ type: 'UPDATE_FILTER_SETTINGS', patch: { theme: next } });
  if (!r.error) state.theme = r.settings.theme;
  applyTheme();
}

/* ---------------- 渲染 ---------------- */

function allTags() {
  const set = new Set();
  for (const v of state.videos) for (const t of v.tags || []) set.add(t);
  return [...set].sort();
}

function filteredVideos() {
  let list = state.videos;
  if (state.activeSpace !== 'all') list = list.filter((v) => v.spaceId === state.activeSpace);
  if (state.activeTag !== '全部') list = list.filter((v) => (v.tags || []).includes(state.activeTag));
  const q = state.query.trim().toLowerCase();
  if (q) {
    list = list.filter((v) =>
      (v.title || '').toLowerCase().includes(q) ||
      (v.creatorName || '').toLowerCase().includes(q) ||
      (v.bvid || '').toLowerCase().includes(q)
    );
  }
  return list;
}

/* ---------------- 空间筛选（V0.3X） ---------------- */

function spaceCount(id) {
  return state.videos.filter((v) => v.spaceId === id).length;
}

function renderSpaceFilters() {
  const box = $('#spaces');
  box.innerHTML = '';
  const chips = [['all', '全部空间', '', state.videos.length]];
  for (const sp of state.spaces) {
    if (sp && sp.id) chips.push([sp.id, sp.name, sp.icon || '', spaceCount(sp.id)]);
  }
  for (const [id, name, icon, count] of chips) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'tag-filter space-filter' + (state.activeSpace === id ? ' active' : '');
    chip.textContent = (icon ? icon + ' ' : '') + name + '（' + count + '）';
    chip.title = '只显示「' + name + '」的视频';
    chip.addEventListener('click', () => {
      state.activeSpace = id;
      renderAll();
    });
    box.appendChild(chip);
  }
}

function renderTagFilters() {
  const box = $('#tags');
  box.innerHTML = '';
  const tags = ['全部', ...allTags()];
  for (const t of tags) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'tag-filter' + (t === state.activeTag ? ' active' : '');
    chip.textContent = t;
    chip.addEventListener('click', () => {
      state.activeTag = t;
      renderAll();
    });
    box.appendChild(chip);
  }
}

function renderGrid() {
  const grid = $('#grid');
  const list = filteredVideos();
  grid.innerHTML = '';
  $('#empty').classList.toggle('hidden', list.length > 0);
  let countText = list.length + ' / ' + state.videos.length + ' 个视频';
  if (state.activeSpace !== 'all') {
    const sp = state.spaces.find((s) => s.id === state.activeSpace);
    if (sp) countText += ' · 空间「' + sp.name + '」';
  }
  if (state.hiddenCount > 0) countText += ' · 已按拒绝标签隐藏 ' + state.hiddenCount;
  if (state.spaceHiddenCount > 0) countText += ' · 已按空间黑名单隐藏 ' + state.spaceHiddenCount;
  $('#count').textContent = countText;
  for (const v of list) {
    const card = document.createElement('div');
    card.className = 'vcard';
    card.innerHTML =
      '<div class="cover-wrap">' +
        (v.cover ? '<img loading="lazy" src="' + esc(v.cover) + '" alt="" />' : '') +
        (v.duration ? '<span class="duration">' + esc(v.duration) + '</span>' : '') +
        (v.rating ? '<span class="rating-badge show">★ ' + v.rating + '</span>' : '<span class="rating-badge"></span>') +
      '</div>' +
      '<div class="vcard-body">' +
        '<div class="vcard-title">' + esc(v.title || v.bvid) + '</div>' +
        '<div class="vcard-meta">' +
          (v.spaceName ? '<span class="space-badge" title="命中空间：' + esc(v.spaceName) + (v.spaceMatched ? '' : '（默认兜底）') + '">' + esc(v.spaceIcon || '') + ' ' + esc(v.spaceName) + '</span>' : '') +
          '<span>' + esc(v.creatorName || '未知UP主') + '</span>' +
          (v.playText ? '<span class="sep">·</span><span>' + esc(v.playText) + '</span>' : '') +
        '</div>' +
        (displayTags(v).length ? '<div class="vcard-tags">' + displayTags(v).map((t) => '<span class="tag-mini">' + esc(t) + '</span>').join('') + '</div>' : '') +
        (v.note ? '<div class="vcard-note">' + esc(v.note) + '</div>' : '') +
        '<div class="vcard-foot">' +
          '<button type="button" class="vbtn primary" data-act="open">打开视频</button>' +
          '<button type="button" class="vbtn" data-act="detail">详情 / 评分</button>' +
        '</div>' +
      '</div>';
    card.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-act]');
      if (btn && btn.dataset.act === 'open') {
        e.stopPropagation();
        window.open(videoUrl(v.bvid), '_blank', 'noopener');
        return;
      }
      openModal(v);
    });
    grid.appendChild(card);
  }
}

function renderAll() {
  updateBanner();
  renderSpaceFilters();
  renderTagFilters();
  renderGrid();
}

function updateBanner() {
  const on = !!(state.settings && state.settings.enabled);
  $('#off-banner').classList.toggle('hidden', on);
}

/* ---------------- 详情弹窗 ---------------- */

async function openModal(v) {
  state.currentBvid = v.bvid;
  const st = await send({ type: 'GET_FILTER_STATE' });
  if (!st.error && st.settings) state.settings = st.settings;
  const settings = state.settings || { rejectTags: [], blockedCreators: [] };
  const isBlockedCreator = (settings.blockedCreators || []).some((c) =>
    (c.mid && v.creatorMid && String(c.mid) === String(v.creatorMid)) ||
    (!c.mid && c.name && v.creatorName && c.name === v.creatorName)
  );
  const content = $('#modal-content');
  content.innerHTML =
    (v.cover ? '<img class="m-cover" src="' + esc(v.cover) + '" alt="" />' : '') +
    '<div class="m-title">' + esc(v.title || v.bvid) + '</div>' +
    '<div class="m-meta">' +
      (v.playText ? esc(v.playText) : '') +
      (v.duration ? ' · ' + esc(v.duration) : '') +
      ' · ' + esc(v.bvid) +
    '</div>' +
    '<div class="m-up">' +
      '<span class="m-up-label">UP主</span>' +
      '<span class="up-name' + (isBlockedCreator ? ' blocked' : ' clickable') + '" id="m-up-name">' + esc(v.creatorName || '未知UP主') + '</span>' +
      (isBlockedCreator ? '<span class="m-up-state">已在黑名单 ✓</span>' : '<span class="m-up-state"></span>') +
      '<span class="m-up-hint">单击名称拉黑并选择原因</span>' +
    '</div>' +
    '<div class="m-tags" id="m-tags"></div>' +
    '<div class="m-tags-hint">单击标签选择黑名单范围（全局 / 指定空间）；标签来自 B 站视频页与本地标记</div>' +
    '<div class="keep-reason">✓ 通过本地过滤规则保留（未命中拒绝标签 / 黑名单 / 广告）</div>' +
    '<div class="m-section"><h3>我的评分</h3><div class="stars">' + starsHtml(v.rating) + '</div>' +
      '<span class="star-label">' + (v.rating ? v.rating + ' / 5' : '未评分') + '</span></div>' +
    '<div class="m-section"><h3>一句话笔记</h3>' +
      '<textarea class="note-input" placeholder="记录视频的主要内容或质量评价（本地保存，V1.0 服务器简评前由你自己管理）">' + esc(v.note || '') + '</textarea></div>' +
    '<div class="m-actions">' +
      '<button type="button" class="vbtn primary" id="m-save">保存评分与笔记</button>' +
      '<button type="button" class="vbtn" id="m-open">在 B 站打开</button>' +
      '<button type="button" class="vbtn" id="m-remove">移出学习空间</button>' +
    '</div>';

  // 星级点击
  content.querySelectorAll('.stars .star').forEach((s) => {
    s.addEventListener('click', () => {
      const val = Number(s.dataset.v);
      content.querySelectorAll('.stars .star').forEach((x, i) => x.classList.toggle('on', i < val));
      const label = content.querySelector('.star-label');
      label.textContent = val + ' / 5';
      content.dataset.rating = val;
    });
  });

  // 标签：本地 + B 站原生（未缓存时自动拉取）
  renderModalTags(content, v);
  if (!v.nativeTags || !v.nativeTags.length) fetchNativeTags(content, v);

  // UP 主：单击弹出拉黑原因菜单
  const upName = content.querySelector('#m-up-name');
  if (upName && !isBlockedCreator) {
    upName.addEventListener('click', (e) => {
      e.stopPropagation();
      showBlockMenu(content, v);
    });
  }

  $('#m-save').addEventListener('click', async () => {
    const rating = content.dataset.rating !== undefined ? Number(content.dataset.rating) : v.rating;
    const note = content.querySelector('.note-input').value.trim();
    const r = await send({ type: 'UPDATE_VIDEO_LOCAL', bvid: v.bvid, rating, note });
    if (r.error) return;
    await loadVideos();
    closeModal();
    renderAll();
  });

  $('#m-open').addEventListener('click', () => {
    window.open(videoUrl(v.bvid), '_blank', 'noopener');
  });

  $('#m-remove').addEventListener('click', async () => {
    await send({ type: 'REMOVE_LEARNING_VIDEO', bvid: v.bvid });
    await loadVideos();
    closeModal();
    renderAll();
  });

  $('#modal').classList.remove('hidden');
}

function renderModalTags(content, v) {
  const box = content.querySelector('#m-tags');
  if (!box) return;
  box.innerHTML = '';
  const settings = state.settings || { rejectTags: [] };
  const tags = displayTags(v);
  if (!tags.length) {
    const dim = document.createElement('span');
    dim.className = 'dim';
    dim.textContent = '标签加载中…';
    box.appendChild(dim);
    return;
  }
  for (const t of tags) {
    const chip = document.createElement('span');
    const isRejected = inRejectScope(t);
    chip.className = 'tag-mini rejectable' + (isRejected ? ' rejected' : '');
    chip.dataset.tag = t;
    chip.textContent = t + (isRejected ? ' ✓' : '');
    chip.title = isRejected
      ? '已拉黑（' + scopeSummary(t) + '），单击修改范围'
      : '单击选择黑名单范围（全局 / 指定空间）';
    chip.addEventListener('click', (e) => {
      e.stopPropagation();
      openRejectPicker(chip, t, v);
    });
    box.appendChild(chip);
  }
}

/* ---------------- 拒绝标签范围选择（V0.3.2） ---------------- */

function rejectEntriesOf(tag) {
  const settings = state.settings || { rejectTags: [] };
  return (settings.rejectTags || [])
    .map((t) => (typeof t === 'string' ? { tag: t, scope: 'global' } : t))
    .filter((e) => e && e.tag === tag);
}

function inRejectScope(tag) {
  return rejectEntriesOf(tag).length > 0;
}

function scopeSummary(tag) {
  const es = rejectEntriesOf(tag);
  if (!es.length) return '';
  const parts = es.map((e) => {
    if (e.scope !== 'space') return '全局';
    const names = (e.spaceIds || []).map((id) => {
      const sp = state.spaces.find((x) => x.id === id);
      return sp ? sp.name : id;
    });
    return names.join('、') || '指定空间';
  });
  return [...new Set(parts)].join(' / ');
}

let rpEl = null;

function closeRejectPicker() {
  if (rpEl) { rpEl.remove(); rpEl = null; }
  document.removeEventListener('click', onRpDocClick, true);
  document.removeEventListener('keydown', onRpEsc, true);
}

function onRpDocClick(e) {
  if (rpEl && !rpEl.contains(e.target)) closeRejectPicker();
}

function onRpEsc(e) {
  if (e.key === 'Escape') closeRejectPicker();
}

async function openRejectPicker(anchor, tag, video) {
  if (!state.spaces || !state.spaces.length) await loadSpaces();
  closeRejectPicker();
  const entries = rejectEntriesOf(tag);
  const globalOn = entries.some((e) => e.scope !== 'space');
  const activeSpaceIds = new Set((entries.find((e) => e.scope === 'space') || {}).spaceIds || []);

  const box = document.createElement('div');
  box.className = 'bcrf-rp';
  box.innerHTML =
    '<div class="bcrf-rp-head">将<span class="bcrf-rp-tag">「' + esc(tag) + '」</span>加入拒绝黑名单</div>' +
    '<label class="bcrf-rp-row"><input type="radio" name="bcrf-rp-mode" value="global"' + (globalOn || !entries.length ? ' checked' : '') + ' />全局（所有空间）</label>' +
    '<label class="bcrf-rp-row"><input type="radio" name="bcrf-rp-mode" value="space"' + (!globalOn && entries.length ? ' checked' : '') + ' />指定空间（可多选）</label>' +
    '<div class="bcrf-rp-sep">选择空间</div>' +
    '<div class="bcrf-rp-spaces">' +
      (state.spaces || []).map((sp) =>
        '<label class="bcrf-rp-space-label"><input type="checkbox" class="bcrf-rp-space" value="' + esc(sp.id) + '"' +
        (activeSpaceIds.has(sp.id) ? ' checked' : '') + ' />' + esc(sp.icon || '') + ' ' + esc(sp.name) + '</label>'
      ).join('') +
    '</div>' +
    '<div class="bcrf-rp-hint"></div>' +
    '<div class="bcrf-rp-actions">' +
      (entries.length ? '<button type="button" class="bcrf-rp-btn danger">移除黑名单</button>' : '') +
      '<button type="button" class="bcrf-rp-btn" data-act="cancel">取消</button>' +
      '<button type="button" class="bcrf-rp-btn primary" data-act="ok">确认</button>' +
    '</div>';
  document.body.appendChild(box);
  rpEl = box;

  const spaceLabels = box.querySelectorAll('.bcrf-rp-space-label');
  const hintEl = box.querySelector('.bcrf-rp-hint');
  const syncMode = () => {
    const spaceMode = box.querySelector('input[name="bcrf-rp-mode"]:checked').value === 'space';
    spaceLabels.forEach((lb) => lb.classList.toggle('disabled', !spaceMode));
  };
  box.querySelectorAll('input[name="bcrf-rp-mode"]').forEach((r) => r.addEventListener('change', syncMode));
  box.querySelectorAll('.bcrf-rp-space').forEach((c) => {
    c.addEventListener('change', () => {
      if (c.checked) {
        box.querySelector('input[name="bcrf-rp-mode"][value="space"]').checked = true;
        syncMode();
      }
    });
  });
  syncMode();

  box.querySelector('[data-act="cancel"]').addEventListener('click', closeRejectPicker);
  box.querySelector('[data-act="ok"]').addEventListener('click', async () => {
    const mode = box.querySelector('input[name="bcrf-rp-mode"]:checked').value;
    const spaceIds = mode === 'space'
      ? [...box.querySelectorAll('.bcrf-rp-space:checked')].map((c) => c.value)
      : [];
    if (mode === 'space' && !spaceIds.length) {
      hintEl.textContent = '请至少选择一个空间，或改为全局';
      return;
    }
    const r = await send({ type: 'ADD_REJECT_TAG', tag, spaceIds });
    if (r.error) { hintEl.textContent = '保存失败：' + r.error; return; }
    state.settings = r.settings;
    closeRejectPicker();
    await refreshAfterRejectChange(video);
  });
  const dangerBtn = box.querySelector('.bcrf-rp-btn.danger');
  if (dangerBtn) {
    dangerBtn.addEventListener('click', async () => {
      const r = await send({ type: 'REMOVE_REJECT_TAG', tag });
      if (r.error) { hintEl.textContent = '移除失败：' + r.error; return; }
      state.settings = r.settings;
      closeRejectPicker();
      await refreshAfterRejectChange(video);
    });
  }

  // 定位（避免超出视口/弹窗）
  const rect = anchor.getBoundingClientRect();
  const left = Math.min(rect.left, window.innerWidth - 320 - 8);
  let top = rect.bottom + 6;
  if (top + box.offsetHeight > window.innerHeight - 8) top = Math.max(8, rect.top - box.offsetHeight - 6);
  box.style.left = Math.max(8, left) + 'px';
  box.style.top = top + 'px';

  setTimeout(() => document.addEventListener('click', onRpDocClick, true), 0);
  document.addEventListener('keydown', onRpEsc, true);
}

async function refreshAfterRejectChange(video) {
  const content = $('#modal-content');
  if (content) renderModalTags(content, video);
  await loadVideos();
  if (video && !state.videos.some((x) => x.bvid === video.bvid)) closeModal();
  renderAll();
}

async function fetchNativeTags(content, v) {
  const box = content.querySelector('#m-tags');
  if (!box) return;
  let r;
  try {
    // 9 秒兜底超时：即使后台没响应也结束"加载中"
    r = await Promise.race([
      send({ type: 'GET_VIDEO_NATIVE_TAGS', bvid: v.bvid }),
      new Promise((resolve) => setTimeout(() => resolve({ error: '请求超时' }), 9000))
    ]);
  } catch (e) {
    r = { error: String((e && e.message) || e) };
  }
  const names = (!r.error && Array.isArray(r.tags)) ? r.tags.map((t) => t.name).filter(Boolean) : [];
  if (!r.error && names.length) {
    v.nativeTags = names;
    const entry = state.videos.find((x) => x.bvid === v.bvid);
    if (entry) entry.nativeTags = names;
    renderModalTags(content, v);
  } else if (r.error) {
    showTagFail(box, v, r.error);
  } else {
    box.innerHTML = '';
    const dim = document.createElement('span');
    dim.className = 'dim';
    dim.textContent = '该视频暂无标签';
    box.appendChild(dim);
  }
}

function showTagFail(box, v, reason) {
  box.innerHTML = '';
  const dim = document.createElement('span');
  dim.className = 'dim';
  dim.textContent = 'B 站标签加载失败' + (reason ? '（' + reason + '）' : '') + '，打开视频页后标签会自动同步';
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.className = 'vbtn';
  retry.style.padding = '2px 10px';
  retry.textContent = '重试';
  retry.addEventListener('click', () => fetchNativeTags(contentOf(box), v));
  const open = document.createElement('button');
  open.type = 'button';
  open.className = 'vbtn primary';
  open.style.padding = '2px 10px';
  open.textContent = '打开视频页同步标签';
  open.addEventListener('click', () => {
    window.open(videoUrl(v.bvid), '_blank', 'noopener');
  });
  box.append(dim, retry, open);
}

function contentOf(box) {
  return box.closest('#modal-content');
}

function showBlockMenu(content, v) {
  const old = content.querySelector('.reason-menu');
  if (old) old.remove();
  const menu = document.createElement('div');
  menu.className = 'reason-menu';
  menu.innerHTML =
    '<div class="reason-title">拉黑 UP 主：' + esc(v.creatorName || '未知UP主') + '</div>' +
    '<div class="reason-list">' +
      DEFAULT_BLOCK_REASONS.map((r, i) =>
        '<label class="reason-item"><input type="radio" name="bcrf-reason" value="' + esc(r) + '"' + (i === 0 ? ' checked' : '') + ' />' + esc(r) + '</label>'
      ).join('') +
      '<label class="reason-item custom"><input type="radio" name="bcrf-reason" value="__custom" />自定义：' +
      '<input type="text" class="reason-custom" placeholder="输入拉黑原因" maxlength="50" /></label>' +
    '</div>' +
    '<div class="reason-actions">' +
      '<button type="button" class="vbtn primary" id="reason-confirm">确认拉黑</button>' +
      '<button type="button" class="vbtn" id="reason-cancel">取消</button>' +
    '</div>' +
    '<div class="reason-hint">拉黑后该 UP 主的视频将被过滤，并同时从学习空间移出当前视频。</div>';
  const actions = content.querySelector('.m-actions');
  content.insertBefore(menu, actions);

  menu.querySelector('#reason-cancel').addEventListener('click', () => menu.remove());
  menu.querySelector('#reason-confirm').addEventListener('click', async () => {
    let reason = '';
    const sel = menu.querySelector('input[name="bcrf-reason"]:checked');
    if (sel) reason = sel.value === '__custom'
      ? (menu.querySelector('.reason-custom').value.trim() || '自定义')
      : sel.value;
    if (!reason) return;
    const r = await send({
      type: 'ADD_BLOCKED_CREATOR',
      mid: v.creatorMid || '',
      name: v.creatorName || '',
      reason
    });
    if (r.error) return;
    await send({ type: 'REMOVE_LEARNING_VIDEO', bvid: v.bvid });
    await loadVideos();
    closeModal();
    renderAll();
  });
}

function closeModal() {
  $('#modal').classList.add('hidden');
  state.currentBvid = null;
}

/* ---------------- 数据 ---------------- */

async function loadVideos() {
  const r = await send({ type: 'GET_LEARNING_VIDEOS', query: state.query, tag: state.activeTag });
  if (!r.error && Array.isArray(r.videos)) {
    state.videos = r.videos;
    state.hiddenCount = Number(r.hiddenCount) || 0;
    state.spaceHiddenCount = Number(r.spaceHiddenCount) || 0;
  }
}

async function loadSpaces() {
  const r = await send({ type: 'GET_SPACES' });
  if (!r.error && Array.isArray(r.spaces)) state.spaces = r.spaces;
}

async function init() {
  const st = await send({ type: 'GET_FILTER_STATE' });
  if (!st.error && st.settings) {
    state.settings = st.settings;
    if (st.settings.theme) state.theme = st.settings.theme;
  }
  applyTheme();

  $('#theme-btn').addEventListener('click', toggleTheme);
  $('#search').addEventListener('input', () => {
    state.query = $('#search').value;
    renderGrid();
  });
  $('#modal-close').addEventListener('click', closeModal);
  $('#modal').addEventListener('click', (e) => {
    if (e.target === $('#modal')) closeModal();
  });
  // 学习池/规则变化（视频页拉黑标签、后台补拉原生标签等）→ 自动刷新
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.bcrf_videos || changes.bcrf_settings) {
      Promise.all([loadSpaces(), loadVideos()]).then(() => {
        if (!state.currentBvid) renderAll();
      });
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeModal();
  });

  await Promise.all([loadSpaces(), loadVideos()]);
  renderAll();
}

init();
