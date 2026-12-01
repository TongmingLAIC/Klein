// Site adapter — the contract, as a skeleton.
//
// WHEN YOU NEED ONE
//   The Klein engine drives writes through a page's *real* <form>: it fills
//   fields by selector, calls requestSubmit, and watches the network for the
//   request the bundle's catalog declares. If your site already has a real
//   <form> per write with addressable fields, delete this file and omit
//   `adapter` from site.json.
//
//   You need an adapter when writes go through: div/onclick modals, prompt(),
//   bare fetch() in an onclick handler, fields without stable ids, or a submit
//   handler whose request shape differs from what the backend actually reads.
//
// WHAT IT MUST GUARANTEE (the engine relies on all five)
//   1. For every form node in your bundles there is exactly ONE <form> whose id
//      equals bindings.nodes.<node>.form, present whenever the page is on that
//      node's page.path.
//   2. Every field in bindings.<node>.fields has an element with that selector,
//      and reading .value gives what the human chose.
//   3. A submit event on that form fires EXACTLY the request in
//      window.__graphExpectedRequest ({method, path, body}) — the engine sets it
//      right before requestSubmit and compares the observed request byte-for-byte.
//      Do not call the site's own submit handler for this; it may send different
//      field names than the backend reads.
//   4. No full-page navigation after submit (it kills the engine's observer).
//   5. Page.open selectors resolve to exactly one element.
//   6. After a SUCCESSFUL submit the modal is closed (not just left open with
//      the values in it) — the same thing the site's own handler does.
//
// HOW IT IS LOADED
//   The extension injects this file into every page (MAIN world) before pairing
//   and re-injects on each navigation. It must be idempotent (guard with a
//   window flag), self-healing (sites re-render modals — re-run on an
//   interval), and must never throw into CDP.
//
// NEVER
//   - patch HTMLFormElement.prototype.requestSubmit (another layer may have
//     locked it with configurable:false; the form's own `submit` event is yours)
//   - invent business values (reasons, notes); only mirror what the human picked
//   - use the id prefix `klein-` for everything you create; another adapter layer may be present on the same page with its own prefix, so never assume yours is the only one

(function () {
  if (window.__kleinSiteAdapter) return;
  window.__kleinSiteAdapter = true;
  const byId = id => document.getElementById(id);

  // ---- registry: one entry per modal your bundles write through ----
  const MODALS = {
    // key = the modal's element id on your site
    'modal-example': {
      form: 'klein-example-form',            // id the engine's bindings.form points at
      fields: { reason: { selector: 'textarea', id: 'klein-example-reason' } },
      // For radio / <select> choices: copy the human's pick into a hidden text
      // input the engine can read. ARM only on a real user gesture — the radio
      // often has a default, and if the mirror already holds it at gate time the
      // engine sees current == baseline and keeps the field "missing" forever.
      //   mirror: { name: 'choice', from: '#options input:checked', read: 'value' }
      submitter: '.btn-primary',
    },
  };

  function ensureForm(modalId, spec) {
    const modal = byId(modalId);
    if (!modal) return null;
    let form = byId(spec.form);
    if (form) return form;
    // Another adapter layer may already have wrapped this modal; adopt its
    // <form> instead of nesting a second one.
    const existing = modal.querySelector('.modal-body form, form');
    if (existing) { existing.id = spec.form; spec.__modal = modal; wireSubmit(existing, spec); return existing; }
    const body = modal.querySelector('.modal-body');
    if (!body) return null;
    form = document.createElement('form');
    form.id = spec.form;
    form.setAttribute('novalidate', '');
    while (body.firstChild) form.appendChild(body.firstChild);
    body.appendChild(form);
    const footer = modal.querySelector('.modal-footer');
    const btn = footer ? footer.querySelector(spec.submitter) : null;
    if (btn) form.appendChild(btn);
    wireSubmit(form, spec);
    spec.__modal = modal;
    return form;
  }
  function wireSubmit(form, spec) {
    if (form.__kleinSubmit) return;
    form.__kleinSubmit = true;
    form.addEventListener('submit', e => { e.preventDefault(); fireExpected(form); });
    const btn = form.querySelector(spec.submitter);
    if (btn && !btn.__kleinBtn) { btn.__kleinBtn = true; btn.removeAttribute('onclick'); btn.addEventListener('click', e => e.preventDefault()); }
  }
  function ensureFields(form, spec) {
    for (const [name, f] of Object.entries(spec.fields)) {
      const wanted = f.id || (form.id + '-' + name);
      if (f.selector) { const el = form.querySelector(f.selector); if (el && !el.id) el.id = wanted; }
      else if (f.inject && !byId(wanted)) {
        const el = document.createElement(f.inject); el.id = wanted; el.className = 'form-control'; el.rows = 3;
        el.placeholder = f.placeholder || ''; form.insertBefore(el, form.querySelector('.modal-footer, .btn') || null);
      }
    }
  }
  // See the mirror note above. `read` defaults to the element's value.
  function ensureMirror(form, spec) {
    if (!spec.mirror) return;
    const m = spec.mirror, inputId = form.id + '-' + m.name;
    let input = byId(inputId);
    if (!input) {
      input = document.createElement('input'); input.type = 'text'; input.id = inputId; input.setAttribute('readonly', '');
      input.style.cssText = 'position:absolute;left:-9999px;width:1px;height:1px;opacity:0;'; form.appendChild(input);
    }
    if (input.__wired) return;
    const modalEl = spec.__modal; if (!modalEl) return;
    input.__wired = true;
    let armed = false;
    const sync = () => {
      if (!armed) return;
      const src = document.querySelector(m.from);
      let v = src ? (m.read === 'value' || !m.read ? src.value : src.getAttribute(m.read)) : '';
      if (m.map && v in m.map) v = m.map[v];
      if (input.value !== v) { input.value = v; input.dispatchEvent(new Event('input', { bubbles: true })); input.dispatchEvent(new Event('change', { bubbles: true })); }
    };
    modalEl.addEventListener('mousedown', () => { armed = true; }, true);
    modalEl.addEventListener('keydown', () => { armed = true; }, true);
    modalEl.addEventListener('click', () => { armed = true; sync(); }, true);
    modalEl.addEventListener('change', () => { armed = true; sync(); }, true);
  }

  // The engine sets this right before requestSubmit; send EXACTLY it.
  function fireExpected(form) {
    const expected = window.__graphExpectedRequest;
    if (!expected || !expected.path) return;
    const key = expected.path + '|' + JSON.stringify(expected.body);
    const now = Date.now();
    if (window.__kleinLastFire && window.__kleinLastFire.key === key && now - window.__kleinLastFire.at < 3000) return;
    window.__kleinLastFire = { key, at: now };
    const headers = { 'Content-Type': 'application/json' };
    try { const t = localStorage.getItem('authToken'); if (t) headers.Authorization = 'Bearer ' + t; } catch { /* anon */ }
    fetch(expected.path, { method: expected.method, headers, body: JSON.stringify(expected.body) })
      .then(r => r.json())
      .then(data => {
        form.setAttribute('data-result', JSON.stringify(data));
        // On success, close the modal the way the site's own submit handler
        // does. A filled form left on screen after a successful write reads
        // as "did it submit?". Only dismiss — do NOT refresh the list behind
        // it: the engine may still be reading page state for the next node.
        // Only on success: on failure the user needs to see the form.
        if (!data || data.error === undefined) dismissModal(form);
      })
      .catch(err => form.setAttribute('data-result', JSON.stringify({ error: String(err) })));
  }
  function dismissModal(form) {
    const overlay = form.closest('.modal-overlay, [id^="modal-"], [role="dialog"]');
    if (!overlay) return;
    // Prefer the site's own close helper (restores backdrop/scroll exactly);
    // fall back to removing the "open" class the way most modal CSS works.
    if (typeof window.closeModal === 'function' && overlay.id) { try { window.closeModal(overlay.id); return; } catch { /* fall through */ } }
    overlay.classList.remove('open', 'show', 'active');
    overlay.hidden = true;
    document.body.style.overflow = '';
  }

  // Page-lock on RECOVERY_REQUIRED: a write's outcome is unknown and the modal's
  // submit button is still live — do not let a spectator resubmit it.
  let veil = null;
  function controlOverlay(opts) {
    const lock = !!opts && opts.state === 'RECOVERY_REQUIRED';
    if (!lock) { if (veil) { veil.remove(); veil = null; } return; }
    if (veil) return;
    veil = document.createElement('div'); veil.id = 'klein-lock-veil';
    veil.style.cssText = 'position:fixed;inset:0;z-index:2147483000;background:rgba(11,15,23,.55);display:flex;align-items:center;justify-content:center;color:#e6edf3;font:600 15px/1.6 sans-serif;text-align:center;cursor:not-allowed;';
    veil.textContent = '工作流已停止 — 这次操作的结果未确认，页面已锁定以防重复提交';
    document.body.appendChild(veil);
  }
  window.__externalControl = window.__externalControl || function (opts) { try { controlOverlay(opts); } catch { /* never throw into CDP */ } };

  // ---- URL-driven openers: the engine navigates to a templated page.path and
  // this opens the right modal (real entrances usually live in dynamically
  // rendered lists the engine cannot address). Map query params → site openers.
  let opened = '';
  function openFromUrl() {
    const q = new URLSearchParams(location.search);
    const key = location.pathname + location.search;
    if (opened === key) return;
    try {
      // e.g. /orders.html?example=<id> → site's own openExampleModal(id)
      if (q.get('example') && typeof window.openExampleModal === 'function') { window.openExampleModal(q.get('example')); opened = key; }
    } catch { /* retry next tick */ }
  }

  const run = () => {
    try {
      for (const [id, spec] of Object.entries(MODALS)) {
        const form = ensureForm(id, spec); if (!form) continue;
        ensureFields(form, spec); ensureMirror(form, spec);
      }
    } catch { /* self-heal below */ }
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run); else run();
  setInterval(run, 800);
  setInterval(openFromUrl, 400); openFromUrl();
})();
