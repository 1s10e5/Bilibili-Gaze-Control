/**
 * video-tags.js — 隔离世界：视频页标签 → 拒绝黑名单
 *
 * 在视频页的标签面板（.tag-panel）上，让每个标签可左键点击加入/移出
 * "拒绝标签黑名单"（rejectTags）。标签面板位于评论区上方，符合
 * "在存在评论的界面的标签位置添加黑名单"的产品策略。
 *
 * 兜底：若 B 站改版找不到 .tag-panel，则用 GET_VIDEO_NATIVE_TAGS 拉取
 * 标签，在评论区上方渲染自定义标签行。
 * 数据读写全部通过 chrome.runtime 消息，完全本地。
 */
'use strict';
(() => {
  if (window.__bcrVideoTagsLoaded) return;
  window.__bcrVideoTagsLoaded = true;

  const IS_VIDEO = /^\/video\/(BV[0-9A-Za-z]+)/.test(location.pathname);
  if (!IS_VIDEO) return;
  const bvid = (location.pathname.match(/\/video\/(BV[0-9A-Za-z]+)/) || [])[1];

  let settings = null;
  const tagEls = new Map(); // tag -> element
  const savedBvids = new Set(); // 已同步过标签的视频，避免重复写入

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

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }

  const STYLE_ID = 'bcrf-vtag-style';
  const CSS = `
    .bcrf-vtag-hint {
      display: inline-block;
      margin-left: 10px;
      font-size: 12px;
      color: #9499a0;
      user-select: none;
      vertical-align: middle;
    }
    a.bcrf-tag { cursor: pointer; }
    a.bcrf-tag::after {
      content: '＋';
      display: inline-block;
      margin-left: 4px;
      font-size: 12px;
      font-weight: 700;
      color: #fb7299;
      vertical-align: middle;
    }
    a.bcrf-tag:hover { outline: 1px dashed #fb7299; outline-offset: 2px; border-radius: 4px; }
    a.bcrf-tag.bcrf-tag-blocked { background: rgba(225, 62, 62, 0.12); border-radius: 6px; }
    a.bcrf-tag.bcrf-tag-blocked::after { content: '✓ 已拉黑'; color: #e13e3e; }
    .bcrf-edge {
      position: fixed;
      left: 0;
      bottom: 90px;
      z-index: 2147483646;
    }
    .bcrf-edge-tab {
      writing-mode: vertical-rl;
      background: rgba(255, 255, 255, 0.96);
      border: 1px solid #e5e6eb;
      border-left: none;
      border-radius: 0 10px 10px 0;
      padding: 12px 5px;
      font-size: 12px;
      color: #fb7299;
      letter-spacing: 2px;
      cursor: default;
      box-shadow: 0 2px 8px rgba(0, 0, 0, 0.1);
      user-select: none;
    }
    .bcrf-edge-panel {
      position: absolute;
      left: 100%;
      top: 0;
      width: 250px;
      background: #fff;
      border: 1px solid #e5e6eb;
      border-radius: 10px;
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.12);
      padding: 10px 12px;
      font-size: 12px;
      color: #18191c;
      font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
      opacity: 0;
      pointer-events: none;
      transition: opacity 0.15s;
    }
    .bcrf-edge:hover .bcrf-edge-panel,
    .bcrf-edge-panel:hover { opacity: 1; pointer-events: auto; }
    .bcrf-edge-state { font-weight: 600; color: #fb7299; margin-bottom: 4px; }
    .bcrf-edge-stats { color: #9499a0; margin-bottom: 8px; line-height: 1.5; }
    .bcrf-edge-btns { display: flex; gap: 6px; }
    .bcrf-edge-btn {
      border: 1px solid #fb7299;
      color: #fb7299;
      background: #fff;
      border-radius: 6px;
      padding: 4px 10px;
      cursor: pointer;
      font-size: 12px;
    }
    .bcrf-edge-btn:hover { background: #fb7299; color: #fff; }
    .bcrf-vtag-row {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      padding: 8px 14px;
      margin: 0 0 10px;
      background: rgba(0, 0, 0, 0.03);
      border-radius: 8px;
      font-size: 13px;
    }
    .bcrf-vtag-row .bcrf-vtag-chip {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 3px 10px;
      border: 1px solid #e5e6eb;
      border-radius: 999px;
      background: #fff;
      color: #61666d;
      cursor: pointer;
      user-select: none;
    }
    .bcrf-vtag-row .bcrf-vtag-chip:hover { border-color: #fb7299; color: #fb7299; }
    .bcrf-vtag-row .bcrf-vtag-chip.blocked { background: rgba(225, 62, 62, 0.12); border-color: #e13e3e; color: #e13e3e; }
    .bcrf-rp {
      position: fixed;
      z-index: 2147483647;
      width: 300px;
      background: #fff;
      border: 1px solid #e5e6eb;
      border-radius: 10px;
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.12);
      font-size: 13px;
      color: #18191c;
      font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
      padding: 12px;
    }
    .bcrf-rp-head { margin-bottom: 8px; }
    .bcrf-rp-head .bcrf-rp-tag { color: #fb7299; }
    .bcrf-rp-row { display: flex; align-items: center; gap: 6px; padding: 4px 0; cursor: pointer; font-size: 13px; }
    .bcrf-rp-row input { accent-color: #fb7299; }
    .bcrf-rp-sep { border-top: 1px dashed #e5e6eb; margin: 8px 0; padding-top: 6px; color: #9499a0; font-size: 12px; }
    .bcrf-rp-spaces { max-height: 170px; overflow-y: auto; margin: 4px 0 8px; }
    .bcrf-rp-spaces label { display: flex; align-items: center; gap: 6px; padding: 3px 0; cursor: pointer; font-size: 12px; }
    .bcrf-rp-spaces label.disabled { opacity: 0.45; pointer-events: none; }
    .bcrf-rp-hint { color: #e13e3e; font-size: 12px; min-height: 16px; margin-top: 2px; }
    .bcrf-rp-actions { display: flex; align-items: center; justify-content: flex-end; gap: 6px; margin-top: 8px; }
    .bcrf-rp-btn {
      border: 1px solid #e5e6eb;
      background: #fff;
      color: #18191c;
      border-radius: 6px;
      padding: 5px 12px;
      cursor: pointer;
      font-size: 12px;
    }
    .bcrf-rp-btn:hover { border-color: #fb7299; color: #fb7299; }
    .bcrf-rp-btn.primary { background: #fb7299; border-color: #fb7299; color: #fff; }
    .bcrf-rp-btn.primary:hover { opacity: 0.9; }
    .bcrf-rp-btn.danger { border-color: #f5dcdc; color: #e13e3e; margin-right: auto; }
    .bcrf-rp-btn.danger:hover { background: #fdf1f1; }
  `;

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = CSS;
    document.head.appendChild(st);
  }

  async function loadSettings() {
    const r = await send({ type: 'GET_FILTER_STATE' });
    if (!r.error) settings = r.settings;
  }

  // 把标签写入学习记录（供学习空间展示与按拒绝标签隐藏判断）
  async function saveTags(names) {
    const list = (names || []).map((n) => String(n || '').trim()).filter(Boolean);
    if (!bvid || !list.length || savedBvids.has(bvid)) return;
    savedBvids.add(bvid);
    await send({ type: 'SAVE_VIDEO_NATIVE_TAGS', bvid, tags: list });
  }

  // 页面上下文直接请求 B 站标签接口（带用户 Cookie，绕过 SW 风控）
  async function fetchTagsInPage() {
    try {
      const resp = await fetch('https://api.bilibili.com/x/tag/archive/tags?bvid=' + encodeURIComponent(bvid), {
        credentials: 'include',
        headers: { 'Referer': 'https://www.bilibili.com/video/' + bvid }
      });
      const ct = resp.headers.get('content-type') || '';
      if (!ct.includes('json')) return [];
      const data = await resp.json();
      if (data && data.code === 0 && Array.isArray(data.data)) {
        return data.data.map((t) => String(t.tag_name || '')).filter(Boolean).slice(0, 20);
      }
      return [];
    } catch (e) { return []; }
  }

  /* ---------- 拒绝标签空间化（V0.3.2）：全局 / 指定空间 ---------- */

  let rpSpaces = null; // 空间列表缓存

  async function getSpacesCached() {
    if (rpSpaces) return rpSpaces;
    const r = await send({ type: 'GET_SPACES' });
    rpSpaces = (r && Array.isArray(r.spaces)) ? r.spaces : [];
    return rpSpaces;
  }

  function rejectEntriesOf(tag) {
    return (settings && settings.rejectTags || [])
      .map((t) => (typeof t === 'string' ? { tag: t, scope: 'global' } : t))
      .filter((e) => e && e.tag === tag);
  }

  function inReject(tag) {
    return rejectEntriesOf(tag).length > 0;
  }

  function scopeSummary(tag) {
    const es = rejectEntriesOf(tag);
    if (!es.length) return '';
    const parts = es.map((e) => {
      if (e.scope !== 'space') return '全局';
      const names = (e.spaceIds || []).map((id) => {
        const sp = (rpSpaces || []).find((x) => x.id === id);
        return sp ? sp.name : id;
      });
      return names.join('、') || '指定空间';
    });
    return [...new Set(parts)].join(' / ');
  }

  function updateState(el, tag) {
    const on = inReject(tag);
    el.classList.toggle('bcrf-tag-blocked', on);
    if (el.classList.contains('bcrf-vtag-chip')) el.classList.toggle('blocked', on);
    const summary = scopeSummary(tag);
    el.title = on
      ? '已拉黑（' + summary + '），点击修改范围'
      : '点击加入拒绝黑名单（可选全局或指定空间）';
  }

  let rpEl = null;

  function closePicker() {
    if (rpEl) { rpEl.remove(); rpEl = null; }
    document.removeEventListener('click', onRpDocClick, true);
    document.removeEventListener('keydown', onRpEsc, true);
  }

  function onRpDocClick(e) {
    if (rpEl && !rpEl.contains(e.target)) closePicker();
  }

  function onRpEsc(e) {
    if (e.key === 'Escape') closePicker();
  }

  async function openRejectPicker(anchor, tag) {
    if (!settings) return;
    closePicker();
    const spaces = await getSpacesCached();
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
        spaces.map((sp) =>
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

    const modeRadios = box.querySelectorAll('input[name="bcrf-rp-mode"]');
    const spaceLabels = box.querySelectorAll('.bcrf-rp-space-label');
    const hintEl = box.querySelector('.bcrf-rp-hint');
    const syncMode = () => {
      const spaceMode = box.querySelector('input[name="bcrf-rp-mode"]:checked').value === 'space';
      spaceLabels.forEach((lb) => lb.classList.toggle('disabled', !spaceMode));
    };
    modeRadios.forEach((r) => r.addEventListener('change', syncMode));
    box.querySelectorAll('.bcrf-rp-space').forEach((c) => {
      c.addEventListener('change', () => {
        if (c.checked) {
          box.querySelector('input[name="bcrf-rp-mode"][value="space"]').checked = true;
          syncMode();
        }
      });
    });
    syncMode();

    box.querySelector('[data-act="cancel"]').addEventListener('click', closePicker);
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
      settings = r.settings;
      closePicker();
      const el = tagEls.get(tag);
      if (el) updateState(el, tag);
    });
    const dangerBtn = box.querySelector('.bcrf-rp-btn.danger');
    if (dangerBtn) {
      dangerBtn.addEventListener('click', async () => {
        const r = await send({ type: 'REMOVE_REJECT_TAG', tag });
        if (r.error) { hintEl.textContent = '移除失败：' + r.error; return; }
        settings = r.settings;
        closePicker();
        const el = tagEls.get(tag);
        if (el) updateState(el, tag);
      });
    }

    // 定位（避免超出视口）
    const rect = anchor.getBoundingClientRect();
    const left = Math.min(rect.left, window.innerWidth - 320 - 8);
    let top = rect.bottom + 6;
    if (top + box.offsetHeight > window.innerHeight - 8) top = Math.max(8, rect.top - box.offsetHeight - 6);
    box.style.left = Math.max(8, left) + 'px';
    box.style.top = top + 'px';

    setTimeout(() => document.addEventListener('click', onRpDocClick, true), 0);
    document.addEventListener('keydown', onRpEsc, true);
  }

  function bindTag(el, tag) {
    if (!tag || el.__bcrfBound) return;
    el.__bcrfBound = true;
    tagEls.set(tag, el);
    el.classList.add('bcrf-tag');
    el.addEventListener('click', (e) => {
      if (e.button !== 0) return; // 保留右键/中键
      e.preventDefault();
      e.stopPropagation();
      openRejectPicker(el, tag);
    });
    updateState(el, tag);
  }

  /* ---------------- 主路径：增强 B 站标签面板 ---------------- */

  function setupPanel() {
    const panel = document.querySelector('.tag-panel');
    if (!panel) return false;
    if (!panel.querySelector('.bcrf-vtag-hint')) {
      const hint = document.createElement('span');
      hint.className = 'bcrf-vtag-hint';
      hint.textContent = '点击标签选择黑名单范围（全局 / 指定空间）';
      panel.appendChild(hint);
    }
    panel.querySelectorAll('a.tag-link').forEach((a) => bindTag(a, (a.textContent || '').trim()));
    saveTags([...panel.querySelectorAll('a.tag-link')].map((a) => (a.textContent || '').trim()));
    if (!panel.__bcrfWatched) {
      panel.__bcrfWatched = true;
      new MutationObserver(debounce(() => {
        panel.querySelectorAll('a.tag-link').forEach((a) => bindTag(a, (a.textContent || '').trim()));
      }, 300)).observe(panel, { childList: true, subtree: true });
    }
    return true;
  }

  /* ---------------- 兜底：评论区上方自定义标签行 ---------------- */

  let customRowBuilt = false;
  let edgeEl = null;

  function setupEdgeControl() {
    if (edgeEl) { updateEdgeControl(); return; }
    const edge = document.createElement('div');
    edge.className = 'bcrf-edge';
    edge.innerHTML =
      '<div class="bcrf-edge-tab">评论标签</div>' +
      '<div class="bcrf-edge-panel">' +
        '<div class="bcrf-edge-state"></div>' +
        '<div class="bcrf-edge-stats"></div>' +
        '<div class="bcrf-edge-btns">' +
          '<button type="button" class="bcrf-edge-btn" data-act="toggle"></button>' +
          '<button type="button" class="bcrf-edge-btn" data-act="learn">学习</button>' +
          '<button type="button" class="bcrf-edge-btn" data-act="settings">设置</button>' +
        '</div>' +
      '</div>';
    edge.querySelector('[data-act="toggle"]').addEventListener('click', async () => {
      if (!settings) return;
      const r = await send({ type: 'UPDATE_FILTER_SETTINGS', patch: { enabled: !settings.enabled } });
      if (!r.error) settings = r.settings;
      scan();
    });
    edge.querySelector('[data-act="learn"]').addEventListener('click', () => { send({ type: 'OPEN_LEARNING_PAGE' }); });
    edge.querySelector('[data-act="settings"]').addEventListener('click', () => { send({ type: 'OPEN_OPTIONS_PAGE' }); });
    document.body.appendChild(edge);
    edgeEl = edge;
    updateEdgeControl();
  }

  function updateEdgeControl() {
    if (!edgeEl) return;
    const on = !!(settings && settings.enabled);
    edgeEl.querySelector('.bcrf-edge-state').textContent = on ? '评论标签：已开启' : '评论标签：已关闭';
    edgeEl.querySelector('.bcrf-edge-stats').textContent = on
      ? '评论区可添加/显示标签，视频页标签可点击拉黑'
      : '默认关闭；开启后在评论区显示添加标签与已有标签';
    edgeEl.querySelector('[data-act="toggle"]').textContent = on ? '关闭' : '开启';
  }

  function unbindAll() {
    for (const [tag, el] of tagEls) {
      el.classList.remove('bcrf-tag', 'bcrf-tag-blocked');
      if (el.classList.contains('bcrf-vtag-chip')) el.classList.remove('blocked');
    }
    document.querySelectorAll('.bcrf-vtag-hint').forEach((h) => h.remove());
    if (customRowBuilt) {
      const row = document.querySelector('.bcrf-vtag-row');
      if (row) row.remove();
      customRowBuilt = false;
    }
  }

  async function buildCustomRow() {
    if (customRowBuilt) return;
    customRowBuilt = true;
    const tags = await fetchTagsInPage();
    saveTags(tags);
    if (!tags.length) return;
    const host = document.querySelector('#commentapp') || document.querySelector('bili-comments');
    if (!host) return;
    const row = document.createElement('div');
    row.className = 'bcrf-vtag-row';
    const label = document.createElement('span');
    label.style.cssText = 'color:#9499a0;font-size:12px;align-self:center;';
    label.textContent = '视频标签（点击选择黑名单范围：全局 / 指定空间）：';
    row.appendChild(label);
    for (const tag of tags) {
      const chip = document.createElement('span');
      chip.className = 'bcrf-vtag-chip';
      chip.textContent = tag;
      bindTag(chip, tag);
      row.appendChild(chip);
    }
    try {
      // host 必须是 parentElement 的直接子节点，否则改追加到末尾（防止 B 站改版/重渲染竞态抛 NotFoundError）
      const parent = host.parentElement;
      if (parent && host.parentNode === parent) parent.insertBefore(row, host);
      else if (parent) parent.appendChild(row);
      else host.before(row);
    } catch (e) { /* 忽略 DOM 竞态 */ }
  }

  /* ---------------- 初始化 ---------------- */

  function scan() {
    ensureStyle();
    setupEdgeControl();
    if (!settings || !settings.enabled) return; // 功能关闭：不绑定/不请求
    if (setupPanel()) return;
    if (document.querySelector('#commentapp') || document.querySelector('bili-comments')) {
      buildCustomRow();
    }
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.bcrf_settings) return;
    settings = changes.bcrf_settings.newValue;
    updateEdgeControl();
    if (settings && settings.enabled) scan();
    else unbindAll();
    for (const [tag, el] of tagEls) updateState(el, tag);
  });

  async function init() {
    await loadSettings();
    scan();
    new MutationObserver(debounce(scan, 300)).observe(document.body || document.documentElement, { childList: true, subtree: true });
    setInterval(scan, 3000);
  }

  init();
})();
