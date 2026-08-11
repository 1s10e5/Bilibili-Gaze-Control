// 学习空间页渲染验证
(() => {
  const cards = [...document.querySelectorAll('.vcard')];
  return {
    theme: document.documentElement.getAttribute('data-theme'),
    themeBtn: document.getElementById('theme-btn').textContent,
    count: document.getElementById('count').textContent,
    cards: cards.length,
    firstTitle: cards[0] ? cards[0].querySelector('.vcard-title').textContent : '',
    tagFilters: [...document.querySelectorAll('.tag-filter')].map((t) => t.textContent),
    emptyHidden: document.getElementById('empty').classList.contains('hidden')
  };
})()
