# Using the viewer

The tool generates an interactive HTML viewer for each map. Open `index.html` in a browser to explore — or run `quiver serve <output-dir>` to view it via a local server (which adds shared layout-position persistence).

## Navigation

- **Pan**: click and drag the background
- **Zoom**: scroll wheel, or use the + / - buttons
- **Fit to screen**: reset the view to fit all nodes

## Inspecting pages

- **Click a node** to open the detail panel showing:
  - Full screenshot
  - Page metadata (URL path, file path, node type, hub)
  - Incoming and outgoing edges with labels
  - Provenance badges (runtime vs static, where applicable)
  - **Hide this page** button (see [Hiding nodes](#hiding-nodes))
- **Search** to filter pages by name or URL path (the layout stays fixed; see [Search, filters and hiding keep the layout fixed](#search-filters-and-hiding-keep-the-layout-fixed))
- **Close gaps**: shown while search, a hub filter or hidden pages are active; lays out only the pages shown

### Screens that weren't captured

On a map with screenshots, every page or screen has a capture status (`captureStatus` in `graph-data.json`): `captured`, `failed` (the run tried and couldn't) or `unreachable` (the run never tried). Anything not captured also has a reason (`captureReason`), and sometimes a detail such as the page a redirect went to (`captureDetail`). A card without a screenshot shows the reason's short label, such as NO ROUTE, REDIRECTED or HTTP 404, and its detail panel explains it. A web page that answered with an error is still shown as captured, but its panel says the status.

| Reason | Status | Meaning |
|---|---|---|
| `needs-sign-in` | failed | The page redirected to a sign-in page. Set the session with `sessionData` (see the [CLI reference](cli-reference.md#pages-that-need-a-signed-in-user)) |
| `redirect` | failed | The page redirected, usually because it needs answers or session data from earlier pages |
| `http-404`, `http-500`, … | failed | The page answered with that HTTP status |
| `timeout`, `load-error` | failed | The page didn't load |
| `screenshot-failed` | failed | The screen loaded, or was visited, but the screenshot failed |
| `launch-failed` | failed | The iOS app couldn't be launched to the screen |
| `not-captured-on-device` | failed | An Android capture test ran, but no screenshot came back |
| `guessed-params` | captured | Android only. Captured, but a route parameter (such as an ID) had no known value, so a placeholder was used. The screen may show no record or the wrong one. Set a real value with `overrides.<screen>.params` |
| `no-route` | unreachable | No way to open the screen directly (an iOS screen deep in a NavigationLink chain, an Android screen with no NavHost entry, a web path with no usable URL) |
| `not-visited` | unreachable | Linked from a scenario or recording, but not visited |
| `external` | unreachable | Opens outside the prototype |
| `unknown` | unreachable | The run didn't record why, which is usual for maps made before capture statuses |

The header shows how many screens were captured, such as "75 of 91 captured, 16 not". "16 not" opens a list of the screens that weren't captured, grouped by reason with the most common first. Choose a screen in the list to go to it and open its panel. The same counts are printed at the end of every run and saved as `coverage` in the map's `meta.json` (`found`, `captured`, `notCaptured`, `failed`, `unreachable`, and `byReason`). Each run also saves its `timings` there: `totalMs`, and `phases` with each phase's `name` and `ms`. On iOS and Android, screenshot runs split the Screenshots phase into `Screenshots: inject` (iOS only), `build`, `install`, `capture` and `finish`, and the collection index shows "N of M captured" on each map's card. A page that answered with an HTTP error counts as not captured. A screen captured with a guessed ID counts as captured. The run's summary says how many were "with a problem" (`capturedWithProblems` in `meta.json`), and its panel explains the guess.

The reasons are defined in [`src/capture-status.js`](../src/capture-status.js). Each pipeline records what it knows where it knows it, and the viewer build fills in the rest from what the map shows. Maps without screenshots have no capture status.

## Filters and toggles

- **Filter by hub**: show only pages in a specific section
- **Toggle labels**: show/hide edge labels and conditions
- **Show all links**: back links, links between columns and global navigation links are hidden by default. Point at or focus a page to see its own; this toggle shows them all, and is remembered per map
- **Toggle global nav**: show/hide global navigation edges (hidden by default in scenario mode)
- **Provenance filter**: filter edges by source — runtime only, static only, or both
- **Show/hide screenshots**: toggle between screenshot view and compact node view
- **Thumbnail mode**: switch between screen-sized cards (the top of each page; the side panel shows the whole page) and compact thumbnails

## Repositioning nodes

- **Drag nodes**: click and drag any node to reposition it.
- **Reset positions**: clear all manual positions and return to the computed layout.
- **Save layout** (serve mode only): persist current positions to the server so anyone else viewing the same deployment sees the same layout. The button shows a dirty marker (`Save layout *`) when there are unsaved changes; turns to `Layout saved ✓` after a successful PUT. The button only shows when this browser can save: on a server running on your own computer, or with the token on a server that has `QUIVER_TOKEN` set (see `quiver serve` in the CLI reference). Otherwise layout changes stay in this browser.

Position persistence priority (highest wins):
1. Server API (when the viewer detects it's being served via `quiver serve` or `--serve`)
2. `localStorage` (browser-local fallback when no server is reachable)
3. Embedded `__SAVED_POSITIONS__` (baked into HTML at generation time from `positions.json`, so previous saves carry forward across regenerations even on file://)
4. Computed layout (Dagre or grid)

## Hiding nodes

Three ways to hide content the user knows is irrelevant:

- **Right-click a node** → "Hide node" hides just that node
- **Right-click a node with descendants** → "Hide subgraph (N descendants)" hides the node and everything reachable below it via forward edges
- **Click a node** → "Hide this page" button in the detail panel (single-node hide, same as right-click → Hide node)

When ≥1 node is hidden, the toolbar shows a **Show hidden (N)** button. Click it to open a popover listing all hidden nodes by label. Each row has a **Restore** button to bring that single node back; the header has a **Restore all** button to clear the entire hidden set.

Hidden state persistence priority (highest wins):
1. Server API (when in serve mode — every hide/restore auto-saves; no manual Save button needed)
2. `localStorage` (browser-local fallback when no server is reachable; keyed by pathname, NOT by generation ID, so hidden state survives regeneration)
3. Embedded `__SAVED_HIDDEN__` (baked into HTML at generation time from `hidden.json`, so previous saves carry forward even on file://)

Stale entries for node IDs that no longer exist in the current graph are inert — at carry-forward time the build dropped them; in the viewer they simply don't match any node and have no effect.

## Layout

Layout lives in [`src/layout/index.js`](../src/layout/index.js). The viewer loads it as `layout.js`, and the tests and `scripts/layout-report.js` call the same code in Node. The layout has three branches depending on what metadata the graph carries:

Every card in a map is the same size. With screenshots, the image area has the shape of the map's viewport, and each screenshot is cropped to its top-left corner, which is what the device shows before scrolling. The side panel shows the whole page. A long scrolling page no longer makes its row taller than the others.

Links are drawn the way a person would draw them. A forward link (one that's part of a journey) runs as an elbow line through the gaps between cards: down from its parent, across, and down into the top of its child, so a parent's children hang off one shared line. A link that skips rows runs down the gap beside its target instead of through the cards in between, and a link between two cards on the same row goes over the top. Each label sits above the card it points to. Back links, links between columns and global navigation are straight lines, hidden until you point at or focus a page they touch, or turn on **Show all links**. Global navigation links also show when the **Global nav** toggle is on.

The layout doesn't depend on the order of pages and links in `graph-data.json`: shuffling them gives the same map. The order of links on one page does count, because a page's first link continues the line straight down.

Cards with full screenshots get wider gaps (32px between cards, 70px between rows, 80px between columns) than label-only cards and thumbnails (15, 50 and 60px).

### With subgraph owners — column-packed

When the tool detects subgraph owners (e.g. Android bottom-nav tabs, iOS `TabView` tabs, hub-shaped graphs, or web jump-off subgraphs propagated from a native handoff), the layout is **column-packed**: each detected tab/section gets its own column, ranks flow top-to-bottom within each column, and columns sit left-to-right in `startOrder`. This keeps each tab's content visually grouped. The rows and columns are exactly the ones the map builders assigned: a screen's row is the longest path to it from its column's start, so a shortcut doesn't pull a deep step up.

Within a column, screens are laid out as a tree. Each screen hangs under one parent on the row above it. The first child continues straight down, so a linear flow is a straight line, and later children branch to the right in source order. Other links into a screen are still drawn. When a screen has more than six children that lead nowhere further (leaf screens), they wrap into a grid beneath it, about as many columns as rows, instead of one long row. A child that links down to another screen in its column isn't a leaf, even if nothing hangs under it in the tree: wrapped further down, its link would point up.

Screens no start screen reaches (dead code, or a screen the parser can't find a route to) don't become start columns. They go on a shelf after the columns, in a dashed box labelled **Not reachable from a start screen**, laid out the same way. Their details panel and screen-reader label say so too. Links from the shelf into the map are cross-column links, so they're hidden until you point at one of the screens.

#### Static web maps: a column per URL section

A web map with no start pages, tabs or visit order (a static map built without `--from`) gets its columns from its URLs when the viewer is built ([`src/web-sections.js`](../src/web-sections.js)):

- Pages are grouped by the first segment of their path: `/apply/…`, `/account/…`. Top-level pages with nothing below them (`/start`, `/clear-data`) share one column with `/`, which comes first.
- A section whose pages mostly sit in two or more subfolders is split by subfolder, so a kit-style `/pages/` folder becomes `/pages/messages`, `/pages/profile` and so on, plus a `/pages` column for the pages directly inside it. A section of one page joins its parent's column.
- Each column starts with the section's entry page: the page other sections link to most, then the one that reaches most of its section, then the most-linked page overall. Its badge shows the section path instead of START. Larger sections come first.
- Pages the entry page doesn't link to hang under it after the pages it does link to, wrapping into a grid when there are many. Static analysis often finds few links inside a section, so this keeps a section compact instead of one long row.
- Links between sections are cross-column links, hidden until you point at a page.
- When there are many sections, the columns wrap into bands stacked top to bottom. Columns keep their order, filling each band left to right, and the number of bands is the one that makes the whole map closest to a 16:10 shape. Native maps and maps with `--from` start pages stay on one band.

Maps with `--from` start pages are laid out from those pages instead.

### With ranks but no owners — Dagre tree shape on rank rows

When nodes carry `layoutRank` but no `subgraphOwner` (typical for iOS prototypes without explicit tabs, and for many web scenarios), the tool keeps Dagre's computed X positions — Dagre laid out the actual edges with `rankdir: 'TB'`, so its X reflects tree structure (children sit horizontally under their parents). Y is overridden with rank-based stacking so rank rows align cleanly. Dagre's X was worked out for its own rows, so two cards it put on different rows can land on the same row here. Cards on each row are pushed apart, keeping Dagre's left-to-right order, until they're a gap apart.

Scenario and recorded maps get their rows from visit order. When a page was visited before a page that links on to it, the builders move it down to the row below that page, so journey links point down. Pages that link to each other and share a row, which are tab siblings, keep that row.

A future improvement (Part B in [roadmap.md](plans/roadmap.md#workstream-2--tree-shaped-layout)) will infer virtual subgraph owners from hub-shaped graphs, bringing iOS-without-tabs and web-without-mutual-tabs into the column-packed layout. For now this rank-row tree shape replaces what was previously a centred-blob fallback.

### Without ranks — pure Dagre

For very simple prototypes where no rank metadata is present, Dagre handles the layout end-to-end based on graph structure.

A web map built from several `--from` start pages gets builder columns when the viewer is built (`assignStartColumns` in [`src/web-sections.js`](../src/web-sections.js)): one column per start page, in `--from` order, with each page in the column of the nearest start, as on native maps. A page two starts reach equally goes to the earlier one, and the link from the other column is a link between columns.

### Search, filters and hiding keep the layout fixed

The map is laid out once from the full graph. Search, the hub and provenance filters, the global-nav toggle and hiding pages only change which pages and links are drawn; nothing else moves, so the map keeps its shape while you explore it. Links are drawn as straight lines between the fixed cards while a filter is active.

While search, a hub filter or hidden pages leave gaps, the toolbar shows a **Close gaps** button. Pressing it lays out only the pages shown, packing them together; pressing it again (or clearing the filters) returns to the full-map positions. Manual positions are kept either way.

## Web jump-off rendering

When a native run uses `--web-jumpoffs`, web pages are rendered with distinct visual styling so they read as part of the journey but are clearly distinguishable from native screens:

- **`web-page` nodes**: tinted fill and dashed stroke (versus solid stroke on native nodes)
- **Subgraph root** (the URL the native app handed off to): heavier stroke to mark the entry point
- **Column placement**: each web subgraph inherits the column position of the native handoff that introduced it, so the whole web journey sits in-column under the native screen that linked to it

See [`web-jumpoffs.md`](web-jumpoffs.md) for the full reference on what gets crawled and how.

## Output file layout

Each `output-dir` is a self-contained website. Shared assets sit at the root; per-map files live under `maps/<name>/`.

```
quiver-output/
├── index.html            ← gallery (links to every map)
├── styles.css            ← shared viewer stylesheet
├── viewer.js             ← shared viewer logic
├── layout.js             ← map layout (copied from src/layout/index.js)
├── theme-bootstrap.js    ← no-flash dark/light bootstrap (used by both gallery and viewer)
├── vendor/dagre.min.js   ← layout library, bundled (no CDN)
└── maps/
    └── <name>/
        ├── index.html        ← thin shell — references the shared assets above
        ├── graph-data.json   ← nodes + edges (the map's data)
        ├── runtime.json      ← viewport, generation id, saved positions/hidden
        ├── meta.json         ← name, title, mode, scenario, counts, coverage, viewerSchemaVersion
        ├── positions.json    ← (optional) manual layout overrides written by serve
        ├── hidden.json       ← (optional) curated hide set written by serve
        ├── sitemap.mmd       ← Mermaid sitemap source
        └── screenshots/      ← per-screen PNGs
```

The shell HTML loads `graph-data.json` and `runtime.json` over fetch when served via http(s); on `file://` the fetch is CORS-blocked, so the shell's inline `window.__*` data island stands in. Either way the viewer ends up with the same data — the sidecars are the source of truth when reachable.

## Upgrading existing maps

When the viewer's CSS, JS, or HTML shell improves, older maps don't pick up the changes automatically — their HTML was baked at generation time. Run `upgrade` to re-bake every map under an output dir against the current viewer code, without re-running the parser or crawler:

```bash
quiver upgrade ./quiver-output           # all maps in the dir (default)
quiver upgrade ./quiver-output --check   # dry-run; print the plan, write nothing
quiver upgrade ./quiver-output --only my-map
quiver upgrade ./quiver-output --no-include-root   # skip the gallery rebuild
```

The command:

- reads each map's `graph-data.json` + `meta.json` + saved `positions.json` / `hidden.json`,
- applies any pending schema migrations,
- calls the same `buildViewer` code path that `generate` uses, so the shell ends up byte-identical to a fresh generate,
- re-stamps `meta.json` with the current `viewerSchemaVersion` and `updatedAt`.

`positions.json`, `hidden.json`, and `screenshots/` are never touched. Maps without `graph-data.json` (typically very old outputs) are skipped with a warning. If a map declares a schema version newer than the installed CLI, the command refuses rather than risk a silent downgrade — update the CLI and try again.

## Accessibility

The viewer targets WCAG 2.2 AA. It works without a mouse, exposes the diagram as a structured widget to screen readers, and offers an outline alternative when the SVG isn't useful.

### Keyboard shortcuts

Press <kbd>?</kbd> any time to open the in-app shortcuts dialog. The complete reference:

**Navigation**
- <kbd>Tab</kbd> / <kbd>Shift</kbd>+<kbd>Tab</kbd> — move between the toolbar, graph, and panels
- <kbd>Arrow</kbd> keys — on a focused node: move to the nearest spatial neighbour; otherwise: pan the canvas (<kbd>Shift</kbd>+arrow for a larger step)
- <kbd>]</kbd> / <kbd>[</kbd> — follow an outgoing / incoming connection from the focused node
- <kbd>Home</kbd> / <kbd>End</kbd> — first / last node by visit order
- <kbd>Enter</kbd> or <kbd>Space</kbd> — open the focused node's detail panel

**Zoom and view**
- <kbd>+</kbd> or <kbd>=</kbd> — zoom in
- <kbd>−</kbd> or <kbd>_</kbd> — zoom out
- <kbd>0</kbd> — fit to screen

**Editing layout**
- <kbd>M</kbd> — enter move mode on the focused node. Arrows nudge, <kbd>Shift</kbd>+arrow steps further, <kbd>Enter</kbd> commits, <kbd>Esc</kbd> cancels.
- <kbd>Shift</kbd>+<kbd>F10</kbd> or the <kbd>ContextMenu</kbd> key — open the node actions menu (the **Node actions** toolbar button does the same with the mouse)

**Dialogs and menus**
- <kbd>Esc</kbd> — close the open menu, popover, or panel; cancel move mode
- <kbd>?</kbd> — open the keyboard shortcuts dialog

The first focusable element on the page is a "Skip to flow map" link that jumps focus past the toolbar straight into the graph.

### Screen readers

The graph is exposed as an [ARIA listbox](https://www.w3.org/WAI/ARIA/apg/patterns/listbox/) with one option per node. Each option's accessible name is composed from the label, the node type, an outgoing-edge summary, and the file path — for example *"Home. Screen. 3 outgoing links, 1 sheet outgoing. app/views/home.html. Press Enter to open details."* Roving tabindex keeps Tab order shallow: one node at a time is in the tab sequence, and arrow keys move focus between siblings.

Other landmarks the AT picks up:
- Toolbar (`role="toolbar"`) with labelled buttons and toggles (`aria-pressed` on Light/Dark, View as outline, etc.)
- Detail panel as a `complementary` aside; opens with focus on the heading, closes with focus returning to whatever opened it
- Node actions menu as `role="menu"` with full keyboard control (arrows, Enter/Space, Esc, Home/End)
- Hidden-list popover and keyboard-shortcuts dialog as modal `role="dialog"` regions with focus trapping and Esc-to-close
- Live region (`aria-live="polite"`) for filter, save-layout, reset, fit-to-screen, and move-mode announcements

If the SVG diagram isn't useful for your AT, the **View as outline** toggle in the toolbar swaps the diagram for a structured `<nav>` of headings, lists, and buttons. Each screen lists its outgoing edges; activating any button opens the same detail panel. The outline view also makes the page legible to search engines and structured-content tools.

### Theme, motion, and contrast

- **Light / dark themes** — the viewer follows your OS-level preference on first load (`prefers-color-scheme`). The **Light mode** / **Dark mode** toolbar button overrides that and persists your choice across sessions and across maps. The maps index page uses the same key, so the two surfaces stay in sync.
- **Reduced motion** — when `prefers-reduced-motion: reduce` is set, transitions, animations, and the auto-pan into focused nodes are short-circuited to instant changes.
- **Contrast** — both themes are checked against WCAG 2.2 AA via `scripts/contrast-audit.js`; the audit currently reports zero genuine failures (decorative node fills are exempt, with the boundary delivered by the stroke and label).
- **Forced colours (Windows High Contrast)** — system tokens (`Canvas`, `CanvasText`, `Highlight`) are used for surfaces, borders, and focus rings so user palettes win.

### Known limitations

- Forced-colours support is asserted in CSS but not measured in CI — Playwright's headless emulation is unreliable for SVG fills/strokes. Worth a manual VM check if you ship to a Windows audience.
- The Mermaid sitemap (`sitemap.mmd`) inherits Mermaid's own accessibility story — there's no separate a11y treatment for it.
- PDF export (`src/export-pdf.js`) is not yet tagged for accessibility.
