/**
 * popup.js — 弹出面板：身份、数据统计、导入导出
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

function setMsg(text, isError) {
  const el = $('#msg');
  el.textContent = text;
  el.className = 'msg' + (isError ? ' error' : '');
}

async function init() {
  const [stats, user, filterState] = await Promise.all([
    send({ type: 'DB_STATS' }),
    send({ type: 'GET_CURRENT_USER' }),
    send({ type: 'GET_FILTER_STATE' })
  ]);
  if (!stats.error && stats.stats) {
    const s = stats.stats;
    $('#stat-users').textContent = s.users;
    $('#stat-comments').textContent = s.comments;
    $('#stat-tags').textContent = s.tags;
    $('#stat-records').textContent = s.records;
    $('#stat-challenges').textContent = s.challenges;
  }
  $('#identity').textContent = user.uid || '未设置';
  if (!filterState.error && filterState.stats) {
    $('#f-discovered').textContent = filterState.stats.discovered;
    $('#f-hidden').textContent = filterState.stats.hidden;
  }
}

$('#viz-btn').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('visualization/visualization.html') });
});

$('#spaces-btn').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('spaces/spaces.html') });
});

$('#filter-options-btn').addEventListener('click', () => {
  chrome.runtime.openOptionsPage();
});

$('#learning-btn').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('learning/learning.html') });
});

$('#ai-btn').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('ai/ai.html') });
});

$('#export-btn').addEventListener('click', async () => {
  setMsg('');
  const r = await send({ type: 'EXPORT' });
  if (r.error || !r.data) { setMsg('导出失败：' + (r.error || '无数据'), true); return; }
  const blob = new Blob([JSON.stringify(r.data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'comment_database.json';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  setMsg('已导出 comment_database.json');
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
  const r = await send({ type: 'IMPORT', data });
  if (r.error) { setMsg('导入失败：' + r.error, true); return; }
  const c = r.count;
  const add = c.users.added + c.comments.added + c.records.added + c.challenges.added;
  const skip = c.users.skipped + c.comments.skipped + c.records.skipped + c.challenges.skipped;
  setMsg('导入完成：新增 ' + add + ' 条，跳过已存在 ' + skip + ' 条');
  init();
});

init();
