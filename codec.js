/* ═══════════════════════════════════════════════════════════════════════════
   SlurryLog codec — how the iPad's Slurry Log app and the tracker talk
   ───────────────────────────────────────────────────────────────────────────
   The iPad is not on the company network and never will be, so nothing goes
   over a network. Everything travels as PICTURES:

     iPad → PC   The iPad saves images to its camera roll. Plugged in by USB,
                 Windows can read the camera roll (DCIM) and nothing else, so
                 the data has to ride inside the images:
                   • each photo gets a white LABEL STRIP along its bottom edge,
                     with readable text and a block code naming its slurry entry
                     and what it shows (final slurry / grind gauge);
                   • each entry's values go on a DATA CARD image: a large block
                     code holding the whole entry, a readable summary, and the
                     same label strip saying "this is a card, N rows, CRC …".
                 The tracker's "Import from iPad" reads the strips, rebuilds the
                 entries, and files the photos with the strip trimmed off.

     PC → iPad   The lot list (raw-material lots + the next slurry number) is
                 shown on the PC screen as a cycling QR code and scanned with
                 the iPad camera. That direction is a real photograph of a
                 screen, so it uses QR (qrcode-generator on the PC, jsQR on the
                 iPad). This file only packs and unpacks the text.

   Why a block code and not QR for iPad → PC: the iPad DRAWS these images, so
   the PC reads pixels that were placed exactly, at positions both sides
   compute from the image width alone. A grid of black/white cells sampled at
   known centres needs no library, no detection, and survives a JPEG re-encode
   untouched. Every strip carries a CRC32, so an ordinary photo can never be
   mistaken for one of ours.

   THIS FILE IS SHARED. The tracker loads it from app/, and the iPad app's
   publish script copies it into the iPad site as codec.js. Change the format →
   bump FORMAT and keep reading the old one.
   ═══════════════════════════════════════════════════════════════════════════ */
(function (root) {
  'use strict';

  const FORMAT = 1;
  const MAGIC0 = 0x53, MAGIC1 = 0x4C;            // 'S','L'
  const T_PHOTO = 1, T_CARD = 2;
  /* index = the kind byte in the strip. New kinds are only ever APPENDED: an
     older tracker reads an unknown byte as kind '' (files it under Mixing,
     unlabelled) rather than refusing it, so this is not a FORMAT change — but
     publish the tracker before the iPad app. */
  /* 'extra' (7) is the iPad's Additional photos: any picture outside the six
     slots. It files under its own step, slurry-extra, which has no slot in
     slurry.js, so it never stands in for the final slurry or the grind gauge
     and never reaches the slide. */
  const KINDS = ['', 'final', 'grind', 'drymix', 'kneading', 'visc', 'temp', 'extra'];
  const KIND_LABEL = { final: 'Final slurry', grind: 'Grind gauge', drymix: 'Dry mix', kneading: 'Kneading', visc: 'Viscometer', temp: 'Slurry temperature', extra: 'Additional photo' };
  const KIND_STEP = { final: 'mixing', grind: 'slurry-qc', drymix: 'mixing', kneading: 'mixing', visc: 'slurry-qc', temp: 'slurry-qc', extra: 'slurry-extra' };   // tracker photo step

  /* ── Geometry. Everything is a fraction of the image WIDTH, so the reader
        finds the strip and its cells from W alone. ─────────────────────────── */
  const STRIP_FRAC = 0.16;                       // strip height = round(W * 0.16)
  const SG = { x0: 0.55, w: 0.42, cols: 48, rows: 12 };   // strip grid: 576 bits = 72 bytes
  const STRIP_BYTES = SG.cols * SG.rows / 8;
  const CARD_W = 1200;                           // cards are always drawn this wide
  const CG = { x0: 0.05, y0: 0.13, w: 0.90, cols: 120 };  // card grid, rows vary

  const stripH = W => Math.round(W * STRIP_FRAC);
  function stripGrid(W, H) {
    const cell = (SG.w * W) / SG.cols;
    const top = H - stripH(W);
    const gh = cell * SG.rows;
    return { x: SG.x0 * W, y: top + (stripH(W) - gh) / 2, cell, cols: SG.cols, rows: SG.rows };
  }
  function cardGrid(W, rows) {
    const cell = (CG.w * W) / CG.cols;
    return { x: CG.x0 * W, y: CG.y0 * W, cell, cols: CG.cols, rows };
  }

  /* ── Bytes ─────────────────────────────────────────────────────────────── */
  const CRC_T = (function () {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); t[n] = c >>> 0; }
    return t;
  })();
  function crc32(u8) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < u8.length; i++) c = CRC_T[(c ^ u8[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }
  const putU32 = (u8, o, v) => { u8[o] = v >>> 24; u8[o + 1] = (v >>> 16) & 255; u8[o + 2] = (v >>> 8) & 255; u8[o + 3] = v & 255; };
  const getU32 = (u8, o) => ((u8[o] << 24) >>> 0) + (u8[o + 1] << 16) + (u8[o + 2] << 8) + u8[o + 3];
  function hexToBytes(h, n) {
    const out = new Uint8Array(n); const s = String(h || '').replace(/[^0-9a-f]/gi, '');
    for (let i = 0; i < n; i++) out[i] = parseInt(s.substr(i * 2, 2) || '0', 16) || 0;
    return out;
  }
  const bytesToHex = u8 => Array.from(u8, b => b.toString(16).padStart(2, '0')).join('');
  function newId(nBytes) {
    const u = new Uint8Array(nBytes || 16);
    (root.crypto || {}).getRandomValues ? root.crypto.getRandomValues(u) : u.forEach((_, i) => { u[i] = Math.random() * 256 | 0; });
    return bytesToHex(u);
  }

  const hasCS = typeof root.CompressionStream === 'function' && typeof root.DecompressionStream === 'function';
  async function _pipe(u8, stream) {
    const r = new Blob([u8]).stream().pipeThrough(stream);
    return new Uint8Array(await new Response(r).arrayBuffer());
  }
  async function deflate(u8) { return hasCS ? { z: 1, data: await _pipe(u8, new CompressionStream('deflate-raw')) } : { z: 0, data: u8 }; }
  async function inflate(u8, z) {
    if (!z) return u8;
    if (!hasCS) throw new Error('this browser cannot decompress (no DecompressionStream)');
    return _pipe(u8, new DecompressionStream('deflate-raw'));
  }
  const utf8 = s => new TextEncoder().encode(s);
  const unutf8 = u8 => new TextDecoder().decode(u8);
  function b64(u8) { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); }
  function unb64(s) { const b = atob(s); const u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; }

  /* ── Strip header: 72 bytes ────────────────────────────────────────────────
       0-1  'SL'          2  FORMAT        3  type (1 photo, 2 card)
       4-19 entry id (16 bytes)
       20-27 photo id (8 bytes, photos)    28  kind (photos: 1 final, 2 grind)
       29   card: payload compressed?      30-31 card: grid rows
       32-35 card: payload length          36-39 card: payload CRC32
       40-67 reserved (0)                  68-71 CRC32 of bytes 0-67          */
  function packStrip(o) {
    const u = new Uint8Array(STRIP_BYTES);
    u[0] = MAGIC0; u[1] = MAGIC1; u[2] = FORMAT; u[3] = o.type;
    u.set(hexToBytes(o.entryId, 16), 4);
    if (o.type === T_PHOTO) { u.set(hexToBytes(o.photoId, 8), 20); u[28] = Math.max(0, KINDS.indexOf(o.kind)); }
    if (o.type === T_CARD) { u[29] = o.z ? 1 : 0; u[30] = (o.rows >>> 8) & 255; u[31] = o.rows & 255; putU32(u, 32, o.len); putU32(u, 36, o.crc); }
    putU32(u, 68, crc32(u.subarray(0, 68)));
    return u;
  }
  function unpackStrip(u) {
    if (!u || u.length < STRIP_BYTES || u[0] !== MAGIC0 || u[1] !== MAGIC1) return null;
    if (getU32(u, 68) !== crc32(u.subarray(0, 68))) return null;
    const o = { format: u[2], type: u[3], entryId: bytesToHex(u.subarray(4, 20)) };
    if (o.type === T_PHOTO) { o.photoId = bytesToHex(u.subarray(20, 28)); o.kind = KINDS[u[28]] || ''; }
    else if (o.type === T_CARD) { o.z = u[29]; o.rows = (u[30] << 8) | u[31]; o.len = getU32(u, 32); o.crc = getU32(u, 36); }
    else return null;
    return o;
  }

  /* ── Drawing and reading cells ─────────────────────────────────────────── */
  function drawCells(ctx, g, bytes) {
    ctx.fillStyle = '#fff'; ctx.fillRect(g.x - g.cell, g.y - g.cell, g.cols * g.cell + 2 * g.cell, g.rows * g.cell + 2 * g.cell);
    ctx.fillStyle = '#000';
    const nBits = g.cols * g.rows;
    for (let i = 0; i < nBits; i++) {
      const byte = bytes[i >> 3] || 0;
      if ((byte >> (7 - (i & 7))) & 1) {
        const c = i % g.cols, r = (i / g.cols) | 0;
        // whole-pixel rects with a hair of overlap: no anti-aliased seams
        const x0 = Math.floor(g.x + c * g.cell), y0 = Math.floor(g.y + r * g.cell);
        const x1 = Math.ceil(g.x + (c + 1) * g.cell), y1 = Math.ceil(g.y + (r + 1) * g.cell);
        ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
      }
    }
    // a thin frame one cell out, so a person can see where the code is
    ctx.strokeStyle = '#000'; ctx.lineWidth = Math.max(1, g.cell * 0.15);
    ctx.strokeRect(g.x - g.cell * 0.6, g.y - g.cell * 0.6, g.cols * g.cell + g.cell * 1.2, g.rows * g.cell + g.cell * 1.2);
  }
  // Read cells from ImageData that covers [ox, oy] … at scale s (image px → data px).
  function readCells(img, g, ox, oy, s, nBytes) {
    const out = new Uint8Array(nBytes);
    const W = img.width, d = img.data;
    const lum = (x, y) => { x = Math.max(0, Math.min(W - 1, x | 0)); y = Math.max(0, Math.min(img.height - 1, y | 0)); const k = (y * W + x) * 4; return d[k] * 0.299 + d[k + 1] * 0.587 + d[k + 2] * 0.114; };
    const nBits = Math.min(g.cols * g.rows, nBytes * 8);
    for (let i = 0; i < nBits; i++) {
      const c = i % g.cols, r = (i / g.cols) | 0;
      const cx = (g.x + (c + 0.5) * g.cell - ox) * s, cy = (g.y + (r + 0.5) * g.cell - oy) * s;
      const q = g.cell * s * 0.22;              // 3×3 samples in the cell's middle
      let sum = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) sum += lum(cx + dx * q, cy + dy * q);
      if (sum / 9 < 128) out[i >> 3] |= (1 << (7 - (i & 7)));
    }
    return out;
  }

  /* ── The label strip (iPad side) ───────────────────────────────────────── */
  function drawStrip(ctx, W, H, header, lines) {
    const sh = stripH(W), top = H - sh;
    ctx.fillStyle = '#fff'; ctx.fillRect(0, top, W, sh);
    ctx.fillStyle = '#000'; ctx.fillRect(0, top, W, Math.max(2, Math.round(W * 0.004)));
    const fs = W * 0.026;
    ctx.textBaseline = 'top';
    (lines || []).slice(0, 4).forEach((ln, i) => {
      ctx.font = (i === 0 ? '700 ' : '400 ') + Math.round(i === 0 ? fs * 1.25 : fs) + 'px -apple-system, "Segoe UI", Helvetica, Arial, sans-serif';
      ctx.fillStyle = i === 0 ? '#000' : '#333';
      const y = top + W * 0.018 + (i === 0 ? 0 : fs * 1.6 + (i - 1) * fs * 1.3);
      ctx.fillText(String(ln), W * 0.03, y, W * 0.5);
    });
    drawCells(ctx, stripGrid(W, H), packStrip(header));
  }

  /* A photo with its strip: the picture, then the strip below it. `src` is
     anything drawImage takes (an ImageBitmap from the camera). Returns a canvas. */
  function photoWithStrip(src, sw, sh, info) {
    const W = sw, H = sh + stripH(W);
    const cv = _canvas(W, H), ctx = cv.getContext('2d');
    ctx.drawImage(src, 0, 0, sw, sh);
    drawStrip(ctx, W, H, { type: T_PHOTO, entryId: info.entryId, photoId: info.photoId, kind: info.kind }, [
      (info.slurryId || 'Slurry (no ID yet)') + ' · ' + (KIND_LABEL[info.kind] || info.kind),
      (info.date || '') + (info.index ? '   photo ' + info.index : ''),
      'Slurry Log · keep this strip, the tracker reads it',
    ]);
    return cv;
  }

  /* The data card. `summary` is lines of readable text for people; the
     machine-readable copy is the grid. Returns a canvas. */
  async function cardCanvas(entry, summary) {
    const json = utf8(JSON.stringify(entry));
    const { z, data } = await deflate(json);
    const rows = Math.ceil(data.length * 8 / CG.cols);
    const W = CARD_W, g = cardGrid(W, rows);
    const lineH = 30, txtTop = g.y + rows * g.cell + 44;
    const lines = summary || [];
    const H = Math.ceil(txtTop + lines.length * lineH + 30 + stripH(W));
    const cv = _canvas(W, H), ctx = cv.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = '#000'; ctx.textBaseline = 'top';
    ctx.font = '700 44px -apple-system, "Segoe UI", Helvetica, Arial, sans-serif';
    ctx.fillText('Slurry Log · data card', W * 0.05, W * 0.035, W * 0.9);
    ctx.font = '400 26px -apple-system, "Segoe UI", Helvetica, Arial, sans-serif'; ctx.fillStyle = '#444';
    ctx.fillText((entry.slurry_id || 'no slurry ID') + ' — import with the tracker’s “Import from iPad”', W * 0.05, W * 0.035 + 58, W * 0.9);
    drawCells(ctx, g, data);
    ctx.fillStyle = '#111'; ctx.font = '400 24px "SF Mono", Menlo, Consolas, monospace';
    lines.forEach((ln, i) => ctx.fillText(String(ln), W * 0.05, txtTop + i * lineH, W * 0.9));
    drawStrip(ctx, W, H, { type: T_CARD, entryId: entry.id, z, rows, len: data.length, crc: crc32(data) }, [
      (entry.slurry_id || 'Slurry (no ID yet)') + ' · data card',
      'Slurry Log format ' + FORMAT + ' · ' + data.length + ' bytes',
      'Do not edit or crop this image',
    ]);
    return cv;
  }

  function _canvas(W, H) {
    if (typeof root.OffscreenCanvas === 'function' && !root.document) return new OffscreenCanvas(W, H);
    const c = root.document.createElement('canvas'); c.width = W; c.height = H; return c;
  }

  /* ── Reading (PC side) ─────────────────────────────────────────────────────
     readImage(file) → null for anything that is not ours, else
       { type:'photo', entryId, photoId, kind, file, cropped() }  or
       { type:'card', entryId, entry }                                          */
  async function readImage(file) {
    let bmp;
    try { bmp = await createImageBitmap(file); } catch (e) { return null; }
    try {
      const W = bmp.width, H = bmp.height, sh = stripH(W);
      if (W < 300 || H < sh * 1.3) return null;
      // the strip, scaled to ~1200 wide: plenty of pixels per cell, fast
      const s = Math.min(1, 1200 / W);
      const cw = Math.round(W * s), ch = Math.max(1, Math.round(sh * s));
      const cv = _canvas(cw, ch), ctx = cv.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(bmp, 0, H - sh, W, sh, 0, 0, cw, ch);
      const hdr = unpackStrip(readCells(ctx.getImageData(0, 0, cw, ch), stripGrid(W, H), 0, H - sh, s, STRIP_BYTES));
      if (!hdr) return null;
      if (hdr.format > FORMAT) return { type: 'unknown', format: hdr.format, entryId: hdr.entryId };
      if (hdr.type === T_PHOTO) {
        return { type: 'photo', entryId: hdr.entryId, photoId: hdr.photoId, kind: hdr.kind, width: W, height: H - sh,
          cropped: () => cropAboveStrip(file, W, H) };
      }
      // card: read its grid at full resolution
      const g = cardGrid(W, hdr.rows);
      const gy0 = Math.floor(g.y), gh = Math.ceil(hdr.rows * g.cell) + 2;
      const c2 = _canvas(W, gh), x2 = c2.getContext('2d', { willReadFrequently: true });
      x2.drawImage(bmp, 0, gy0, W, gh, 0, 0, W, gh);
      const data = readCells(x2.getImageData(0, 0, W, gh), g, 0, gy0, 1, hdr.len);
      if (crc32(data) !== hdr.crc) return { type: 'bad', entryId: hdr.entryId, reason: 'data card is damaged (checksum)' };
      const entry = JSON.parse(unutf8(await inflate(data, hdr.z)));
      return { type: 'card', entryId: hdr.entryId, entry };
    } finally { try { bmp.close(); } catch (e) {} }
  }
  async function cropAboveStrip(file, W, H) {
    const bmp = await createImageBitmap(file);
    try {
      const h = H - stripH(W);
      const cv = _canvas(W, h); cv.getContext('2d').drawImage(bmp, 0, 0, W, h, 0, 0, W, h);
      return await canvasBlob(cv, 'image/jpeg', 0.92);
    } finally { try { bmp.close(); } catch (e) {} }
  }
  function canvasBlob(cv, type, q) {
    if (cv.convertToBlob) return cv.convertToBlob({ type, quality: q });
    return new Promise((res, rej) => cv.toBlob(b => b ? res(b) : rej(new Error('could not encode image')), type, q));
  }

  /* ── PC → iPad: the lot list as cycling QR parts ───────────────────────────
     Each part: "SLL1|<set>|<i>|<n>|<chunk>"; the chunks join to base64 of the
     deflated JSON. `set` changes every time, so parts of an old list never mix in. */
  const LOT_PREFIX = 'SLL1';
  async function lotListParts(obj, chunk) {
    const { z, data } = await deflate(utf8(JSON.stringify(obj)));
    const text = (z ? 'z' : 'r') + b64(data);
    const size = chunk || 480, n = Math.max(1, Math.ceil(text.length / size)), set = newId(3);
    const parts = [];
    for (let i = 0; i < n; i++) parts.push([LOT_PREFIX, set, i + 1, n, text.slice(i * size, (i + 1) * size)].join('|'));
    return parts;
  }
  function parseLotPart(s) {
    const m = /^SLL1\|([0-9a-f]{6})\|(\d+)\|(\d+)\|(.*)$/.exec(String(s || ''));
    return m ? { set: m[1], i: +m[2], n: +m[3], chunk: m[4] } : null;
  }
  async function joinLotParts(parts) {     // parts: array of parsed parts, all of one set
    const text = parts.slice().sort((a, b) => a.i - b.i).map(p => p.chunk).join('');
    const data = unb64(text.slice(1));
    return JSON.parse(unutf8(await inflate(data, text[0] === 'z' ? 1 : 0)));
  }

  /* ── Slurry maths — one definition for both sides ──────────────────────────
     Solids = every non-solvent ingredient. Solid content = solids ÷ (solids +
     solvent). Yield = final massed amount ÷ (solids + solvent).                 */
  const _n = v => { const x = parseFloat(v); return isFinite(x) ? x : null; };
  function calc(entry) {
    const ings = (entry && entry.ingredients) || [];
    const by = { active: 0, carbon: 0, se: 0, binder: 0, solvent: 0 };
    ings.forEach(ig => { const g = _n(ig && ig.grams); if (g != null && g > 0 && by[ig.role] != null) by[ig.role] += g; });
    const solids = by.active + by.carbon + by.se + by.binder, solvent = by.solvent, total = solids + solvent;
    const pct = g => solids > 0 ? +(g / solids * 100).toFixed(2) : null;
    const fm = _n(entry && entry.final_mass);
    return {
      solids: +solids.toFixed(3), solvent: +solvent.toFixed(3), total: +total.toFixed(3),
      ratio: { active: pct(by.active), carbon: pct(by.carbon), se: pct(by.se), binder: pct(by.binder) },
      ingPct: ings.map(ig => { const g = _n(ig && ig.grams); return (ig && ig.role !== 'solvent' && g != null && solids > 0) ? +(g / solids * 100).toFixed(2) : null; }),
      solidContent: total > 0 && solids > 0 ? +(solids / total * 100).toFixed(2) : null,
      yieldPct: fm != null && total > 0 ? +(fm / total * 100).toFixed(2) : null,
    };
  }

  /* ── Recipes — the same maths as the tracker's slurryrecipe.js ─────────────
     The lot list carries recipes compactly (slurryrecipe.js compact()):
       [id, name, type, basis_g, machine,
        [[key, role, name, label, pct, sol_pct], …],
        [[step name, [[key, g], …], speed, unit, time, power, note], …]]
     expand() turns that back into { id, name, …, materials, steps }. A recipe
     saved on the iPad is kept in the full shape and passes through untouched. */
  function recipeExpand(c) {
    if (!Array.isArray(c)) return c;
    return {
      id: c[0], name: c[1], type: c[2], basis_g: c[3], machine: c[4],
      materials: (c[5] || []).map(m => ({ k: m[0], role: m[1], name: m[2], label: m[3], pct: m[4], sol_pct: m[5] })),
      steps: (c[6] || []).map(s => ({ name: s[0], adds: (s[1] || []).map(a => ({ k: a[0], g: a[1] })), speed: s[2], unit: s[3], time: s[4], power: s[5], note: s[6] })),
    };
  }
  const _solidFrac = m => { if (!m || m.role === 'solvent') return 0; const s = _n(m.sol_pct); return (s != null && s > 0 && s < 100) ? s / 100 : 1; };
  const _factor = (r, batch) => { const b = _n(r && r.basis_g); return b > 0 && _n(batch) > 0 ? _n(batch) / b : 1; };
  // the steps at a batch: additions scaled, solid content after each step
  function recipeSteps(r, batch) {
    const k = _factor(r, batch), mats = r.materials || [];
    let solids = 0, total = 0;
    return (r.steps || []).map(st => {
      const adds = (st.adds || []).map(a => {
        const m = mats.find(x => x.k === a.k), g = (_n(a.g) || 0) * k, f = _solidFrac(m);
        solids += g * f; total += g;
        const nm = m ? (m.name || m.role) : '?';
        return { k: a.k, role: m ? m.role : '', name: f > 0 && f < 1 ? `${nm} solution (${_n(m.sol_pct)} wt%)` : nm, g: +g.toFixed(3) };
      });
      return { name: st.name || '', adds, speed: _n(st.speed) != null ? _n(st.speed) : '', unit: st.unit || 'm/s', time: _n(st.time) != null ? _n(st.time) : '',
        power: st.power || '', note: st.note || '', sc: total > 0 ? +(solids / total * 100).toFixed(2) : '' };
    });
  }
  // the ingredient lines at a batch: a solution's solid on its own line, its solvent with the solvent
  function recipeIngredients(r, batch) {
    batch = _n(batch) || _n(r.basis_g) || 0;
    const k = _factor(r, batch), mats = r.materials || [], out = [];
    const added = key => (r.steps || []).reduce((a, st) => a + (st.adds || []).filter(x => x.k === key).reduce((b, x) => b + (_n(x.g) || 0) * k, 0), 0);
    let solSolvent = 0;
    const order = { active: 0, carbon: 1, se: 2, binder: 3, solvent: 4 };
    mats.slice().sort((a, b) => (order[a.role] ?? 9) - (order[b.role] ?? 9)).forEach(m => {
      if (m.role === 'solvent') { const g = added(m.k); if (g > 0) out.push({ role: 'solvent', name: m.name || '', grams: +g.toFixed(3) }); return; }
      const solid = (_n(m.pct) || 0) / 100 * batch, f = _solidFrac(m);
      if (solid > 0) out.push({ role: m.role, name: m.name || '', grams: +solid.toFixed(3) });
      if (f < 1) solSolvent += (added(m.k) || solid / f) * (1 - f);
    });
    if (solSolvent > 0.0005) {
      const sv = out.find(x => x.role === 'solvent');
      if (sv) sv.grams = +(sv.grams + solSolvent).toFixed(3); else out.push({ role: 'solvent', name: 'Solvent (in binder solution)', grams: +solSolvent.toFixed(3) });
    }
    return out;
  }
  /* An entry → a recipe (the iPad's "Save as recipe"): each solid's share of
     the solids becomes its wt %, the steps' additions are rescaled to the
     solids batch as basis. */
  function recipeFromEntry(e, name) {
    const ings = (e.ingredients || []).filter(x => _n(x.grams) > 0);
    const solids = ings.filter(x => x.role !== 'solvent').reduce((a, x) => a + _n(x.grams), 0);
    const mats = [], keyOf = {};
    ings.forEach(x => {
      const nm = String(x.name || '').trim(), id = x.role + '|' + nm.toLowerCase();
      if (keyOf[id]) { const m = mats.find(y => y.k === keyOf[id]); if (m && x.role !== 'solvent') m._g += _n(x.grams); return; }
      const k = 'm' + (mats.length + 1); keyOf[id] = k;
      mats.push({ k, role: x.role, name: nm, label: '', pct: '', sol_pct: '', _g: x.role === 'solvent' ? 0 : _n(x.grams) });
    });
    mats.forEach(m => { if (m.role !== 'solvent' && solids > 0) m.pct = +(m._g / solids * 100).toFixed(3); delete m._g; });
    const byName = n => { const nm = String(n || '').toLowerCase().replace(/ solution \(.*\)$/, ''); return mats.find(m => m.name.toLowerCase() === nm); };
    // a material the steps add "… solution (8 wt%)" was weighed in as a solution:
    // keep its strength, or the solution's solvent drops out of the recipe
    (e.steps || []).forEach(st => (st.adds || []).forEach(a => {
      const m = / solution \((\d+(?:\.\d+)?) wt%\)$/i.exec(String(a.name || '')), mat = m && byName(a.name);
      if (mat && mat.role !== 'solvent') mat.sol_pct = +m[1];
    }));
    const steps = (e.steps || []).map(st => ({
      name: st.name || '', speed: st.speed, unit: st.unit || 'm/s', time: _n(st.actual_time) != null ? _n(st.actual_time) : st.time, power: st.power || '', note: st.note || '',
      adds: (st.adds || []).map(a => { const m = byName(a.name); return m ? { k: m.k, g: _n(a.g) } : null; }).filter(Boolean),
    }));
    return { id: 'ipad_' + newId(6), name: name || '', type: e.slurry_type || '', basis_g: +solids.toFixed(3), machine: '', materials: mats, steps, local: true, created: new Date().toISOString() };
  }

  root.SlurryLog = {
    FORMAT, KINDS, KIND_LABEL, KIND_STEP, STRIP_FRAC, CARD_W,
    crc32, newId, stripH,
    photoWithStrip, cardCanvas, canvasBlob, readImage,
    lotListParts, parseLotPart, joinLotParts,
    calc, recipeExpand, recipeSteps, recipeIngredients, recipeFromEntry,
    _test: { packStrip, unpackStrip, readCells, stripGrid, cardGrid, deflate, inflate },
  };
})(typeof window !== 'undefined' ? window : self);
