/**
 * content-main.js — 主世界（页面环境）桥接脚本
 *
 * B 站评论区已全面 Web Component + Shadow DOM 化，评论 ID / UID / 昵称 / 头像等
 * 原始数据只存在于页面脚本设置在自定义元素实例上的 `__data` 属性。
 * 隔离世界无法读取页面设置的 DOM 元素属性，因此本脚本在主世界提取这些数据，
 * 并写入共享的 `data-bcr-*` 属性（DOM 属性跨世界共享），供隔离世界的 content.js 使用。
 * 本脚本不使用任何 chrome.* API。
 */
'use strict';
(() => {
  if (window.__bcrBridgeLoaded) return;
  window.__bcrBridgeLoaded = true;

  let timer = null;
  const observedRoots = new WeakSet();

  function getCommentsHost() {
    return document.querySelector('#commentapp bili-comments') || document.querySelector('bili-comments');
  }

  // 收集所有评论元素（根评论 bili-comment-renderer + 楼中楼 bili-comment-reply-renderer）
  function collectCommentEls(host) {
    const out = [];
    if (!host || !host.shadowRoot) return out;
    const feed = host.shadowRoot.querySelector('#feed');
    if (!feed) return out;
    feed.querySelectorAll('bili-comment-thread-renderer').forEach((thread) => {
      const tsr = thread.shadowRoot;
      if (!tsr) return;
      const cr = tsr.querySelector('bili-comment-renderer');
      if (cr) out.push(cr);
      const repliesHost = tsr.querySelector('bili-comment-replies-renderer');
      if (repliesHost && repliesHost.shadowRoot) {
        const exp = repliesHost.shadowRoot.querySelector('#expander-contents');
        if (exp) exp.querySelectorAll('bili-comment-reply-renderer').forEach((r) => out.push(r));
      }
    });
    return out;
  }

  function stamp(el) {
    if (!el || el.hasAttribute('data-bcr-rpid')) return;
    const d = el.__data;
    if (!d) return;
    const member = d.member || {};
    const mid = String(d.mid_str || d.mid || member.mid || '');
    el.setAttribute('data-bcr-rpid', String(d.rpid_str || d.rpid || ''));
    el.setAttribute('data-bcr-mid', mid);
    el.setAttribute('data-bcr-uname', String(member.uname || '').slice(0, 60));
    el.setAttribute('data-bcr-avatar', String(member.avatar || ''));
    el.setAttribute('data-bcr-content', String((d.content && d.content.message) || '').slice(0, 500));
    // V0.3X：评论时间 / 点赞 / 回复数（供"社区反馈"与"最新"排序使用；缺失则视为中性）
    el.setAttribute('data-bcr-like', String(d.like || 0));
    el.setAttribute('data-bcr-rcount', String(d.rcount || 0));
    el.setAttribute('data-bcr-ctime', String(d.ctime || ''));
  }

  // 视频页分区信息：写入 documentElement 属性，供隔离世界做"视频 → 空间"匹配
  function stampVideo() {
    const el = document.documentElement;
    if (!el) return;
    let tname = '';
    let bvid = '';
    const m = location.pathname.match(/\/video\/(BV[0-9A-Za-z]+)/);
    if (m) bvid = m[1];
    try {
      const st = window.__INITIAL_STATE__;
      if (st && st.videoData) {
        tname = String(st.videoData.tname || '');
        if (!bvid) bvid = String(st.videoData.bvid || '');
      }
    } catch (e) { /* 读取失败则回退到 URL */ }
    if (!tname) {
      const meta = document.querySelector('meta[name="keywords"]');
      const kw = meta && meta.content ? String(meta.content).split(',')[0].trim() : '';
      if (kw) tname = kw;
    }
    if (el.getAttribute('data-bcr-video-bvid') !== bvid) el.setAttribute('data-bcr-video-bvid', bvid);
    if (el.getAttribute('data-bcr-video-tname') !== tname) el.setAttribute('data-bcr-video-tname', tname);
  }

  function observeShadow(el) {
    if (!el || !el.shadowRoot || observedRoots.has(el.shadowRoot)) return;
    observedRoots.add(el.shadowRoot);
    new MutationObserver(schedule).observe(el.shadowRoot, { childList: true, subtree: true });
  }

  function schedule() {
    if (timer) return;
    timer = setTimeout(() => { timer = null; scan(); }, 200);
  }

  function scan() {
    stampVideo();
    const host = getCommentsHost();
    observeShadow(host);
    const feed = host && host.shadowRoot && host.shadowRoot.querySelector('#feed');
    if (!feed) return;
    feed.querySelectorAll('bili-comment-thread-renderer').forEach((thread) => {
      observeShadow(thread);
      if (thread.shadowRoot) {
        observeShadow(thread.shadowRoot.querySelector('bili-comment-replies-renderer'));
      }
    });
    collectCommentEls(host).forEach(stamp);
  }

  // 监听轻 DOM：等待 #commentapp / bili-comments 挂载（SPA 导航时可能重建）
  // 极早执行（如测试注入）时 documentElement 可能尚未创建，兜底观察 document
  new MutationObserver(schedule).observe(document.documentElement || document, { childList: true, subtree: true });
  scan();
  // 兜底轮询：自定义元素升级 / 懒加载场景下 MutationObserver 可能不触发
  setInterval(schedule, 3000);
})();
