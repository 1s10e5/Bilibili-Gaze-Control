// 验证：详情弹窗自动显示 B 站原生标签，且可单击加入拒绝黑名单
(async () => {
  const out = {};
  const tick = (ms) => new Promise((r) => setTimeout(r, ms));

  document.querySelector('.vcard').click();
  await tick(300); // 等待原生标签异步拉取

  out.modalOpen = !document.getElementById('modal').classList.contains('hidden');
  out.modalTags = [...document.querySelectorAll('#m-tags .tag-mini')].map((c) => c.textContent);
  out.nativeFetched = window.__mockStore.videos['BV1xx411c7mD'].nativeTags;

  // 单击原生标签"搞笑" → 加入拒绝黑名单
  const chip = [...document.querySelectorAll('#m-tags .tag-mini')].find((c) => c.dataset.tag === '搞笑');
  if (chip) chip.click();
  await tick(200);
  out.rejectTagsAfterClick = window.__mockStore.settings.rejectTags;
  out.chipState = chip ? chip.textContent : null;

  return out;
})()
