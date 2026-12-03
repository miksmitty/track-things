// Grid: a spreadsheet-style data grid for plain HTML pages. No framework, no build step.
//
//   const grid = Grid.create({ columns, rows, ui, onChange, ... });
//   container.append(grid.el);
//
// The grid owns everything that makes a table feel like a spreadsheet: sort and filter per column (Excel-style value
// checklist), search across columns, filter chips, row tick boxes with a bulk delete, cell navigation with the keyboard,
// block selection, copy / cut / paste as tab-separated text, a fill handle, undo / redo history, column drag to reorder,
// drag to resize, show / hide columns, saved views, totals and an expandable detail row (used for nested grids).
//
// The host app owns the data and its meaning: it passes the rows (mutated in place), the column definitions, and is
// told through callbacks when something changed (`onChange`) or when the table has to be built again (`onStructure`).
// Column types are adapters (see `Grid.types`): text, number, date, checkbox and choice are built in; an app registers
// its own with `types: { person: {...} }` in the options or `Grid.registerType(name, adapter)`.
//
// Styling lives in grid.css. Dialogs come from `ask`, `askText` and `toast` in the options (falling back to window.ask /
// askText / toast if the page defines them, then to confirm / prompt / alert).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Grid = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ---------------------------------------------------------------------------------------------------------------
  // small helpers
  // ---------------------------------------------------------------------------------------------------------------
  const el = (tag, props = {}, ...kids) => {
    const e = Object.assign(document.createElement(tag), props);
    kids.forEach(k => e.append(k));
    return e;
  };
  const svg = (d, extra = '') => { const s = el('span'); s.innerHTML = `<svg viewBox="0 0 24 24" ${extra}><path d="${d}"/></svg>`; return s.firstChild; };
  const plainText = html => String(html ?? '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
  // Multi-value cells are arrays in memory and 'a|b' strings when they come in from CSV.
  const multiVals = v => Array.isArray(v) ? v : v === '' || v == null ? [] : String(v).split('|').map(x => x.trim()).filter(Boolean);
  const isBlank = v => v == null || v === '' || v === false || (Array.isArray(v) && !v.length);
  const copyVal = v => Array.isArray(v) ? v.slice() : v;

  // Dialogs: the host's in-page ones when it has them (native confirm() is blocked in some embedded browsers).
  const dialogs = {
    ask: (msg, ok, o) => typeof window.ask === 'function' ? window.ask(msg, ok, o) : Promise.resolve(window.confirm(msg)),
    askText: (msg, o = {}) => typeof window.askText === 'function' ? window.askText(msg, o) : Promise.resolve((v => v == null ? null : v.trim())(window.prompt(msg, o.value || ''))),
    toast: (msg, bad) => typeof window.toast === 'function' ? window.toast(msg, bad) : (bad ? console.warn(msg) : console.log(msg)),
  };

  // ---------------------------------------------------------------------------------------------------------------
  // dates: stored as ISO yyyy-mm-dd; `column.format` only changes how a date is shown and typed
  // ---------------------------------------------------------------------------------------------------------------
  const DATE_FORMATS = { native: 'Browser default (date picker)', dmy: '31/12/2026', mdy: '12/31/2026', ymd: '2026-12-31', dmmmy: '31 Dec 2026', long: '31 December 2026' };
  const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const dateFormat = c => DATE_FORMATS[c.format] ? c.format : 'native';
  function fmtDate(iso, fmt) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || '');
    if (!m) return iso || '';
    const [, y, mo, d] = m, mon = MONTHS[Number(mo) - 1] || mo;
    switch (fmt) {
      case 'dmy': return d + '/' + mo + '/' + y;
      case 'mdy': return mo + '/' + d + '/' + y;
      case 'dmmmy': return Number(d) + ' ' + mon.slice(0, 3) + ' ' + y;
      case 'long': return Number(d) + ' ' + mon + ' ' + y;
      case 'native': return new Date(+y, +mo - 1, +d).toLocaleDateString();
      default: return iso;
    }
  }
  // Turn what someone typed back into ISO, or '' when it is not a date. Separators are lenient; 2-digit years mean 20xx.
  function parseDate(text, fmt) {
    const t = String(text || '').trim();
    if (!t) return '';
    const pad = n => String(n).padStart(2, '0');
    const valid = (y, m, d) => { const dt = new Date(Date.UTC(y, m - 1, d)); return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d ? y + '-' + pad(m) + '-' + pad(d) : ''; };
    let m;
    if ((m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(t))) return valid(+m[1], +m[2], +m[3]);
    const named = /^(\d{1,2})\s+([a-z]+)\.?\s+(\d{2,4})$/i.exec(t) || (m = /^([a-z]+)\.?\s+(\d{1,2}),?\s+(\d{2,4})$/i.exec(t)) && [m[0], m[2], m[1], m[3]];
    if ((m = named)) {
      const mi = MONTHS.findIndex(n => n.toLowerCase().startsWith(m[2].toLowerCase().slice(0, 3)));
      if (mi < 0) return '';
      const y = m[3].length <= 2 ? 2000 + +m[3] : +m[3];
      return valid(y, mi + 1, +m[1]);
    }
    if ((m = /^(\d{1,2})[\/.\-\s](\d{1,2})[\/.\-\s](\d{2,4})$/.exec(t))) {
      const y = m[3].length <= 2 ? 2000 + +m[3] : +m[3];
      return fmt === 'mdy' ? valid(y, +m[1], +m[2]) : valid(y, +m[2], +m[1]);
    }
    return '';
  }

  // ---------------------------------------------------------------------------------------------------------------
  // column types
  // ---------------------------------------------------------------------------------------------------------------
  // An adapter describes one column type. Every member is optional; `base` below supplies the defaults.
  //   cell(row, c, ctx)        build the <td>. ctx: { save, redraw, el, svg, menu, tone, grid }
  //   kind(c)                  how the keyboard treats the cell: 'text' | 'check' | 'select' | 'menu' | 'button'
  //   multi(c)                 true when the cell holds several values (an array)
  //   shown(c, v)              what the cell displays, for sorting / filtering / searching (a lookup shows a label, not an id)
  //   keys(c, v)               filter keys for a value (a multi-value cell gives one per value)
  //   compare(a, b, c)         sort order of two shown values
  //   searchText(c, v)         text the search box matches against
  //   text(c, v)               what the cell copies as (tab-separated text)
  //   fromText(c, text, ctx)   the value a pasted string means; undefined when it cannot be one
  //   pasteExact(src, c)       true when a copy from column `src` of this page should paste its stored value, not its text
  //   blank(c)                 the empty value for a new row
  //   filterLabel(c, key)      how a filter key is shown in the menu
  //   width(c)                 default column width in px
  //   aggs(c)                  totals offered for this type (keys of AGG_LABELS)
  //   sortLabels(c)            the two sort menu entries
  //   title                    label for the type in the columns menu
  // href for a url cell: trims, adds https:// when there is no scheme, and refuses anything that is not http(s) or mailto.
  const urlHref = v => {
    let t = String(v ?? '').trim();
    if (!t) return '';
    if (!/^[a-z][a-z0-9+.-]*:/i.test(t)) t = 'https://' + t;
    return /^(https?:|mailto:)/i.test(t) ? t : '';
  };
  const base = {
    kind: () => 'text',
    multi: () => false,
    shown: (c, v) => v,
    keys(c, v) { v = this.shown(c, v); return this.multi(c) ? (multiVals(v).length ? multiVals(v) : ['']) : [String(v ?? '')]; },
    compare: (a, b) => {
      if (Array.isArray(a) || Array.isArray(b)) { a = multiVals(a).join(', '); b = multiVals(b).join(', '); }
      return String(a ?? '').localeCompare(String(b ?? ''), undefined, { numeric: true });
    },
    searchText(c, v) { v = this.shown(c, v); return this.multi(c) ? multiVals(v).join(' ') : String(v ?? ''); },
    text(c, v) { return this.multi(c) || Array.isArray(v) ? multiVals(v).join(', ') : String(v ?? ''); },
    fromText: (c, t) => t,
    pasteExact: () => false,
    blank(c) { return this.multi(c) ? [] : ''; },
    filterLabel: (c, k) => k,
    width: () => 150,
    aggs: () => ['count', 'pivot', 'distinct'],
    sortLabels: () => ['A → Z', 'Z → A'],
    title: 'Text',
  };
  const textInput = (row, c, ctx, inp) => {
    const td = el('td');
    inp.onchange = () => { row[c.key] = inp.type === 'number' && inp.value !== '' ? Number(inp.value) : inp.value; ctx.save(); ctx.redraw(); };
    td.append(inp);
    return td;
  };
  const types = {
    text: {
      ...base,
      cell: (row, c, ctx) => textInput(row, c, ctx, el('input', { type: 'text', value: row[c.key] ?? '' })),
    },
    number: {
      ...base,
      title: 'Number',
      cell(row, c, ctx) { const td = textInput(row, c, ctx, el('input', { type: 'number', value: row[c.key] ?? '' })); td.className = 'num'; return td; },
      compare: (a, b) => (parseFloat(a) || 0) - (parseFloat(b) || 0),
      fromText: (c, t) => { const n = Number(/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(t) ? t.replace(/,/g, '') : t); return Number.isFinite(n) ? n : undefined; },
      width: () => 90,
      aggs: () => ['count', 'pivot', 'distinct', 'sum', 'avg', 'min', 'max'],
      sortLabels: () => ['Smallest → largest', 'Largest → smallest'],
    },
    date: {
      ...base,
      title: 'Date',
      cell(row, c, ctx) {
        const fmt = dateFormat(c);
        if (fmt === 'native') {
          const inp = el('input', { type: 'date', value: row[c.key] ?? '' });
          const td = textInput(row, c, ctx, inp);
          td.className = 'datecell';
          const blank = () => inp.classList.toggle('blank', !inp.value);
          blank(); inp.addEventListener('input', blank);
          return td;
        }
        const td = el('td', { className: 'datecell fmt' });
        const inp = el('input', { type: 'text', value: fmtDate(row[c.key], fmt), placeholder: DATE_FORMATS[fmt], spellcheck: false });
        inp.onchange = () => {
          if (!inp.value.trim()) { row[c.key] = ''; ctx.save(); ctx.redraw(); return; }
          const iso = parseDate(inp.value, fmt);
          if (!iso) { inp.value = fmtDate(row[c.key], fmt); inp.animate([{ background: 'var(--red-soft)' }, {}], 500); return; }   // not a date: keep the old value
          row[c.key] = iso; ctx.save(); ctx.redraw();
        };
        const native = el('input', { type: 'date', tabIndex: -1 });
        native.onchange = () => { row[c.key] = native.value; ctx.save(); ctx.redraw(); };
        const pick = el('button', { type: 'button', className: 'pick', title: 'Pick a date', onclick: e => { e.stopPropagation(); native.value = row[c.key] || ''; try { native.showPicker(); } catch { native.style.pointerEvents = 'auto'; native.focus(); native.click(); } } },
          svg('M8 2v4M16 2v4M3 10h18M5 4h14a2 2 0 012 2v14a2 2 0 01-2 2H5a2 2 0 01-2-2V6a2 2 0 012-2z'), native);
        td.append(inp, pick);
        return td;
      },
      text: (c, v) => dateFormat(c) === 'native' ? String(v || '') : fmtDate(v, dateFormat(c)),
      fromText: (c, t) => parseDate(t, dateFormat(c)) || undefined,
      filterLabel: (c, k) => fmtDate(k, dateFormat(c)),
      width: () => 150,
      aggs: () => ['count', 'pivot', 'min', 'max'],
      sortLabels: () => ['Oldest → newest', 'Newest → oldest'],
    },
    checkbox: {
      ...base,
      title: 'Yes / no',
      kind: () => 'check',
      cell(row, c, ctx) {
        const td = el('td', { className: 'chk' });
        const inp = el('input', { type: 'checkbox', checked: !!row[c.key] });
        inp.onchange = () => { row[c.key] = inp.checked; ctx.save(); ctx.redraw(); };
        td.append(inp);
        return td;
      },
      keys: (c, v) => [v ? 'Yes' : 'No'],
      compare: (a, b) => (a ? 1 : 0) - (b ? 1 : 0),
      searchText: (c, v) => v ? 'Yes' : 'No',
      text: (c, v) => v ? 'TRUE' : 'FALSE',
      fromText: (c, t) => /^(true|yes|y|1|x|✓|checked|done)$/i.test(t) ? true : /^(false|no|n|0)$/i.test(t) ? false : undefined,
      blank: () => false,
      width: () => 70,
      aggs: () => ['count', 'pivot'],
    },
    choice: {
      ...base,
      title: 'Choice',
      multi: c => !!c.multi,
      kind: c => c.multi ? 'menu' : 'select',
      cell(row, c, ctx) {
        const options = (c.options || []).filter(Boolean);
        if (!c.multi) {
          const td = el('td', { className: 'choice' });
          const sel = el('select');
          sel.append(el('option', { value: '', textContent: '—' }));
          const cur = Array.isArray(row[c.key]) ? row[c.key].join(', ') : String(row[c.key] ?? '');   // a column switched from multi keeps its old values visible
          if (cur && !options.includes(cur)) sel.append(el('option', { value: cur, textContent: cur }));
          options.forEach(o => sel.append(el('option', { value: o, textContent: o })));
          sel.value = cur;
          td.dataset.tone = sel.value ? ctx.tone(c, sel.value) || '' : '';
          sel.classList.toggle('blank', !sel.value);
          sel.onchange = () => { row[c.key] = sel.value; ctx.save(); ctx.redraw(); };
          td.append(sel);
          return td;
        }
        const td = el('td', { className: 'multi', title: 'Click to choose' });
        const pills = el('div', { className: 'pills' });
        const paint = () => {
          pills.replaceChildren();
          multiVals(row[c.key]).forEach(v => { const p = el('span', { className: 'pill', textContent: v }); p.dataset.tone = ctx.tone(c, v) || ''; pills.append(p); });
          pills.append(el('span', { className: 'add', textContent: '+' }));
        };
        paint();
        td.append(pills);
        td.onclick = () => {
          const chosen = new Set(multiVals(row[c.key]));
          const all = [...new Set([...options, ...chosen])];
          const list = el('div', { className: 'vals' });
          let dirty = false;
          all.forEach(o => {
            const cb = el('input', { type: 'checkbox', checked: chosen.has(o) });
            cb.onchange = () => { cb.checked ? chosen.add(o) : chosen.delete(o); row[c.key] = all.filter(x => chosen.has(x)); ctx.save(); paint(); dirty = true; };
            list.append(el('label', { className: 'vrow' }, cb, el('span', { textContent: o })));
          });
          if (!all.length) list.append(el('div', { className: 'aggrow', textContent: 'No options yet.' }));
          const m = ctx.menu.open(td, { onClose: () => { td.classList.remove('editing'); if (dirty) ctx.redraw(); } });
          m.append(list, el('div', { className: 'mbtns' }, el('button', { type: 'button', className: 'primary', textContent: 'Done', onclick: ctx.menu.close })));
          td.classList.add('editing');
          ctx.menu.place(m, td);
        };
        return td;
      },
      fromText(c, t) {
        const options = (c.options || []).filter(Boolean);
        const among = x => options.find(o => o.toLowerCase() === x.trim().toLowerCase());
        if (!c.multi) return among(t);
        const hits = t.split(/[,;|]/).map(among).filter(Boolean);
        return hits.length ? options.filter(o => hits.includes(o)) : undefined;
      },
      width: () => 130,
      aggs: () => ['count', 'distinct'],
    },
    // A web address: typed like text, with a button that opens it in a new tab. "example.com" opens as https://example.com.
    url: {
      ...base,
      title: 'Link',
      cell(row, c, ctx) {
        const td = textInput(row, c, ctx, el('input', { type: 'text', value: row[c.key] ?? '', placeholder: 'https://', spellcheck: false, inputMode: 'url' }));
        td.className = 'urlcell';
        const inp = td.firstChild;
        // c.open: 'tab' (default) | 'window' | 'same'
        const mode = c.open === 'window' || c.open === 'same' ? c.open : 'tab';
        const open = el('a', { className: 'pick', target: mode === 'same' ? '_self' : '_blank', rel: 'noopener noreferrer', title: 'Open link', onclick: e => {
          e.stopPropagation();
          if (mode !== 'window' || !open.href) return;
          e.preventDefault();
          const w = Math.min(1200, screen.availWidth - 80), h = Math.min(900, screen.availHeight - 80);
          window.open(open.href, '_blank', 'popup,noopener,noreferrer,width=' + w + ',height=' + h + ',left=' + Math.round((screen.availWidth - w) / 2) + ',top=' + Math.round((screen.availHeight - h) / 2));
        } }, svg('M14 4h6v6M20 4l-9 9M19 14v5a1 1 0 01-1 1H5a1 1 0 01-1-1V6a1 1 0 011-1h5'));
        const sync = () => { const h = urlHref(inp.value); open.href = h || ''; open.classList.toggle('blank', !h); };
        sync(); inp.addEventListener('input', sync);
        td.append(open);
        return td;
      },
      fromText: (c, t) => t.trim(),
      width: () => 200,
      aggs: () => ['count', 'distinct'],
    },
  };
  const registerType = (name, adapter) => (types[name] = { ...base, title: name[0].toUpperCase() + name.slice(1), ...adapter });
  const typeOf = (c, extra) => (extra && extra[c.type]) || types[c.type] || types.text;

  // ---------------------------------------------------------------------------------------------------------------
  // sorting, filtering, totals (also useful to the host for summaries built outside the grid)
  // ---------------------------------------------------------------------------------------------------------------
  const compare = (a, b, type) => (types[type] || base).compare(a, b);
  const AGG_LABELS = { count: 'Count', distinct: 'Distinct', sum: 'Sum', avg: 'Average', min: 'Min', max: 'Max', pivot: 'Count by value' };
  const fmtNum = n => Number.isInteger(n) ? n.toLocaleString() : n.toLocaleString(undefined, { maximumFractionDigits: 2 });
  function aggregate(c, list, extra) {
    const T = typeOf(c, extra);
    const vals = T.multi(c) ? list.flatMap(r => multiVals(r[c.key])) : list.map(r => r[c.key]);
    const filled = c.type === 'checkbox' ? vals.filter(Boolean) : vals.filter(v => v !== '' && v != null);
    if (c.agg === 'count' || c.agg === 'pivot') return filled.length;
    if (c.agg === 'distinct') return new Set(filled).size;
    if (c.type === 'date') {
      if (!filled.length) return '';
      const sorted = filled.slice().sort();
      return fmtDate(c.agg === 'min' ? sorted[0] : sorted[sorted.length - 1], dateFormat(c));
    }
    const nums = filled.map(Number).filter(isFinite);
    if (!nums.length) return '';
    const sum = nums.reduce((a, b) => a + b, 0);
    return fmtNum({ sum, avg: sum / nums.length, min: Math.min(...nums), max: Math.max(...nums) }[c.agg]);
  }
  const keysOf = (c, v, extra) => typeOf(c, extra).keys(c, v);
  // Does a row pass the grid's search box and every column filter? ui = { search, vals: { [key]: Set } }
  function matches(row, cols, ui, extra) {
    if (ui.search) {
      const q = ui.search.toLowerCase();
      if (!cols.some(c => typeOf(c, extra).searchText(c, row[c.key]).toLowerCase().includes(q))) return false;
    }
    return cols.every(c => { const set = ui.vals[c.key]; return !set || keysOf(c, row[c.key], extra).some(k => set.has(k)); });
  }

  // ---------------------------------------------------------------------------------------------------------------
  // column layout: order and hidden columns. The host keeps `layout = { order: [], hidden: [] }` and is told when it changes.
  // ---------------------------------------------------------------------------------------------------------------
  function orderedCols(cols, L) {
    const out = (L.order || []).map(k => cols.find(c => c.key === k)).filter(Boolean);
    cols.forEach((c, i) => { if (!out.includes(c)) out.splice(Math.min(i, out.length), 0, c); });
    return out;
  }
  const isHidden = (L, c) => (L.hidden || []).includes(c.key);
  const visibleCols = (cols, L) => orderedCols(cols, L).filter(c => !isHidden(L, c));

  // ---------------------------------------------------------------------------------------------------------------
  // pop-up menus (one open at a time, anchored to an element, closed by a click outside or Escape)
  // ---------------------------------------------------------------------------------------------------------------
  let menuEl = null, menuOnClose = null;
  function placeMenu(m, anchor) {
    const r = anchor.getBoundingClientRect();
    m.style.maxHeight = '';
    const h = m.offsetHeight;
    m.style.left = Math.max(8, Math.min(r.left, innerWidth - m.offsetWidth - 8)) + 'px';
    const below = innerHeight - r.bottom - 12, above = r.top - 12;
    if (h <= below || below >= above) { m.style.top = r.bottom + 4 + 'px'; if (h > below) m.style.maxHeight = below + 'px'; }
    else { m.style.top = Math.max(8, r.top - 4 - h) + 'px'; if (h > above) m.style.maxHeight = above + 'px'; }
  }
  function closeMenu() {
    if (!menuEl) return;
    const fn = menuOnClose;
    menuEl.remove(); menuEl = null; menuOnClose = null;
    if (fn) fn();
    if (nav.td && nav.td.isConnected && (!document.activeElement || document.activeElement === document.body)) nav.td.focus({ preventScroll: true });   // the keyboard goes back to the grid
  }
  // Open a fresh menu in the body (closing any other). Fill it, then call menu.place(m, anchor).
  function openMenuEl(anchor, { className = '', onClose = null } = {}) {
    closeMenu();
    menuEl = el('div', { className: 'menu' + (className ? ' ' + className : '') });
    menuOnClose = onClose;
    document.body.append(menuEl);
    return menuEl;
  }
  const menu = { open: openMenuEl, place: placeMenu, close: closeMenu, get el() { return menuEl; } };
  document.addEventListener('mousedown', e => { if (menuEl && !menuEl.contains(e.target)) closeMenu(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeMenu(); });

  // ---------------------------------------------------------------------------------------------------------------
  // cell navigation: one active cell on the page, a block selection, copy / paste, keyboard
  // ---------------------------------------------------------------------------------------------------------------
  // One cell on the page is active. It is either selected (the cell itself holds the focus: arrows, Tab and Enter move, typing
  // starts an entry) or being edited (its text box holds the focus). A grid redraws its rows after every change, so the active
  // cell is remembered by row id and column key and found again afterwards (navBefore / navAfter, called around a redraw).
  const nav = { td: null, rid: null, key: null, edit: null, tabKey: null, noFocus: false, range: null, painted: [], copied: [], clip: null, eatClick: false };
  let navCommitting = false;
  const ARROWS = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
  const cellOf = t => { const td = t && t.closest ? t.closest('td') : null; return td && td._col ? td : null; };
  const cellKind = td => td._kind;
  const cellEditor = td => td.querySelector('input:not([type=checkbox])');
  const gridRows = td => [...td.closest('tbody').children].filter(tr => tr.dataset.rid);
  const rowCells = tr => [...tr.children].filter(td => td._col);
  const findCell = (root, rid, key) => {
    const tr = root.querySelector('tr[data-rid="' + CSS.escape(String(rid)) + '"]');
    return (tr && rowCells(tr).find(td => td._col.key === key)) || null;
  };
  function setActive(td) {
    if (td === nav.td) return;
    if (nav.td) { nav.td.classList.remove('active'); nav.td.tabIndex = -1; }
    nav.td = td; nav.tabKey = null;
    if (td) { td.classList.add('active'); td.tabIndex = 0; nav.rid = td._row.id; nav.key = td._col.key; }
    setRange(null);
  }
  function selectCell(td, scroll = true) {
    setActive(td);
    setRange(null);
    td.focus({ preventScroll: true });
    if (scroll) td.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  const cellId = td => ({ rid: td._row.id, key: td._col.key });
  function rangeCells() {
    const td = nav.td, g = nav.range;
    if (!g || !td || !td.isConnected) return null;
    const tbody = td.closest('tbody'), a = findCell(tbody, g.from.rid, g.from.key), b = findCell(tbody, g.to.rid, g.to.key);
    if (!a || !b || a.closest('tbody') !== tbody || b.closest('tbody') !== tbody) return null;
    const rows = gridRows(a), col = x => rowCells(x.parentNode).indexOf(x), span = (x, y) => [Math.min(x, y), Math.max(x, y) + 1];
    const [r0, r1] = span(rows.indexOf(a.parentNode), rows.indexOf(b.parentNode)), [c0, c1] = span(col(a), col(b));
    return rows.slice(r0, r1).map(tr => rowCells(tr).slice(c0, c1));
  }
  function setRange(from, to) {
    nav.range = from && to && (from.rid !== to.rid || from.key !== to.key) ? { from, to } : null;
    nav.painted.forEach(td => td.classList.remove('inrange'));
    const cells = rangeCells();
    if (!cells) nav.range = null;
    nav.painted = cells ? cells.flat() : [];
    nav.painted.forEach(td => td.classList.add('inrange'));
  }
  function extendTo(td, scroll = true) {
    setRange(nav.range ? nav.range.from : cellId(nav.td), cellId(td));
    if (scroll) td.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  const rangeEnd = td => (nav.range && findCell(td.closest('tbody'), nav.range.to.rid, nav.range.to.key)) || td;
  const selectedCells = td => rangeCells() || [[td]];
  const markCopied = cells => { nav.copied.forEach(td => td.classList.remove('copied')); nav.copied = cells; cells.forEach(td => td.classList.add('copied')); };

  // mode 'enter': typing over the cell, so the arrows finish the entry and move on. mode 'edit' (F2, double-click): the arrows move the caret.
  function beginEdit(td, mode, at) {
    const inp = cellEditor(td);
    if (!inp) return;
    setActive(td);
    setRange(null);
    nav.edit = { td, inp, start: inp.value, mode };
    td.classList.add('typing');
    inp.focus({ preventScroll: true });
    if (mode === 'enter') return inp.select();
    try {
      const p = at && document.caretPositionFromPoint ? document.caretPositionFromPoint(at.x, at.y) : null;
      const pos = p && p.offsetNode === inp ? p.offset : inp.value.length;
      inp.setSelectionRange(pos, pos);
    } catch {}
  }
  function endEdit(commit) {
    const ed = nav.edit;
    if (!ed) return;
    nav.edit = null;
    ed.td.classList.remove('typing');
    if (!commit) { ed.inp.value = ed.start; ed.inp.dispatchEvent(new Event('input')); return; }
    if (ed.inp.value === ed.start) return;
    navCommitting = true;
    try { ed.inp.dispatchEvent(new Event('change', { bubbles: true })); } finally { navCommitting = false; }
  }
  function goTo(t, tabKey = null) {
    const id = t && { rid: t._row.id, key: t._col.key };
    endEdit(true);
    const td = (t && t.isConnected ? t : id && findCell(document, id.rid, id.key)) || nav.td;
    if (td && td.isConnected) selectCell(td);
    nav.tabKey = tabKey;
  }
  function cellAt(td, dr, dc, far) {
    const rows = gridRows(td), cells = rowCells(td.parentNode);
    const to = (i, d, n) => Math.max(0, Math.min(n - 1, far && d ? (d < 0 ? 0 : n - 1) : i + d));
    return rowCells(rows[to(rows.indexOf(td.parentNode), dr, rows.length)])[to(cells.indexOf(td), dc, cells.length)] || td;
  }
  function tabCell(td, d) {
    const cells = rowCells(td.parentNode), next = cells[cells.indexOf(td) + d];
    if (next) return next;
    const rows = gridRows(td), tr = rows[rows.indexOf(td.parentNode) + d];
    return tr ? (d > 0 ? rowCells(tr)[0] : rowCells(tr).pop()) : null;
  }
  function enterCell(td, d) {
    const t = cellAt(td, d, 0);
    if (t === td) return null;
    return (d > 0 && nav.tabKey && rowCells(t.parentNode).find(x => x._col.key === nav.tabKey)) || t;
  }
  // Open a cell for input: edit its text, tick its box, open its dropdown, or click its button / picker.
  function activate(td) {
    const kind = cellKind(td);
    if (kind === 'text') beginEdit(td, 'edit');
    else if (kind === 'check') td.querySelector('input[type=checkbox]').click();
    else if (kind === 'select') { const s = td.querySelector('select'); s.focus({ preventScroll: true }); try { s.showPicker(); } catch {} }
    else if (kind === 'button') { const b = td.querySelector('button'); if (b) b.click(); }
    else td.click();
  }
  // Write to several cells of one grid at once, then save and redraw once. `write(td)` returns true when it changed the cell.
  function writeCells(tds, write) {
    const n = tds.filter(write).length;
    if (n) { const g = tds[0].closest('tbody')._grid; g.save(); g.redraw(); }
    return n;
  }
  const clearCells = tds => writeCells(tds, td => {
    const c = td._col, T = td._type;
    if (T.noClear || isBlank(td._row[c.key])) return false;
    td._row[c.key] = T.blank(c);
    return true;
  });

  // copy, cut and paste: tab-separated text, the form spreadsheets use, so blocks move both ways
  const tsvCell = t => /["\t\r\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t;
  function parseTsv(text) {
    const rows = [[]];
    let cell = '', quoted = false, i = 0;
    const endCell = () => { rows[rows.length - 1].push(cell); cell = ''; };
    for (text = text.replace(/\r\n?/g, '\n'); i < text.length; i++) {
      const ch = text[i];
      if (quoted) { if (ch !== '"') cell += ch; else if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false; }
      else if (ch === '"' && !cell) quoted = true;
      else if (ch === '\t') endCell();
      else if (ch === '\n') { endCell(); rows.push([]); }
      else cell += ch;
    }
    endCell();
    if (rows.length > 1 && rows[rows.length - 1].join('') === '') rows.pop();
    return rows;
  }
  const clipCell = () => { const a = document.activeElement, td = cellOf(a); return td && td === nav.td && !nav.edit && a.tagName !== 'INPUT' ? td : null; };
  function copyCells(e, cut) {
    const td = clipCell();
    if (!td) return;
    const cells = selectedCells(td);
    const text = cells.map(r => r.map(x => tsvCell(x._type.text(x._col, x._row[x._col.key]))).join('\t')).join('\n');
    e.clipboardData.setData('text/plain', text);
    e.preventDefault();
    nav.clip = { text, cells: cells.map(r => r.map(x => ({ c: x._col, v: copyVal(x._row[x._col.key]) }))) };
    if (cut) clearCells(cells.flat());
    else markCopied(cells.flat());
  }
  function pasteCells(e) {
    const td = clipCell();
    if (!td) return;
    e.preventDefault();
    const text = e.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n');
    if (!text) return;
    const g = td.closest('tbody')._grid;
    const data = parseTsv(text), own = nav.clip && nav.clip.text === text.replace(/\n$/, '') ? nav.clip.cells : null;
    const h = data.length, w = Math.max(...data.map(r => r.length));
    const sel = selectedCells(td), first = sel[0][0];
    const tile = sel.length % h === 0 && sel[0].length % w === 0;
    const H = tile ? sel.length : h, W = tile ? sel[0].length : w;
    const rows = gridRows(first), r0 = rows.indexOf(first.parentNode), c0 = rowCells(first.parentNode).indexOf(first);
    const todo = [];
    let outside = 0, unfit = 0, last = first;
    for (let i = 0; i < H; i++) for (let j = 0; j < W; j++) {
      const t = rows[r0 + i] && rowCells(rows[r0 + i])[c0 + j];
      if (!t) { outside++; continue; }
      const c = t._col, T = t._type, src = own && own[i % h][j % w];
      const exact = src && src.c.type === c.type && T.pasteExact(src.c, c);
      const txt = String(data[i % h][j % w] ?? '').replace(/\s*\n\s*/g, ' ').trim();
      const v = exact ? copyVal(src.v) : !txt ? (T.noClear ? undefined : T.blank(c)) : T.fromText(c, txt, g.ctx);
      if (v === undefined) { unfit++; continue; }
      todo.push([t, v]); last = t;
    }
    const from = cellId(first), to = cellId(last), values = new Map(todo);
    writeCells(todo.map(x => x[0]), t => {
      const v = values.get(t), was = t._row[t._col.key];
      if (JSON.stringify(v) === JSON.stringify(was) || (isBlank(v) && isBlank(was))) return false;
      t._row[t._col.key] = v;
      return true;
    });
    const top = findCell(document, from.rid, from.key);
    if (top) { setActive(top); top.focus({ preventScroll: true }); }
    setRange(from, to);
    if (unfit || outside) g.toast([unfit && unfit + (unfit === 1 ? ' cell was' : ' cells were') + ' left alone: the pasted value does not fit the column', outside && outside + (outside === 1 ? ' cell' : ' cells') + ' fell outside the grid'].filter(Boolean).join('; ') + '.', true);
  }
  document.addEventListener('copy', e => copyCells(e, false));
  document.addEventListener('cut', e => copyCells(e, true));
  document.addEventListener('paste', pasteCells);

  document.addEventListener('keydown', e => {
    if (e.defaultPrevented) return;
    const td = cellOf(e.target);
    if (!td) return;
    const k = e.key, mod = e.ctrlKey || e.metaKey, back = e.shiftKey, a = ARROWS[k];
    const ed = nav.edit && nav.edit.inp === e.target ? nav.edit : null;
    const kind = cellKind(td);
    const stop = () => e.preventDefault();
    if (e.isComposing || k === 'Process') { if (!ed && e.target === td && kind === 'text') beginEdit(td, 'enter'); return; }

    if (k === 'Tab' && !mod && !e.altKey) {
      const t = tabCell(td, back ? -1 : 1);
      if (!t) return;
      stop(); return goTo(t, nav.tabKey || td._col.key);
    }
    if (k === 'Enter' && !mod && !e.altKey) { stop(); return goTo(enterCell(td, back ? -1 : 1)); }

    if (ed) {
      if (k === 'Escape') { stop(); endEdit(false); return selectCell(td); }
      if (k === 'F2') { stop(); ed.mode = ed.mode === 'edit' ? 'enter' : 'edit'; return; }
      if (a && !back && !e.altKey && ed.inp.type !== 'date' && (ed.mode === 'enter' || (ed.inp.type === 'number' && a[0]))) { stop(); goTo(cellAt(td, a[0], a[1], mod)); }
      return;
    }
    if (e.target.tagName === 'SELECT') {
      if (k === 'Escape') { stop(); selectCell(td); }
      else if (a && !a[0] && !e.altKey) { stop(); selectCell(cellAt(td, 0, a[1], mod)); }
      return;
    }
    const from = back ? rangeEnd(td) : td, move = t => { stop(); back ? extendTo(t) : selectCell(t); };
    if (a) {
      if (e.altKey) { stop(); if (k === 'ArrowDown' && kind !== 'check') activate(td); return; }
      return move(cellAt(from, a[0], a[1], mod));
    }
    if (k === 'Home' || k === 'End') { const d = k === 'Home' ? -1 : 1; return move(cellAt(from, mod ? d : 0, d, true)); }
    if (k === 'PageUp' || k === 'PageDown') { const n = Math.max(1, Math.floor(innerHeight / td.offsetHeight) - 3); return move(cellAt(from, k === 'PageUp' ? -n : n, 0)); }
    if (mod && !e.altKey && k.toLowerCase() === 'a') {
      stop();
      const rows = gridRows(td);
      return setRange(cellId(rowCells(rows[0])[0]), cellId(rowCells(rows[rows.length - 1]).pop()));
    }
    if (k === 'F2') { stop(); if (kind !== 'check') activate(td); return; }
    if (k === 'Delete') { stop(); return clearCells(selectedCells(td).flat()); }
    if (k === 'Backspace') {
      stop();
      if (kind !== 'text' || nav.range) return clearCells(selectedCells(td).flat());
      beginEdit(td, 'enter');
      nav.edit.inp.value = ''; nav.edit.inp.dispatchEvent(new Event('input'));
      return;
    }
    if (k === ' ' && kind !== 'text') { stop(); return activate(td); }
    if (k === 'Escape') { nav.tabKey = null; setRange(null); markCopied([]); return; }
    if (k.length === 1 && !mod && !e.altKey) {
      if (kind === 'text') beginEdit(td, 'enter');
      else if (kind === 'select') td.querySelector('select').focus({ preventScroll: true });
      else if (kind === 'menu') td.click();
    }
  });

  document.addEventListener('mousedown', e => {
    nav.eatClick = false;
    if (e.button || e.defaultPrevented) return;
    const td = cellOf(e.target), ed = nav.edit;
    if (!td || (ed && e.target === ed.inp)) return;
    const id = { rid: td._row.id, key: td._col.key };
    const ctl = e.target.closest('select, button, input');
    endEdit(true);
    const t = td.isConnected ? td : findCell(document, id.rid, id.key);
    if (!t) return;
    const kind = cellKind(t), grid = t.closest('tbody');
    if (e.shiftKey && nav.td && nav.td !== t && nav.td.closest('tbody') === grid) {
      e.preventDefault();
      nav.eatClick = true;
      nav.td.focus({ preventScroll: true });
      return extendTo(t, false);
    }
    if (t === td && ctl && (kind === 'select' || ctl.type === 'date')) return setActive(t);
    e.preventDefault();
    if (e.detail > 1 && kind === 'text' && t === td) return beginEdit(t, 'edit', { x: e.clientX, y: e.clientY });
    selectCell(t, false);
    if (t !== td && (ctl || kind === 'menu')) activate(t);
    const drag = ev => {
      const over = cellOf(ev.target);
      if (!over || nav.td !== t || over.closest('tbody') !== grid || over === rangeEnd(t)) return;
      nav.eatClick = true;
      extendTo(over, false);
    };
    const drop = () => { removeEventListener('mousemove', drag); removeEventListener('mouseup', drop); };
    addEventListener('mousemove', drag);
    addEventListener('mouseup', drop);
  });
  document.addEventListener('click', e => { if (nav.eatClick) { nav.eatClick = false; e.stopPropagation(); e.preventDefault(); } }, true);
  document.addEventListener('mouseup', () => setTimeout(() => (nav.eatClick = false)));
  document.addEventListener('focusin', e => {
    const td = cellOf(e.target);
    if (!td) return;
    setActive(td);
    if (!nav.edit && e.target === cellEditor(td) && cellKind(td) === 'text') {
      nav.edit = { td, inp: e.target, start: e.target.value, mode: e.target.value ? 'edit' : 'enter' };
      td.classList.add('typing');
    }
  });
  document.addEventListener('focusout', e => {
    if (!nav.edit || e.target !== nav.edit.inp) return;
    nav.noFocus = !!e.relatedTarget;
    try { endEdit(true); } finally { nav.noFocus = false; }
  });
  document.addEventListener('change', e => { if (nav.edit && e.target === nav.edit.inp && !navCommitting) e.stopPropagation(); }, true);

  function navBefore(tbody) {
    if (!nav.td || !tbody.contains(nav.td)) return null;
    const a = document.activeElement;
    return { focus: !nav.noFocus && (!a || a === document.body || tbody.contains(a)), own: nav.td.closest('tbody') === tbody, row: gridRows(nav.td).indexOf(nav.td.parentNode) };
  }
  function navAfter(tbody, keep) {
    let td = null;
    if (keep) {
      if (nav.edit && !nav.edit.td.isConnected) nav.edit = null;
      const tabKey = nav.tabKey;
      td = findCell(tbody, nav.rid, nav.key);
      if (!td && keep.own && keep.focus) {
        const rows = [...tbody.children].filter(tr => tr.dataset.rid), tr = rows[Math.min(keep.row, rows.length - 1)];
        td = (tr && rowCells(tr).find(x => x._col.key === nav.key)) || null;
      }
      const range = nav.range;
      nav.td = null;
      if (td) { setActive(td); nav.tabKey = tabKey; if (range) setRange(range.from, range.to); if (keep.focus) td.focus({ preventScroll: true }); }
    }
    if (!td) { const first = tbody.querySelector(':scope > tr[data-rid] > td.cell'); if (first) first.tabIndex = 0; }
  }

  // ---------------------------------------------------------------------------------------------------------------
  // undo / redo: snapshots of the rows, stepped with Ctrl / Cmd + Z (and Shift + Z or Y for redo)
  // ---------------------------------------------------------------------------------------------------------------
  // history({ get: () => rows, set: rows => {...}, after: () => {...} }): call .note() after every save that may have
  // changed the rows and .reset() when the history should start afresh (e.g. the columns changed).
  function history({ get, set, after, toast = dialogs.toast }) {
    const h = { base: JSON.stringify(get()), back: [], fwd: [] };
    const reset = () => { h.base = JSON.stringify(get()); h.back = []; h.fwd = []; };
    const note = () => {
      const now = JSON.stringify(get());
      if (now === h.base) return;
      h.back.push(h.base); h.fwd = []; h.base = now;
      while (h.back.length > 100 || (h.back.length > 1 && h.back.reduce((n, x) => n + x.length, 0) > 2e7)) h.back.shift();
    };
    // Where two versions of the rows first differ: a changed cell, or a row that only the second one has.
    const firstChange = (a, b) => {
      const flat = (rows, out = new Map()) => { rows.forEach(r => { out.set(String(r.id), r); flat(r.children || [], out); }); return out; };
      const A = flat(a), same = (x, y) => JSON.stringify(x ?? '') === JSON.stringify(y ?? '');
      let added = null;
      for (const [rid, r] of flat(b)) {
        const o = A.get(rid);
        if (!o) { added = added || { rid }; continue; }
        const key = Object.keys({ ...o, ...r }).find(k => k !== 'id' && k !== 'children' && !same(o[k], r[k]));
        if (key) return { rid, key };
      }
      return added;
    };
    const step = redo => {
      const src = redo ? h.fwd : h.back, dst = redo ? h.back : h.fwd;
      if (!src.length) return toast(redo ? 'Nothing to redo.' : 'Nothing to undo.');
      const was = get(), sel = nav.td && { rid: nav.rid, key: nav.key }, range = nav.range;
      dst.push(h.base); h.base = src.pop();
      set(JSON.parse(h.base));
      const hit = firstChange(was, get());
      after();
      nav.td = null; nav.edit = null;
      const tr = hit && document.querySelector('tr[data-rid="' + CSS.escape(hit.rid) + '"]');
      const td = tr && (rowCells(tr).find(x => x._col.key === hit.key) || rowCells(tr)[0]);
      const old = !td && sel && findCell(document, sel.rid, sel.key);
      if (td) selectCell(td);
      else if (old) { setActive(old); if (range) setRange(range.from, range.to); old.focus({ preventScroll: true }); }
    };
    document.addEventListener('keydown', e => {
      if (e.defaultPrevented || !(e.ctrlKey || e.metaKey) || e.altKey) return;
      const k = e.key.toLowerCase(), redo = k === 'y' || (k === 'z' && e.shiftKey);
      if (k !== 'z' && !redo) return;
      if (nav.edit || menuEl || document.querySelector('dialog[open]') || (e.target.closest && e.target.closest('input:not([type=checkbox]), textarea, select, [contenteditable]'))) return;
      e.preventDefault();
      step(redo);
    });
    return { note, reset, step, undo: () => step(false), redo: () => step(true) };
  }

  // ---------------------------------------------------------------------------------------------------------------
  // tooltips for elements with data-tip (native title tooltips do not show in some embedded browsers). Optional: a host
  // with its own handler simply does not call this.
  // ---------------------------------------------------------------------------------------------------------------
  let tipsInstalled = false;
  function installTooltips() {
    if (tipsInstalled) return;
    tipsInstalled = true;
    const tipEl = el('div', { className: 'tip' });
    document.body.append(tipEl);
    let tipFor = null;
    const hide = () => { tipFor = null; tipEl.classList.remove('on'); };
    document.addEventListener('mouseover', e => {
      const t = e.target.closest ? e.target.closest('[data-tip]') : null;
      if (!t || t === tipFor) return;
      tipFor = t;
      const host = t.closest('dialog[open]') || document.body;
      if (tipEl.parentNode !== host) host.append(tipEl);
      tipEl.textContent = t.dataset.tip;
      tipEl.classList.add('on');
      const r = t.getBoundingClientRect(), w = tipEl.offsetWidth, h = tipEl.offsetHeight;
      let x = r.left + r.width / 2 - w / 2, y = r.bottom + 8;
      x = Math.max(8, Math.min(x, innerWidth - w - 8));
      if (y + h > innerHeight - 8) y = r.top - h - 8;
      tipEl.style.left = x + 'px'; tipEl.style.top = y + 'px';
    });
    document.addEventListener('mouseout', e => { if (tipFor && !tipFor.contains(e.relatedTarget)) hide(); });
    document.addEventListener('mousedown', hide);
    document.addEventListener('click', hide);
    addEventListener('scroll', hide, true);
  }

  // ---------------------------------------------------------------------------------------------------------------
  // the grid
  // ---------------------------------------------------------------------------------------------------------------
  // Options (all optional except columns and rows):
  //   columns      [{ key, label, type, options?, multi?, format?, agg? }]   every column; `agg` is written when a total is chosen
  //   rows         [{ id, ...values }]   mutated in place (edits, new rows, deleted rows)
  //   ui           { sort, vals, search, sel, view }   per-grid state the host keeps so it survives a rebuild
  //   layout       { order: [keys], hidden: [keys] }   column arrangement; onLayout() is called when it changes
  //   widths       { [key]: px }                       column widths; onWidths() is called when they change
  //   types        { [type]: adapter }                 extra or overriding column types for this grid
  //   tone(c, v)   colour name for a choice value ('green', 'red', 'amber', 'blue', 'gray', 'accent', 'pink', 'teal')
  //   onChange()   data changed: save it
  //   onStructure()   rows were added / removed or the layout changed: build the table again (default: rebuild in place)
  //   main         true for the page's primary grid: search box, views and the toolbar on top; false gives a compact bar below
  //   newRow()     make a new row object (id and any defaults); blanks for every column are filled in afterwards
  //   confirmDelete(rows) -> Promise<bool>   ask before rows are deleted (default: a generic question)
  //   decorate(row) -> { done, tone, cells: { [key]: { tone, flags: [{ label, tone, tip }] } } }   row and cell styling
  //   strikeKey    the column struck through on a done row (default: the first text column)
  //   detail       { open: Set, count(row), tip(row), render(row, redraw) -> element }   an expandable row under each row
  //   views        { list: () => [...], store: { get, set } }   saved arrangements, kept by the host (main grid only)
  //   labels       { rows: 'rows', addRow: '+ Add row', search: 'Search all columns…', emptyTitle, emptyHint, noMatchTitle, noMatchHint }
  //   ask, askText, toast   dialog functions
  //   typeTitle(c) label for a column's type in the columns menu
  //   meta         anything the host wants to reach from a cell adapter, as ctx.grid.meta
  // Returns { el, refresh, redraw, rebuild, addRow, ui, cols }.
  function create(opts) {
    const { columns: allCols, rows } = opts;
    const ui = opts.ui || (opts.ui = {});
    ui.vals = ui.vals || {}; ui.sel = ui.sel || new Set(); ui.sort = ui.sort || null;
    const L = opts.layout || { order: [], hidden: [] };
    L.order = L.order || []; L.hidden = L.hidden || [];
    const W = opts.widths || {};
    const extra = opts.types || null;
    const T = c => typeOf(c, extra);
    const ask = opts.ask || dialogs.ask, askText = opts.askText || dialogs.askText, toast = opts.toast || dialogs.toast;
    const labels = { rows: 'rows', addRow: '+ Add row', search: 'Search all columns…', emptyTitle: 'Nothing here yet', emptyHint: 'Click + to add the first row.', noMatchTitle: 'Nothing matches', noMatchHint: 'Try clearing a filter or changing your search.', ...(opts.labels || {}) };
    const save = () => opts.onChange && opts.onChange();
    const onLayout = () => opts.onLayout && opts.onLayout(L);
    const onWidths = () => opts.onWidths && opts.onWidths(W);
    const tone = opts.tone || (() => '');
    const detail = opts.detail || null;
    const cols = visibleCols(allCols, L);
    const colW = c => W[c.key] || T(c).width(c);

    const table = el('table');
    const countEl = el('span', { className: 'count' });
    const chips = el('div', { className: 'chips' });
    const colgroup = el('colgroup');
    const thead = el('thead'), tbody = el('tbody'), tfoot = el('tfoot');
    table.append(colgroup, thead, tbody, tfoot);
    const TOG_W = 40, ACT_W = 30, SEL_W = 26;
    const fixedCols = (detail ? TOG_W : 0) + SEL_W + ACT_W;
    const span = cols.length + (detail ? 3 : 2);
    const colEls = {};
    const applyWidths = () => {
      table.style.width = fixedCols + cols.reduce((n, c) => n + colW(c), 0) + 'px';
      cols.forEach(c => (colEls[c.key].style.width = colW(c) + 'px'));
    };
    if (detail) colgroup.append(el('col', { style: 'width:' + TOG_W + 'px' }));
    colgroup.append(el('col', { style: 'width:' + SEL_W + 'px' }));
    cols.forEach(c => colgroup.append((colEls[c.key] = el('col'))));
    colgroup.append(el('col', { style: 'width:' + ACT_W + 'px' }));

    // One grid object the cells and document-level handlers can reach through tbody._grid.
    const grid = { ui, cols, save, toast, meta: opts.meta || {} };
    const ctx = { save, redraw: () => body(), el, svg, menu, tone, toast, ask, askText, grid };
    grid.ctx = ctx;
    grid.redraw = () => body();
    tbody._grid = grid;
    const rebuild = () => (opts.onStructure ? opts.onStructure() : rebuildInPlace());
    const rebuildInPlace = () => { const next = create(opts); wrap.replaceWith(next.el); Object.assign(grid, next); };

    // ---- layout changes (order, hidden) ----
    const moveColumn = (key, target, after) => {
      const keys = orderedCols(allCols, L).map(c => c.key).filter(k => k !== key);
      const at = keys.indexOf(target);
      keys.splice(at < 0 ? keys.length : at + (after ? 1 : 0), 0, key);
      L.order = keys;
      onLayout();
    };
    const setHidden = (key, hide) => {
      if (hide && visibleCols(allCols, L).length <= 1 && !isHidden(L, allCols.find(c => c.key === key) || {})) { toast('At least one column has to stay visible.', true); return false; }
      L.hidden = hide ? [...new Set([...L.hidden, key])] : L.hidden.filter(k => k !== key);
      onLayout();
      return true;
    };

    // ---- header ----
    const headRow = el('tr');
    const redraws = [];
    if (detail) headRow.append(el('th', { className: 'tog' }));
    const allCb = el('input', { type: 'checkbox', title: 'Select all visible rows' });
    headRow.append(el('th', { className: 'sel' }, allCb));
    cols.forEach(c => {
      const centred = T(c).kind(c) === 'check' || T(c).kind(c) === 'button';
      const th = el('th', { className: 'h' + (centred ? ' c' : '') });
      const lab = el('span', { className: 'lab' });
      const dd = el('button', { className: 'dd', type: 'button', textContent: '▾', title: 'Sort and filter' });
      const draw = () => {
        const sorted = ui.sort && ui.sort.key === c.key;
        lab.textContent = c.label + (sorted ? (ui.sort.dir > 0 ? ' ↑' : ' ↓') : '');
        th.classList.toggle('sorted', !!sorted);
        dd.classList.toggle('on', !!ui.vals[c.key]);
      };
      redraws.push(draw);
      draw();
      let dragged = false;
      th.onclick = () => {
        if (dragged) { dragged = false; return; }
        ui.sort = ui.sort && ui.sort.key === c.key ? (ui.sort.dir > 0 ? { key: c.key, dir: -1 } : null) : { key: c.key, dir: 1 };
        refresh();
      };
      dd.onclick = e => { e.stopPropagation(); openColumnMenu(dd, c, () => { if (setHidden(c.key, true)) rebuild(); }); };
      // Drag the heading left or right to move the column; a marker shows where it will land.
      th.onmousedown = e => {
        if (e.button !== 0 || e.target.closest('.dd, .rs')) return;
        const x0 = e.clientX, y0 = e.clientY;
        let started = false, target = null, after = false, ghost = null;
        const heads = () => [...headRow.querySelectorAll('th.h')];
        const clearMarks = () => heads().forEach(t => t.classList.remove('drop-before', 'drop-after'));
        const move = ev => {
          if (!started) {
            if (Math.abs(ev.clientX - x0) < 6 && Math.abs(ev.clientY - y0) < 6) return;
            started = true; closeMenu();
            th.classList.add('dragging'); document.body.classList.add('coldrag');
            document.body.append((ghost = el('div', { className: 'colghost', textContent: c.label })));
          }
          ghost.style.left = ev.clientX + 'px'; ghost.style.top = ev.clientY + 'px';
          clearMarks(); target = null;
          const hs = heads();
          const over = hs.find(t => { const r = t.getBoundingClientRect(); return ev.clientX >= r.left && ev.clientX <= r.right; })
            || (hs.length && ev.clientX > hs[hs.length - 1].getBoundingClientRect().right ? hs[hs.length - 1] : null);
          if (!over || over === th) return;
          const r = over.getBoundingClientRect();
          after = ev.clientX > r.left + r.width / 2;
          if ((after && over.nextElementSibling === th) || (!after && over.previousElementSibling === th)) return;
          target = over; over.classList.add(after ? 'drop-after' : 'drop-before');
        };
        const up = () => {
          removeEventListener('mousemove', move); removeEventListener('mouseup', up);
          if (!started) return;
          dragged = true; setTimeout(() => (dragged = false), 0);
          clearMarks(); th.classList.remove('dragging'); document.body.classList.remove('coldrag'); ghost.remove();
          if (target && target._col) { moveColumn(c.key, target._col.key, after); rebuild(); }
        };
        addEventListener('mousemove', move);
        addEventListener('mouseup', up);
      };
      th._col = c;
      const grip = el('div', { className: 'rs', title: 'Drag to resize' });
      grip.onclick = e => e.stopPropagation();
      grip.onmousedown = e => {
        e.preventDefault(); e.stopPropagation();
        const x0 = e.clientX, w0 = colW(c);
        const move = ev => { W[c.key] = Math.max(50, w0 + ev.clientX - x0); applyWidths(); };
        const up = () => { removeEventListener('mousemove', move); removeEventListener('mouseup', up); document.body.classList.remove('resizing'); onWidths(); };
        document.body.classList.add('resizing');
        addEventListener('mousemove', move);
        addEventListener('mouseup', up);
      };
      th.append(lab, dd, grip);
      headRow.append(th);
    });
    headRow.append(el('th', { className: 'act' }));
    thead.append(headRow);
    applyWidths();

    const refresh = () => { redraws.forEach(f => f()); body(); };

    // ---- column menu: sort, filter checklist, total, hide ----
    function openColumnMenu(anchor, c, onHide) {
      const A = T(c);
      const distinct = [...new Set([...rows.flatMap(r => A.keys(c, r[c.key])), ...(c.type === 'choice' ? (c.options || []).filter(Boolean) : [])])].sort((a, b) => A.compare(a, b, c));
      const chosen = new Set(ui.vals[c.key] || distinct);
      const sortLabels = A.sortLabels(c);
      const m = openMenuEl(anchor);
      const item = (t, fn) => el('button', { className: 'mi', textContent: t, type: 'button', onclick: () => { fn(); closeMenu(); refresh(); } });
      m.append(
        item('Sort ' + sortLabels[0], () => (ui.sort = { key: c.key, dir: 1 })),
        item('Sort ' + sortLabels[1], () => (ui.sort = { key: c.key, dir: -1 })),
        item('Clear sort', () => { if (ui.sort && ui.sort.key === c.key) ui.sort = null; }),
        item('Clear filter', () => { delete ui.vals[c.key]; }),
        ...(onHide ? [item('Hide column', onHide)] : []),
        el('hr'),
      );
      const aggSel = el('select');
      aggSel.append(el('option', { value: '', textContent: 'None' }));
      A.aggs(c).forEach(a => aggSel.append(el('option', { value: a, textContent: a === 'pivot' ? AGG_LABELS.pivot : c.type === 'checkbox' ? 'Checked' : AGG_LABELS[a] })));
      aggSel.value = c.agg || '';
      aggSel.onchange = () => { if (aggSel.value) c.agg = aggSel.value; else delete c.agg; save(); closeMenu(); rebuild(); };
      m.append(el('label', { className: 'aggrow' }, 'Total', aggSel), el('hr'));
      const q = el('input', { placeholder: 'Search values…' });
      const list = el('div', { className: 'vals' });
      const drawList = () => {
        list.replaceChildren();
        const term = q.value.toLowerCase();
        const vis = distinct.filter(v => (v || '(Blanks)').toLowerCase().includes(term));
        const row = (text, checked, onchange) => {
          const cb = el('input', { type: 'checkbox', checked, onchange: () => onchange(cb.checked) });
          return el('label', { className: 'vrow' }, cb, el('span', { textContent: text }));
        };
        list.append(row('(Select all)', vis.length > 0 && vis.every(v => chosen.has(v)), on => { vis.forEach(v => (on ? chosen.add(v) : chosen.delete(v))); drawList(); }));
        vis.forEach(v => list.append(row(v ? A.filterLabel(c, v) : '(Blanks)', chosen.has(v), on => (on ? chosen.add(v) : chosen.delete(v)))));
      };
      q.oninput = drawList;
      drawList();
      const ok = el('button', { className: 'primary', type: 'button', textContent: 'OK', onclick: () => {
        if (chosen.size === distinct.length) delete ui.vals[c.key]; else ui.vals[c.key] = new Set(chosen);
        closeMenu(); refresh();
      } });
      m.append(q, list, el('div', { className: 'mbtns' }, el('button', { type: 'button', textContent: 'Cancel', onclick: closeMenu }), ok));
      placeMenu(m, anchor);
      q.focus();
    }

    // ---- columns menu: tick to show, untick to hide ----
    function openColumnsMenu(anchor) {
      const m = openMenuEl(anchor, { className: 'cols' });
      const list = el('div', { className: 'vals' });
      const draw = () => {
        list.replaceChildren();
        orderedCols(allCols, L).forEach(c => {
          const cb = el('input', { type: 'checkbox', checked: !isHidden(L, c) });
          cb.onchange = () => { if (!setHidden(c.key, !cb.checked)) { cb.checked = true; return; } rebuild(); };
          list.append(el('label', { className: 'vrow' }, cb, el('span', { textContent: c.label }), el('span', { className: 'ty', textContent: opts.typeTitle ? opts.typeTitle(c) : T(c).title })));
        });
      };
      draw();
      const showAll = el('button', { type: 'button', className: 'ghost', textContent: 'Show all', onclick: () => { L.hidden = []; onLayout(); draw(); rebuild(); } });
      m.append(el('div', { className: 'mh', textContent: 'Show columns' }), list, el('div', { className: 'mbtns' }, showAll, el('button', { type: 'button', className: 'primary', textContent: 'Done', onclick: closeMenu })));
      placeMenu(m, anchor);
    }

    // ---- saved views: a named arrangement (columns, widths, sort, filters, search) ----
    const V = opts.views;
    const viewList = () => (V ? V.list() : []);
    const has = k => allCols.some(c => c.key === k);
    const currentView = () => {
      const vals = {};
      Object.keys(ui.vals).filter(has).sort().forEach(k => (vals[k] = [...ui.vals[k]].sort()));
      return { order: orderedCols(allCols, L).map(c => c.key), hidden: L.hidden.filter(has).sort(), widths: { ...W }, sort: ui.sort && has(ui.sort.key) ? { key: ui.sort.key, dir: ui.sort.dir } : null, vals, search: ui.search || '' };
    };
    // Widths are left out of the comparison: nudging a column edge should not count as changing the view.
    const viewKey = v => { const vals = {}; Object.keys(v.vals || {}).filter(has).sort().forEach(k => (vals[k] = [...v.vals[k]].sort())); return JSON.stringify({ order: orderedCols(allCols, { order: v.order || [] }).map(c => c.key), hidden: (v.hidden || []).filter(has).sort(), sort: v.sort && has(v.sort.key) ? v.sort : null, vals, search: v.search || '' }); };
    const activeView = () => viewList().find(v => v.name === ui.view) || null;
    const viewDirty = () => { const v = activeView(); return !!v && viewKey(v) !== viewKey(currentView()); };
    const setStored = name => V && V.store && V.store.set(name || '');
    const applyView = v => {
      L.order = (v.order || []).slice(); L.hidden = (v.hidden || []).slice(); onLayout();
      Object.assign(W, v.widths || {}); onWidths();
      ui.sort = v.sort ? { key: v.sort.key, dir: v.sort.dir } : null;
      ui.vals = {};
      Object.entries(v.vals || {}).forEach(([k, a]) => (ui.vals[k] = new Set(a)));
      ui.search = v.search || '';
      ui.view = v.name;
      setStored(v.name);
      rebuild();
    };
    const resetView = () => {
      L.order = []; L.hidden = []; onLayout();
      ui.sort = null; ui.vals = {}; ui.search = ''; ui.view = '';
      setStored('');
      rebuild();
    };
    function openViewsMenu(anchor) {
      const m = openMenuEl(anchor);
      const cur = activeView(), dirty = viewDirty();
      const item = (t, fn, cls = '') => el('button', { className: 'mi' + (cls ? ' ' + cls : ''), textContent: t, type: 'button', onclick: () => { closeMenu(); fn(); } });
      const list = viewList();
      if (list.length) {
        m.append(el('div', { className: 'mh', textContent: 'Saved views' }));
        list.forEach(v => m.append(item(v.name, () => applyView(v), cur === v ? 'cur' : '')));
        m.append(el('hr'));
      }
      m.append(item('Save as new view…', async () => {
        const name = await askText('Name for this view', { placeholder: 'e.g. My open items', okLabel: 'Save view' });
        if (!name) return;
        const existing = viewList().find(v => v.name.toLowerCase() === name.toLowerCase());
        if (existing && !await ask('A view called “' + existing.name + '” already exists. Replace it?', 'Replace')) return;
        const v = { name: existing ? existing.name : name, ...currentView() };
        if (existing) Object.assign(existing, v); else viewList().push(v);
        ui.view = v.name; setStored(v.name);
        save(); rebuild(); toast('View “' + v.name + '” saved.');
      }));
      if (cur) {
        m.append(item('Update “' + cur.name + '”' + (dirty ? '' : ' (no changes)'), () => { Object.assign(cur, currentView()); save(); rebuild(); toast('View “' + cur.name + '” updated.'); }));
        m.append(item('Rename “' + cur.name + '”…', async () => {
          const name = await askText('New name for this view', { value: cur.name, okLabel: 'Rename' });
          if (!name || name === cur.name) return;
          if (viewList().some(v => v !== cur && v.name.toLowerCase() === name.toLowerCase())) { toast('There is already a view called “' + name + '”.', true); return; }
          cur.name = name; ui.view = name; setStored(name); save(); rebuild();
        }));
        m.append(item('Delete “' + cur.name + '”', async () => {
          if (!await ask('Delete the view “' + cur.name + '”? The grid stays as it is.', 'Delete', { danger: true })) return;
          viewList().splice(viewList().indexOf(cur), 1); ui.view = ''; setStored(''); save(); rebuild();
        }, 'danger'));
      }
      m.append(el('hr'), item('Reset columns and filters', resetView));
      placeMenu(m, anchor);
    }

    // ---- selection bar: bulk delete ----
    const selbar = el('div', { className: 'selbar' });
    const selCount = el('span');
    const confirmDelete = opts.confirmDelete || (list => ask('Delete ' + list.length + ' selected ' + (list.length === 1 ? 'row' : 'rows') + '?', 'Delete', { danger: true }));
    const deleteRows = async list => {
      if (!list.length || !await confirmDelete(list)) return;
      const ids = new Set(list.map(r => r.id));
      for (let i = rows.length - 1; i >= 0; i--) if (ids.has(rows[i].id)) rows.splice(i, 1);
      ids.forEach(id => ui.sel.delete(id));
      save();
      opts.onStructure ? opts.onStructure() : body();
    };
    selbar.append(selCount,
      el('button', { type: 'button', className: 'danger', textContent: 'Delete selected', onclick: () => deleteRows(rows.filter(r => ui.sel.has(r.id))) }),
      el('button', { type: 'button', className: 'ghost', textContent: 'Clear', onclick: () => { ui.sel.clear(); body(); } }));
    let lastSel = null;

    function drawChips() {
      chips.replaceChildren();
      allCols.forEach(c => {   // a filter on a hidden column still applies, so it still gets a chip
        const set = ui.vals[c.key];
        if (!set) return;
        const chip = el('span', { className: 'chip' }, el('b', { textContent: c.label + (isHidden(L, c) ? ' (hidden)' : '') + ': ' }), el('span', { textContent: set.size + ' selected' }));
        chip.append(el('button', { type: 'button', textContent: '×', title: 'Clear filter', onclick: () => { delete ui.vals[c.key]; refresh(); } }));
        chips.append(chip);
      });
    }

    // A rule badge sits beside the cell's value (wrapping the cell content in a flex row) rather than on top of it.
    const addFlag = (td, f) => {
      let fx = td.querySelector(':scope > .fx');
      if (!fx) { fx = el('div', { className: 'fx' }); fx.append(...td.childNodes); td.append(fx); }
      const pick = fx.querySelector(':scope > .pick');
      pick ? fx.insertBefore(f, pick) : fx.append(f);
    };

    // ---- rows ----
    function body() {
      const keep = navBefore(tbody);
      tbody.replaceChildren();
      drawChips();
      let list = rows.filter(r => matches(r, allCols, ui, extra));
      if (ui.sort) {
        const col = allCols.find(c => c.key === ui.sort.key);
        if (col) { const A = T(col); list = list.slice().sort((a, b) => ui.sort.dir * A.compare(A.shown(col, a[col.key]), A.shown(col, b[col.key]), col)); }
      }
      tfoot.replaceChildren();
      if (cols.some(c => c.agg)) {
        const fr = el('tr');
        if (detail) fr.append(el('td'));
        fr.append(el('td'));
        cols.forEach(c => fr.append(c.agg
          ? el('td', { className: 'agg' }, el('span', { textContent: (c.type === 'checkbox' ? 'Checked' : c.agg === 'pivot' ? 'Count' : AGG_LABELS[c.agg]) + ' ' }), el('b', { textContent: aggregate(c, list, extra) }))
          : el('td')));
        fr.append(el('td'));
        tfoot.append(fr);
      }
      countEl.textContent = (list.length === rows.length ? rows.length : list.length + ' of ' + rows.length) + ' ' + labels.rows;
      const ids = new Set(rows.map(r => r.id));
      [...ui.sel].forEach(id => { if (!ids.has(id)) ui.sel.delete(id); });
      const visibleSel = list.filter(r => ui.sel.has(r.id)).length;
      allCb.checked = list.length > 0 && visibleSel === list.length;
      allCb.indeterminate = visibleSel > 0 && visibleSel < list.length;
      allCb.onchange = () => { list.forEach(r => allCb.checked ? ui.sel.add(r.id) : ui.sel.delete(r.id)); body(); };
      selCount.textContent = ui.sel.size + ' selected';
      selbar.classList.toggle('on', ui.sel.size > 0);
      if (!list.length) {
        const none = !rows.length;
        const art = none
          ? el('button', { type: 'button', className: 'art', ariaLabel: 'Add a row', onclick: () => addRow() }, svg('M12 5v14M5 12h14'))
          : el('div', { className: 'art' }, svg('M21 21l-4.3-4.3M11 19a8 8 0 100-16 8 8 0 000 16z'));
        tbody.append(el('tr', {}, el('td', { colSpan: span, className: 'empty' }, art,
          el('b', { textContent: none ? labels.emptyTitle : labels.noMatchTitle }),
          el('span', { textContent: none ? labels.emptyHint : labels.noMatchHint }))));
      }
      const strikeCol = opts.strikeKey ? allCols.find(c => c.key === opts.strikeKey) : cols.find(c => c.type === 'text');
      list.forEach(row => {
        const tr = el('tr');
        tr.dataset.rid = row.id;
        const deco = (opts.decorate && opts.decorate(row)) || {};
        if (deco.done) tr.classList.add('done');
        if (deco.tone) tr.dataset.tone = deco.tone;
        if (detail) {
          const open = detail.open.has(row.id);
          const n = detail.count ? detail.count(row) : 0;
          const tg = el('button', { type: 'button', className: 'toggle' + (open ? ' open' : '') + (n ? '' : ' none'), onclick: () => { open ? detail.open.delete(row.id) : detail.open.add(row.id); body(); } }, svg('M9 6l6 6-6 6'));
          if (detail.tip) tg.dataset.tip = detail.tip(row, open);
          if (n) tg.append(el('span', { className: 'n', textContent: n }));
          tr.append(el('td', { className: 'tog' }, tg));
        }
        if (ui.sel.has(row.id)) tr.classList.add('selected');
        const scb = el('input', { type: 'checkbox', checked: ui.sel.has(row.id), title: 'Select row (shift-click for a range)' });
        scb.onclick = e => {
          const on = scb.checked;
          if (e.shiftKey && lastSel) {
            const a = list.findIndex(r => r.id === lastSel), b = list.indexOf(row);
            if (a >= 0 && b >= 0) list.slice(Math.min(a, b), Math.max(a, b) + 1).forEach(r => on ? ui.sel.add(r.id) : ui.sel.delete(r.id));
          }
          on ? ui.sel.add(row.id) : ui.sel.delete(row.id);
          lastSel = row.id;
          body();
        };
        tr.append(el('td', { className: 'sel' }, scb));
        cols.forEach(c => {
          const A = T(c);
          const td = A.cell(row, c, ctx);
          td._row = row; td._col = c; td._type = A; td._kind = A.kind(c);
          td.classList.add('cell'); td.dataset.kind = td._kind;
          td.tabIndex = -1;   // the cell takes the focus, not the controls inside it
          td.querySelectorAll('input, select, button').forEach(x => (x.tabIndex = -1));
          if (c === strikeCol) td.classList.add('strike');
          const cd = deco.cells && deco.cells[c.key];
          if (cd) {
            td.classList.add('ruled');
            if (cd.tone) td.dataset.tone = cd.tone;
            (cd.flags || []).forEach(fl => { const f = el('span', { className: 'flag', textContent: fl.label }); f.dataset.tone = fl.tone || 'gray'; if (fl.tip) f.dataset.tip = fl.tip; addFlag(td, f); });
          }
          tr.append(td);
        });
        tr.append(el('td', { className: 'act' }, el('button', { className: 'link', textContent: '✕', title: 'Delete row', ariaLabel: 'Delete row', onclick: () => deleteRows([row]) })));
        tbody.append(tr);
        if (detail && detail.open.has(row.id)) {
          const holder = el('td', { colSpan: span, className: 'subcell' });
          holder.append(detail.render(row, body));
          tbody.append(el('tr', {}, holder));
        }
      });
      navAfter(tbody, keep);
    }

    // ---- fill handle: drag the square in the corner of the active cell down the column to copy its value ----
    const ownTd = t => { const td = t && t.closest && t.closest('td'); return td && td._col && td.closest('tbody') === tbody ? td : null; };
    tbody.addEventListener('mousedown', e => {
      const td = ownTd(e.target);
      if (e.button || !td || td !== nav.td || nav.edit || nav.range) return;
      const r = td.getBoundingClientRect();
      if (r.right - e.clientX <= 12 && r.bottom - e.clientY <= 12) { e.preventDefault(); startFill(td); }
    });
    function startFill(src) {
      const c = src._col;
      const column = [...tbody.querySelectorAll('td')].filter(td => td._col === c && td.closest('tbody') === tbody);
      const i0 = column.indexOf(src);
      let range = [];
      const paint = i1 => {
        range.forEach(td => td.classList.remove('fillrange'));
        range = i1 == null ? [] : column.slice(Math.min(i0, i1), Math.max(i0, i1) + 1).filter(td => td !== src);
        range.forEach(td => td.classList.add('fillrange'));
      };
      const move = ev => {
        const over = document.elementFromPoint(ev.clientX, ev.clientY);
        const td = over && over.closest && over.closest('td');
        const i1 = td ? column.indexOf(td) : -1;
        if (i1 >= 0) paint(i1);
        else {
          const y = ev.clientY;
          let best = -1, dist = Infinity;
          column.forEach((t, i) => { const r = t.getBoundingClientRect(); const d = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0; if (d < dist) { dist = d; best = i; } });
          paint(best);
        }
      };
      const up = () => {
        removeEventListener('mousemove', move); removeEventListener('mouseup', up);
        document.body.classList.remove('filling');
        if (range.length) { const v = src._row[c.key]; range.forEach(td => { td._row[c.key] = copyVal(v); }); save(); }
        paint(null);
        body();
      };
      document.body.classList.add('filling');
      addEventListener('mousemove', move);
      addEventListener('mouseup', up);
    }

    body();

    // ---- new rows ----
    const addRow = () => {
      const r = opts.newRow ? opts.newRow() : { id: String(Date.now()) };
      allCols.forEach(c => { if (!(c.key in r)) r[c.key] = T(c).blank(c); });
      if (detail && !r.children) r.children = [];
      rows.push(r); save();
      opts.onStructure ? opts.onStructure() : body();
      const f = document.querySelector('tr[data-rid="' + CSS.escape(String(r.id)) + '"] input:not([type=checkbox]), tr[data-rid="' + CSS.escape(String(r.id)) + '"] select');
      if (f) { f.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); f.focus({ preventScroll: true }); }
    };

    // ---- the card: toolbar (main) or bar (compact), the table ----
    const wrap = el('div', { className: 'card grid' });
    const hiddenN = allCols.filter(c => isHidden(L, c)).length;
    const colsBtn = el('button', { type: 'button', className: 'tbtn' + (hiddenN ? ' on' : '') }, svg('M3 5h18v14H3zM9 5v14M15 5v14'), el('span', { className: 'nm', textContent: 'Columns' }));
    if (hiddenN) colsBtn.append(el('span', { className: 'n', textContent: hiddenN + ' hidden' }));
    colsBtn.dataset.tip = 'Show or hide columns';
    colsBtn.onclick = () => openColumnsMenu(colsBtn);
    if (opts.main) {
      const search = el('input', { type: 'search', placeholder: labels.search, value: ui.search || '' });
      const sbox = el('div', { className: 'search' }, svg('M21 21l-4.3-4.3M11 19a8 8 0 100-16 8 8 0 000 16z'), search);
      const bar = el('div', { className: 'toolbar' }, sbox);
      let paintViewBtn = () => {};
      if (V) {
        const viewBtn = el('button', { type: 'button', className: 'tbtn' });
        paintViewBtn = () => {
          const v = activeView();
          viewBtn.replaceChildren(svg('M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12zM12 15a3 3 0 100-6 3 3 0 000 6z'), el('span', { className: 'nm', textContent: v ? v.name : 'Views' }));
          viewBtn.classList.toggle('on', !!v);
          if (v && viewDirty()) viewBtn.append(el('span', { className: 'dirty' }));
          viewBtn.dataset.tip = v ? (viewDirty() ? 'View “' + v.name + '” with unsaved changes' : 'View “' + v.name + '”') : 'Save or load a view: columns, filters, sort and search';
        };
        paintViewBtn();
        viewBtn.onclick = () => openViewsMenu(viewBtn);
        redraws.push(paintViewBtn);
        bar.append(viewBtn);
      }
      search.oninput = () => { ui.search = search.value; body(); paintViewBtn(); };
      bar.append(colsBtn, ...(opts.toolbar || []), chips, countEl, selbar);
      wrap.append(bar, el('div', { className: 'scroll' }, table));
    } else {
      wrap.append(el('div', { className: 'scroll' }, table));
      wrap.append(el('div', { className: 'bar' }, el('button', { type: 'button', className: 'ghost', textContent: labels.addRow, onclick: addRow }), colsBtn, ...(opts.toolbar || []), countEl, selbar));
    }
    Object.assign(grid, { el: wrap, refresh, rebuild, addRow, deleteRows, currentView, applyView, resetView });
    return grid;
  }

  return {
    create, registerType, types, history, installTooltips,
    el, svg, menu, nav, plainText, multiVals, isBlank,
    compare, keysOf, matches, aggregate, AGG_LABELS, orderedCols, isHidden, visibleCols,
    DATE_FORMATS, dateFormat, fmtDate, parseDate,
    selectCell, findCell,
  };
});
