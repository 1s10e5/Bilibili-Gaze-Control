// 探测脚本：验证 B 站首页推荐流卡片的识别与信息提取（与 feed.js 逻辑一致）
(() => {
  const looksLikeCard = (el) => {
    if (!el || !el.tagName) return false;
    if (el.tagName === 'BILI-VIDEO-CARD' || el.tagName === 'BILI-FEED-CARD') return true;
    const cl = el.classList;
    return !!(cl && (
      cl.contains('bili-video-card') ||
      cl.contains('feed-card') ||
      cl.contains('video-card') ||
      cl.contains('card')
    ));
  };

  const collect = () => {
    const cards = new Set();
    document.querySelectorAll('bili-video-card, bili-feed-card, .bili-video-card, .feed-card, .video-card, [data-bvid]').forEach((el) => {
      if (!looksLikeCard(el)) return;
      if (el.getAttribute && el.getAttribute('data-bcrf-bvid')) cards.add(el);
      else if (el.querySelector && el.querySelector('a[href*="/video/BV"]')) cards.add(el);
    });
    document.querySelectorAll('a[href*="/video/BV"]').forEach((a) => {
      let el = a.parentElement;
      let best = null;
      for (let i = 0; i < 8 && el && el !== document.body; i++) {
        if (looksLikeCard(el)) best = el;
        if (el.id === 'i_cecream' || el.tagName === 'MAIN' || el.id === 'app' || el.id === 'home-container') break;
        el = el.parentElement;
      }
      if (best) cards.add(best);
    });
    const list = [...cards];
    return list.filter((c) => !list.some((o) => o !== c && o.contains(c)));
  };

  const extract = (card) => {
    const link = card.querySelector('a[href*="/video/BV"]');
    let bvid = '';
    if (link && link.href) {
      const m = link.href.match(/\/video\/(BV[0-9A-Za-z]+)/);
      if (m) bvid = m[1];
    }
    let title = link ? (link.getAttribute('title') || '') : '';
    const h3 = card.querySelector('h3.bili-video-card__info--tit');
    const tAttr = h3 ? (h3.getAttribute('title') || '') : '';
    title = title || tAttr || (h3 ? h3.textContent.trim() : '') || (link ? link.textContent.trim() : '');
    const owner = card.querySelector('a[href*="space.bilibili.com"], a[href*="/space/"]');
    let mid = '';
    let uname = '';
    if (owner) {
      const m = owner.href.match(/(?:space\.bilibili\.com\/|\/space\/)(\d+)/);
      if (m) mid = m[1];
      const clone = owner.cloneNode(true);
      clone.querySelectorAll('svg').forEach((s) => s.remove());
      uname = (clone.textContent || '').trim().replace(/\s*·\s*\d{2}-\d{2}\s*$/, '');
    }
    const d = card.querySelector('.bili-video-card__stats__duration');
    const p = card.querySelector('.bili-video-card__stats--text');
    const img = card.querySelector('img');
    const text = (card.textContent || '').slice(0, 300);
    return {
      bvid,
      title,
      mid,
      uname,
      duration: d ? d.textContent.trim() : '',
      play: p ? p.textContent.trim() : '',
      cover: img ? (img.getAttribute('data-src') || img.src || '').slice(0, 50) : '',
      isAd: /(推广|广告|商业|赞助)/.test(text) || !!card.querySelector('a[href*="cm.bilibili.com"], a[href*="mall.bilibili.com"], a[href*="live.bilibili.com"]')
    };
  };

  const cards = collect();
  const infos = cards.map(extract);
  const withBvid = infos.filter((i) => i.bvid).length;
  const withTitle = infos.filter((i) => i.title).length;
  const withOwner = infos.filter((i) => i.uname && i.mid).length;
  const ads = infos.filter((i) => i.isAd).length;
  return {
    total: cards.length,
    withBvid,
    withTitle,
    withOwner,
    ads,
    sample: infos.slice(0, 4)
  };
})()
