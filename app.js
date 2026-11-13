/* ═══════════════════════════════════════════════════════════════════════════
   Slurry Log — the iPad app
   ───────────────────────────────────────────────────────────────────────────
   Works with no network. Everything is kept on this iPad (IndexedDB) until it
   is exported to the camera roll as images the tracker can read (codec.js):

     Lot list   scanned off the tracker's screen ("Send to iPad") — the lots in
                stock and the next slurry number. Optional: any material can
                also be typed in by hand.
     Entries    one per slurry: recipe, mixing steps, final mass, viscosity at
                60 / 75 / 100 RPM, final-slurry and grind-gauge photos.
     Export     every chosen entry becomes a data card + its photos, each with a
                label strip, saved to Photos in one go. The tracker's "Import
                from iPad" files them. Exporting again later (QC added) is fine:
                the tracker updates the same record.
   ═══════════════════════════════════════════════════════════════════════════ */
(function () {
  'use strict';
  const APP_VERSION = '1.0.0';          // keep equal to VERSION in sw.js
  const ROLES = [
    { r: 'active', l: 'Active material' },
    { r: 'carbon', l: 'Conductive material' },
    { r: 'se', l: 'Solid electrolyte' },
    { r: 'binder', l: 'Binder' },
    { r: 'solvent', l: 'Solvent' },
  ];
  const ROLE_L = Object.fromEntries(ROLES.map(x => [x.r, x.l]));
  const SPEEDS = [60, 75, 100];
  const PREFIX = { anode: 'AS-', cathode: 'CS-', SE: 'SE-' };
  const MAX_SIDE = 3000;                // photos are scaled down to this long side

  const $ = (s, el) => (el || document).querySelector(s);
  const $$ = (s, el) => Array.from((el || document).querySelectorAll(s));
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const num = v => { const n = parseFloat(v); return isFinite(n) ? n : null; };
  const today = () => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
  const fmtWhen = iso => { if (!iso) return ''; const d = new Date(iso); return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) + ' ' + d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }); };
  function toast(msg, bad) {
    const t = $('#toast'); t.textContent = msg; t.className = 'show' + (bad ? ' bad' : '');
    clearTimeout(toast._t); toast._t = setTimeout(() => { t.className = ''; }, 2600);
  }

  /* ═════════════════════════ STORAGE (IndexedDB) ══════════════════════════ */
  let _db = null;
  function db() {
    if (_db) return Promise.resolve(_db);
    return new Promise((res, rej) => {
      const rq = indexedDB.open('slurrylog', 1);
      rq.onupgradeneeded = () => {
        const d = rq.result;
        d.createObjectStore('entries', { keyPath: 'id' });
        d.createObjectStore('photos', { keyPath: 'pid' }).createIndex('entryId', 'entryId');
        d.createObjectStore('meta', { keyPath: 'k' });
      };
      rq.onsuccess = () => { _db = rq.result; res(_db); };
      rq.onerror = () => rej(rq.error);
    });
  }
  async function tx(store, mode, fn) {
    const d = await db();
    return new Promise((res, rej) => {
      const t = d.transaction(store, mode), s = t.objectStore(store);
      let out; const r = fn(s);
      if (r && 'onsuccess' in r) r.onsuccess = () => { out = r.result; };
      t.oncomplete = () => res(out); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
    });
  }
  const getAll = store => tx(store, 'readonly', s => s.getAll());
  const get = (store, k) => tx(store, 'readonly', s => s.get(k));
  const put = (store, v) => tx(store, 'readwrite', s => s.put(v));
  const del = (store, k) => tx(store, 'readwrite', s => s.delete(k));
  const photosOf = entryId => tx('photos', 'readonly', s => s.index('entryId').getAll(entryId));
  const meta = async k => ((await get('meta', k)) || {}).v;
  const setMeta = (k, v) => put('meta', { k, v });

  async function askPersist() {
    try { if (navigator.storage && navigator.storage.persist && !(await navigator.storage.persisted())) await navigator.storage.persist(); } catch (e) {}
  }

  /* ═════════════════════════ ENTRIES ══════════════════════════════════════ */
  function blankEntry() {
    return {
      v: 1, id: SlurryLog.newId(16), created: new Date().toISOString(), updated: new Date().toISOString(), exported: null,
      slurry_id: '', slurry_type: '', slurry_date: today(), operator: '',
      ingredients: [
        { k: SlurryLog.newId(4), role: 'active', rawmat_id: '', name: '', lot: '', grams: '' },
        { k: SlurryLog.newId(4), role: 'carbon', rawmat_id: '', name: '', lot: '', grams: '' },
        { k: SlurryLog.newId(4), role: 'se', rawmat_id: '', name: '', lot: '', grams: '' },
        { k: SlurryLog.newId(4), role: 'binder', rawmat_id: '', name: '', lot: '', grams: '' },
        { k: SlurryLog.newId(4), role: 'solvent', rawmat_id: '', name: '', lot: '', grams: '' },
      ],
      mixing_steps: [{ machine: '', rpm: '', time: '' }],
      final_mass: '', visc: { 60: { cp: '', torque: '' }, 75: { cp: '', torque: '' }, 100: { cp: '', torque: '' } },
      notes: '', photos: [],
    };
  }
  const changedSinceExport = e => !e.exported || String(e.updated) > String(e.exported);
  // NB: `updated` is set when an edit happens, and `exported` is the moment the
  // export's images were prepared — so an edit made after that still shows.
  function completeness(e) {
    const c = SlurryLog.calc(e), hasV = SPEEDS.some(r => num(e.visc && e.visc[r] && e.visc[r].cp) != null);
    return [
      ['recipe', c.solids > 0], ['solvent', c.solvent > 0], ['final mass', num(e.final_mass) != null],
      ['final photo', (e.photos || []).some(p => p.kind === 'final')], ['viscosity', hasV], ['grind gauge', (e.photos || []).some(p => p.kind === 'grind')],
    ];
  }

  /* ═════════════════════════ ROUTER ═══════════════════════════════════════ */
  let LOTS = null;                         // { at, nextNo, lots: [[id,name,lot,role,remaining]], machines }
  let _leave = null;                       // cleanup for the current view (camera, timers)
  async function route() {
    if (_leave) { try { _leave(); } catch (e) {} _leave = null; }
    const h = location.hash || '#/';
    const m = /^#\/e\/([0-9a-f]+)/.exec(h);
    window.scrollTo(0, 0);
    try {
      if (m) await viewEdit(m[1]);
      else if (h.startsWith('#/scan')) await viewScan();
      else if (h.startsWith('#/export')) await viewExport();
      else await viewHome();
    } catch (e) { console.error(e); $('#view').innerHTML = `<div class="note bad">Something went wrong: ${esc(e.message || e)}</div><a class="btn" href="#/">Back</a>`; }
  }

  /* ═════════════════════════ HOME ═════════════════════════════════════════ */
  async function viewHome() {
    $('#top-sub').textContent = '';
    const entries = (await getAll('entries')).sort((a, b) => String(b.updated).localeCompare(String(a.updated)));
    const standalone = window.navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
    const toExport = entries.filter(changedSinceExport).length;
    $('#view').innerHTML = `
      ${standalone ? '' : `<div class="note info"><b>Install it first:</b> tap the Share button <b>⬆︎</b> in Safari → <b>Add to Home Screen</b>, then open Slurry Log from the home screen. It then works with no Wi-Fi, and iPadOS keeps its data.</div>`}
      <div class="bar">
        <a class="btn pri" href="#" id="new">＋ New slurry</a>
        <a class="btn" href="#/export">⤴︎ Export${toExport ? ` (${toExport})` : ''}</a>
        <span class="grow"></span>
        <a class="btn" href="#/scan">Lot list ⟳</a>
      </div>
      <div class="note ${LOTS ? 'info' : 'warn'} small">${LOTS
        ? `Lot list from the PC: <b>${LOTS.lots.length}</b> lots, scanned ${esc(fmtWhen(LOTS.at))}. Scan again whenever stock changes.`
        : 'No lot list yet. In the tracker open <b>All Slurries → 📲 Send to iPad</b>, then tap <b>Lot list ⟳</b> here. You can also type materials by hand.'}</div>
      ${entries.length ? entries.map(e => {
        const cp = completeness(e);
        return `<a class="card entry" href="#/e/${e.id}">
          <div class="id">${esc(e.slurry_id || '(no ID yet)')} <span class="chip">${esc(e.slurry_type || 'no type')}</span>
            ${e.exported ? (changedSinceExport(e) ? '<span class="chip warn">changed since export</span>' : '<span class="chip ok">exported</span>') : '<span class="chip warn">not exported</span>'}</div>
          <div class="meta">${esc(e.slurry_date || '')} · edited ${esc(fmtWhen(e.updated))}${e.exported ? ' · exported ' + esc(fmtWhen(e.exported)) : ''}</div>
          <div>${cp.map(([l, ok]) => `<span class="chip ${ok ? 'ok' : ''}">${ok ? '✓' : '○'} ${l}</span>`).join('')}</div>
        </a>`;
      }).join('') : '<p class="muted pad">No slurries yet. Tap <b>＋ New slurry</b> to start one.</p>'}
      <p class="muted small pad">Everything stays on this iPad until you export it. Export after each session; the tracker only sees what is in the camera roll. Slurry Log ${APP_VERSION}</p>`;
    $('#new').onclick = async ev => { ev.preventDefault(); const e = blankEntry(); await put('entries', e); askPersist(); location.hash = '#/e/' + e.id; };
  }

  /* ═════════════════════════ EDIT ═════════════════════════════════════════ */
  async function viewEdit(id) {
    const e = await get('entries', id);
    if (!e) { location.hash = '#/'; return; }
    $('#top-sub').textContent = e.slurry_id || 'new slurry';
    const urls = [];
    _leave = () => urls.forEach(u => URL.revokeObjectURL(u));
    let saveT = null;
    const save = () => { e.updated = new Date().toISOString(); clearTimeout(saveT); saveT = setTimeout(() => put('entries', e), 250); };
    const saveNow = () => { e.updated = new Date().toISOString(); clearTimeout(saveT); return put('entries', e); };

    const lotsFor = role => (LOTS ? LOTS.lots.filter(l => l[3] === role) : []);
    const machines = () => Array.from(new Set([...(LOTS && LOTS.machines || []), ...e.mixing_steps.map(s => s.machine).filter(Boolean)]));

    function ingRow(ig, i) {
      const list = lotsFor(ig.role);
      const inList = ig.rawmat_id && list.some(l => l[0] === ig.rawmat_id);
      const sel = inList ? ig.rawmat_id : (ig.other || ig.rawmat_id || ig.name || ig.lot ? '__other' : '');
      return `<div class="ing" data-i="${i}">
        <div class="f"><label>${esc(ROLE_L[ig.role])} — material &amp; lot</label>
          <select data-k="lot">
            <option value="">— pick —</option>
            ${list.map(l => `<option value="${esc(l[0])}"${sel === l[0] ? ' selected' : ''}>${esc(l[1] || l[0])}${l[2] ? ' · lot ' + esc(l[2]) : ''}${l[4] != null ? ' · ' + esc(l[4]) + ' g left' : ''}</option>`).join('')}
            <option value="__other"${sel === '__other' ? ' selected' : ''}>Other — type it in</option>
          </select></div>
        <div class="f"><label>Amount (g)</label><input data-k="grams" type="number" inputmode="decimal" step="any" min="0" value="${esc(ig.grams)}"></div>
        <div class="pct" data-pct></div>
        <button class="btn icon danger" data-del title="Remove">✕</button>
        ${sel === '__other' ? `<div class="other"><div class="f"><label>Material</label><input data-k="name" value="${esc(ig.name)}" autocomplete="off"></div>
          <div class="f"><label>Lot number</label><input data-k="lot_no" value="${esc(ig.lot)}" autocomplete="off"></div></div>` : ''}
      </div>`;
    }
    function recipeHTML() {
      return ROLES.map(R => {
        const rows = e.ingredients.map((ig, i) => [ig, i]).filter(([ig]) => ig.role === R.r);
        return `<h3>${esc(R.l)}</h3>${rows.map(([ig, i]) => ingRow(ig, i)).join('')}
          <button class="btn sm" data-add="${R.r}">＋ ${esc(R.l.toLowerCase())}</button>`;
      }).join('');
    }
    function stepsHTML() {
      return e.mixing_steps.map((s, i) => `<div class="step" data-i="${i}"><div class="n">${i + 1}</div>
        <div class="f"><label>Machine</label><input data-k="machine" list="machines" value="${esc(s.machine)}" autocomplete="off"></div>
        <div class="f"><label>RPM</label><input data-k="rpm" type="number" inputmode="decimal" step="any" min="0" value="${esc(s.rpm)}"></div>
        <div class="f"><label>Time (min)</label><input data-k="time" type="number" inputmode="decimal" step="any" min="0" value="${esc(s.time)}"></div>
        <button class="btn icon danger" data-del title="Remove step">✕</button></div>`).join('')
        + `<datalist id="machines">${machines().map(m => `<option value="${esc(m)}">`).join('')}</datalist>`;
    }
    function photoBlock(kind, label) {
      return `<div class="card"><h2>${esc(label)} photo</h2><div class="thumbs" data-thumbs="${kind}"></div>
        <div class="bar"><label class="btn pri pick">📷 Take photo<input type="file" accept="image/*" capture="environment" data-photo="${kind}"></label>
        <label class="btn pick">From library<input type="file" accept="image/*" multiple data-photo="${kind}"></label></div></div>`;
    }

    $('#view').innerHTML = `
      <div class="bar"><a class="btn" href="#/">‹ All slurries</a><span class="grow"></span><button class="btn danger" id="del-entry">Delete</button></div>
      <div class="card"><h2>Slurry</h2>
        <div class="row">
          <div class="f" style="flex:2 1 220px"><label>Slurry number / name</label><input id="f-id" value="${esc(e.slurry_id)}" autocomplete="off" autocapitalize="characters"></div>
          <button class="btn" id="suggest">Suggest</button>
          <div class="f"><label>Type</label><select id="f-type"><option value="">— pick —</option>${['anode', 'cathode', 'SE'].map(t => `<option${e.slurry_type === t ? ' selected' : ''}>${t}</option>`).join('')}</select></div>
        </div>
        <div class="row" style="margin-top:10px">
          <div class="f"><label>Date</label><input id="f-date" type="date" value="${esc(e.slurry_date)}"></div>
          <div class="f"><label>Operator</label><input id="f-op" value="${esc(e.operator)}" autocomplete="off"></div>
        </div>
        <div id="id-warn"></div>
      </div>
      <div class="card"><h2>Recipe</h2><div id="recipe">${recipeHTML()}</div>
        <h3>Calculated</h3><div class="sum" id="sum"></div></div>
      <div class="card"><h2>Mixing steps</h2><div id="steps">${stepsHTML()}</div><button class="btn sm" id="add-step">＋ step</button></div>
      ${photoBlock('final', 'Final slurry')}
      <div class="card"><h2>Final mass &amp; yield</h2><div class="row">
        <div class="f"><label>Final massed amount (g)</label><input id="f-final" type="number" inputmode="decimal" step="any" min="0" value="${esc(e.final_mass)}"></div>
        <div class="f"><label>Yield = final ÷ (solids + solvent)</label><div class="calc" id="yield">—</div></div></div></div>
      <div class="card"><h2>Viscosity</h2><table class="visc"><tr><th></th><th>Viscosity (cP)</th><th>Torque (%)</th></tr>
        ${SPEEDS.map(r => `<tr><td>${r} RPM</td>
          <td><input data-visc="${r}" data-k="cp" type="number" inputmode="decimal" step="any" min="0" value="${esc(e.visc[r] && e.visc[r].cp)}"></td>
          <td><input data-visc="${r}" data-k="torque" type="number" inputmode="decimal" step="any" min="0" value="${esc(e.visc[r] && e.visc[r].torque)}"></td></tr>`).join('')}
      </table></div>
      ${photoBlock('grind', 'Grind gauge')}
      <div class="card"><h2>Notes</h2><textarea id="f-notes">${esc(e.notes)}</textarea></div>
      <div class="bar"><a class="btn pri" href="#/">Done</a><span class="grow"></span><a class="btn" href="#/export">⤴︎ Export</a></div>`;

    function refreshCalc() {
      const c = SlurryLog.calc(e);
      const p = v => v == null ? '—' : v + '%';
      $('#sum').innerHTML = [
        ['Batch size (solids)', c.solids ? c.solids + ' g' : '—'], ['Solvent', c.solvent ? c.solvent + ' g' : '—'],
        ['Total solid content', p(c.solidContent)],
        ['Active', p(c.ratio.active)], ['Conductive', p(c.ratio.carbon)], ['Solid electrolyte', p(c.ratio.se)], ['Binder', p(c.ratio.binder)],
      ].map(([l, v]) => `<div><b>${esc(v)}</b><span>${esc(l)}</span></div>`).join('');
      $$('#recipe .ing').forEach(row => { const i = +row.dataset.i, v = c.ingPct[i]; const el = $('[data-pct]', row); if (el) el.textContent = v == null ? '' : v + '%'; });
      $('#yield').textContent = c.yieldPct == null ? '—' : c.yieldPct + ' %';
    }
    async function refreshIdWarn() {
      const all = await getAll('entries');
      const dup = e.slurry_id && all.some(x => x.id !== e.id && x.slurry_id.trim().toLowerCase() === e.slurry_id.trim().toLowerCase());
      $('#id-warn').innerHTML = dup ? '<div class="note warn small" style="margin:10px 0 0">Another slurry on this iPad already has this number.</div>' : '';
    }
    function suggestId() {
      const pfx = PREFIX[e.slurry_type] || 'SL-';
      // ids already handed out: the tracker's next number, and every number used on this iPad
      return getAll('entries').then(all => {
        let max = LOTS ? (LOTS.nextNo || 1) - 1 : 0;
        all.forEach(x => { if (x.id === e.id) return; const m = String(x.slurry_id || '').match(/(\d+)\s*$/); if (m) max = Math.max(max, +m[1]); });
        return pfx + String(max + 1).padStart(3, '0');
      });
    }

    // ── identity
    $('#f-id').oninput = ev => { e.slurry_id = ev.target.value.trim(); $('#top-sub').textContent = e.slurry_id || 'new slurry'; save(); refreshIdWarn(); };
    $('#f-type').onchange = ev => { e.slurry_type = ev.target.value; save(); };
    $('#f-date').onchange = ev => { e.slurry_date = ev.target.value; save(); };
    $('#f-op').oninput = ev => { e.operator = ev.target.value; save(); };
    $('#f-notes').oninput = ev => { e.notes = ev.target.value; save(); };
    $('#f-final').oninput = ev => { e.final_mass = ev.target.value; save(); refreshCalc(); };
    $('#suggest').onclick = async () => {
      if (!e.slurry_type) { toast('Pick the type first', true); return; }
      if (e.slurry_id && !confirm('Replace “' + e.slurry_id + '”?')) return;
      e.slurry_id = await suggestId(); $('#f-id').value = e.slurry_id; $('#top-sub').textContent = e.slurry_id; save(); refreshIdWarn();
      if (!LOTS) toast('Suggested without a lot list — check the number against the tracker');
    };
    $('#del-entry').onclick = async () => {
      if (!confirm('Delete ' + (e.slurry_id || 'this slurry') + ' and its photos from the iPad?' + (changedSinceExport(e) ? '\n\nIt has changes that were never exported.' : ''))) return;
      for (const p of await photosOf(e.id)) await del('photos', p.pid);
      await del('entries', e.id); location.hash = '#/';
    };

    // ── recipe (delegated)
    const recipe = $('#recipe');
    recipe.addEventListener('input', ev => {
      const row = ev.target.closest('.ing'); if (!row) return; const ig = e.ingredients[+row.dataset.i], k = ev.target.dataset.k;
      if (k === 'grams') ig.grams = ev.target.value; else if (k === 'name') ig.name = ev.target.value; else if (k === 'lot_no') ig.lot = ev.target.value; else return;
      save(); refreshCalc();
    });
    recipe.addEventListener('change', ev => {
      const row = ev.target.closest('.ing'); if (!row || ev.target.dataset.k !== 'lot') return; const ig = e.ingredients[+row.dataset.i];
      const v = ev.target.value;
      if (v === '__other') { ig.rawmat_id = ''; ig.other = true; }
      else if (!v) { ig.rawmat_id = ''; ig.name = ''; ig.lot = ''; ig.other = false; }
      else { const l = lotsFor(ig.role).find(x => x[0] === v); ig.rawmat_id = v; ig.name = l ? l[1] : ''; ig.lot = l ? l[2] : ''; ig.other = false; }
      save(); recipe.innerHTML = recipeHTML(); if (v === '__other') { const r2 = $(`.ing[data-i="${row.dataset.i}"] [data-k=name]`, recipe); if (r2) r2.focus(); } refreshCalc();
    });
    recipe.addEventListener('click', ev => {
      const add = ev.target.closest('[data-add]');
      if (add) { e.ingredients.push({ k: SlurryLog.newId(4), role: add.dataset.add, rawmat_id: '', name: '', lot: '', grams: '' }); save(); recipe.innerHTML = recipeHTML(); refreshCalc(); return; }
      const d = ev.target.closest('[data-del]');
      if (d) { const i = +d.closest('.ing').dataset.i; e.ingredients.splice(i, 1); save(); recipe.innerHTML = recipeHTML(); refreshCalc(); }
    });

    // ── mixing steps
    const steps = $('#steps');
    steps.addEventListener('input', ev => { const row = ev.target.closest('.step'); if (!row) return; e.mixing_steps[+row.dataset.i][ev.target.dataset.k] = ev.target.value; save(); });
    steps.addEventListener('click', ev => { const d = ev.target.closest('[data-del]'); if (!d) return; e.mixing_steps.splice(+d.closest('.step').dataset.i, 1); save(); steps.innerHTML = stepsHTML(); });
    $('#add-step').onclick = () => { const last = e.mixing_steps[e.mixing_steps.length - 1]; e.mixing_steps.push({ machine: last ? last.machine : '', rpm: '', time: '' }); save(); steps.innerHTML = stepsHTML(); };

    // ── viscosity
    $$('[data-visc]').forEach(inp => { inp.oninput = () => { const r = inp.dataset.visc; e.visc[r] = e.visc[r] || {}; e.visc[r][inp.dataset.k] = inp.value; save(); }; });

    // ── photos
    async function drawThumbs() {
      const ph = await photosOf(e.id);
      ['final', 'grind'].forEach(kind => {
        const box = $(`[data-thumbs="${kind}"]`);
        const mine = ph.filter(p => p.kind === kind).sort((a, b) => String(a.created).localeCompare(String(b.created)));
        box.innerHTML = mine.length ? '' : '<span class="muted small">No photo yet.</span>';
        mine.forEach(p => {
          const u = URL.createObjectURL(p.blob); urls.push(u);
          const d = document.createElement('div'); d.className = 'thumb';
          d.innerHTML = `<img src="${u}" alt=""><button title="Delete photo">✕</button>`;
          d.querySelector('button').onclick = async () => {
            if (!confirm('Delete this photo?')) return;
            await del('photos', p.pid); e.photos = e.photos.filter(x => x.pid !== p.pid); await saveNow(); drawThumbs();
          };
          box.appendChild(d);
        });
      });
    }
    $$('[data-photo]').forEach(inp => {
      inp.onchange = async () => {
        const files = Array.from(inp.files || []); inp.value = '';
        for (const f of files) {
          try {
            const p = await storePhoto(e, f, inp.dataset.photo);
            e.photos.push({ pid: p.pid, kind: p.kind });
          } catch (err) { console.error(err); toast('Could not use that photo: ' + (err.message || err), true); }
        }
        await saveNow(); askPersist(); drawThumbs();
      };
    });

    refreshCalc(); refreshIdWarn(); drawThumbs();
  }

  // Decode through <img> (which applies the camera's EXIF rotation), scale down,
  // re-encode as JPEG, and keep it in IndexedDB.
  function loadImage(file) {
    return new Promise((res, rej) => {
      const u = URL.createObjectURL(file), im = new Image();
      im.onload = () => { URL.revokeObjectURL(u); res(im); };
      im.onerror = () => { URL.revokeObjectURL(u); rej(new Error('not a picture this iPad can open')); };
      im.src = u;
    });
  }
  async function storePhoto(e, file, kind) {
    const im = await loadImage(file);
    let w = im.naturalWidth, h = im.naturalHeight; const s = Math.min(1, MAX_SIDE / Math.max(w, h));
    w = Math.round(w * s); h = Math.round(h * s);
    const cv = document.createElement('canvas'); cv.width = w; cv.height = h; cv.getContext('2d').drawImage(im, 0, 0, w, h);
    const blob = await SlurryLog.canvasBlob(cv, 'image/jpeg', 0.9);
    const p = { pid: SlurryLog.newId(8), entryId: e.id, kind, blob, w, h, created: new Date().toISOString() };
    await put('photos', p);
    return p;
  }

  /* ═════════════════════════ SCAN THE LOT LIST ════════════════════════════ */
  async function viewScan() {
    $('#top-sub').textContent = 'lot list';
    $('#view').innerHTML = `
      <div class="bar"><a class="btn" href="#/">‹ Back</a></div>
      <div class="card"><h2>Scan the lot list from the PC</h2>
        <p class="small muted">In the tracker: <b>All Slurries → 📲 Send to iPad</b>. Hold the iPad so the code fills the frame. Long lists come in parts; keep pointing until every part is green.</p>
        <div class="scan-box"><video id="cam" playsinline muted autoplay></video><div class="frame"></div></div>
        <div class="progress" id="prog"></div><div id="scan-msg" class="small muted">Starting the camera…</div>
      </div>`;
    if (typeof jsQR !== 'function') { $('#scan-msg').textContent = 'The QR reader did not load. Open the app once with Wi-Fi, then try again.'; return; }
    let stream = null, raf = 0, stop = false;
    _leave = () => { stop = true; cancelAnimationFrame(raf); if (stream) stream.getTracks().forEach(t => t.stop()); };
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
    } catch (err) {
      $('#scan-msg').innerHTML = `<span style="color:var(--bad)">No camera: ${esc(err.message || err.name)}. Allow camera access for Slurry Log in Settings.</span>`; return;
    }
    const v = $('#cam'); v.srcObject = stream; await v.play().catch(() => {});
    const cv = document.createElement('canvas'), ctx = cv.getContext('2d', { willReadFrequently: true });
    let set = null; const got = new Map(); let n = 0, last = 0;
    $('#scan-msg').textContent = 'Looking for the code…';
    const loop = async t => {
      if (stop) return;
      raf = requestAnimationFrame(loop);
      if (t - last < 140 || !v.videoWidth) return; last = t;
      const s = Math.min(1, 900 / v.videoWidth); cv.width = Math.round(v.videoWidth * s); cv.height = Math.round(v.videoHeight * s);
      ctx.drawImage(v, 0, 0, cv.width, cv.height);
      const code = jsQR(ctx.getImageData(0, 0, cv.width, cv.height).data, cv.width, cv.height, { inversionAttempts: 'dontInvert' });
      if (!code) return;
      const p = SlurryLog.parseLotPart(code.data);
      if (!p) { $('#scan-msg').textContent = 'That is not a Slurry Log code.'; return; }
      if (set !== p.set) { set = p.set; got.clear(); n = p.n; }
      if (!got.has(p.i)) {
        got.set(p.i, p); if (navigator.vibrate) navigator.vibrate(30);
        $('#prog').innerHTML = Array.from({ length: n }, (_, k) => `<i class="${got.has(k + 1) ? 'on' : ''}"></i>`).join('');
        $('#scan-msg').textContent = `Got ${got.size} of ${n} part${n === 1 ? '' : 's'}…`;
      }
      if (got.size === n) {
        stop = true; cancelAnimationFrame(raf);
        try {
          const list = await SlurryLog.joinLotParts(Array.from(got.values()));
          if (!list || !Array.isArray(list.lots)) throw new Error('unexpected contents');
          await setMeta('lots', list); LOTS = list;
          if (stream) stream.getTracks().forEach(tr => tr.stop());
          toast(`Lot list updated: ${list.lots.length} lots`); location.hash = '#/';
        } catch (err) { $('#scan-msg').textContent = 'Could not read the list (' + (err.message || err) + '). Try again.'; stop = false; got.clear(); raf = requestAnimationFrame(loop); }
      }
    };
    raf = requestAnimationFrame(loop);
  }

  /* ═════════════════════════ EXPORT ═══════════════════════════════════════ */
  function summaryLines(e) {
    const c = SlurryLog.calc(e), L = [];
    L.push(`${e.slurry_id || '(no ID)'} · ${e.slurry_type || 'no type'} · ${e.slurry_date || ''}${e.operator ? ' · ' + e.operator : ''}`);
    L.push('');
    e.ingredients.forEach((ig, i) => {
      if (num(ig.grams) == null) return;
      L.push(`${(ROLE_L[ig.role] || ig.role).padEnd(20)} ${String(num(ig.grams)).padStart(9)} g ${c.ingPct[i] != null ? String(c.ingPct[i]).padStart(7) + ' %' : '         '}  ${ig.name || ''}${ig.lot ? ' lot ' + ig.lot : ''}`);
    });
    L.push(`Batch (solids) ${c.solids} g · solvent ${c.solvent} g · solid content ${c.solidContent == null ? '—' : c.solidContent + ' %'}`);
    const st = e.mixing_steps.filter(s => s.machine || s.rpm || s.time);
    if (st.length) { L.push(''); st.forEach((s, i) => L.push(`Step ${i + 1}: ${s.machine || '—'} · ${s.rpm || '—'} rpm · ${s.time || '—'} min`)); }
    if (num(e.final_mass) != null) L.push(`Final mass ${num(e.final_mass)} g · yield ${c.yieldPct == null ? '—' : c.yieldPct + ' %'}`);
    const vs = SPEEDS.filter(r => e.visc[r] && (num(e.visc[r].cp) != null || num(e.visc[r].torque) != null));
    if (vs.length) { L.push(''); vs.forEach(r => L.push(`${String(r).padStart(3)} RPM: ${num(e.visc[r].cp) ?? '—'} cP · torque ${num(e.visc[r].torque) ?? '—'} %`)); }
    if (e.notes) { L.push(''); String(e.notes).split(/\n/).slice(0, 6).forEach(l => L.push(l.slice(0, 80))); }
    L.push(''); L.push(`Photos: ${(e.photos || []).length} · exported ${new Date().toLocaleString()}`);
    return L;
  }
  // What travels: the entry without iPad-only bookkeeping.
  function cardEntry(e) {
    return {
      v: 1, id: e.id, created: e.created, updated: e.updated,
      slurry_id: e.slurry_id, slurry_type: e.slurry_type, slurry_date: e.slurry_date, operator: e.operator,
      ingredients: e.ingredients.filter(ig => num(ig.grams) != null).map(ig => ({ role: ig.role, rawmat_id: ig.rawmat_id || '', name: ig.name || '', lot: ig.lot || '', grams: num(ig.grams) })),
      mixing_steps: e.mixing_steps.filter(s => s.machine || s.rpm || s.time).map(s => ({ machine: s.machine || '', rpm: num(s.rpm) ?? '', time: num(s.time) ?? '' })),
      final_mass: num(e.final_mass) ?? '',
      visc: Object.fromEntries(SPEEDS.map(r => [r, { cp: num(e.visc[r] && e.visc[r].cp) ?? '', torque: num(e.visc[r] && e.visc[r].torque) ?? '' }])),
      notes: e.notes || '', photos: (e.photos || []).map(p => ({ pid: p.pid, kind: p.kind })),
    };
  }
  async function buildFiles(entries, onStep) {
    const files = [];
    for (const e of entries) {
      onStep && onStep(`${e.slurry_id || 'slurry'}: data card`);
      const card = await SlurryLog.cardCanvas(cardEntry(e), summaryLines(e));
      files.push(new File([await SlurryLog.canvasBlob(card, 'image/png')], `slurrylog-${(e.slurry_id || 'entry').replace(/[^A-Za-z0-9-]+/g, '_')}-card.png`, { type: 'image/png' }));
      const ph = (await photosOf(e.id)).sort((a, b) => String(a.created).localeCompare(String(b.created)));
      const idx = { final: 0, grind: 0 };
      for (const p of ph) {
        onStep && onStep(`${e.slurry_id || 'slurry'}: ${SlurryLog.KIND_LABEL[p.kind] || p.kind} photo`);
        const im = await loadImage(p.blob);
        const cv = SlurryLog.photoWithStrip(im, im.naturalWidth, im.naturalHeight, { entryId: e.id, photoId: p.pid, kind: p.kind, slurryId: e.slurry_id, date: e.slurry_date, index: ++idx[p.kind] });
        files.push(new File([await SlurryLog.canvasBlob(cv, 'image/jpeg', 0.9)], `slurrylog-${(e.slurry_id || 'entry').replace(/[^A-Za-z0-9-]+/g, '_')}-${p.kind}-${idx[p.kind]}.jpg`, { type: 'image/jpeg' }));
      }
    }
    return files;
  }
  async function viewExport() {
    $('#top-sub').textContent = 'export';
    const entries = (await getAll('entries')).sort((a, b) => String(b.updated).localeCompare(String(a.updated)));
    $('#view').innerHTML = `
      <div class="bar"><a class="btn" href="#/">‹ Back</a></div>
      <div class="card"><h2>Export to Photos</h2>
        <p class="small muted">Each slurry becomes a <b>data card</b> image plus its photos, each with a label strip. They go to the camera roll; then plug the iPad into the PC and use <b>Import from iPad</b> in the tracker. Exporting a slurry again later is fine — the tracker only adds what is new.</p>
        <div class="exp-list">${entries.length ? entries.map(e => {
          const warn = [];
          if (!e.slurry_id) warn.push('no slurry number'); if (!e.slurry_type) warn.push('no type');
          if (!(SlurryLog.calc(e).solids > 0)) warn.push('no solids');
          return `<label><input type="checkbox" value="${e.id}" ${changedSinceExport(e) ? 'checked' : ''}>
            <span><b style="font-family:var(--mono)">${esc(e.slurry_id || '(no ID)')}</b> <span class="muted small">${esc(e.slurry_date || '')} · ${(e.photos || []).length} photo(s)</span><br>
            ${e.exported ? `<span class="chip ${changedSinceExport(e) ? 'warn' : 'ok'}">${changedSinceExport(e) ? 'changed since' : ''} exported ${esc(fmtWhen(e.exported))}</span>` : '<span class="chip warn">never exported</span>'}
            ${warn.map(w => `<span class="chip bad">${esc(w)}</span>`).join('')}</span></label>`;
        }).join('') : '<p class="muted">Nothing to export yet.</p>'}</div>
        <div class="bar" style="margin-top:12px"><button class="btn pri" id="prep" ${entries.length ? '' : 'disabled'}>Prepare images</button><span class="small muted" id="prep-msg"></span></div>
      </div>
      <div id="ready"></div>`;
    if (!entries.length) return;
    let files = null, chosen = [], preparedAt = null;
    $('#prep').onclick = async () => {
      preparedAt = new Date().toISOString();     // edits after this moment are not in these images
      chosen = (await getAll('entries')).filter(e => $$('.exp-list input:checked').some(i => i.value === e.id));
      if (!chosen.length) { toast('Tick at least one slurry', true); return; }
      $('#prep').disabled = true;
      try { files = await buildFiles(chosen, m => { $('#prep-msg').textContent = m + '…'; }); }
      catch (err) { console.error(err); toast('Could not make the images: ' + (err.message || err), true); $('#prep').disabled = false; return; }
      $('#prep-msg').textContent = '';
      const urls = files.map(f => URL.createObjectURL(f)); _leave = () => urls.forEach(u => URL.revokeObjectURL(u));
      const canShare = navigator.canShare && navigator.canShare({ files });
      $('#ready').innerHTML = `<div class="card"><h2>${files.length} image${files.length === 1 ? '' : 's'} ready</h2>
        ${canShare ? `<p class="small muted">Tap the button, then choose <b>Save ${files.length} Images</b>.</p>
          <div class="bar"><button class="btn pri" id="share">Save to Photos</button></div>`
        : `<div class="note warn small">This browser can't hand the images to Photos directly. Press and hold each image below → <b>Save to Photos</b> (start with the data card), then tap <b>Mark as exported</b>.</div>
          <div class="bar"><button class="btn" id="mark">Mark as exported</button></div>`}
        <div class="preview">${urls.map(u => `<img src="${u}" alt="">`).join('')}</div></div>`;
      const mark = async () => {
        for (const e of chosen) { const cur = await get('entries', e.id); if (cur) { cur.exported = preparedAt; await put('entries', cur); } }
        toast(`Exported ${chosen.length} slurr${chosen.length === 1 ? 'y' : 'ies'} — now import them in the tracker`);
        location.hash = '#/';
      };
      if ($('#share')) $('#share').onclick = async () => {
        try { await navigator.share({ files }); await mark(); }
        catch (err) { if (err && err.name === 'AbortError') toast('Cancelled — nothing was saved'); else toast('Could not share: ' + (err.message || err), true); }
      };
      if ($('#mark')) $('#mark').onclick = mark;
    };
  }

  /* ═════════════════════════ START ════════════════════════════════════════ */
  function loadScript(src) {
    return new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => rej(new Error(src)); document.head.appendChild(s); });
  }
  async function start() {
    // codec.js is published next to this file; while developing it is ../app/slurrylog-codec.js
    if (!window.SlurryLog) { try { await loadScript('codec.js'); } catch (e) { await loadScript('../app/slurrylog-codec.js'); } }
    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
      navigator.serviceWorker.register('sw.js').catch(err => console.warn('offline mode unavailable', err));
    }
    LOTS = (await meta('lots')) || null;
    window.addEventListener('hashchange', route);
    route();
  }
  start().catch(err => { $('#view').innerHTML = `<div class="note bad">Slurry Log could not start: ${esc(err.message || err)}</div>`; });
  window.SlurryLogApp = { _test: { blankEntry, cardEntry, summaryLines, buildFiles, storePhoto, put, get, getAll, photosOf } };
})();
