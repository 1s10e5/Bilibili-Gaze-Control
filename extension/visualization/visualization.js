/**
 * visualization.js — 标记可视化页 v2
 * 读取扩展本地 IndexedDB（与 background 同源同库），提供：
 *   1. 总览：按标记者 UID 区分，显示标记总数、Top4 标签占比、涉及视频数
 *   2. 标记者明细：以视频（BV 号）为分组（可折叠），展示对哪个用户、哪条评论、打了什么标签
 *   3. 反向追溯：按目标 UID 查询该用户收到的全部评价，并显示标记导出者
 * 数据完全本地，不连接任何服务器。
 */
'use strict';

(async () => {
  const DB_NAME = 'bcr_db';
  const DB_VERSION = 1;

  const content = document.getElementById('content');
  const backBtn = document.getElementById('back-btn');
  const uidInput = document.getElementById('uid-input');
  const uidSearchBtn = document.getElementById('uid-search-btn');

  function openDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function getAll(db, store) {
    return new Promise((resolve, reject) => {
      const req = db.transaction(store, 'readonly').objectStore(store).getAll();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  // HTML 转义（评论内容等来自页面，需防注入）
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }

  function fmtPct(p) {
    return p.toFixed(1) + '%';
  }

  function fmtTime(ts) {
    if (!ts) return '';
    try { return new Date(ts).toLocaleString(); } catch (e) { return ''; }
  }

  // V0.3X：空间名映射（空间存 chrome.storage.local，不在 IndexedDB 中）
  let spaceMap = new Map();
  (async () => {
    try {
      const s = await chrome.storage.local.get('bcr_spaces');
      const list = Array.isArray(s.bcr_spaces) ? s.bcr_spaces : [];
      spaceMap = new Map(list.map((sp) => [sp.id, sp]));
      if (ctx) renderOverview(ctx); // 空间名加载完成后重绘
    } catch (e) { /* 忽略 */ }
  })();

  function spaceNameOf(record) {
    const id = record && record.space_id ? String(record.space_id) : 'default';
    const sp = spaceMap.get(id);
    return sp ? ((sp.icon || '') + ' ' + sp.name) : (id === 'default' ? '默认空间' : id);
  }

  function tagName(tagMap, tid) {
    const t = tagMap.get(tid);
    return t ? t.name : tid;
  }

  function commentVideoId(commentMap, cid) {
    const c = commentMap.get(cid);
    return c ? (c.video_id || '') : '';
  }

  function videoUrl(bv) {
    return bv ? 'https://www.bilibili.com/video/' + encodeURIComponent(bv) : '';
  }

  // 可折叠块：点击头部展开/收起
  function collapsible(head, body, defaultOpen) {
    body.classList.add('collapsible-body');
    const caret = document.createElement('span');
    caret.className = 'caret';
    head.insertBefore(caret, head.firstChild);
    head.classList.add('clickable');
    const setOpen = (open) => {
      body.classList.toggle('collapsed', !open);
      caret.textContent = open ? '▾' : '▸';
    };
    setOpen(defaultOpen !== false);
    head.addEventListener('click', () => setOpen(body.classList.contains('collapsed')));
  }

  /* ---------------- 数据聚合 ---------------- */

  function buildData(d) {
    const userMap = new Map(d.users.map((u) => [u.user_id, u]));
    const commentMap = new Map(d.comments.map((c) => [c.comment_id, c]));
    const tagMap = new Map(d.tags.map((t) => [t.tag_id, t]));

    // 标记者视角：creator -> videos(bv) -> targets(mid) -> marks
    const creatorMap = new Map();
    // 目标视角：target -> videos(bv) -> creators(uid) -> marks
    const targetMap = new Map();

    for (const r of d.records) {
      const bv = commentVideoId(commentMap, r.comment_id);

      let c = creatorMap.get(r.creator_id);
      if (!c) { c = { uid: r.creator_id, total: 0, tagCount: new Map(), videos: new Map() }; creatorMap.set(r.creator_id, c); }
      c.total++;
      c.tagCount.set(r.tag_id, (c.tagCount.get(r.tag_id) || 0) + 1);
      let cv = c.videos.get(bv);
      if (!cv) { cv = { bv, targets: new Map() }; c.videos.set(bv, cv); }
      let ct = cv.targets.get(r.target_user_id);
      if (!ct) { ct = { mid: r.target_user_id, marks: [] }; cv.targets.set(r.target_user_id, ct); }
      ct.marks.push(r);

      let tg = targetMap.get(r.target_user_id);
      if (!tg) { tg = { mid: r.target_user_id, total: 0, videos: new Map() }; targetMap.set(r.target_user_id, tg); }
      tg.total++;
      let tv = tg.videos.get(bv);
      if (!tv) { tv = { bv, creators: new Map() }; tg.videos.set(bv, tv); }
      let tc = tv.creators.get(r.creator_id);
      if (!tc) { tc = { uid: r.creator_id, marks: [] }; tv.creators.set(r.creator_id, tc); }
      tc.marks.push(r);
    }

    // 标记者列表（按总数排序）
    const creatorList = [...creatorMap.values()].sort((a, b) => b.total - a.total);
    for (const c of creatorList) {
      c.nickname = userMap.get(c.uid) ? userMap.get(c.uid).nickname : '';
      c.topTags = [...c.tagCount.entries()]
        .map(([tid, count]) => ({ tag_id: tid, count, pct: (count / c.total) * 100 }))
        .sort((a, b) => b.count - a.count);
      c.videoList = [...c.videos.values()];
      for (const v of c.videoList) {
        v.count = [...v.targets.values()].reduce((s, t) => s + t.marks.length, 0);
        v.targetUsers = v.targets.size;
        v.targetList = [...v.targets.values()].sort((a, b) => b.marks.length - a.marks.length);
        for (const t of v.targetList) {
          t.nickname = userMap.get(t.mid) ? userMap.get(t.mid).nickname : '';
          t.marks.sort((a, b) => b.create_time - a.create_time);
        }
      }
      c.videoList.sort((a, b) => b.count - a.count);
    }

    // 目标列表（按收到标记总数排序）
    const targetList = [...targetMap.values()].sort((a, b) => b.total - a.total);
    for (const tg of targetList) {
      tg.nickname = userMap.get(tg.mid) ? userMap.get(tg.mid).nickname : '';
      tg.videoList = [...tg.videos.values()];
      for (const v of tg.videoList) {
        v.count = [...v.creators.values()].reduce((s, cr) => s + cr.marks.length, 0);
        v.creatorList = [...v.creators.values()].sort((a, b) => b.marks.length - a.marks.length);
        for (const cr of v.creatorList) {
          cr.nickname = userMap.get(cr.uid) ? userMap.get(cr.uid).nickname : '';
          cr.marks.sort((a, b) => b.create_time - a.create_time);
        }
      }
      tg.videoList.sort((a, b) => b.count - a.count);
    }

    return {
      creatorList,
      targetMap: new Map(targetList.map((t) => [t.mid, t])),
      commentMap,
      tagMap
    };
  }

  /* ---------------- 标记行渲染 ---------------- */

  // 将一组标记按评论分组渲染；showCreator 控制是否展示标记者（明细页固定一人可隐藏）
  function appendMarkRows(container, marks, ctx, showCreator) {
    const byComment = new Map();
    for (const m of marks) {
      const arr = byComment.get(m.comment_id) || [];
      arr.push(m);
      byComment.set(m.comment_id, arr);
    }
    for (const ms of byComment.values()) {
      const m0 = ms[0];
      const cm = ctx.commentMap.get(m0.comment_id);
      const bv = cm ? (cm.video_id || '') : '';
      const provParts = [];
      if (showCreator) provParts.push('标记者 ' + (m0.creator_id || '?'));
      if (m0.source === 'ai') {
        provParts.push('AI 建议' + (m0.confidence ? '（置信 ' + Math.round(Number(m0.confidence) * 100) + '%）' : ''));
      }
      if (m0.exported_by) {
        provParts.push(m0.exported_by === m0.creator_id ? '本地创建' : '导出者 ' + m0.exported_by);
      }
      const row = document.createElement('div');
      row.className = 'mark-row';
      row.innerHTML =
        '<div class="mark-comment">' + esc(cm ? cm.content : '（评论文本未保存）') + '</div>' +
        '<div class="mark-meta">' +
          ms.map((m) => '<span class="chip mini">' + esc(tagName(ctx.tagMap, m.tag_id)) + '</span>').join('') +
          '<span class="chip mini space">' + esc(spaceNameOf(m0)) + '</span>' +
          (bv ? '<a class="mark-video" href="' + videoUrl(bv) + '" target="_blank" rel="noopener">' + esc(bv) + '</a>' : '') +
          '<span class="mark-time">' + fmtTime(m0.create_time) + '</span>' +
        '</div>' +
        (provParts.length ? '<div class="mark-prov">' + provParts.map(esc).join(' · ') + '</div>' : '');
      container.appendChild(row);
    }
  }

  /* ---------------- 总览：按标记者 UID 区分 ---------------- */

  function renderOverview(ctx) {
    backBtn.classList.add('hidden');
    content.innerHTML = '';
    const { creatorList, tagMap } = ctx;
    if (!creatorList.length) {
      content.innerHTML = '<div class="empty">暂无标记数据。在 B 站评论页点击"+"添加标签后，这里会按 UID 展示统计。</div>';
      return;
    }
    const totalAll = creatorList.reduce((s, c) => s + c.total, 0);
    const sum = document.createElement('div');
    sum.className = 'summary';
    sum.textContent = '共 ' + creatorList.length + ' 位标记者，合计 ' + totalAll + ' 条标记。点击卡片查看明细；上方可按目标 UID 反向查询。';
    content.appendChild(sum);

    const grid = document.createElement('div');
    grid.className = 'creator-grid';
    for (const c of creatorList) {
      const card = document.createElement('div');
      card.className = 'card';
      const top4 = c.topTags.slice(0, 4);
      card.innerHTML =
        '<div class="card-head">' +
          '<div class="card-title">' + esc(c.nickname || '未知用户') + (c.isCurrent ? ' <span class="dim">(当前用户)</span>' : '') + '</div>' +
          '<div class="card-uid">UID ' + esc(c.uid) + '</div>' +
        '</div>' +
        '<div class="card-total">共打下 ' + c.total + ' 条标记</div>' +
        '<div class="card-meta">涉及 ' + c.videoList.length + ' 个视频</div>' +
        '<div class="tag-bars">' +
          top4.map((t) =>
            '<div class="tag-bar">' +
              '<div class="tag-bar-label"><span>' + esc(tagName(tagMap, t.tag_id)) + '</span>' +
              '<span class="tag-bar-num">' + t.count + ' · ' + fmtPct(t.pct) + '</span></div>' +
              '<div class="tag-bar-track"><div class="tag-bar-fill" style="width:' + Math.max(t.pct, 2) + '%"></div></div>' +
            '</div>'
          ).join('') +
        '</div>';
      card.addEventListener('click', () => renderCreatorDetail(ctx, c.uid));
      grid.appendChild(card);
    }
    content.appendChild(grid);
  }

  /* ---------------- 标记者明细：以视频为分组（可折叠） ---------------- */

  function renderCreatorDetail(ctx, uid) {
    const c = ctx.creatorList.find((x) => x.uid === uid);
    if (!c) return;
    backBtn.classList.remove('hidden');
    content.innerHTML = '';

    const head = document.createElement('div');
    head.innerHTML =
      '<div class="detail-title">' + esc(c.nickname || '未知用户') + ' <span class="dim">UID ' + esc(c.uid) + '</span></div>' +
      '<div class="detail-sub">该用户一共打下 ' + c.total + ' 条标记，涉及 ' + c.videoList.length + ' 个视频</div>' +
      '<div class="detail-tags">' +
        c.topTags.map((t) => '<span class="chip">' + esc(tagName(ctx.tagMap, t.tag_id)) + ' ×' + t.count + '（' + fmtPct(t.pct) + '）</span>').join('') +
      '</div>';
    content.appendChild(head);

    for (const v of c.videoList) {
      const block = document.createElement('div');
      block.className = 'block';
      const vHead = document.createElement('div');
      vHead.className = 'block-head video';
      vHead.innerHTML =
        '<span class="block-title">' + esc(v.bv || '未知视频') + '</span>' +
        '<span class="block-meta">' + v.targetUsers + ' 位目标用户 · ' + v.count + ' 条标记</span>';
      const vBody = document.createElement('div');
      for (const t of v.targetList) {
        const sub = document.createElement('div');
        sub.className = 'sub-block';
        const tHead = document.createElement('div');
        tHead.className = 'block-head';
        tHead.innerHTML =
          '<span class="block-title">' + esc(t.nickname || '未知用户') + '</span>' +
          '<a class="block-meta link-uid" href="javascript:void(0)">UID ' + esc(t.mid) + '（被标记 ' + t.marks.length + ' 条）</a>';
        tHead.querySelector('.link-uid').addEventListener('click', (e) => {
          e.stopPropagation();
          renderTargetSearch(ctx, t.mid);
        });
        const tBody = document.createElement('div');
        appendMarkRows(tBody, t.marks, ctx, false);
        sub.append(tHead, tBody);
        vBody.appendChild(sub);
      }
      block.append(vHead, vBody);
      collapsible(vHead, vBody, false); // 视频默认折叠
      content.appendChild(block);
    }
  }

  /* ---------------- 反向追溯：查询目标 UID 收到的评价 ---------------- */

  function renderTargetSearch(ctx, mid) {
    backBtn.classList.remove('hidden');
    content.innerHTML = '';
    const tg = ctx.targetMap.get(String(mid));
    if (!tg) {
      content.innerHTML = '<div class="empty">未找到 UID ' + esc(mid) + ' 的评价记录（本地数据中暂无针对该用户的标记）。</div>';
      return;
    }
    const creatorsTotal = [...tg.videos.values()].reduce((s, v) => s + v.creatorList.length, 0);
    const head = document.createElement('div');
    head.innerHTML =
      '<div class="detail-title">' + esc(tg.nickname || '未知用户') + ' <span class="dim">UID ' + esc(tg.mid) + '</span></div>' +
      '<div class="detail-sub">共收到 ' + tg.total + ' 条标记 · 涉及 ' + tg.videoList.length + ' 个视频 · 来自 ' + creatorsTotal + ' 位标记者</div>';
    content.appendChild(head);

    for (const v of tg.videoList) {
      const block = document.createElement('div');
      block.className = 'block';
      const vHead = document.createElement('div');
      vHead.className = 'block-head video';
      vHead.innerHTML =
        '<span class="block-title">' + esc(v.bv || '未知视频') + '</span>' +
        '<span class="block-meta">' + v.count + ' 条标记</span>';
      const vBody = document.createElement('div');
      for (const cr of v.creatorList) {
        const sub = document.createElement('div');
        sub.className = 'sub-block';
        const crHead = document.createElement('div');
        crHead.className = 'block-head';
        crHead.innerHTML =
          '<span class="block-title">' + esc(cr.nickname || '未知用户') + '</span>' +
          '<span class="block-meta">UID ' + esc(cr.uid) + ' · ' + cr.marks.length + ' 条</span>';
        const crBody = document.createElement('div');
        appendMarkRows(crBody, cr.marks, ctx, true);
        sub.append(crHead, crBody);
        vBody.appendChild(sub);
      }
      block.append(vHead, vBody);
      collapsible(vHead, vBody, true); // 查询结果默认展开
      content.appendChild(block);
    }
  }

  /* ---------------- 启动 ---------------- */

  let currentUid = '';
  try {
    const s = await chrome.storage.local.get('current_user_id');
    currentUid = s.current_user_id || '';
  } catch (e) { /* 忽略 */ }

  let ctx = null;
  backBtn.addEventListener('click', () => { if (ctx) renderOverview(ctx); });

  const doSearch = () => {
    const val = (uidInput.value || '').trim();
    if (!val) return;
    if (ctx) renderTargetSearch(ctx, val);
  };
  uidSearchBtn.addEventListener('click', doSearch);
  uidInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') doSearch(); });

  try {
    const db = await openDB();
    const [users, comments, tags, records] = await Promise.all([
      getAll(db, 'users'), getAll(db, 'comments'), getAll(db, 'tags'), getAll(db, 'records')
    ]);
    db.close();
    ctx = buildData({ users, comments, tags, records });
    for (const c of ctx.creatorList) c.isCurrent = c.uid === currentUid;
    renderOverview(ctx);
  } catch (err) {
    content.innerHTML = '<div class="empty">读取本地数据失败：' + esc(err.message) + '</div>';
  }
})();
