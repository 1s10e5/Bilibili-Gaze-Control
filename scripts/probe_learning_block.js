// 学习空间详情弹窗：UP 主拉黑原因菜单验证
(async () => {
  const out = {};
  const tick = (ms) => new Promise((r) => setTimeout(r, ms));

  // 打开第一个视频详情
  document.querySelector('.vcard').click();
  await tick(150);
  // 点击 UP 主名称 → 弹出原因菜单
  document.getElementById('m-up-name').click();
  await tick(150);
  out.menuShown = !!document.querySelector('.reason-menu');
  out.reasons = [...document.querySelectorAll('input[name="bcrf-reason"]')].map((r) => r.value);

  // 3. 选择"虚假信息"并确认拉黑
  const fake = [...document.querySelectorAll('input[name="bcrf-reason"]')].find((r) => r.value === '虚假信息');
  fake.click();
  document.getElementById('reason-confirm').click();
  await tick(300);

  out.blocked = window.__mockStore.settings.blockedCreators;
  out.videoRemoved = !window.__mockStore.videos['BV1xx411c7mD'];
  out.modalClosed = document.getElementById('modal').classList.contains('hidden');
  out.remainingCards = document.querySelectorAll('.vcard').length;

  return out;
})()
