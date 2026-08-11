/**
 * spaces.js — 空间管理页（V0.3X）
 * 空间是一级规则容器：创建 / 删除 / 修改。
 * 每个空间：B 站分区/标签匹配关键词、视频黑名单、UP 主黑名单、评论排序权重。
 * 全部数据存 chrome.storage.local（key: bcr_spaces），完全本地。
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

const state = { spaces: [], settings: null, theme: 'auto', appliedTheme: 'light' };

function splitKeywords(v) {
  return String(v || '').split(/[,，、;；\s]+/).map((s) => s.trim()).filter(Boolean);
}

/* ---------------- 主题（浅色/深色，与学习空间共享 bcrf_settings.theme） ---------------- */

function systemDark() {
  return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
}

function applyTheme() {
  const t = state.theme === 'auto' ? (systemDark() ? 'dark' : 'light') : state.theme;
  state.appliedTheme = t;
  document.documentElement.setAttribute('data-theme', t);
  const btn = document.getElementById('theme-btn');
  if (btn) {
    btn.textContent = t === 'dark' ? '☀' : '☾';
    btn.title = t === 'dark' ? '切换到浅色主题' : '切换到深色主题';
  }
}

async function toggleTheme() {
  const next = state.appliedTheme === 'dark' ? 'light' : 'dark';
  const r = await send({ type: 'UPDATE_FILTER_SETTINGS', patch: { theme: next } });
  if (!r.error) state.theme = r.settings.theme;
  applyTheme();
}

/* ---------------- 渲染 ---------------- */

function render() {
  const box = $('#space-list');
  box.innerHTML = '';
  for (const sp of state.spaces) box.appendChild(renderCard(sp));
}

function renderCard(sp) {
  const card = document.createElement('section');
  card.className = 'card space-card';
  card.dataset.id = sp.id;
  card.innerHTML =
    '<div class="space-head">' +
      '<input class="sp-icon" maxlength="2" value="' + esc(sp.icon) + '" title="空间图标（1-2 个字符）" />' +
      '<input class="sp-name" value="' + esc(sp.name) + '" title="空间名称" />' +
      (sp.builtin ? '<span class="builtin-tag">内置（不可删除）</span>' : '') +
      '<button type="button" class="btn danger sp-delete"' + (sp.builtin ? ' disabled' : '') + '>删除空间</button>' +
    '</div>' +
    '<div class="space-grid">' +
      '<label>匹配关键词（分区名或视频标签，逗号分隔）' +
        '<input class="sp-included" placeholder="如：知识, 科技, 编程" value="' + esc((sp.includedKeywords || []).join(', ')) + '" />' +
      '</label>' +
      '<label>排除关键词（命中即不匹配，优先于上方）' +
        '<input class="sp-excluded" placeholder="如：娱乐, 游戏, 直播" value="' + esc((sp.excludedKeywords || []).join(', ')) + '" />' +
      '</label>' +
    '</div>' +
    '<h3>视频黑名单（学习空间将不再出现这些 BV）</h3>' +
    '<div class="add-row">' +
      '<input class="vb-bvid" placeholder="BV 号，如 BV1xx411c7mD" />' +
      '<input class="vb-name" placeholder="标题 / 备注（可选）" />' +
      '<button type="button" class="btn vb-add">添加</button>' +
    '</div>' +
    '<div class="blist vb-list"></div>' +
    '<h3>UP 主黑名单（空间内）</h3>' +
    '<div class="add-row">' +
      '<input class="cb-mid" placeholder="UP 主 UID" />' +
      '<input class="cb-name" placeholder="昵称（可选）" />' +
      '<input class="cb-reason" placeholder="拉黑原因（可选）" />' +
      '<button type="button" class="btn cb-add">拉黑</button>' +
    '</div>' +
    '<div class="blist cb-list"></div>' +
    '<div class="rt-box">' +
      '<button type="button" class="rt-head">▸ 拒绝标签（本空间生效：0）</button>' +
      '<div class="rt-body hidden">' +
        '<div class="add-row">' +
          '<input class="rt-input" placeholder="标签名，如：营销" />' +
          '<button type="button" class="btn rt-add">拉黑到此空间</button>' +
        '</div>' +
        '<div class="rt-list"></div>' +
      '</div>' +
    '</div>' +
    '<h3>评论排序权重（合计 100%）</h3>' +
    '<div class="weights">' +
      '<label>评论质量<input type="number" class="w-cq" min="0" max="100" value="' + (sp.sortWeights.commentQuality || 40) + '" /></label>' +
      '<label>评论者信誉<input type="number" class="w-rep" min="0" max="100" value="' + (sp.sortWeights.commenterReputation || 35) + '" /></label>' +
      '<label>社区反馈<input type="number" class="w-fb" min="0" max="100" value="' + (sp.sortWeights.communityFeedback || 15) + '" /></label>' +
      '<label>时间<input type="number" class="w-time" min="0" max="100" value="' + (sp.sortWeights.time || 10) + '" /></label>' +
    '</div>' +
    '<div class="weight-total">合计：<span class="w-total">-</span>%（需等于 100）</div>' +
    '<div class="save-bar">' +
      '<span class="save-note">修改后记得保存</span>' +
      '<button type="button" class="btn primary sp-save">保存空间</button>' +
    '</div>';

  renderBlacklist(card.querySelector('.vb-list'), sp.videoBlacklist || [], 'video', sp.id);
  renderBlacklist(card.querySelector('.cb-list'), sp.creatorBlacklist || [], 'creator', sp.id);
  renderRejectTags(card, sp);
  updateWeightTotal(card);

  // 折叠/展开本空间生效的拒绝标签
  const rtHead = card.querySelector('.rt-head');
  const rtBody = card.querySelector('.rt-body');
  rtHead.addEventListener('click', () => {
    const open = rtBody.classList.toggle('hidden');
    rtHead.textContent = (open ? '▸' : '▾') + rtHead.textContent.slice(1);
  });

  // 添加标签到本空间的黑名单
  card.querySelector('.rt-add').addEventListener('click', async () => {
    const input = card.querySelector('.rt-input');
    const tag = input.value.trim();
    if (!tag) { setMsg('请填写标签名', true); return; }
    const r = await send({ type: 'ADD_REJECT_TAG', tag, spaceIds: [sp.id] });
    if (r.error) { setMsg('保存失败：' + r.error, true); return; }
    state.settings = r.settings;
    input.value = '';
    setMsg('已将「' + tag + '」加入「' + sp.name + '」的拒绝标签');
    render();
  });

  // 权重合计提示
  card.querySelectorAll('.weights input').forEach((i) => {
    i.addEventListener('input', () => updateWeightTotal(card));
  });

  // 黑名单添加
  card.querySelector('.vb-add').addEventListener('click', () => {
    const bvid = card.querySelector('.vb-bvid').value.trim();
    const name = card.querySelector('.vb-name').value.trim();
    if (!bvid) { setMsg('请填写 BV 号', true); return; }
    const sp = state.spaces.find((x) => x.id === card.dataset.id);
    const list = sp.videoBlacklist || (sp.videoBlacklist = []);
    if (list.some((b) => String(b.bvid).toLowerCase() === bvid.toLowerCase())) {
      setMsg('该 BV 已在黑名单', true);
      return;
    }
    list.push({ bvid, name, createdAt: Date.now() });
    renderBlacklist(card.querySelector('.vb-list'), list, 'video', sp.id);
    card.querySelector('.vb-bvid').value = '';
    card.querySelector('.vb-name').value = '';
  });

  card.querySelector('.cb-add').addEventListener('click', () => {
    const mid = card.querySelector('.cb-mid').value.trim();
    const name = card.querySelector('.cb-name').value.trim();
    const reason = card.querySelector('.cb-reason').value.trim();
    if (!mid && !name) { setMsg('请至少填写 UID 或昵称', true); return; }
    const sp = state.spaces.find((x) => x.id === card.dataset.id);
    const list = sp.creatorBlacklist || (sp.creatorBlacklist = []);
    if (list.some((c) => mid && String(c.mid) === mid)) { setMsg('该 UP 主已在黑名单', true); return; }
    list.push({ mid, name, reason, createdAt: Date.now() });
    renderBlacklist(card.querySelector('.cb-list'), list, 'creator', sp.id);
    card.querySelector('.cb-mid').value = '';
    card.querySelector('.cb-name').value = '';
    card.querySelector('.cb-reason').value = '';
  });

  // 保存
  card.querySelector('.sp-save').addEventListener('click', async () => {
    const sp = state.spaces.find((x) => x.id === card.dataset.id);
    const total = card.querySelector('.w-cq').valueAsNumber + card.querySelector('.w-rep').valueAsNumber +
      card.querySelector('.w-fb').valueAsNumber + card.querySelector('.w-time').valueAsNumber;
    if (total !== 100) { setMsg('排序权重合计必须等于 100%，当前 ' + total + '%', true); return; }
    sp.icon = card.querySelector('.sp-icon').value.trim() || '□';
    sp.name = card.querySelector('.sp-name').value.trim();
    if (!sp.name) { setMsg('空间名称不能为空', true); return; }
    sp.includedKeywords = splitKeywords(card.querySelector('.sp-included').value);
    sp.excludedKeywords = splitKeywords(card.querySelector('.sp-excluded').value);
    sp.sortWeights = {
      commentQuality: card.querySelector('.w-cq').valueAsNumber,
      commenterReputation: card.querySelector('.w-rep').valueAsNumber,
      communityFeedback: card.querySelector('.w-fb').valueAsNumber,
      time: card.querySelector('.w-time').valueAsNumber
    };
    const r = await send({ type: 'SAVE_SPACE', space: sp });
    if (r.error) { setMsg('保存失败：' + r.error, true); return; }
    state.spaces = r.spaces;
    setMsg('已保存空间「' + sp.name + '」');
    render();
  });

  // 删除
  card.querySelector('.sp-delete').addEventListener('click', async () => {
    const sp = state.spaces.find((x) => x.id === card.dataset.id);
    if (!sp || sp.builtin) return;
    if (!confirm('确定删除空间「' + sp.name + '」？该空间的历史标记会归入默认空间，规则配置将丢失。')) return;
    const r = await send({ type: 'DELETE_SPACE', id: sp.id });
    if (r.error) { setMsg('删除失败：' + r.error, true); return; }
    state.spaces = r.spaces;
    setMsg('已删除空间「' + sp.name + '」');
    render();
  });

  return card;
}

/* ---------------- 拒绝标签（空间化，V0.3.2） ---------------- */

function rejectEntriesForSpace(sp) {
  const list = (state.settings && state.settings.rejectTags) || [];
  return list
    .map((t) => (typeof t === 'string' ? { tag: t, scope: 'global' } : t))
    .filter((e) => e && e.tag && (e.scope !== 'space' || (e.spaceIds || []).includes(sp.id)));
}

function renderRejectTags(card, sp) {
  const entries = rejectEntriesForSpace(sp);
  const head = card.querySelector('.rt-head');
  if (head) head.textContent = head.textContent.replace(/（\d+）/, '（' + entries.length + '）');
  const box = card.querySelector('.rt-list');
  if (!box) return;
  box.innerHTML = '';
  if (!entries.length) {
    box.innerHTML = '<div class="empty">暂无生效的拒绝标签</div>';
    return;
  }
  for (const e of entries) {
    const chip = document.createElement('span');
    chip.className = 'rt-chip';
    const name = document.createElement('span');
    name.textContent = e.tag;
    const scope = document.createElement('span');
    scope.className = 'rt-scope';
    scope.textContent = e.scope === 'space' ? '仅此空间' : '全局';
    const x = document.createElement('span');
    x.className = 'x';
    x.textContent = '×';
    x.title = '移除（全局条目从所有空间移除）';
    x.addEventListener('click', async () => {
      const r = await send({ type: 'REMOVE_REJECT_TAG', tag: e.tag });
      if (!r.error) { state.settings = r.settings; render(); }
    });
    chip.append(name, scope, x);
    box.appendChild(chip);
  }
}

function renderBlacklist(box, list, kind, spaceId) {
  box.innerHTML = '';
  if (!list.length) {
    box.innerHTML = '<div class="empty">暂无' + (kind === 'video' ? '视频' : 'UP 主') + '黑名单</div>';
    return;
  }
  for (const item of list) {
    const row = document.createElement('div');
    row.className = 'bl-item';
    const info = document.createElement('div');
    info.className = 'info';
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = item.bvid || item.name || '(未知名)';
    info.appendChild(name);
    if (kind === 'video') {
      if (item.name) {
        const sub = document.createElement('span');
        sub.className = 'sub';
        sub.textContent = item.name;
        info.appendChild(sub);
      }
    } else if (item.mid) {
      const sub = document.createElement('span');
      sub.className = 'sub';
      sub.textContent = 'UID ' + item.mid;
      info.appendChild(sub);
      if (item.reason) {
        const r = document.createElement('span');
        r.className = 'sub';
        r.textContent = item.reason;
        info.appendChild(r);
      }
    }
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'btn danger sm';
    del.textContent = '移除';
    del.addEventListener('click', () => {
      const sp = state.spaces.find((x) => x.id === spaceId);
      const arr = kind === 'video' ? sp.videoBlacklist : sp.creatorBlacklist;
      const idx = arr.indexOf(item);
      if (idx >= 0) arr.splice(idx, 1);
      renderBlacklist(box, arr, kind, spaceId);
    });
    row.append(info, del);
    box.appendChild(row);
  }
}

function updateWeightTotal(card) {
  const total = card.querySelector('.w-cq').valueAsNumber + card.querySelector('.w-rep').valueAsNumber +
    card.querySelector('.w-fb').valueAsNumber + card.querySelector('.w-time').valueAsNumber;
  const el = card.querySelector('.w-total');
  el.textContent = total;
  card.querySelector('.weight-total').classList.toggle('bad', total !== 100);
}

/* ---------------- 启动 ---------------- */

$('#space-add').addEventListener('click', async () => {
  const r = await send({ type: 'SAVE_SPACE', space: { name: '新空间', icon: '□' } });
  if (r.error) { setMsg('创建失败：' + r.error, true); return; }
  state.spaces = r.spaces;
  setMsg('已创建新空间');
  render();
  const card = document.querySelector('.space-card:last-child');
  if (card) card.querySelector('.sp-name').focus();
});

async function init() {
  const [spacesR, filterR] = await Promise.all([
    send({ type: 'GET_SPACES' }),
    send({ type: 'GET_FILTER_STATE' })
  ]);
  if (spacesR.error) { setMsg('读取失败：' + spacesR.error, true); return; }
  state.spaces = spacesR.spaces;
  if (!filterR.error) {
    state.settings = filterR.settings;
    state.theme = filterR.settings.theme || 'auto';
  }
  applyTheme();
  const themeBtn = document.getElementById('theme-btn');
  if (themeBtn) themeBtn.addEventListener('click', toggleTheme);
  render();
}

init();
