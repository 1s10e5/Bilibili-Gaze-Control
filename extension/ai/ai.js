/**
 * ai.js — AI 分析页：模型配置、空间评价标准（严格度+自定义）、发起分析、结果展示、历史记录。
 * 与 background.js 通过 chrome.runtime 消息通信。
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

const esc = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

const STRICT_META = {
  1: { label: '宽松', desc: '鼓励标记：有信息量或情绪价值就标' },
  2: { label: '偏宽松', desc: '多数有明显信息量的评论可标' },
  3: { label: '适中', desc: '只标有明确价值的评论，拿不准不标' },
  4: { label: '偏严格', desc: '只标高价值评论，忽略普通互动与无信息内容' },
  5: { label: '严格', desc: '宁缺毋滥：只标最有价值的少数评论' }
};

const PAGE_STATE_KEY = 'ai_page_state';
let spaces = [];
let allAnalyses = [];

function setProgress(lines) {
  $('#progress').innerHTML = (Array.isArray(lines) ? lines : [lines])
    .map((l) => `<div class="step">${esc(l)}</div>`)
    .join('');
}

function fmtLocal(ts) {
  if (!ts) return '-';
  const d = new Date(Number(ts));
  return isNaN(d.getTime()) ? '-' : d.toLocaleString('zh-CN', { hour12: false });
}

function fmtTime(ts) {
  if (!ts) return '-';
  const d = new Date(Number(ts) * 1000);
  if (isNaN(d.getTime())) return '-';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/* ---------------- 配置 ---------------- */

async function loadSettings() {
  const r = await send({ type: 'AI_GET_SETTINGS' });
  if (r.error || !r.settings) return;
  const s = r.settings;
  $('#api-key').value = s.apiKey || '';
  $('#model').value = s.model || 'deepseek-v4-flash';
  $('#base-url').value = s.baseUrl || 'https://api.deepseek.com';
  $('#max-comments').value = s.maxComments || 100;
  $('#max-tokens').value = s.maxTokens || 20000;
  $('#confidence-min').value = s.confidenceMin == null ? 0.6 : s.confidenceMin;
  $('#write-ai-records').checked = s.writeAiRecords !== false;
}

async function loadPageState() {
  const r = await chrome.storage.local.get(PAGE_STATE_KEY);
  const st = r[PAGE_STATE_KEY] || {};
  if (st.bvid) $('#bvid').value = st.bvid;
  if (st.partIndex) $('#part-index').value = st.partIndex;
  if (st.spaceId) $('#space').value = st.spaceId;
}

async function savePageState(patch) {
  const cur = (await chrome.storage.local.get(PAGE_STATE_KEY))[PAGE_STATE_KEY] || {};
  await chrome.storage.local.set({ [PAGE_STATE_KEY]: Object.assign({}, cur, patch || {}) });
}

/* ---------------- 空间与评价标准 ---------------- */

async function loadSpaces(keepSelection) {
  const r = await send({ type: 'GET_SPACES' });
  if (r.error || !r.spaces) return;
  const prev = $('#space').value;
  spaces = r.spaces;
  for (const sel of [$('#space'), $('#task-space')]) {
    sel.innerHTML = '';
    for (const sp of spaces) {
      const opt = document.createElement('option');
      opt.value = sp.id;
      opt.textContent = `${sp.icon || '□'} ${sp.name}`;
      sel.appendChild(opt);
    }
  }
  if (keepSelection && spaces.some((s) => s.id === prev)) $('#space').value = prev;
  loadSpaceEval();
}

function currentSpace() {
  return spaces.find((s) => s.id === $('#space').value) || null;
}

function updateStrictnessUI() {
  const v = Number($('#strictness').value) || 3;
  const m = STRICT_META[v] || STRICT_META[3];
  $('#strictness-label').textContent = `${m.label}（${v}/5）`;
  $('#rules-preview').innerHTML =
    '<div class="rule"><b>' + esc(m.label) + '：</b>' + esc(m.desc) + '</div>' +
    '<div class="rule"><b>自定义标准：</b>' + esc($('#criteria').value.trim() || '（未填写，仅用严格度预设）') + '</div>';
}

function loadSpaceEval() {
  const sp = currentSpace();
  const strictness = sp && [1, 2, 3, 4, 5].includes(Number(sp.aiStrictness)) ? Number(sp.aiStrictness) : 3;
  $('#strictness').value = strictness;
  $('#criteria').value = (sp && sp.aiCriteria) || '';
  updateStrictnessUI();
}

async function saveCriteria() {
  const sp = currentSpace();
  if (!sp) { $('#criteria-msg').textContent = '请先选择空间'; return; }
  const fresh = await send({ type: 'GET_SPACES' });
  if (fresh.error || !fresh.spaces) return;
  const target = fresh.spaces.find((s) => s.id === sp.id);
  if (!target) return;
  target.aiCriteria = $('#criteria').value.trim();
  target.aiStrictness = Number($('#strictness').value) || 3;
  const r = await send({ type: 'SAVE_SPACE', space: target });
  const m = $('#criteria-msg');
  m.textContent = r.error ? '保存失败：' + r.error : '已保存（仅存本机）';
  m.className = 'msg' + (r.error ? ' error' : '');
  await loadSpaces(true);
}

/* ---------------- 结果渲染 ---------------- */

function renderResult(data) {
  const sec = $('#result-section');
  sec.classList.remove('hidden');
  const va = (data.analysis && data.analysis.video_analysis) || {};
  const parts = [];
  const videoHref = data.video && data.video.bvid
    ? `https://www.bilibili.com/video/${esc(data.video.bvid)}`
    : '';
  parts.push(`<div class="result-video">`);
  parts.push(`<b>${esc(va.summary || (data.video && data.video.title) || '')}</b>` +
    (videoHref ? ` <a class="bv-link" href="${videoHref}" target="_blank" rel="noopener">${esc(data.video.bvid)} ↗</a>` : ''));
  parts.push(`<div class="row">`);
  parts.push(`<span class="kv">分类 <b>${esc(va.category || '-')}</b></span>`);
  parts.push(`<span class="kv">相关度 <b>${Number(va.relevance_score || 0).toFixed(2)}</b></span>`);
  parts.push(`<span class="kv">匹配空间 <b>${va.is_relevant_to_space ? '是' : '否'}</b></span>`);
  parts.push(`<span class="kv">评论 <b>${data.commentCount == null ? '-' : data.commentCount}/${data.allCommentCount == null ? '-' : data.allCommentCount}</b></span>`);
  if (data.subtitle) {
    parts.push(`<span class="kv">AI 字幕 <b>${data.subtitle.ok ? '已获取（' + (data.subtitle.lines || []).length + ' 句）' : '无'}</b></span>`);
  }
  parts.push(`</div>`);
  if (va.reason) parts.push(`<div class="kv">理由：${esc(va.reason)}</div>`);
  if (data.evaluation) {
    const m = STRICT_META[Number(data.evaluation.strictness)] || STRICT_META[3];
    parts.push(`<div class="kv">评价标准：${esc(m.label)}（${data.evaluation.strictness}/5）${data.evaluation.criteria ? ' · 自定义：' + esc(data.evaluation.criteria) : ''}</div>`);
  }
  parts.push(`</div>`);

  const items = (data.analysis && data.analysis.comment_analysis) || [];
  if (items.length) {
    const byRpid = new Map((data.comments || []).map((c) => [c.rpid, c]));
    parts.push(`<table class="cmt"><tr><th>评论</th><th>内容</th><th>AI 标签</th></tr>`);
    for (const item of items.slice(0, 100)) {
      const c = byRpid.get(item.rpid) || {};
      const chips = (item.tags || [])
        .map((t) => `<span class="tag-chip">${esc(t.name)}<span class="conf">${Number(t.confidence).toFixed(2)}</span></span>`)
        .join('');
      parts.push(`<tr>
        <td class="cmt-meta">${esc(c.uname || '?')}<br/>${fmtTime(c.ctime)}</td>
        <td class="cmt-content">${esc((c.content || '').slice(0, 120))}</td>
        <td>${chips}</td>
      </tr>`);
    }
    parts.push(`</table>`);
  } else {
    parts.push(`<div class="history-empty">AI 未标记任何评论（可能都不具备标记价值）。</div>`);
  }

  const u = data.usage || {};
  parts.push(`<div class="usage">Token：输入 ${u.prompt_tokens || 0} · 输出 ${u.completion_tokens || 0} · 合计 ${u.total_tokens || 0} · 模型 ${esc((data.analysis && data.analysis.prompt_version) || '')}</div>`);
  if (data.errors && data.errors.length) {
    parts.push(`<div class="errors">校验提示：${esc(data.errors.join('\n'))}</div>`);
  }
  if (data.recordsWritten != null) {
    parts.push(`<div class="usage">已写入 AI 建议标记记录：${data.recordsWritten} 条（source=ai，不计入信誉）</div>`);
  }
  $('#result').innerHTML = parts.join('');
}

/* ---------------- 历史记录 ---------------- */

async function loadHistory() {
  const r = await send({ type: 'AI_GET_ANALYSES' });
  if (r.error || !Array.isArray(r.list)) {
    $('#history').innerHTML = `<div class="history-empty">加载失败：${esc(r.error || '')}</div>`;
    return;
  }
  allAnalyses = r.list;
  renderHistory($('#history-filter').value.trim().toLowerCase());
}

function renderHistory(filter) {
  const box = $('#history');
  let list = allAnalyses;
  if (filter) {
    list = list.filter((a) =>
      String(a.target_id || '').toLowerCase().includes(filter) ||
      String((a.meta && a.meta.title) || '').toLowerCase().includes(filter)
    );
  }
  $('#history-count').textContent = `共 ${list.length} 条`;
  if (!list.length) {
    box.innerHTML = '<div class="history-empty">暂无 AI 分析记录。分析完成后会自动保存到这里，刷新/重开页面不丢失。</div>';
    return;
  }
  // 按视频分组（最近的在前）
  const groups = new Map();
  for (const a of list) {
    const key = a.target_id || '未知BV';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(a);
  }
  const html = [];
  for (const [bvid, entries] of groups) {
    const title = entries[0].meta && entries[0].meta.title || bvid;
    const bvLink = `https://www.bilibili.com/video/${esc(bvid)}`;
    html.push(`<div class="history-group"><div class="history-group-title"><a class="bv-link" href="${bvLink}" target="_blank" rel="noopener">${esc(bvid)}</a> · ${esc(title)}</div>`);
    for (const a of entries) {
      const tags = tagBreakdown(a);
      const ev = evalText(a);
      html.push(`<div class="history-item">
        <span class="hi-p">#${esc(a.part_index || 1)}P</span>
        <span class="meta"><b>${esc((a.meta && a.meta.partName) || '')}</b>
          · ${esc(a.meta && a.meta.commentCount || 0)} 条评论 · 标记 ${(a.result && a.result.comment_analysis || []).length} 条
          · ${fmtLocal(a.created_at)}<br/>
          ${esc(a.model || '')} · ${esc(a.prompt_version || '')}${ev ? ' · ' + ev : ''}${tags ? ' · ' + tags : ''}</span>
        <button class="btn" data-load="${esc(a.analysis_id)}" type="button">查看</button>
        <button class="btn danger" data-del="${esc(a.analysis_id)}" type="button">删除</button>
      </div>`);
    }
    html.push(`</div>`);
  }
  box.innerHTML = html.join('');
  box.querySelectorAll('[data-load]').forEach((b) => b.addEventListener('click', () => viewAnalysis(b.getAttribute('data-load'))));
  box.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
    if (!confirm('删除这条 AI 分析记录？')) return;
    await send({ type: 'AI_DELETE_ANALYSIS', analysisId: b.getAttribute('data-del') });
    loadHistory();
  }));
}

function tagBreakdown(a) {
  const count = new Map();
  for (const item of ((a.result && a.result.comment_analysis) || [])) {
    for (const t of (item.tags || [])) count.set(t.name, (count.get(t.name) || 0) + 1);
  }
  const top = [...count.entries()].sort((x, y) => y[1] - x[1]).slice(0, 5)
    .map(([n, c]) => `${n}×${c}`).join(' ');
  return top ? `标签 ${top}` : '';
}

function evalText(a) {
  const ev = a.evaluation;
  if (!ev) return '';
  const m = STRICT_META[Number(ev.strictness)] || STRICT_META[3];
  return `标准:${m.label}${ev.criteria ? '「' + ev.criteria.slice(0, 20) + '…」' : ''}`;
}

function viewAnalysis(id) {
  const a = allAnalyses.find((x) => x.analysis_id === id);
  if (!a) return;
  renderResult({
    video: { title: a.meta && a.meta.title, bvid: a.target_id },
    analysis: a.result,
    usage: a.usage,
    evaluation: a.evaluation,
    subtitle: a.meta && a.meta.subtitle,
    comments: (a.meta && a.meta.comments) || [],
    commentCount: a.meta && a.meta.commentCount,
    allCommentCount: a.meta && a.meta.allCommentCount,
    errors: []
  });
  $('#result-section').scrollIntoView({ behavior: 'smooth' });
}

/* ---------------- AI 刷视频任务（Auto Browse v0.3） ---------------- */

const TASK_STATUS_META = {
  idle: { label: '待启动', cls: 'idle' },
  running: { label: '进行中', cls: 'running' },
  paused: { label: '已暂停', cls: 'paused' },
  done: { label: '已完成', cls: 'done' },
  error: { label: '出错', cls: 'error' }
};

let activeTaskId = '';
let taskPollTimer = null;

function taskStatusBadge(status) {
  const m = TASK_STATUS_META[status] || { label: status, cls: '' };
  return `<span class="task-status ${m.cls}">${esc(m.label)}</span>`;
}

async function createTask() {
  const r = await send({
    type: 'AI_TASK_CREATE',
    spaceId: $('#task-space').value || 'default',
    partition: $('#task-partition').value.trim(),
    maxVideos: Math.max(1, Number($('#task-max-videos').value) || 5),
    maxComments: Math.max(0, Number($('#task-max-comments').value) || 100),
    analyzeComments: $('#task-analyze-comments').checked
  });
  if (r.error || !r.task) {
    $('#task-msg').textContent = '创建失败：' + (r.error || '未知错误');
    return;
  }
  $('#task-msg').textContent = '';
  const started = await send({ type: 'AI_TASK_START', taskId: r.task.task_id });
  activeTaskId = r.task.task_id;
  await renderTasks();
  startTaskPolling();
  if (started.last) {
    $('#task-msg').textContent = `已处理：${started.last.bvid}（${started.last.status}）`;
  }
}

async function renderTasks() {
  const box = $('#task-list');
  const r = await send({ type: 'AI_TASK_LIST' });
  if (r.error || !r.tasks) { box.innerHTML = '加载失败：' + esc(r.error || ''); return; }
  if (!r.tasks.length) { box.innerHTML = '<div class="history-empty">暂无任务。设置好约束后点击“创建任务并开始”。</div>'; return; }
  box.innerHTML = r.tasks.map(renderTaskCard).join('');
  box.querySelectorAll('[data-task-action]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const [action, id] = btn.getAttribute('data-task-action').split('|');
      activeTaskId = id;
      const msg = {
        pause: { type: 'AI_TASK_STOP', taskId: id },
        resume: { type: 'AI_TASK_RESUME', taskId: id },
        del: { type: 'AI_TASK_DELETE', taskId: id }
      }[action];
      if (!msg) return;
      await send(msg);
      await renderTasks();
      if (action === 'resume') startTaskPolling();
    });
  });
}

function renderTaskCard(t) {
  const okCount = t.processed.filter((p) => p.status === 'ok').length;
  const skipCount = t.processed.filter((p) => p.status === 'skipped').length;
  const errCount = t.processed.filter((p) => p.status === 'error').length;
  const rows = t.processed.map((p) => {
    const st = p.status === 'ok'
      ? '<span class="p-status ok">完成</span>'
      : p.status === 'skipped'
        ? '<span class="p-status skipped">跳过</span>'
        : '<span class="p-status error">失败</span>';
    const extra = p.status === 'ok'
      ? `标记 ${p.taggedCount} 条 · 评论 ${p.commentCount} · 记录 ${p.recordsWritten} · ${p.tokens} tok`
      : esc(p.reason || '');
    return `<div class="task-row">
      <a class="t-bvid bv-link" href="https://www.bilibili.com/video/${esc(p.bvid)}" target="_blank" rel="noopener">${esc(p.bvid)}</a>
      <span class="t-title">${esc((p.title || '').slice(0, 34))}</span>
      <span class="t-part">${esc(p.partition || '-')}</span>
      ${st}<span class="t-extra">${extra}</span>
    </div>`;
  }).join('') || '<div class="history-empty">尚未处理视频。</div>';
  const limitText = `最多 ${t.limits.max_videos} 个 · 每视频评论 ${t.limits.max_comments_per_video} 条`;
  const controls = t.status === 'running'
    ? `<button class="btn" data-task-action="pause|${esc(t.task_id)}" type="button">暂停</button>`
    : t.status === 'paused'
      ? `<button class="btn primary" data-task-action="resume|${esc(t.task_id)}" type="button">继续</button>`
      : '';
  return `<div class="task-card">
    <div class="task-head">
      <b>${esc(t.space_name || t.space_id)}</b>
      ${taskStatusBadge(t.status)}
      <span class="task-meta">${esc(t.partition || '不限分区')} · ${limitText}</span>
      <span class="task-meta">完成 ${okCount}/${t.limits.max_videos} · 跳过 ${skipCount} · 失败 ${errCount} · Tokens ${t.usage.total_tokens || 0}</span>
      ${t.stopReason ? `<span class="task-reason">${esc(t.stopReason)}</span>` : ''}
      ${controls}
      <button class="btn danger" data-task-action="del|${esc(t.task_id)}" type="button">删除</button>
    </div>
    <div class="task-rows">${rows}</div>
  </div>`;
}

function startTaskPolling() {
  if (taskPollTimer) return;
  taskPollTimer = setInterval(async () => {
    const r = await send({ type: 'AI_TASK_LIST' });
    const running = (r.tasks || []).find((t) => t.status === 'running');
    if (!running) {
      stopTaskPolling();
      await renderTasks();
      return;
    }
    activeTaskId = running.task_id;
    await send({ type: 'AI_TASK_STEP', taskId: running.task_id });
    await renderTasks();
  }, 3000);
}

function stopTaskPolling() {
  if (taskPollTimer) {
    clearInterval(taskPollTimer);
    taskPollTimer = null;
  }
}

/* ---------------- 分析 ---------------- */

async function run() {
  const btn = $('#run-btn');
  const bvid = $('#bvid').value.trim();
  const partIndex = Math.max(1, Number($('#part-index').value) || 1);
  const maxComments = Math.max(1, Number($('#max-comments').value) || 100);
  const spaceId = $('#space').value || 'default';
  if (!bvid) { setProgress('请先输入 BV 号'); return; }
  await savePageState({ bvid, partIndex, spaceId });
  btn.disabled = true;
  const sp = currentSpace();
  const strictLabel = STRICT_META[Number(sp && sp.aiStrictness) || 3].label;
  setProgress([
    `开始分析 ${bvid} · 第 ${partIndex} P · 空间「${sp ? sp.name : '默认空间'}」· 严格度：${strictLabel}`,
    `按时间最新 ${maxComments} 条评论 · 采集视频信息 / 标签 / AI 字幕 / 评论区，调用 DeepSeek（约 1~3 分钟）…`
  ]);
  const r = await send({
    type: 'AI_ANALYZE_VIDEO',
    bvid,
    partIndex,
    maxComments,
    spaceId
  });
  btn.disabled = false;
  if (r.error) {
    setProgress(`分析失败：${r.error}`);
    return;
  }
  const lines = [
    `完成：${r.video.title}`,
    `第 ${r.part.page} P「${r.part.part}」 · 可达评论 ${r.allCommentCount} 条，分析 ${r.commentCount} 条` +
      (r.subtitle ? ` · AI 字幕 ${r.subtitle.ok ? '已获取' : '无'}` : ''),
    `空间：${r.space.name}（${r.space.id}）· 严格度：${STRICT_META[Number(r.evaluation && r.evaluation.strictness) || 3].label}` +
      ` · Token 合计 ${(r.usage && r.usage.total_tokens) || 0}`
  ];
  setProgress(lines.map((l) => l + ' ✓'));
  renderResult(r);
  await loadHistory();
}

/* ---------------- 事件 ---------------- */

$('#save-settings').addEventListener('click', async () => {
  const settings = {
    apiKey: $('#api-key').value.trim(),
    model: $('#model').value,
    baseUrl: $('#base-url').value.trim(),
    maxComments: Math.max(1, Number($('#max-comments').value) || 100),
    maxTokens: Math.max(2000, Number($('#max-tokens').value) || 20000),
    confidenceMin: Math.max(0, Math.min(1, Number($('#confidence-min').value) || 0.6)),
    writeAiRecords: $('#write-ai-records').checked
  };
  const r = await send({ type: 'AI_SAVE_SETTINGS', settings });
  const m = $('#settings-msg');
  m.textContent = r.error ? '保存失败：' + r.error : '已保存（仅存本机）';
  m.className = 'msg' + (r.error ? ' error' : '');
});

$('#save-criteria').addEventListener('click', saveCriteria);
$('#strictness').addEventListener('input', updateStrictnessUI);
$('#criteria').addEventListener('input', updateStrictnessUI);
$('#space').addEventListener('change', () => {
  loadSpaceEval();
  savePageState({ spaceId: $('#space').value });
});
$('#run-btn').addEventListener('click', run);
$('#history-filter').addEventListener('input', () => renderHistory($('#history-filter').value.trim().toLowerCase()));
$('#task-create').addEventListener('click', createTask);

const urlBvid = new URLSearchParams(location.search).get('bvid');
if (urlBvid) $('#bvid').value = urlBvid;

(async () => {
  await loadSettings();
  await loadSpaces(false);
  await loadPageState();
  if (urlBvid) await savePageState({ bvid: urlBvid });
  await loadHistory();
  await renderTasks();
  // 页面打开时若有进行中的任务，自动继续驱动
  const taskRes = await send({ type: 'AI_TASK_LIST' });
  if ((taskRes.tasks || []).some((t) => t.status === 'running')) startTaskPolling();
})();
