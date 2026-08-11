// 探测视频页：标签面板与评论区结构
(() => {
  const q = (sel) => {
    const els = [...document.querySelectorAll(sel)];
    return {
      count: els.length,
      sample: els.slice(0, 3).map((e) => ({
        tag: e.tagName,
        cls: String(e.className || '').toString().slice(0, 60),
        text: (e.textContent || '').trim().slice(0, 40),
        href: (e.getAttribute && e.getAttribute('href') || '').slice(0, 60)
      }))
    };
  };
  return {
    path: location.pathname,
    tagPanel: q('.tag-panel'),
    tagLink: q('.tag-link'),
    vTag: q('#v_tag'),
    tagBox: q('.tag-box'),
    commentapp: q('#commentapp'),
    comment: q('#comment'),
    commentHost: q('bili-comments'),
    title: q('h1'),
    desc: q('.desc-info-text')
  };
})()
