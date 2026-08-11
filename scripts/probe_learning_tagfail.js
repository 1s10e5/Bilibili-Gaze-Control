// 验证：B 站标签拉取失败时显示"加载失败+重试"，重试成功后显示标签
(async () => {
  const out = {};
  const tick = (ms) => new Promise((r) => setTimeout(r, ms));

  // 第一次打开：模拟接口失败
  window.__mockNativeFail = true;
  document.querySelector('.vcard').click();
  await tick(400);
  out.firstState = document.getElementById('m-tags').innerText;
  out.hasRetry = !!document.querySelector('#m-tags .vbtn');

  // 清除失败标志，点击重试
  window.__mockNativeFail = false;
  document.querySelector('#m-tags .vbtn').click();
  await tick(400);
  out.afterRetry = [...document.querySelectorAll('#m-tags .tag-mini')].map((c) => c.textContent);
  out.loadingGone = !document.getElementById('m-tags').innerText.includes('加载中');

  return out;
})()
