// 学习空间页交互验证（异步 + 等待，避免微任务时序问题）
(async () => {
  const out = {};
  const tick = (ms) => new Promise((r) => setTimeout(r, ms));

  // 1. 打开详情
  document.querySelector('.vcard').click();
  await tick(100);
  out.modalOpen = !document.getElementById('modal').classList.contains('hidden');
  out.modalTitle = document.querySelector('.m-title') ? document.querySelector('.m-title').textContent : '';

  // 2. 主题切换
  const before = document.documentElement.getAttribute('data-theme');
  document.getElementById('theme-btn').click();
  await tick(100);
  out.themeBefore = before;
  out.themeAfter = document.documentElement.getAttribute('data-theme');

  // 3. 打分（第 5 颗星）
  const stars = document.querySelectorAll('.stars .star');
  stars[4].click();
  out.starLabel = document.querySelector('.star-label').textContent;

  // 4. 写笔记并保存
  const note = document.querySelector('.note-input');
  note.value = '测试笔记：内容很扎实';
  document.getElementById('m-save').click();
  await tick(200);
  out.saved = window.__mockStore.videos['BV1xx411c7mD'].rating === 5
    && window.__mockStore.videos['BV1xx411c7mD'].note === '测试笔记：内容很扎实';
  out.modalClosedAfterSave = document.getElementById('modal').classList.contains('hidden');

  // 5. 移除
  document.querySelector('.vcard').click();
  await tick(100);
  document.getElementById('m-remove').click();
  await tick(300);
  out.remainingCards = document.querySelectorAll('.vcard').length;
  out.remainingStore = Object.keys(window.__mockStore.videos).length;

  return out;
})()
