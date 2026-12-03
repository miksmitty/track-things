# Grid

`grid.js` and `grid.css` are a self-contained, framework-free data grid. Track Things is the first app built on it; any
other plain HTML page can use the same two files and get the same behaviour:

- sort by any column (click the heading, or the heading's ▾ menu)
- Excel-style filter per column (value checklist with search), filter chips, search across all columns
- row tick boxes with shift-click ranges, select all, and a bulk **Delete selected** bar
- spreadsheet cell navigation: arrows, Tab, Enter, Home / End, Page Up / Down, F2, typing to start an entry
- block selection (Shift + arrows, Shift-click, drag), copy / cut / paste as tab-separated text, a fill handle
- undo / redo (Ctrl / Cmd + Z, Shift + Z or Y)
- drag a heading to reorder columns, drag its edge to resize, show / hide columns
- saved views (columns, widths, sort, filters, search)
- totals in a footer row (count, distinct, sum, average, min, max)
- an expandable detail row under each row, used here for nested record levels

## Using it in another app

```html
<link rel="stylesheet" href="grid.css">
<script src="grid.js"></script>
<script>
  const rows = [{ id: '1', title: 'Fix login', due: '2026-12-01', done: false }];
  const grid = Grid.create({
    columns: [
      { key: 'title', label: 'Title', type: 'text' },
      { key: 'due', label: 'Due', type: 'date', format: 'dmy' },
      { key: 'done', label: 'Done', type: 'checkbox' },
    ],
    rows,
    main: true,
    onChange: () => saveSomewhere(rows),
    newRow: () => ({ id: String(Date.now()) }),
  });
  document.getElementById('main').append(grid.el);
</script>
```

Copy `grid.js` and `grid.css` into the other project (or point at this repository). `grid.css` carries its own theme
variables with zero specificity, so a page that defines `--accent`, `--text`, `--line` and friends restyles the grid, and a
page without them gets a neutral blue look. Dialogs use `window.ask`, `window.askText` and `window.toast` when the page
has them (as `shell.js` provides here) and fall back to `confirm`, `prompt` and `alert`; pass your own in the options.
Tooltips are read from `data-tip`; call `Grid.installTooltips()` if the page has no handler of its own.

## Options

| Option | What it is |
| --- | --- |
| `columns` | `[{ key, label, type, options?, multi?, format?, open?, agg? }]`. Every column, including hidden ones. The grid writes `agg` when a total is chosen. |
| `rows` | The data, mutated in place. Each row needs a unique `id`. |
| `ui` | `{ sort, vals, search, sel, view }`: per-grid state. Keep the same object across rebuilds so sort and filters survive. |
| `layout`, `onLayout` | `{ order: [keys], hidden: [keys] }` and a callback to persist it. |
| `widths`, `onWidths` | `{ [key]: px }` and a callback to persist it. |
| `types` | Extra or overriding column types for this grid (see below). |
| `tone(column, value)` | Colour name for a choice value: `green`, `red`, `amber`, `blue`, `gray`, `accent`, `pink`, `teal`. |
| `onChange()` | Data changed: save it. |
| `onStructure()` | Rows added or removed, or the layout changed. Default: rebuild the grid in place. |
| `main` | `true` for the page's primary grid (search box, views, toolbar on top); `false` gives a compact bar below with **Add row**. |
| `newRow()` | Returns a new row object; blanks for every column are filled in afterwards. |
| `confirmDelete(rows)` | Returns a promise of `true` to go ahead. Default: a generic question. |
| `decorate(row)` | `{ done, tone, cells: { [key]: { tone, flags: [{ label, tone, tip }] } } }` to strike through, tint or badge. |
| `detail` | `{ open: Set, count(row), tip(row, open), render(row, redrawParent) }` for an expandable row under each row. |
| `views` | `{ list: () => array, store: { get, set } }`. The list is the saved views (kept by the host); the store remembers which one was open. |
| `labels` | Wording: `rows`, `addRow`, `search`, `emptyTitle`, `emptyHint`, `noMatchTitle`, `noMatchHint`. |
| `ask`, `askText`, `toast` | Dialog functions. |
| `meta` | Anything a cell adapter needs from the host, reached as `ctx.grid.meta`. |

`Grid.create` returns `{ el, refresh, rebuild, addRow, deleteRows, applyView, resetView, currentView, ui, cols }`.

## Column types

`text`, `number`, `date`, `checkbox`, `choice` and `url` are built in (a `url` cell is typed like text and has a button
that opens the address in a new tab; `example.com` opens as `https://example.com`; `open: 'tab' | 'window' | 'same'` says where, default a new tab). A type is an adapter object; register one for the page with
`Grid.registerType(name, adapter)` or pass it per grid in `types`. Everything you leave out comes from the text defaults.

| Member | Purpose |
| --- | --- |
| `cell(row, column, ctx)` | Build the `<td>`. `ctx` has `save()`, `redraw()`, `el`, `svg`, `menu`, `tone`, `toast`, `ask`, `askText`, `grid`. |
| `kind(column)` | How the keyboard treats the cell: `text`, `check`, `select`, `menu` (click opens a picker) or `button`. |
| `multi(column)` | `true` when the cell holds an array of values. |
| `shown(column, value)` | What the cell displays, used for sorting, filtering and search (a lookup shows a label, not an id). |
| `keys(column, value)` | Filter keys for a value. |
| `compare(a, b, column)` | Sort order of two shown values. |
| `searchText(column, value)` | Text the search box matches. |
| `text(column, value)` | What the cell copies as. |
| `fromText(column, text, ctx)` | The value a pasted string means; `undefined` when it does not fit. |
| `pasteExact(sourceColumn, column)` | `true` to paste the stored value (not the text) when copying within the page. |
| `blank(column)` | The empty value for a new row. |
| `noClear` | `true` when Delete and an empty paste must leave the cell alone. |
| `filterLabel(column, key)` | How a filter key is shown in the menu. |
| `width(column)` | Default width in px. |
| `aggs(column)` | Totals offered: any of `count`, `distinct`, `sum`, `avg`, `min`, `max`, `pivot`. |
| `sortLabels(column)` | The two sort menu entries. |
| `title` | Label in the columns menu. |

Track Things adds `person`, `lookup` and `notes` this way, and overrides `text` to draw status pills; see the
`APP_TYPES` block in `index.html` for a worked example of each.

## Other exports

`Grid.history({ get, set, after })` gives undo / redo over a snapshot of the rows (call `.note()` after every save and
`.reset()` when the columns change). `Grid.menu` opens, places and closes the pop-up menus so a custom cell can use the
same ones. `Grid.compare`, `Grid.keysOf`, `Grid.aggregate`, `Grid.matches`, `Grid.fmtDate`, `Grid.parseDate` and
`Grid.multiVals` are the same functions the grid uses, for summaries built outside it.

## Using it from React

The grid builds real DOM, so a thin wrapper is enough: create it in an effect, append `grid.el` to a ref, and call
`grid.rebuild()` (or make a new one) when the rows or columns change. Keep the `ui`, `layout` and `widths` objects in a
ref so they survive re-renders.
