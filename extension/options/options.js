/**
 * options.js — 学习过滤器设置页
 * 管理：总开关/模式、拒绝标签、UP 主黑名单、视频标签、观察日志、统计、导入导出。
 * 全部通过 chrome.runtime 消息与 background 通信，数据存 chrome.storage.local。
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

function setMsg(text, isError) {
  const el = $('#msg');
  el.textContent = text;
  el.className = 'msg' + (isError ? ' error' : '');
}

const state = { settings: null, stats: null, log: [], spaces: [] };

/* ---------------- 渲染 ---------------- */

function renderSettings() {
  const s = state.settings;
  if (!s) return;
  $('#enabled').checked = !!s.enabled;
  $('#observationMode').checked = !!s.observationMode;
  $('#hideAds').checked = !!s.hideAds;
  $('#hideBlockedCreators').checked = !!s.hideBlockedCreators;
  $('#hideRejectedTags').checked = !!s.hideRejectedTags;
  renderRejectTags();
  renderBlocked();
  renderVideoTags();
  renderStats();
}

function renderRejectTags() {
  const box = $('#reject-tags');
  box.innerHTML = '';
  if (!state.settings.rejectTags.length) {
    box.innerHTML = '<div class="empty">暂无拒绝标签</div>';
    return;
  }
  for (const tag of state.settings.rejectTags) {
    const entry = typeof tag === 'string' ? { tag, scope: 'global' } : tag;
    const chip = document.createElement('span');
    chip.className = 'chip neg';
    const name = document.createElement('span');
    name.textContent = entry.tag || '';
    const scope = document.createElement('span');
    scope.className = 'scope';
    let scopeText = '全局';
    if (entry.scope === 'space') {
      const names = (entry.spaceIds || []).map((id) => {
        const sp = state.spaces.find((x) => x.id === id);
        return sp ? sp.name : id;
      });
      scopeText = names.join('、') || '指定空间';
    }
    scope.textContent = scopeText;
    scope.title = '生效范围：' + (entry.scope === 'space' ? '仅以下空间：' + scopeText : '所有空间');
    const x = document.createElement('span');
    x.className = 'x';
    x.textContent = '×';
    x.title = '移除';
    x.addEventListener('click', async () => {
      const r = await send({ type: 'REMOVE_REJECT_TAG', tag: entry.tag });
      if (!r.error) { state.settings = r.settings; renderRejectTags(); }
    });
    chip.append(name, scope, x);
    box.appendChild(chip);
  }
}

function renderBlocked() {
  const box = $('#blocked-list');
  box.innerHTML = '';
  const list = state.settings.blockedCreators || [];
  if (!list.length) {
    box.innerHTML = '<div class="empty">暂无黑名单 UP 主</div>';
    return;
  }
  for (const c of list) {
    const item = document.createElement('div');
    item.className = 'blocked-item';
    const info = document.createElement('div');
    info.className = 'info';
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = c.name || '(未知名)';
    const mid = document.createElement('span');
    mid.className = 'mid';
    mid.textContent = 'UID ' + c.mid;
    info.append(name, mid);
    if (c.reason) {
      const reason = document.createElement('span');
      reason.className = 'reason';
      reason.textContent = c.reason;
      reason.title = c.reason;
      info.appendChild(reason);
    }
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'del-btn';
    del.textContent = '移除';
    del.addEventListener('click', async () => {
      const r = await send({ type: 'REMOVE_BLOCKED_CREATOR', mid: c.mid });
      if (!r.error) { state.settings = r.settings; renderBlocked(); }
    });
    item.append(info, del);
    box.appendChild(item);
  }
}

function renderVideoTags() {
  const box = $('#vt-list');
  box.innerHTML = '';
  const vt = state.settings.videoTags || {};
  const entries = Object.entries(vt).filter(([, v]) => v && Array.isArray(v.tags) && v.tags.length);
  if (!entries.length) {
    box.innerHTML = '<div class="empty">暂无视频标签。可在 B 站首页卡片悬浮点"＋标签"添加。</div>';
    return;
  }
  entries.sort((a, b) => ((b[1].updatedAt || 0) - (a[1].updatedAt || 0)));
  for (const [bvid, v] of entries) {
    const item = document.createElement('div');
    item.className = 'vt-item';
    const bv = document.createElement('span');
    bv.className = 'bv';
    bv.textContent = bvid;
    const tags = document.createElement('div');
    tags.className = 'tags';
    for (const t of v.tags) {
      const chip = document.createElement('span');
      chip.className = 'tag-mini';
      chip.textContent = t;
      chip.title = '点击移除';
      chip.style.cursor = 'pointer';
      chip.addEventListener('click', async () => {
        const r = await send({ type: 'SET_VIDEO_TAG', bvid, tag: t, action: 'remove' });
        if (!r.error) { state.settings = r.settings; renderVideoTags(); }
      });
      tags.appendChild(chip);
    }
    item.append(bv, tags);
    box.appendChild(item);
  }
}

function renderStats() {
  const s = state.stats;
  if (!s) return;
  $('#st-discovered').textContent = s.discovered;
  $('#st-hidden').textContent = s.hidden;
  $('#st-creator').textContent = s.hiddenByCreator;
  $('#st-tag').textContent = s.hiddenByTag;
  $('#st-ad').textContent = s.hiddenByAd;
  $('#st-total').textContent = s.totalHidden;
}

const REASON_NAMES = { ad: '疑似广告', creator: 'UP 主黑名单', tag: '拒绝标签', manual: '手动隐藏' };

function renderLog() {
  const box = $('#log-list');
  box.innerHTML = '';
  if (!state.log.length) {
    box.innerHTML = '<div class="empty">暂无观察日志。打开 B 站首页滚动浏览，这里会记录每张卡片的处理结果。</div>';
    return;
  }
  for (const item of state.log) {
    const row = document.createElement('div');
    row.className = 'log-item';
    const reasons = (item.reasons || []).map((r) => REASON_NAMES[r] || r);
    const kept = item.action !== 'hidden';
    const title = document.createElement('div');
    title.className = 'log-title';
    title.textContent = (item.title || '（未知视频）') + '  [' + (item.bvid || '?') + ']';
    const meta = document.createElement('div');
    meta.className = 'log-meta';
    meta.textContent = (item.creatorName || '?') + ' · ' + (kept ? '保留' : '已过滤') + ' · ' + new Date(item.time).toLocaleTimeString();
    row.appendChild(title);
    row.appendChild(meta);
    for (const r of reasons) {
      const chip = document.createElement('span');
      chip.className = 'log-reason' + (kept ? ' log-kept' : '');
      chip.textContent = r;
      row.appendChild(chip);
    }
    box.appendChild(row);
  }
}

/* ---------------- 交互 ---------------- */

async function refreshAll() {
  const [st, logRes, spacesRes] = await Promise.all([
    send({ type: 'GET_FILTER_STATE' }),
    send({ type: 'GET_FILTER_LOG', limit: 100 }),
    send({ type: 'GET_SPACES' })
  ]);
  if (!st.error) { state.settings = st.settings; state.stats = st.stats; }
  if (!logRes.error) state.log = logRes.log;
  if (!spacesRes.error && Array.isArray(spacesRes.spaces)) state.spaces = spacesRes.spaces;
  renderSettings();
  renderLog();
}

function bindToggle(id, key) {
  $(id).addEventListener('change', async () => {
    const r = await send({ type: 'UPDATE_FILTER_SETTINGS', patch: { [key]: $(id).checked } });
    if (!r.error) state.settings = r.settings;
  });
}

function bindInputs() {
  bindToggle('#enabled', 'enabled');
  bindToggle('#observationMode', 'observationMode');
  bindToggle('#hideAds', 'hideAds');
  bindToggle('#hideBlockedCreators', 'hideBlockedCreators');
  bindToggle('#hideRejectedTags', 'hideRejectedTags');

  const addRejectTags = async () => {
    const val = $('#reject-tag-input').value.trim();
    if (!val) return;
    const tags = val.split(/[,，、\s]+/).filter(Boolean);
    let settings = state.settings;
    for (const t of tags) {
      const r = await send({ type: 'ADD_REJECT_TAG', tag: t });
      if (!r.error) settings = r.settings;
    }
    state.settings = settings;
    $('#reject-tag-input').value = '';
    renderRejectTags();
  };
  $('#reject-tag-add').addEventListener('click', addRejectTags);
  $('#reject-tag-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') addRejectTags(); });

  document.querySelectorAll('.preset').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const tags = (btn.dataset.tags || '').split(',');
      let settings = state.settings;
      for (const t of tags) {
        const r = await send({ type: 'ADD_REJECT_TAG', tag: t });
        if (!r.error) settings = r.settings;
      }
      state.settings = settings;
      renderRejectTags();
    });
  });

  $('#block-add').addEventListener('click', async () => {
    const mid = $('#block-mid').value.trim();
    const name = $('#block-name').value.trim();
    const reason = $('#block-reason').value.trim();
    if (!mid && !name) { setMsg('请至少填写 UID 或昵称', true); return; }
    const r = await send({ type: 'ADD_BLOCKED_CREATOR', mid, name, reason });
    if (r.error) { setMsg(r.error, true); return; }
    state.settings = r.settings;
    $('#block-mid').value = '';
    $('#block-name').value = '';
    $('#block-reason').value = '';
    renderBlocked();
    setMsg(r.existed ? '该 UP 主已在黑名单（已更新信息）' : '已拉黑该 UP 主');
  });

  $('#vt-add').addEventListener('click', async () => {
    const bvid = $('#vt-bvid').value.trim().toUpperCase();
    const tag = $('#vt-tag').value.trim();
    if (!bvid || !tag) { setMsg('请填写 BV 号和标签', true); return; }
    const r = await send({ type: 'SET_VIDEO_TAG', bvid, tag, action: 'add' });
    if (r.error) { setMsg(r.error, true); return; }
    state.settings = r.settings;
    $('#vt-tag').value = '';
    renderVideoTags();
    setMsg('已添加标签');
  });
  $('#vt-tag').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#vt-add').click(); });

  $('#log-clear').addEventListener('click', async () => {
    await send({ type: 'CLEAR_FILTER_LOG' });
    state.log = [];
    renderLog();
  });

  $('#stats-reset').addEventListener('click', async () => {
    const r = await send({ type: 'RESET_FILTER_STATS' });
    if (!r.error) { state.stats = r.stats; renderStats(); }
  });

  $('#export-btn').addEventListener('click', async () => {
    setMsg('');
    const r = await send({ type: 'EXPORT_FILTER_CONFIG' });
    if (r.error || !r.data) { setMsg('导出失败：' + (r.error || '无数据'), true); return; }
    const blob = new Blob([JSON.stringify(r.data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'filter_config.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    setMsg('已导出 filter_config.json');
  });

  $('#import-file').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    setMsg('');
    let data;
    try {
      data = JSON.parse(await file.text());
    } catch (err) {
      setMsg('导入失败：不是有效的 JSON 文件', true);
      return;
    }
    const r = await send({ type: 'IMPORT_FILTER_CONFIG', data });
    if (r.error) { setMsg('导入失败：' + r.error, true); return; }
    const c = r.count;
    state.settings = r.settings;
    renderSettings();
    setMsg('导入完成：新增拒绝标签 ' + c.rejectTags + ' 个、黑名单 ' + c.blockedCreators + ' 个、视频标签 ' + c.videoTags + ' 个');
  });
}

/* ---------------- 启动 ---------------- */

bindInputs();
refreshAll();
setInterval(refreshAll, 15000); // 定期刷新（其他页面可能修改规则）
