// 视频页验证：默认关闭不绑定 → 开启后绑定并可点击加入/移出拒绝黑名单
(async () => {
  const out = {};
  const tick = (ms) => new Promise((r) => setTimeout(r, ms));
  await tick(600);

  out.edgeTab = document.querySelector('.bcrf-edge-tab') ? document.querySelector('.bcrf-edge-tab').textContent : null;
  out.boundWhenOff = document.querySelectorAll('.tag-panel a.bcrf-tag').length;
  out.hintWhenOff = !!document.querySelector('.bcrf-vtag-hint');

  // 开启功能
  await window.chrome.storage.local.set({
    bcrf_settings: Object.assign({}, window.__vtagStore.bcrf_settings, { enabled: true })
  });
  await tick(600);

  const links = [...document.querySelectorAll('.tag-panel a.tag-link')];
  out.tagLinkCount = links.length;
  out.boundWhenOn = document.querySelectorAll('.tag-panel a.bcrf-tag').length;
  out.hintWhenOn = document.querySelector('.bcrf-vtag-hint') ? document.querySelector('.bcrf-vtag-hint').textContent : null;
  out.savedTags = window.__vtagSaved;

  const target = links.find((a) => a.textContent.trim() === '搞笑');
  if (target) {
    target.click();
    await tick(300);
    out.added = window.__vtagStore.bcrf_settings.rejectTags;
    out.blockedClassAfterAdd = target.classList.contains('bcrf-tag-blocked');

    target.click();
    await tick(300);
    out.removed = window.__vtagStore.bcrf_settings.rejectTags;
    out.blockedClassAfterRemove = target.classList.contains('bcrf-tag-blocked');
  }
  return out;
})()
