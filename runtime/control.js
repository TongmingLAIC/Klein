// Browser-side instrumentation installed by Runtime, not a dependency of the app.
(() => {
  if (window.__externalControl) { window.__externalControl({ human: false, automation: false, state: 'RECOVERY_REQUIRED' }); return; }
  let human = false, automation = false, state = 'PREFLIGHT';
  // A completed run hands the page back for good: no cursor:wait cover, no
  // input blocking. The user keeps working in the tab without ending the
  // session. RECOVERY_REQUIRED hands the page to the user too — an unknown
  // write can only be settled by a human verifying the real business result,
  // so blocking the page would block the recovery itself. The runtime stays
  // stopped (its guard rejects every further step); the cover downgrades to a
  // passive banner that warns against repeating the submit.
  const released = () => state === 'COMPLETED';
  const recovering = () => state === 'RECOVERY_REQUIRED';
  const blocked = () => !released() && !recovering() && !human && !automation;
  const render = () => {
    if (!document.body) return;
    const existing = document.getElementById('__runtime_input_cover');
    if (released()) { existing?.remove(); return; }
    let cover = existing;
    if (!cover) {
      cover = document.createElement('div'); cover.id = '__runtime_input_cover';
      cover.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:rgba(240,245,250,.12);display:flex;align-items:flex-end;justify-content:center;padding:24px;box-sizing:border-box;';
      const label = document.createElement('div'); label.style.cssText = 'background:#172b44;color:white;padding:12px 24px;border-radius:12px;font:15px system-ui;pointer-events:none';
      cover.append(label); document.body.append(cover);
    }
    cover.style.pointerEvents = recovering() ? 'none' : 'auto';
    cover.style.cursor = recovering() ? 'default' : 'wait';
    cover.hidden = human || automation;
    cover.style.display = human || automation ? 'none' : 'flex';
    cover.firstChild.textContent = state === 'PREFLIGHT' ? '网页已连接 · 请在 Runtime 面板开始任务'
      : recovering() ? '任务已停止 · 页面已交还：请核实实际保存结果，不要重复提交'
      : state === 'PAUSED' ? '任务已停止 · 请在 Runtime 面板查看状态'
      : 'Agent 正在操作 · 可从 Runtime 面板请求接管';
  };
  window.__externalControl = value => { ({ human, automation, state } = value); render(); };
  for (const type of ['keydown', 'beforeinput', 'paste', 'drop', 'click', 'pointerdown']) {
    document.addEventListener(type, event => { if (blocked()) { event.preventDefault(); event.stopImmediatePropagation(); } }, true);
  }
  document.addEventListener('DOMContentLoaded', render);
})();
