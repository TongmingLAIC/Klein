// Invisible trigger for chrome.sidePanel.open(): the API must be called from
// an extension page inside a user gesture. The plugin opens this page as the
// ACTIVE tab, clicks #go via CDP, and the page closes itself. On Chrome 157
// a CDP click does dock the panel, but the call ALSO spawns default_path as a
// stray tab from the caller's tab — background.js sweeps that tab the moment
// it is created (chrome.tabs.onCreated), so the user only ever sees the
// docked panel appear beside the site.
const btn = document.getElementById('go');
btn.onclick = async () => {
  let outcome = 'ok';
  try {
    const w = await chrome.windows.getCurrent();
    await chrome.sidePanel.open({ windowId: w.id });
  } catch (e) {
    outcome = 'failed: ' + (e && e.message ? e.message : String(e));
  }
  try { await chrome.storage.session.set({ dockOutcome: { outcome, at: Date.now() } }); } catch { /* best effort */ }
  document.documentElement.dataset.docked = outcome;
  const me = await chrome.tabs.getCurrent();
  if (me) chrome.tabs.remove(me.id).catch(() => {});
  else window.close();
};
document.documentElement.dataset.ready = 'true';