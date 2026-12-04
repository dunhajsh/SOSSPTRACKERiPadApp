/* ═══════════════════════════════════════════════════════════════════════════
   Slurry Log — the iPad app
   ───────────────────────────────────────────────────────────────────────────
   Works with no network. Everything is kept on this iPad (IndexedDB) until it
   is exported to the camera roll as images the tracker can read (codec.js):

     Lot list   scanned off the tracker's screen ("Send to iPad") — the lots in
                stock, the recipe library and the next slurry number. Any
                material can also be typed in by hand.
     Recipes    the tracker's library (from the lot list) plus recipes saved
                on this iPad ("Save as recipe" on a slurry). A new slurry can
                start from one: pick it, give the solids batch, and the lines
                (scaled, lots picked) and the procedure are laid out.
     Entries    one per slurry: recipe lines, the procedure as run (tick each
                step off as it is done), final mass, viscometer
                readings (rotor, speed, cP, torque) and the slurry temperature,
                and six pictures — dry mix, kneading, final slurry, viscometer,
                thermometer, grind gauge — the ones the slurry slide shows.
     Export     every chosen entry becomes a data card + its photos, each with a
                label strip, saved to Photos in one go. The tracker's "Import
                from iPad" files them. Exporting again later (QC added) is fine:
                the tracker updates the same record.
   ═══════════════════════════════════════════════════════════════════════════ */
(function () {
  'use strict';
  const APP_VERSION = '1.4.0';          // keep equal to VERSION in sw.js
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
  // the six pictures, in the order they are taken
  const SHOTS = [
    { k: 'drymix', l: 'Dry mix', when: 'mix' }, { k: 'kneading', l: 'Kneading', when: 'mix' }, { k: 'final', l: 'Final slurry', when: 'mix' },
    { k: 'visc', l: 'Viscometer reading', when: 'qc' }, { k: 'temp', l: 'Slurry temperature', when: 'qc' }, { k: 'grind', l: 'Grind gauge', when: 'qc' },
    // anything that fits none of the six; the tracker files these under their own
    // step (Additional photos), so they never stand in for a slot or reach the slide
    { k: 'extra', l: 'Additional photos', when: 'extra' },
  ];
  // viscometer range = K ÷ rpm (the tracker's table, slurry.js ROTOR_K)
  const ROTOR_K = { '#25': 480000, '25': 480000, '3': 120000, '#3': 120000, '4': 600000, '#4': 600000 };
  const viscRange = (rotor, rpm) => { const K = ROTOR_K[String(rotor || '').trim()], r = num(rpm); return K && r > 0 ? Math.round(K / r) : null; };

  const $ = (s, el) => (el || document).querySelector(s);
  const $$ = (s, el) => Array.from((el || document).querySelectorAll(s));
  /* NO AUTOFILL. Safari's AutoFill, autocorrect and inline predictions jump in
     on every field ("Operator" looks like a name to it, "Lot number" like a
     phone number) and break the typing at the bench. Every field here is lab
     data, never personal details, so all of it is switched off, on every
     input and textarea, including the ones redrawn later (recipe lines,
     steps, viscometer rows). An autocapitalize a field sets itself (the slurry
     number's "characters") is kept. */
  const NO_FILL_SKIP = new Set(['checkbox', 'radio', 'file', 'button', 'submit', 'range', 'color', 'hidden']);
  function noAutofill(root) {
    const els = root.matches && root.matches('input, textarea') ? [root] : $$('input, textarea', root);
    for (const el of els) {
      if (el.dataset.nofill || NO_FILL_SKIP.has(el.type)) continue;
      el.dataset.nofill = '1';
      el.setAttribute('autocomplete', 'off');
      el.setAttribute('autocorrect', 'off');
      el.setAttribute('spellcheck', 'false');
      if (!el.hasAttribute('autocapitalize')) el.setAttribute('autocapitalize', 'off');
    }
  }
  const esc =s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const num = v => { if (v === '' || v == null) return null; const n = parseFloat(v); return isFinite(n) ? n : null; };
  const fmtG = v => (v == null || !isFinite(v)) ? '' : String(+(+v).toFixed(v >= 100 ? 1 : 2));
  const today = () => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
  const fmtWhen = iso => { if (!iso) return ''; const d = new Date(iso); return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) + ' ' + d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }); };
  const mmss = s => { s = Math.max(0, Math.round(s)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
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

  /* ═════════════════════════ RECIPES ══════════════════════════════════════ */
  let MINE = [];                           // recipes saved on this iPad (meta 'recipes')
  // every recipe on hand: the tracker's (from the lot list) first, then this iPad's
  function recipes() {
    const fromPC = ((LOTS && LOTS.rc) || []).map(c => Object.assign(SlurryLog.recipeExpand(c), { src: 'pc' }));
    return fromPC.concat(MINE.map(r => Object.assign({}, r, { src: 'ipad' })));
  }
  const recipeById = id => recipes().find(r => r.id === id) || null;
  function finalSc(r) { const st = SlurryLog.recipeSteps(r, r.basis_g); const last = st[st.length - 1]; return last && last.sc !== '' ? last.sc : null; }
  // the lot for a recipe line: same role and material name, enough left — else none
  function pickLot(role, name, grams) {
    const nm = String(name || '').trim().toLowerCase();
    const hits = (LOTS ? LOTS.lots : []).filter(l => l[3] === role && String(l[1] || '').trim().toLowerCase() === nm && (l[4] == null || l[4] + 1e-6 >= grams));
    return hits[0] || null;
  }

  /* ═════════════════════════ ENTRIES ══════════════════════════════════════ */
  const newIng = (role, x) => Object.assign({ k: SlurryLog.newId(4), role, rawmat_id: '', name: '', lot: '', grams: '' }, x || {});
  const newStep = x => Object.assign({ k: SlurryLog.newId(4), name: '', adds: [], speed: '', unit: 'm/s', time: '', power: '', note: '', sc: '', done: false, actual_time: '', remark: '' }, x || {});
  function blankEntry() {
    return {
      v: 2, id: SlurryLog.newId(16), created: new Date().toISOString(), updated: new Date().toISOString(), exported: null,
      slurry_id: '', slurry_type: '', slurry_date: today(), operator: '',
      recipe_id: '', recipe_name: '', batch_g: '',
      ingredients: ROLES.map(R => newIng(R.r)),
      steps: [newStep()],
      final_mass: '',
      visc_rows: SPEEDS.map(rpm => ({ rotor: '', rpm, cp: '', torque: '' })), visc_temp: '',
      notes: '', photos: [],
    };
  }
  /* An entry saved by Slurry Log 1.0 (mixing_steps {machine,rpm,time}, visc at
     60/75/100) opens in the 1.1 shape. */
  function upgrade(e) {
    if (!Array.isArray(e.steps)) e.steps = (e.mixing_steps || []).filter(s => s && (s.machine || s.rpm || s.time))
      .map(s => newStep({ name: s.machine || '', speed: s.rpm != null ? s.rpm : '', unit: 'rpm', time: s.time != null ? s.time : '' }));
    if (!e.steps.length) e.steps = [newStep()];
    if (!Array.isArray(e.visc_rows)) e.visc_rows = SPEEDS.map(rpm => ({ rotor: '', rpm, cp: (e.visc && e.visc[rpm] && e.visc[rpm].cp) || '', torque: (e.visc && e.visc[rpm] && e.visc[rpm].torque) || '' }));
    ['recipe_id', 'recipe_name', 'batch_g', 'visc_temp'].forEach(k => { if (e[k] == null) e[k] = ''; });
    return e;
  }
  // A new entry laid out from a recipe at a solids batch.
  function entryFromRecipe(r, batch) {
    const e = blankEntry();
    e.slurry_type = r.type || ''; e.recipe_id = r.id; e.recipe_name = r.name || ''; e.batch_g = batch;
    e.ingredients = SlurryLog.recipeIngredients(r, batch).map(x => {
      const l = pickLot(x.role, x.name, x.grams);
      return newIng(x.role, l ? { rawmat_id: l[0], name: l[1], lot: l[2], grams: x.grams } : { name: x.name, grams: x.grams, other: true });
    });
    e.steps = SlurryLog.recipeSteps(r, batch).map(st => newStep(st));
    return e;
  }
  /* A new entry copied from an earlier slurry on this iPad: its type, recipe
     lines and mixing steps, nothing measured. Steps come back unticked, with
     no actual time or remark. A line keeps its lot while that lot is still in
     the lot list; otherwise it takes another lot of the same material with
     enough left; failing both it keeps what was typed, and `stale` names it
     so the page can say the lot needs checking. */
  function entryFromSlurry(src) {
    upgrade(src);
    const e = blankEntry(), stale = [];
    e.slurry_type = src.slurry_type || ''; e.recipe_id = src.recipe_id || ''; e.recipe_name = src.recipe_name || ''; e.batch_g = src.batch_g || '';
    e.copied_from = src.slurry_id || '(no ID)';
    e.ingredients = (src.ingredients || []).map(ig => {
      const keep = ig.rawmat_id && LOTS && LOTS.lots.find(l => l[0] === ig.rawmat_id && l[3] === ig.role);
      if (keep) return newIng(ig.role, { rawmat_id: keep[0], name: keep[1], lot: keep[2], grams: ig.grams });
      const alt = ig.name ? pickLot(ig.role, ig.name, num(ig.grams) || 0) : null;
      if (alt) return newIng(ig.role, { rawmat_id: alt[0], name: alt[1], lot: alt[2], grams: ig.grams });
      if (ig.rawmat_id) stale.push(ig.name || ROLE_L[ig.role]);   // was picked from the list; a typed line never was
      return newIng(ig.role, { name: ig.name || '', lot: ig.lot || '', grams: ig.grams, other: !!(ig.name || ig.lot || ig.other) });
    });
    if (!e.ingredients.length) e.ingredients = ROLES.map(R => newIng(R.r));
    // the plan of each step only; a field the old step never had keeps newStep's default
    const PLAN = ['name', 'speed', 'unit', 'time', 'power', 'note', 'sc'];
    e.steps = (src.steps || []).map(s => newStep(Object.assign({ adds: (s.adds || []).map(a => Object.assign({}, a)) },
      Object.fromEntries(PLAN.filter(k => s[k] != null).map(k => [k, s[k]])))));
    if (!e.steps.length) e.steps = [newStep()];
    return { e, stale };
  }
  const changedSinceExport = e => !e.exported || String(e.updated) > String(e.exported);
  // NB: `updated` is set when an edit happens, and `exported` is the moment the
  // export's images were prepared — so an edit made after that still shows.
  const viscDone = e => (e.visc_rows || []).some(r => num(r.cp) != null);
  function completeness(e) {
    const c = SlurryLog.calc(e), ph = k => (e.photos || []).some(p => p.kind === k);
    return [
      ['recipe', c.solids > 0], ['solvent', c.solvent > 0], ['steps', (e.steps || []).length > 0 && (e.steps || []).every(s => s.done)],
      ['final mass', num(e.final_mass) != null], ['mix photos', ph('drymix') && ph('kneading') && ph('final')],
      ['viscosity', viscDone(e)], ['QC photos', ph('visc') && ph('temp') && ph('grind')],
    ];
  }

  /* ═════════════════════════ ROUTER ═══════════════════════════════════════ */
  let LOTS = null;                         // { at, nextNo, lots: [[id,name,lot,role,remaining]], machines, rc: [compact recipes] }
  let _leave = null;                       // cleanup for the current view (camera, timers)
  async function route() {
    if (_leave) { try { _leave(); } catch (e) {} _leave = null; }
    const h = location.hash || '#/';
    const m = /^#\/e\/([0-9a-f]+)/.exec(h);
    window.scrollTo(0, 0);
    try {
      if (m) await viewEdit(m[1]);
      else if (h.startsWith('#/inventory')) await viewInventory();
      else if (h.startsWith('#/scan')) await viewScan();
      else if (h.startsWith('#/export')) await viewExport();
      else if (h.startsWith('#/new')) await viewNew();
      else if (h.startsWith('#/recipes')) await viewRecipes();
      else await viewHome();
    } catch (e) { console.error(e); $('#view').innerHTML = `<div class="note bad">Something went wrong: ${esc(e.message || e)}</div><a class="btn" href="#/">Back</a>`; }
  }

  /* ═════════════════════════ HOME ═════════════════════════════════════════ */
  async function viewHome() {
    $('#top-sub').textContent = '';
    const entries = (await getAll('entries')).sort((a, b) => String(b.updated).localeCompare(String(a.updated)));
    const standalone = window.navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
    const toExport = entries.filter(changedSinceExport).length;
    const nR = recipes().length;
    $('#view').innerHTML = `
      ${standalone ? '' : `<div class="note info"><b>Install it first:</b> tap the Share button <b>⬆︎</b> in Safari → <b>Add to Home Screen</b>, then open Slurry Log from the home screen. It then works with no Wi-Fi, and iPadOS keeps its data.</div>`}
      <div class="bar">
        <a class="btn pri" href="#/new">＋ New slurry</a>
        <a class="btn" href="#/inventory">Inventory</a>
        <a class="btn" href="#/export">⤴︎ Export${toExport ? ` (${toExport})` : ''}</a>
        <span class="grow"></span>
        <a class="btn" href="#/recipes">Recipes${nR ? ` (${nR})` : ''}</a>
        <a class="btn" href="#/scan">Lot list ⟳</a>
      </div>
      <div class="note ${LOTS ? 'info' : 'warn'} small">${LOTS
        ? `Lot list from the PC: <b>${LOTS.lots.length}</b> lots and <b>${(LOTS.rc || []).length}</b> recipes, scanned ${esc(fmtWhen(LOTS.at))}. Scan again whenever stock or recipes change.`
        : 'No lot list yet. In the tracker open <b>All Slurries → 📲 Send to iPad</b>, then tap <b>Lot list ⟳</b> here. You can also type materials by hand.'}</div>
      ${entries.length ? entries.map(e => {
        upgrade(e);
        const cp = completeness(e);
        return `<a class="card entry" href="#/e/${e.id}">
          <div class="id">${esc(e.slurry_id || '(no ID yet)')} <span class="chip">${esc(e.slurry_type || 'no type')}</span>
            ${e.exported ? (changedSinceExport(e) ? '<span class="chip warn">changed since export</span>' : '<span class="chip ok">exported</span>') : '<span class="chip warn">not exported</span>'}</div>
          <div class="meta">${esc(e.slurry_date || '')}${e.recipe_name ? ' · ' + esc(e.recipe_name) : ''} · edited ${esc(fmtWhen(e.updated))}${e.exported ? ' · exported ' + esc(fmtWhen(e.exported)) : ''}</div>
          <div>${cp.map(([l, ok]) => `<span class="chip ${ok ? 'ok' : ''}">${ok ? '✓' : '○'} ${l}</span>`).join('')}</div>
        </a>`;
      }).join('') : '<p class="muted pad">No slurries yet. Tap <b>＋ New slurry</b> to start one.</p>'}
      <p class="muted small pad">Everything stays on this iPad until you export it. Export after each session; the tracker only sees what is in the camera roll. Slurry Log ${APP_VERSION}</p>`;
  }

  async function inventoryState() {
    return (await meta('inventoryChanges')) || { items: [], moves: [] };
  }
  async function reconcileInventory(list) {
    if (!Array.isArray(list.inventory)) return;
    const state = await inventoryState();
    const ids = new Set(list.inventory.map(item => item.id));
    const moveIds = new Set(list.inventory.flatMap(item => item.moveIds || []));
    state.items = state.items.filter(item => !ids.has(item.id));
    state.moves = state.moves.filter(move => !moveIds.has(move.id));
    await setMeta('inventoryChanges', state);
  }
  function inventoryItems(state) {
    const snapshot = Array.isArray(LOTS && LOTS.inventory) ? LOTS.inventory : [];
    return snapshot.concat(state.items.filter(item => !snapshot.some(existing => existing.id === item.id))).map(item => {
      const base = item.kg == null ? null : Number(item.kg);
      const pending = state.moves.filter(move => move.itemId === item.id && !(item.moveIds || []).includes(move.id));
      const added = pending.reduce((sum, move) => sum + Math.max(0, move.kg), 0);
      const inKg = item.inKg != null ? Number(item.inKg) : (item.id.startsWith('ipad-') ? Number(item.kg) : null);
      return Object.assign({}, item, { balance: base == null ? null : +(base + pending.reduce((sum, move) => sum + move.kg, 0)).toFixed(6),
        inTotal: inKg == null ? null : +(inKg + added).toFixed(6), pending: pending.length > 0 || item.id.startsWith('ipad-') });
    });
  }
  const LOW_FRACTION = 0.10;              // same threshold as the tracker's rawmatStockLevel
  function stockLevel(item) {
    if (item.balance == null) return null;
    if (item.balance <= 1e-6) return 'empty';
    if (item.inTotal > 0 && item.balance < item.inTotal * LOW_FRACTION) return 'low';
    return 'ok';
  }
  const fmtKg = v => String(+(+v).toFixed(v >= 10 ? 2 : 3));
  function inventoryOverviewHTML(items, categories) {
    if (!items.length) return '';
    const catName = id => (categories.find(c => c.id === id) || {}).name || '';
    const groups = new Map();
    items.forEach(item => {
      const key = String(item.name || item.id).trim().toLowerCase();
      if (!groups.has(key)) groups.set(key, { name: item.name || item.id, lots: [] });
      groups.get(key).lots.push(item);
    });
    const sorted = Array.from(groups.values()).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    const levels = items.map(stockLevel);
    const inStock = levels.filter(l => l === 'ok' || l === 'low').length;
    const chip = (level, item) => (level === 'low' ? '<span class="chip warn">low</span>' : level === 'empty' ? '<span class="chip bad">used up</span>' : '')
      + (item.qc === 'fail' ? '<span class="chip bad">QC failed</span>' : '') + (item.pending ? '<span class="chip">pending</span>' : '');
    return `<div class="card" id="inv-overview"><h2>Current inventory</h2>
      <div class="sum" style="margin-bottom:12px"><div><b>${groups.size}</b><span>Materials</span></div><div><b>${inStock}</b><span>Lots in stock</span></div>
        <div><b>${levels.filter(l => l === 'low').length}</b><span>Lots running low</span></div><div><b>${levels.filter(l => l === 'empty').length}</b><span>Lots used up</span></div></div>
      <div class="row" style="margin-bottom:8px"><div class="f"><input id="inv-q" type="search" placeholder="Search material, lot, supplier…" aria-label="Search inventory"></div>
        <label class="tick" style="font-weight:600"><input type="checkbox" id="inv-empty"> Show used-up lots</label></div>
      ${sorted.map(g => {
        const total = g.lots.reduce((sum, lot) => sum + (lot.balance > 0 ? lot.balance : 0), 0);
        return `<div class="invg">
          <div class="invg-h"><b>${esc(g.name)}</b><span class="invg-kg">${g.lots.some(lot => lot.balance != null) ? fmtKg(total) + ' kg' : 'untracked'}</span></div>
          ${g.lots.map(lot => {
            const level = stockLevel(lot), pct = lot.inTotal > 0 && lot.balance != null ? Math.max(0, Math.min(100, lot.balance / lot.inTotal * 100)) : null;
            return `<div class="invl${level === 'empty' ? ' empty' : ''}" data-q="${esc([g.name, lot.lot, lot.supplier, catName(lot.category)].join(' ').toLowerCase())}">
              <div class="invl-t"><span>${esc(lot.lot || lot.id)}${catName(lot.category) ? ` <span class="muted small">· ${esc(catName(lot.category))}</span>` : ''}</span>
                <span class="invl-kg">${lot.balance == null ? 'untracked' : fmtKg(lot.balance) + ' kg'}${pct != null ? ` <span class="muted small">of ${fmtKg(lot.inTotal)}</span>` : ''}</span></div>
              ${pct != null ? `<div class="invbar"><i class="${level || ''}" style="width:${pct.toFixed(1)}%"></i></div>` : ''}
              <div>${chip(level, lot)}</div></div>`;
          }).join('')}</div>`;
      }).join('')}
      <p class="muted small" id="inv-none" style="display:none">Nothing matches.</p>
      <p class="muted small">Balances are the tracker snapshot plus pending iPad changes. A lot is <b>low</b> under ${LOW_FRACTION * 100} % of what came in.</p></div>`;
  }
  function filterInventoryOverview() {
    const q = ($('#inv-q') || {}).value ? $('#inv-q').value.trim().toLowerCase() : '', showEmpty = $('#inv-empty') && $('#inv-empty').checked;
    let any = false;
    $$('#inv-overview .invg').forEach(g => {
      let shown = 0;
      $$('.invl', g).forEach(l => { const on = (!q || l.dataset.q.includes(q)) && (showEmpty || !l.classList.contains('empty')); l.style.display = on ? '' : 'none'; if (on) shown++; });
      g.style.display = shown ? '' : 'none'; if (shown) any = true;
    });
    if ($('#inv-none')) $('#inv-none').style.display = any ? 'none' : '';
  }
  async function viewInventory() {
    $('#top-sub').textContent = 'inventory';
    const state = await inventoryState(), items = inventoryItems(state);
    const categories = (LOTS && LOTS.categories) || [];
    $('#view').innerHTML = `
      <div class="bar"><a class="btn" href="#/">‹ Back</a><a class="btn" href="#/scan/inventory">Scan tracker inventory</a>
        <button class="btn pri" id="inv-export" ${state.items.length || state.moves.length ? '' : 'disabled'}>Share changes (${state.items.length + state.moves.length})</button></div>
      <div class="note ${Array.isArray(LOTS && LOTS.inventory) ? 'info' : 'warn'} small">${Array.isArray(LOTS && LOTS.inventory)
        ? `Tracker snapshot: ${esc(fmtWhen(LOTS.at))}. Balances include pending iPad adjustments.`
        : 'Scan the tracker lot list to load inventory and categories.'}</div>
      <div class="card"><h2>Adjust stock</h2>
        <div class="row"><div class="f"><label for="inv-item">Material / lot</label><select id="inv-item"><option value="">Select material</option>
          ${items.map(item => `<option value="${esc(item.id)}">${esc(item.name || item.id)} · ${esc(item.lot || item.id)} · ${item.balance == null ? 'untracked' : esc(item.balance) + ' kg'}${item.qc === 'fail' ? ' · QC failed' : ''}</option>`).join('')}</select></div>
          <div class="f"><label for="inv-dir">Change</label><select id="inv-dir"><option value="-1">Remove</option><option value="1">Add</option></select></div>
          <div class="f"><label for="inv-amount">Amount</label><input id="inv-amount" type="number" min="0" step="any" inputmode="decimal"></div>
          <div class="f"><label for="inv-unit">Unit</label><select id="inv-unit"><option value="kg">kg</option><option value="g">g</option></select></div></div>
        <div class="row"><div class="f"><label for="inv-reason">Reason</label><input id="inv-reason"></div><div class="f"><label for="inv-by">Logged by</label><input id="inv-by"></div><div class="f"><label for="inv-date">Date</label><input id="inv-date" type="date" value="${today()}"></div></div>
        <div class="bar" style="margin-top:12px"><button class="btn pri" id="inv-adjust">Record adjustment</button></div></div>
      <div class="card"><h2>New material lot</h2>
        <div class="row"><div class="f"><label for="inv-name">Material / grade</label><input id="inv-name"></div><div class="f"><label for="inv-lot">Lot / batch</label><input id="inv-lot"></div>
          <div class="f"><label for="inv-category">Category</label><select id="inv-category"><option value="">Select category</option>${categories.map(cat => `<option value="${esc(cat.id)}">${esc(cat.name)}</option>`).join('')}</select></div></div>
        <div class="row"><div class="f"><label for="inv-supplier">Supplier</label><input id="inv-supplier"></div><div class="f"><label for="inv-received">Received (kg)</label><input id="inv-received" type="number" min="0" step="any" inputmode="decimal"></div>
          <div class="f"><label for="inv-received-date">Received date</label><input id="inv-received-date" type="date" value="${today()}"></div></div>
        <div class="bar" style="margin-top:12px"><button class="btn" id="inv-create">Create lot</button></div></div>
      <div class="card"><h2>Pending changes</h2>${state.items.length || state.moves.length ? state.items.map(item => `<div class="row" style="margin-bottom:8px"><span class="f">New: ${esc(item.name)} · ${esc(item.lot)} · ${esc(item.kg)} kg</span><button class="btn sm danger" data-inv-item="${esc(item.id)}" aria-label="Remove pending lot ${esc(item.name)}">Remove</button></div>`).join('') + state.moves.map(move => `<div class="row" style="margin-bottom:8px"><span class="f">${esc((items.find(item => item.id === move.itemId) || {}).name || move.itemId)}: ${move.kg > 0 ? '+' : ''}${esc(move.kg)} kg · ${esc(move.reason)} · ${esc(move.date)}</span><button class="btn sm danger" data-inv-move="${esc(move.id)}" aria-label="Remove pending adjustment">Remove</button></div>`).join('') : '<div class="muted">No pending changes.</div>'}</div>
      ${inventoryOverviewHTML(items, categories)}`;
    if ($('#inv-q')) { $('#inv-q').oninput = filterInventoryOverview; $('#inv-empty').onchange = filterInventoryOverview; filterInventoryOverview(); }
    $$('[data-inv-item]').forEach(button => { button.onclick = async () => {
      if (!confirm('Remove this pending lot and its pending adjustments? This does not undo anything already imported into the tracker.')) return;
      state.items = state.items.filter(item => item.id !== button.dataset.invItem);
      state.moves = state.moves.filter(move => move.itemId !== button.dataset.invItem);
      await setMeta('inventoryChanges', state); await viewInventory();
    }; });
    $$('[data-inv-move]').forEach(button => { button.onclick = async () => {
      if (!confirm('Remove this pending adjustment? This does not undo anything already imported into the tracker.')) return;
      state.moves = state.moves.filter(move => move.id !== button.dataset.invMove);
      await setMeta('inventoryChanges', state); await viewInventory();
    }; });
    $('#inv-adjust').onclick = async () => {
      const item = items.find(row => row.id === $('#inv-item').value), amount = Number($('#inv-amount').value), reason = $('#inv-reason').value.trim();
      const kg = +(amount * ($('#inv-unit').value === 'g' ? 0.001 : 1)).toFixed(6) * Number($('#inv-dir').value);
      if (!item || !Number.isFinite(amount) || amount <= 0 || !kg || !reason || !$('#inv-date').value) return toast('Select a lot, amount, date and reason', true);
      if (kg < 0 && item.balance != null && item.balance + kg < -1e-9) return toast('Not enough stock in this snapshot', true);
      state.moves.push({ id: SlurryLog.newId(16), itemId: item.id, name: item.name, lot: item.lot, kg, reason, by: $('#inv-by').value.trim(), date: $('#inv-date').value, ts: new Date().toISOString() });
      await setMeta('inventoryChanges', state); await viewInventory(); toast('Adjustment recorded');
    };
    $('#inv-create').onclick = async () => {
      const name = $('#inv-name').value.trim(), lot = $('#inv-lot').value.trim(), category = $('#inv-category').value;
      const value = $('#inv-received').value, kg = Number(value);
      if (!name || !lot || !category || value === '' || !Number.isFinite(kg) || kg < 0 || !$('#inv-received-date').value) return toast('Enter material, lot, category, amount and date', true);
      if (items.some(item => item.name.toLowerCase() === name.toLowerCase() && item.lot.toLowerCase() === lot.toLowerCase())) return toast('This material and lot already exist', true);
      state.items.push({ id: 'ipad-' + SlurryLog.newId(16), name, lot, category, supplier: $('#inv-supplier').value.trim(), kg, receivedDate: $('#inv-received-date').value });
      await setMeta('inventoryChanges', state); await viewInventory(); toast('Lot created');
    };
    $('#inv-export').onclick = async () => {
      const data = JSON.stringify({ type: 'tracker-ipad-inventory', version: 1, exported: new Date().toISOString(), items: state.items, moves: state.moves }, null, 2);
      const file = new File([data], 'inventory-changes.json', { type: 'application/json' });
      if (navigator.share && navigator.canShare && navigator.canShare({ files: [file] })) {
        try { await navigator.share({ files: [file], title: 'Inventory changes' }); } catch (error) { if (error.name !== 'AbortError') toast('Could not share: ' + error.message, true); }
      } else {
        const url = URL.createObjectURL(file), link = document.createElement('a'); link.href = url; link.download = file.name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 60000);
      }
    };
  }

  /* ═════════════════════════ NEW: from a recipe, or blank ═════════════════ */
  async function viewNew() {
    $('#top-sub').textContent = 'new slurry';
    const R = recipes();
    const old = (await getAll('entries')).map(upgrade)
      .sort((a, b) => String(b.slurry_date || b.created).localeCompare(String(a.slurry_date || a.created)) || String(b.updated).localeCompare(String(a.updated)));
    $('#view').innerHTML = `
      <div class="bar"><a class="btn" href="#/">‹ Back</a></div>
      <div class="card"><h2>Copy from</h2>
        ${old.length ? `<div class="row">
            <div class="f" style="flex:2 1 320px"><label>Earlier slurry</label><select id="n-src"><option value="">— pick a slurry —</option>${old.map(x =>
              `<option value="${esc(x.id)}">${esc(x.slurry_id || '(no ID)')} · ${esc(x.slurry_type || 'no type')} · ${esc(x.slurry_date || '')}${x.recipe_name ? ' · ' + esc(x.recipe_name) : ''}</option>`).join('')}</select></div>
          </div>
          <div id="n-src-prev" class="small muted" style="margin-top:10px">Its recipe lines and mixing steps are copied in. Nothing measured comes with them: no final mass, viscosity, photos or notes.</div>
          <div class="bar" style="margin-top:12px"><button class="btn pri" id="n-copy" disabled>Copy recipe &amp; steps</button></div>`
        : '<p class="muted small">No slurries on this iPad yet to copy from.</p>'}
      </div>
      <div class="card"><h2>Start from a recipe</h2>
        ${R.length ? `<div class="row">
            <div class="f" style="flex:2 1 280px"><label>Recipe</label><select id="n-rcp">${R.map(r => `<option value="${esc(r.id)}">${esc(r.name || '(no name)')} · ${esc(r.type || '')}${r.src === 'ipad' ? ' · on this iPad' : ''}</option>`).join('')}</select></div>
            <div class="f"><label>Solids batch (g)</label><input id="n-batch" type="number" inputmode="decimal" step="any" min="0"></div>
          </div>
          <div id="n-prev" class="small muted" style="margin-top:10px"></div>
          <div class="bar" style="margin-top:12px"><button class="btn pri" id="n-go">Start with this recipe</button></div>`
        : '<p class="muted small">No recipes yet. They come with the lot list from the tracker (<b>Lot list ⟳</b>), or save one from a slurry here with <b>Save as recipe</b>.</p>'}
      </div>
      <div class="card"><h2>Or enter it by hand</h2><button class="btn" id="n-blank">Blank slurry</button></div>`;
    const go = async e => { await put('entries', e); askPersist(); location.hash = '#/e/' + e.id; };
    $('#n-blank').onclick = () => go(blankEntry());
    if (old.length) {
      const src = $('#n-src'), copyBtn = $('#n-copy'), pv = $('#n-src-prev');
      const pvDefault = pv.innerHTML;
      src.onchange = () => {
        const s = old.find(x => x.id === src.value); copyBtn.disabled = !s;
        if (!s) { pv.innerHTML = pvDefault; return; }
        const { e, stale } = entryFromSlurry(JSON.parse(JSON.stringify(s)));
        const ing = e.ingredients.filter(ig => num(ig.grams) != null);
        pv.innerHTML = `${ing.length ? ing.map(ig => `${esc(ig.name || ROLE_L[ig.role])} <b>${fmtG(num(ig.grams))} g</b>`).join(' · ') : 'No recipe lines'}<br>
          ${e.steps.filter(st => st.name || st.speed !== '' || st.time !== '').length} steps
          ${stale.length ? `<br><span style="color:var(--warn)">Lot no longer in the lot list for: ${stale.map(esc).join(', ')}. It is copied as typed; pick the new lot on the next page.</span>` : ''}`;
      };
      copyBtn.onclick = () => { const s = old.find(x => x.id === src.value); if (s) go(entryFromSlurry(JSON.parse(JSON.stringify(s))).e); };
    }
    if (!R.length) return;
    const sel = $('#n-rcp'), b = $('#n-batch');
    const prev = () => {
      const r = recipeById(sel.value); if (!r) return;
      if (!(num(b.value) > 0)) b.value = r.basis_g || '';
      const batch = num(b.value) || r.basis_g;
      const ing = SlurryLog.recipeIngredients(r, batch), st = SlurryLog.recipeSteps(r, batch);
      const miss = ing.filter(x => !pickLot(x.role, x.name, x.grams));
      $('#n-prev').innerHTML = `${ing.map(x => `${esc(x.name || ROLE_L[x.role])} <b>${fmtG(x.grams)} g</b>`).join(' · ')}<br>
        ${st.length} steps · final solid content <b>${st.length && st[st.length - 1].sc !== '' ? st[st.length - 1].sc + ' %' : '—'}</b>
        ${miss.length ? `<br><span style="color:var(--warn)">No lot in the lot list for: ${miss.map(x => esc(x.name || ROLE_L[x.role])).join(', ')} — pick or type ${miss.length === 1 ? 'it' : 'them'} on the next page.</span>` : ''}`;
    };
    sel.onchange = () => { b.value = ''; prev(); };
    b.oninput = prev;
    $('#n-go').onclick = () => {
      const r = recipeById(sel.value), batch = num(b.value);
      if (!r) return; if (!(batch > 0)) { toast('Enter the solids batch', true); return; }
      go(entryFromRecipe(r, batch));
    };
    prev();
  }

  /* ═════════════════════════ RECIPES on hand ══════════════════════════════ */
  async function viewRecipes() {
    $('#top-sub').textContent = 'recipes';
    const R = recipes();
    $('#view').innerHTML = `
      <div class="bar"><a class="btn" href="#/">‹ Back</a><span class="grow"></span><a class="btn" href="#/scan">Lot list ⟳</a></div>
      <p class="small muted">Recipes from the tracker come with the lot list — scan it again after a recipe changes there. Recipes saved on this iPad stay here (save one from a slurry with <b>Save as recipe</b>).</p>
      ${R.length ? R.map(r => {
        const sc = finalSc(r);
        return `<div class="card"><div class="id" style="font-weight:700">${esc(r.name || '(no name)')} <span class="chip">${esc(r.type || '')}</span>
            <span class="chip ${r.src === 'ipad' ? 'warn' : 'ok'}">${r.src === 'ipad' ? 'on this iPad' : 'from the tracker'}</span></div>
          <div class="small muted">${fmtG(num(r.basis_g))} g solids · ${(r.steps || []).length} steps${sc != null ? ` · final solid content ${sc} %` : ''}</div>
          <div class="small" style="margin-top:6px">${(r.materials || []).filter(m => m.role !== 'solvent').map(m => `${esc(m.name || ROLE_L[m.role])} <b>${num(m.pct) != null ? +(+m.pct).toFixed(2) : '—'}</b>`).join(' · ')}</div>
          ${r.src === 'ipad' ? `<div class="bar" style="margin:10px 0 0"><button class="btn sm danger" data-del="${esc(r.id)}">Delete</button></div>` : ''}</div>`;
      }).join('') : '<p class="muted pad">No recipes on this iPad yet.</p>'}`;
    $$('[data-del]').forEach(b => b.onclick = async () => {
      const r = MINE.find(x => x.id === b.dataset.del); if (!r || !confirm(`Delete the recipe “${r.name}” from this iPad?`)) return;
      MINE = MINE.filter(x => x.id !== r.id); await setMeta('recipes', MINE); viewRecipes();
    });
  }

  /* ═════════════════════════ EDIT ═════════════════════════════════════════ */
  async function viewEdit(id) {
    const e = await get('entries', id);
    if (!e) { location.hash = '#/'; return; }
    upgrade(e);
    $('#top-sub').textContent = e.slurry_id || 'new slurry';
    const urls = [];
    _leave = () => { urls.forEach(u => URL.revokeObjectURL(u)); };
    let saveT = null;
    const save = () => { e.updated = new Date().toISOString(); clearTimeout(saveT); saveT = setTimeout(() => put('entries', e), 250); };
    const saveNow = () => { e.updated = new Date().toISOString(); clearTimeout(saveT); return put('entries', e); };

    const lotsFor = role => (LOTS ? LOTS.lots.filter(l => l[3] === role) : []);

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
    // The procedure: one card per step — what to add, speed, time; tick it off
    // when it is done. (No actual-time box and no timer — removed 2026-11-20 at
    // the lab's request. An entry saved earlier keeps its actual_time, which the
    // export still prefers over the planned time.)
    function stepsHTML() {
      return e.steps.map((s, i) => `<div class="pstep${s.done ? ' done' : ''}" data-i="${i}">
        <div class="pstep-h">
          <label class="tick"><input type="checkbox" data-k="done" ${s.done ? 'checked' : ''}><span>${i + 1}</span></label>
          <input class="pstep-name" data-k="name" value="${esc(s.name)}" placeholder="Step name, e.g. Kneading">
          <button class="btn icon danger" data-del title="Remove step">✕</button></div>
        ${(s.adds || []).length ? `<div class="pstep-adds">${s.adds.map(a => `<span class="chip add">＋ ${esc(a.name)} <b>${fmtG(num(a.g))} g</b></span>`).join('')}</div>` : ''}
        <div class="row">
          <div class="f"><label>Speed</label><div class="spd"><input data-k="speed" type="number" inputmode="decimal" step="any" min="0" value="${esc(s.speed)}">
            <select data-k="unit">${['m/s', 'rpm'].map(u => `<option${u === (s.unit || 'm/s') ? ' selected' : ''}>${u}</option>`).join('')}</select></div></div>
          <div class="f"><label>Time (min)</label><input data-k="time" type="number" inputmode="decimal" step="any" min="0" value="${esc(s.time)}"></div>
          <div class="f"><label>Solid content (%)</label><input data-k="sc" type="number" inputmode="decimal" step="any" min="0" max="100" value="${esc(s.sc)}"></div>
        </div>
        ${s.note ? `<div class="small muted pstep-note">${esc(s.note)}</div>` : ''}
        <div class="f" style="margin-top:6px"><input data-k="remark" value="${esc(s.remark)}" placeholder="Remark (what happened at this step)"></div>
      </div>`).join('');
    }
    function viscHTML() {
      return `<table class="visc"><tr><th>Rotor</th><th>RPM</th><th>Viscosity (cP)</th><th>Torque (%)</th><th>Range</th><th></th></tr>
        ${e.visc_rows.map((r, i) => `<tr data-i="${i}">
          <td><input data-k="rotor" list="rotors" value="${esc(r.rotor)}" placeholder="#25" style="width:80px"></td>
          <td><input data-k="rpm" type="number" inputmode="decimal" step="any" min="0" value="${esc(r.rpm)}" style="width:80px"></td>
          <td><input data-k="cp" type="number" inputmode="decimal" step="any" min="0" value="${esc(r.cp)}"></td>
          <td><input data-k="torque" type="number" inputmode="decimal" step="any" min="0" value="${esc(r.torque)}"></td>
          <td class="small muted" data-range></td>
          <td><button class="btn icon danger" data-del title="Remove">✕</button></td></tr>
          <tr class="vwarn-row"><td colspan="6" class="small" data-warn="${i}"></td></tr>`).join('')}
      </table><datalist id="rotors">${['#25', '3', '4'].map(r => `<option value="${r}">`).join('')}</datalist>`;
    }
    function photoBlock(kind, label) {
      return `<div class="shot">${label ? `<h3>${esc(label)}</h3>` : ''}<div class="thumbs" data-thumbs="${kind}"></div>
        <div class="bar"><label class="btn pri sm pick">📷 Take<input type="file" accept="image/*" capture="environment" data-photo="${kind}"></label>
        <label class="btn sm pick">Library<input type="file" accept="image/*" multiple data-photo="${kind}"></label></div></div>`;
    }

    $('#view').innerHTML = `
      <div class="bar"><a class="btn" href="#/">‹ All slurries</a><span class="grow"></span>
        <button class="btn" id="save-rcp" title="Keep this slurry's make-up and steps as a recipe on this iPad">Save as recipe</button>
        <button class="btn danger" id="del-entry">Delete</button></div>
      <div class="card"><h2>Slurry</h2>
        ${e.copied_from ? `<div class="note info small">Recipe and steps copied from <b>${esc(e.copied_from)}</b>. Check each amount and lot against what is actually weighed.</div>` : ''}
        ${e.recipe_name && !e.copied_from ? `<div class="note info small">From the recipe <b>${esc(e.recipe_name)}</b>${num(e.batch_g) ? ` at <b>${fmtG(num(e.batch_g))} g</b> solids` : ''}. Every amount below can be changed to what was actually weighed.</div>` : ''}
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
      <div class="card"><h2>Mixing procedure</h2><div id="steps">${stepsHTML()}</div><button class="btn sm" id="add-step">＋ step</button></div>
      <div class="card"><h2>Mixing pictures</h2><div class="shots">${SHOTS.filter(s => s.when === 'mix').map(s => photoBlock(s.k, s.l)).join('')}</div></div>
      <div class="card"><h2>Final mass &amp; yield</h2><div class="row">
        <div class="f"><label>Final massed amount (g)</label><input id="f-final" type="number" inputmode="decimal" step="any" min="0" value="${esc(e.final_mass)}"></div>
        <div class="f"><label>Yield = final ÷ (solids + solvent)</label><div class="calc" id="yield">—</div></div></div></div>
      <div class="card"><h2>Viscosity</h2>
        <div class="row" style="margin-bottom:10px"><div class="f" style="flex:0 1 200px"><label>Temperature (°C)</label><input id="f-vtemp" type="number" inputmode="decimal" step="any" value="${esc(e.visc_temp)}"></div></div>
        <div id="visc">${viscHTML()}</div>
        <div class="bar" style="margin-top:8px"><button class="btn sm" id="add-visc">＋ reading</button></div></div>
      <div class="card"><h2>QC pictures</h2><div class="shots">${SHOTS.filter(s => s.when === 'qc').map(s => photoBlock(s.k, s.l)).join('')}</div></div>
      <div class="card"><h2>Notes</h2><textarea id="f-notes">${esc(e.notes)}</textarea></div>
      <div class="card"><h2>Additional photos</h2>
        <div class="shots">${photoBlock('extra', '')}</div></div>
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
    function refreshVisc() {
      $$('#visc tr[data-i]').forEach(tr => {
        const r = e.visc_rows[+tr.dataset.i]; if (!r) return;
        const rg = viscRange(r.rotor, r.rpm); $('[data-range]', tr).textContent = rg ? '≤ ' + rg.toLocaleString('en-US') + ' cP' : '';
        const t = num(r.torque), w = $(`[data-warn="${tr.dataset.i}"]`);
        if (w) w.innerHTML = t == null ? '' : t > 100 ? '<span style="color:var(--bad)">Over range — smaller rotor or lower speed.</span>' : t < 10 ? '<span style="color:var(--warn)">Torque under 10 % — not reliable; larger rotor or higher speed.</span>' : '';
      });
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
    $('#f-vtemp').oninput = ev => { e.visc_temp = ev.target.value; save(); };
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
    $('#save-rcp').onclick = async () => {
      if (!(SlurryLog.calc(e).solids > 0)) { toast('Enter the recipe lines first', true); return; }
      const name = (prompt('Name for the recipe:', e.recipe_name ? e.recipe_name + ' (iPad)' : (e.slurry_type || 'slurry') + ' recipe') || '').trim();
      if (!name) return;
      if (recipes().some(r => String(r.name).trim().toLowerCase() === name.toLowerCase())) { toast('A recipe with that name is already here', true); return; }
      MINE.push(SlurryLog.recipeFromEntry(e, name)); await setMeta('recipes', MINE);
      toast(`Recipe “${name}” saved on this iPad`);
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
      if (add) { e.ingredients.push(newIng(add.dataset.add)); save(); recipe.innerHTML = recipeHTML(); refreshCalc(); return; }
      const d = ev.target.closest('[data-del]');
      if (d) { const i = +d.closest('.ing').dataset.i; e.ingredients.splice(i, 1); save(); recipe.innerHTML = recipeHTML(); refreshCalc(); }
    });

    // ── procedure
    const steps = $('#steps');
    const redrawSteps = () => { steps.innerHTML = stepsHTML(); };
    steps.addEventListener('input', ev => {
      const row = ev.target.closest('.pstep'); if (!row) return; const s = e.steps[+row.dataset.i], k = ev.target.dataset.k; if (!k || k === 'done') return;
      s[k] = ev.target.value; save();
    });
    steps.addEventListener('change', ev => {
      const row = ev.target.closest('.pstep'); if (!row) return; const s = e.steps[+row.dataset.i], k = ev.target.dataset.k;
      if (k === 'done') { s.done = ev.target.checked; row.classList.toggle('done', s.done); save(); }
      else if (k === 'unit') { s.unit = ev.target.value; save(); }
    });
    steps.addEventListener('click', ev => {
      const d = ev.target.closest('[data-del]');
      if (d) { if (!confirm('Remove this step?')) return; e.steps.splice(+d.closest('.pstep').dataset.i, 1); save(); redrawSteps(); }
    });
    $('#add-step').onclick = () => { const last = e.steps[e.steps.length - 1]; e.steps.push(newStep({ unit: last ? last.unit : 'm/s' })); save(); redrawSteps(); };

    // ── viscosity
    const visc = $('#visc');
    visc.addEventListener('input', ev => { const tr = ev.target.closest('tr[data-i]'); if (!tr) return; e.visc_rows[+tr.dataset.i][ev.target.dataset.k] = ev.target.value; save(); refreshVisc(); });
    visc.addEventListener('click', ev => { const d = ev.target.closest('[data-del]'); if (!d) return; e.visc_rows.splice(+d.closest('tr').dataset.i, 1); save(); visc.innerHTML = viscHTML(); refreshVisc(); });
    $('#add-visc').onclick = () => { const last = e.visc_rows[e.visc_rows.length - 1]; e.visc_rows.push({ rotor: last ? last.rotor : '', rpm: '', cp: '', torque: '' }); save(); visc.innerHTML = viscHTML(); refreshVisc(); };

    // ── photos
    async function drawThumbs() {
      const ph = await photosOf(e.id);
      SHOTS.forEach(({ k: kind }) => {
        const box = $(`[data-thumbs="${kind}"]`); if (!box) return;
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

    refreshCalc(); refreshVisc(); refreshIdWarn(); drawThumbs();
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
          await reconcileInventory(list);
          if (stream) stream.getTracks().forEach(tr => tr.stop());
          toast(`Lot list updated: ${list.lots.length} lots, ${(list.rc || []).length} recipes`); location.hash = location.hash.startsWith('#/scan/inventory') ? '#/inventory' : '#/';
        } catch (err) { $('#scan-msg').textContent = 'Could not read the list (' + (err.message || err) + '). Try again.'; stop = false; got.clear(); raf = requestAnimationFrame(loop); }
      }
    };
    raf = requestAnimationFrame(loop);
  }

  /* ═════════════════════════ EXPORT ═══════════════════════════════════════ */
  function summaryLines(e) {
    upgrade(e);
    const c = SlurryLog.calc(e), L = [];
    L.push(`${e.slurry_id || '(no ID)'} · ${e.slurry_type || 'no type'} · ${e.slurry_date || ''}${e.operator ? ' · ' + e.operator : ''}`);
    if (e.recipe_name) L.push(`Recipe: ${e.recipe_name}${num(e.batch_g) ? ' at ' + fmtG(num(e.batch_g)) + ' g solids' : ''}`);
    L.push('');
    e.ingredients.forEach((ig, i) => {
      if (num(ig.grams) == null) return;
      L.push(`${(ROLE_L[ig.role] || ig.role).padEnd(20)} ${String(num(ig.grams)).padStart(9)} g ${c.ingPct[i] != null ? String(c.ingPct[i]).padStart(7) + ' %' : '         '}  ${ig.name || ''}${ig.lot ? ' lot ' + ig.lot : ''}`);
    });
    L.push(`Batch (solids) ${c.solids} g · solvent ${c.solvent} g · solid content ${c.solidContent == null ? '—' : c.solidContent + ' %'}`);
    const st = (e.steps || []).filter(s => s.name || s.speed !== '' || s.time !== '');
    if (st.length) {
      L.push('');
      st.forEach((s, i) => L.push(`${s.done ? '✓' : '○'} ${i + 1}. ${(s.name || '—').slice(0, 30)} · ${s.speed !== '' ? s.speed + ' ' + (s.unit || '') : '—'} · ${(s.time || '—') + ' min'}${s.sc !== '' && s.sc != null ? ' · ' + s.sc + ' %' : ''}`));
    }
    if (num(e.final_mass) != null) L.push(`Final mass ${num(e.final_mass)} g · yield ${c.yieldPct == null ? '—' : c.yieldPct + ' %'}`);
    const vs = (e.visc_rows || []).filter(r => num(r.cp) != null || num(r.torque) != null);
    if (vs.length) { L.push(''); vs.forEach(r => L.push(`${r.rotor ? 'Rotor ' + r.rotor + ' · ' : ''}${String(r.rpm).padStart(3)} RPM: ${num(r.cp) ?? '—'} cP · torque ${num(r.torque) ?? '—'} %`)); }
    if (num(e.visc_temp) != null) L.push(`Slurry temperature ${num(e.visc_temp)} °C`);
    if (e.notes) { L.push(''); String(e.notes).split(/\n/).slice(0, 6).forEach(l => L.push(l.slice(0, 80))); }
    L.push(''); L.push(`Photos: ${(e.photos || []).length} · exported ${new Date().toLocaleString()}`);
    return L;
  }
  /* What travels: the entry without iPad-only bookkeeping. The 1.0 fields
     (mixing_steps, visc at 60/75/100) are still written beside the new ones, so
     a tracker that has not been updated yet imports the entry as before. */
  function cardEntry(e) {
    upgrade(e);
    const steps = (e.steps || []).filter(s => s.name || s.speed !== '' || s.time !== '' || (s.adds || []).length);
    const rows = (e.visc_rows || []).filter(r => num(r.cp) != null || num(r.torque) != null)
      .map(r => ({ rotor: String(r.rotor || '').trim(), rpm: num(r.rpm) ?? '', cp: num(r.cp) ?? '', torque: num(r.torque) ?? '' }));
    // 1.0's three speeds: the last reading at each speed
    const at = rpm => rows.filter(r => r.rpm === rpm).pop() || { cp: '', torque: '' };
    return {
      v: 2, id: e.id, created: e.created, updated: e.updated,
      slurry_id: e.slurry_id, slurry_type: e.slurry_type, slurry_date: e.slurry_date, operator: e.operator,
      recipe_id: e.recipe_id || '', recipe_name: e.recipe_name || '', batch_g: num(e.batch_g) ?? '',
      ingredients: e.ingredients.filter(ig => num(ig.grams) != null).map(ig => ({ role: ig.role, rawmat_id: ig.rawmat_id || '', name: ig.name || '', lot: ig.lot || '', grams: num(ig.grams) })),
      steps: steps.map(s => ({ name: s.name || '', adds: (s.adds || []).map(a => ({ name: a.name || '', role: a.role || '', g: num(a.g) ?? '' })), speed: num(s.speed) ?? '', unit: s.unit || 'm/s',
        time: num(s.time) ?? '', actual_time: num(s.actual_time) ?? '', power: s.power || '', note: s.note || '', remark: s.remark || '', sc: num(s.sc) ?? '', done: !!s.done })),
      mixing_steps: steps.map(s => ({ machine: s.name || '', rpm: s.unit === 'rpm' ? (num(s.speed) ?? '') : '', time: num(s.actual_time) ?? num(s.time) ?? '' })),
      final_mass: num(e.final_mass) ?? '',
      visc_rows: rows, visc_temp: num(e.visc_temp) ?? '',
      visc: Object.fromEntries(SPEEDS.map(r => [r, { cp: at(r).cp, torque: at(r).torque }])),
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
      const idx = {};
      for (const p of ph) {
        idx[p.kind] = (idx[p.kind] || 0) + 1;
        onStep && onStep(`${e.slurry_id || 'slurry'}: ${SlurryLog.KIND_LABEL[p.kind] || p.kind} photo`);
        const im = await loadImage(p.blob);
        const cv = SlurryLog.photoWithStrip(im, im.naturalWidth, im.naturalHeight, { entryId: e.id, photoId: p.pid, kind: p.kind, slurryId: e.slurry_id, date: e.slurry_date, index: idx[p.kind] });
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
    MINE = (await meta('recipes')) || [];
    // every field drawn from here on gets autofill switched off before it can be focused
    new MutationObserver(ms => { for (const m of ms) for (const n of m.addedNodes) if (n.nodeType === 1) noAutofill(n); })
      .observe(document.body, { childList: true, subtree: true });
    noAutofill(document.body);
    window.addEventListener('hashchange', route);
    route();
  }
  start().catch(err => { $('#view').innerHTML = `<div class="note bad">Slurry Log could not start: ${esc(err.message || err)}</div>`; });
  window.SlurryLogApp = { _test: { blankEntry, cardEntry, summaryLines, buildFiles, storePhoto, put, get, getAll, photosOf, upgrade, entryFromRecipe, recipes, setMeta, meta,
    inventoryState, inventoryItems, reconcileInventory, setLots: v => { LOTS = v; }, setMine: v => { MINE = v; }, get mine() { return MINE; } } };
})();
