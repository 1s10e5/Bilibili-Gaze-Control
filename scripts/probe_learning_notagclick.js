// 验证：学习空间弹窗标签改为纯展示（点击不再加黑名单）
(async () => {
  const out = {};
  const tick = (ms) => new Promise((r) => setTimeout(r, ms));
  document.querySelector('.vcard').click();
  await tick(400);
  out.chips = [...document.querySelectorAll('#m-tags .tag-mini')].map((c) => c.textContent);
  out.rejectableCount = document.querySelectorAll('#m-tags .tag-mini.rejectable').length;
  const before = [...window.__mockStore.settings.rejectTags];
  const first = document.querySelector('#m-tags .tag-mini');
  if (first) first.click();
  await tick(200);
  out.rejectTagsAfterClick = window.__mockStore.settings.rejectTags;
  out.unchanged = JSON.stringify(before) === JSON.stringify(window.__mockStore.settings.rejectTags);
  return out;
})()
