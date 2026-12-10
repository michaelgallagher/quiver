# Reliability, layout and capture speed

> **Status: in progress (written 2026-12-03, updated 2026-12-10).** Phases 1 to 4 are done. Phase 5 is done (step 5 dropped, step 6 not needed). Phase 6 hasn't started. This is the main workstream after the native recorder merged into `main`. It supersedes [`layout-overlap-fixes.md`](layout-overlap-fixes.md), which becomes part of Phase 3. It also brings in several items from [`future-ideas.md`](future-ideas.md): automated tests, Reingold-Tilford tree layout, parallel Simulator instances, and iOS orphaned nodes.
>
> This doc is self-contained. Work through the phases in order: each one relies on the safety net built in Phase 1.

## Why this workstream

Quiver has always been a little flaky. Changes to layout or capture have often broken something else, because nothing catches regressions: `npm test` runs zero tests, and the two smoke scripts only pass against one particular map on one machine. The complaints fall into three groups:

1. **Strange layouts.** Maps don't look like something a person would lay out by hand.
2. **Missing screens.** Screens are left out of the map, or appear without a screenshot.
3. **Slow native capture** on iOS and Android.

The goal is maps that look like what a person would draw by hand, and a code base where improving one map can't quietly make another worse.

## What a hand-drawn map looks like

These are the targets the layout work aims at. Phase 1 turns them into measurable checks.

- **Each section is a column.** Tabs, or top-level areas of a web prototype, each get their own column, in a sensible order.
- **The main path is a straight vertical line.** A linear flow (step 1 → 2 → 3 → 4) runs straight down. Branches go off to the side.
- **Children sit under their parent.** A screen is placed below the screen that leads to it, not wherever space happens to be free on that row.
- **Shortcuts don't pull screens out of the flow.** If a screen is the 5th step of a flow and is also linked from home, it still sits 5th in the flow.
- **Only journey links are drawn.** Header links, footer links (Privacy, Cookies, Terms), tab bars and back links are not drawn by default.
- **Cards are a uniform size.** One very tall screenshot of a scrolling page doesn't stretch the whole row.
- **Lines don't cross behind screens.**
- **Unreachable or development-only screens sit apart from the map,** not as extra start columns.
- **The same graph always gives the same layout.**

## What's wrong today (findings from the 2026-12-02 review)

### Layout

**Node positions are worked out in two places that disagree.**

- **Map builders.** `src/layout-ranks.js` `assignSubgraphLayout()` gives each node a `layoutRank` (row) and a `subgraphOwner` (column). Before that, it drops tab-sibling links and links that loop back.
- **Viewer.** `layoutGraph()` in `src/build-viewer.js` (around lines 1717–2172) picks a placement strategy based on what the data contains:
  - plain dagre when there are no ranks;
  - a grid built from the ranks and owners, or dagre's X positions on rank rows when there are ranks but no owners;
  - when there is more than one start node, a second column-assignment pass, then a fresh dagre run for each column.
- **The second pass overwrites the grid.** It runs after the grid and recomputes columns itself. It includes back links and tab links, uses different tie-breaking rules, and then lets dagre pick rows again, ignoring `layoutRank`.
  - Every native map has more than one start node, because each tab and each unreachable screen counts as one. So on native maps the builder's rows and columns are always discarded.
  - Nodes that the second pass doesn't assign to a column keep their grid position and can collide.
- **Measured on existing maps** (headless viewer, comparing rendered positions with `layoutRank` and `subgraphOwner`):

  | Map shape | Column and row groups split across rows | Forward edges drawn upward or flat |
  |---|---|---|
  | iOS tab app, 91 nodes | 4 of 24 | 4 of 83 |
  | Android bottom-nav app, 73 nodes | 5 of 25 | 9 of 76 |
  | Web scenario maps, and the single-column Android recording | 0 | 0 |

**Other causes of the hand-drawn gap:**

- **Shortest-path rows.** `assignSubgraphLayout` sets a node's row from the shortest route to it, so any shortcut pulls a deep screen up near the top.
- **No ordering within a row.** Nodes are sorted by `visitOrder ?? 999`. Native graphs have no visit order, so nodes appear in the order they were added and aren't placed under their parents. One Android row has about 18 sibling web pages in a single line.
- **Row height comes from the tallest node.** Full-length screenshots of scrolling pages leave large empty bands.
- **Every edge is a straight border-to-border line** (`computeStraightEdge`), including back, lateral and global edges.
- **Web jump-off pages bring in their link structure.** One iOS map stores 1,045 edges for 91 nodes, and 885 of them point to pages that aren't in the map. Header and footer links are only filtered out when chrome-stripping is on (`src/web-jumpoff-crawler.js` around line 409).
- **Unreachable screens become start columns.** These include SwiftUI preview hosts, a generic `WebView` wrapper, and the first step of a flow whose sheet opens at step 2.
- **The layout reflows when filters change.** It is recomputed after search, hub filter, provenance filter, the global-nav toggle and hiding nodes, so the map rearranges itself as you explore it.

### Missing screens

- **iOS.** On a typical tab app, 16 of 51 native screens have no screenshot. Most are steps of a `NavigationLink` chain inside a sheet, which the launch-args path can't drive (see [`deep-flow-capture.md`](deep-flow-capture.md)). The rest are dead or preview-only views.
- **Web static mode.** On a large prototype, 54 of 246 pages have no screenshot and no recorded reason. `captureStatus` is only set on iOS (`src/swift-spike-runner.js:179`).
- **No coverage summary anywhere.** Nothing reports how many screens were found, how many were captured, and why the rest weren't.

### Native capture speed

- **iOS captures one route at a time** (`src/swift-spike-runner.js` around line 113). For each route it closes the app, relaunches it, waits a fixed `settleMs = 1500`, then takes a screenshot. Every route pays the cost of a cold launch plus 1.5 seconds.
- **Android is already better.** One instrumentation run captures every route in-process. But it still waits a fixed `Thread.sleep(500)` per screen (`src/android-test-generator.js`), and the Gradle build dominates the total time.
- **Both platforms edit the user's source files, build, then restore them.** Each run therefore dirties and restores sources, which defeats incremental builds and touches the user's working tree.
- **Every run captures every screen again,** even when nothing has changed. The web jump-off cache (`src/web-jumpoff-cache.js`) shows how caching could work.

## Ground rules for every phase

- **Check before and after.** Run the layout report (Phase 1) before and after any layout or capture change, and include the comparison in the change description. A change that makes a fixture metric worse needs a written reason.
- **No prototype names or paths in the repo.** Fixtures are synthetic or anonymised graphs. Real prototypes are used locally through a gitignored output directory, and described generically ("a large static web prototype", "an iOS tab app").
- **Layout must be a pure function.** It takes a graph and options, returns positions, and doesn't depend on the DOM, randomness or insertion order. Sort by stable keys everywhere.
- **Small steps.** Each phase is split into independently mergeable steps.

## Phase 1: safety net

**Goal:** make regressions visible before changing anything else.

### 1.1 Test runner

- Add a `test/` directory and change the `package.json` test script to `node --test test/`. Add `"engines": { "node": ">=20" }`.
- Unit tests for the pure modules:
  - `flow-parser` and `flow-serializer` round-trip;
  - `route-parser`;
  - `template-parser`, against small Nunjucks snippets;
  - `crawler.canonicalizePath` and `graph-builder.normalizeUrlPath`, documenting where they differ, and consolidating them if they should not;
  - `layout-ranks`;
  - `infer-subgraph-owners`;
  - `upgrade-migrations`;
  - the recorders' `parseNavLine` and `writeFlowFile`.
- **Parser golden tests.** Put small Swift and Kotlin snippets in `test/fixtures/swift/` and `test/fixtures/kotlin/`, each covering one navigation pattern the parsers support. Today these are listed in [`../ios-support.md`](../ios-support.md) and [`../android-support.md`](../android-support.md). Assert on the parsed views and screens. These catch regressions in the regex parsers when new patterns are added.

### 1.2 Layout metrics

Add `src/layout/metrics.js`, a pure function that takes `(graph, positions)` and returns:

| Metric | Hand-drawn target |
|---|---|
| `overlaps` — pairs of overlapping node boxes | 0 |
| `upwardForwardEdges` — forward edges whose target is drawn at or above the source | 0 |
| `splitRankGroups` — (column, row) groups drawn on more than one row | 0 |
| `forwardCrossings` — crossings between forward edges | as low as possible |
| `parentOffset` — mean horizontal distance between a node and its primary parent | low |
| `spineStraightness` — share of single-child chains drawn in one vertical line | close to 1 |
| `edgeLength` — total forward-edge length | low |
| `canvasArea`, `aspectRatio` | compact |
| `startColumns`, `renderedNodes` | as expected for the fixture |

### 1.3 Layout report script

Add `scripts/layout-report.js <output-dir> [--json]`. It loads each map under `<output-dir>/maps/`, gets positions, computes the metrics, and prints a table. With `--compare <previous.json>` it shows the change against a previous run.

- **Until Phase 2 lands,** positions come from the real viewer in headless Playwright, reading the `transform` of each `g[data-node-id]`. This is how the 2026-12-02 numbers above were measured. It gives a baseline for current behaviour.
- **After Phase 2,** it calls the layout module directly in Node.

### 1.4 Fixture graphs

Hand-build anonymised graphs in `test/fixtures/graphs/`, one per shape that has caused trouble:

- tab app with three columns;
- linear flow inside a sheet that opens at step 2;
- hub with shortcuts into deep flow steps;
- linear flow with back links;
- web jump-off page with header and footer links and many unvisited targets;
- very tall screenshot next to normal ones;
- static web map with no start node, grouped by URL section;
- graph with an unreachable preview host;
- scenario map with `visitOrder`.

`test/layout.test.js` lays out each fixture and asserts the targets from the table above, for example `upwardForwardEdges === 0`, `overlaps === 0`, and the linear-flow fixture drawn as one vertical line. The first tests will record failures against today's layout. Mark these as known failures (`todo`) so Phase 3 has a list to clear.

### 1.5 Fix the smoke scripts

Change `scripts/smoke-test-phase4.js` and `phase5.js` to build a fixture map into a temporary directory, instead of reading a map that only exists locally.

### 1.6 Local real-map baseline

The maintainer regenerates maps for the local prototypes into a gitignored output directory, then runs `scripts/layout-report.js` and keeps the JSON outside the repo. Phase 3 changes are checked against these baselines as well as the fixtures.

**Done when:** `npm test` runs and passes, except the known layout failures marked `todo`. The layout report runs on any output directory, and baselines exist for the fixtures and the local maps.

### Phase 1 progress (2026-12-03)

**What landed:**

- `npm test` runs `node --test "test/**/*.test.js"`: 124 tests, 95 passing, 29 marked `todo`, in about 2.5 seconds. `engines` is set to Node 20 or later.
- Unit tests cover the flow parser and serializer, the URL normalisers, the recorders' line parsers, `layout-ranks`, `infer-subgraph-owners` and `upgrade-migrations`.
- Golden tests run the parsers on small fixture prototypes in `test/fixtures/{swift-app,kotlin-app,web-prototype}`. The goldens are in `test/golden/`; re-run with `UPDATE_GOLDEN=1` after an intended change.
- `src/layout/metrics.js` computes the Phase 1.2 metrics, and `scripts/lib/viewer-positions.js` measures the real viewer headless.
- `scripts/layout-report.js` (`npm run layout-report -- <dir>`) supports `--json` and `--compare`.
- There are 10 layout fixtures in `test/fixtures/graphs/index.js`. `test/layout.test.js` checks each one against the hand-drawn targets.
- The smoke scripts build their own fixture map when no map name is given.
- Local baselines are in `.cache/layout-baselines/`, which is gitignored and built from the existing local output dirs.

**Known gaps (`todo` tests), which are the work list for later phases:**

- **Layout (Phase 3):**
  - layout changes with node and edge order (8 of 10 fixtures);
  - shortest-path rows break flows that have shortcuts;
  - virtual owners sit on the hub's row;
  - unreachable screens and preview hosts become start columns;
  - one tall screenshot stretches its row;
  - static web maps have no section columns;
  - header and footer links pull chrome pages into web journeys.
- **Missing screens (Phase 4):**
  - the Swift parser reads only the first `View` struct in each file;
  - standard `NavigationLink("Title") { … }` and `NavigationLink(destination:)` forms aren't parsed;
  - Kotlin `composable(Routes.x)` with a positional route isn't parsed, though the docs say it is;
  - a parameterised Kotlin route reached through an interpolated `navigate()` is dropped;
  - web POST-only handlers become phantom page nodes (fixed in 4.3).
- **URLs:**
  - `crawler.canonicalizePath` and `graph-builder.normalizeUrlPath` disagree on random-looking id segments and query values;
  - both treat a leading `//` as a host.
- **Flow files:** `Wait` steps don't survive a serialize/parse round trip.

**Still open:**

- `scripts/smoke-test-phase4.js` fails two checks, because the toolbar "Node actions" button was removed in an earlier toolbar change. Either restore the button or drop the checks. `updateNodeActionsButton()` in the viewer still looks for the button.
- No new local maps have been generated yet. The baselines come from maps built with older builder code, so regenerate them before Phase 3 comparisons.

## Phase 2: one layout module

**Goal:** one tested place decides where nodes go.

- Create `src/layout/index.js` as a pure UMD-style module: CommonJS for Node, and `window.QuiverLayout` in the browser. Its signature is `layout(graph, options) → { nodes: {id: {x, y, w, h}}, edges: [{source, target, points, class}] }`.
- Move the current `layoutGraph()` behaviour into it unchanged first, so the layout report shows identical numbers. Then delete the second column-assignment and per-column dagre pass, so `layoutRank` and `subgraphOwner` from the builders are honoured. Expect the native metrics to improve here: `splitRankGroups` and `upwardForwardEdges` should reach 0.
- **Edge classification moves into one Node-side step,** `src/layout/classify-edges.js`. It tags each edge as `forward`, `back`, `lateral` (tab sibling), `global` (header, footer, tab bar, home), or `cross-column`. Only `forward` edges shape the layout. Both the builders and the viewer use the tags, instead of each re-deriving them.
- **The viewer only renders.** `build-viewer.js` copies `src/layout/*.js` into the output next to `viewer.js`, in the same way dagre is vendored. `upgrade` copies it too. This is the first step of moving the viewer's code out of template strings (Phase 6).
- **Decision: stable layout.** Lay the map out once from the full graph. Search, filters and hiding then dim or hide nodes without moving the others. An optional "compact" action can re-run layout on the visible subset. This is the recommended default. Confirm it with the maintainer before building it.

**Done when:** the viewer and the tests use the same module, the old branches are gone, and the layout report shows no regressions on web maps and the expected improvements on native maps.

### Phase 2 progress (2026-12-03)

**What landed:**

- **Layout module.** `src/layout/index.js` holds the layout. It's a UMD module: `window.QuiverLayout` in the browser, `require` in Node. `build-viewer.js` copies it to `layout.js` next to `viewer.js`, `upgrade` picks it up the same way, and the viewer's `layoutGraph()` is now a thin call into it.
- **Moved without changes first.** The code was moved unchanged, and module and viewer positions were identical on all 33 cases checked (the 10 fixtures plus 23 existing local maps).
- **Faster tests and report.** They call the module directly through `src/layout/positions.js`. `test/layout-viewer.test.js` checks that the real viewer still draws exactly what the module returns. `layout-report --viewer` measures the real viewer when needed.
- **Second pass gated.** The per-start column pass and per-column dagre pass now run only for maps without builder columns, such as web maps with several `--from` pages. On native maps the builders' rows and columns are kept. The `tab-app` fixture gained a second route into a screen, which reproduces the old split rows: the old code split 3 row groups, the new code splits none.
- **Edge classifier.** `classifyEdges()` in `src/layout/index.js` sorts every edge into forward, back, cross-column, lateral, global or ignored, from the graph alone. The metrics use it, and the layout tags each drawn edge with `edgeClass`. Nothing renders differently because of the tag yet. Builders and row assignment start using the classes in Phase 3.1.

**What the report showed on existing native maps:**

| | Before Phase 2 | After Phase 2 |
|---|---|---|
| Rows split | 4–8 per map | 0 |
| Forward-link crossings | — | down on 4 of 5 maps (for example 489 → 188, 647 → 198) |
| Canvas area | — | smaller on 4 of 5 maps |
| Forward links drawn upward or flat | 13–31 per map | 25–64 per map |
| Straight single-child chains (spine) | — | down, to about 0.3–0.5 |

The upward links and spine figures got worse because the builders' shortest-path rows are now visible instead of being overridden. Each row is also centred, with no attempt to place children under their parents. Phase 3.1 (rows follow the flow) and 3.2 (tree placement under a primary parent) address exactly these. Web maps are unchanged.

**Stable layout (built, 2026-12-03).** The maintainer chose to keep the layout fixed. `layout()` in `src/layout/index.js` takes `stable: true`: it lays out the whole graph once (cached by graph and card sizing), and search, hub filter, provenance filter, the global-nav toggle and hiding then choose which nodes and edges are drawn without moving any of them. Edges are redrawn as straight lines between the fixed positions. A **Close gaps** toolbar button, shown only while search, a hub filter or hidden pages are active, lays out just the visible pages instead. Covered by `test/layout-stable.test.js`.

## Phase 3: hand-drawn layout

**Goal:** clear the `todo` layout tests and move the real-map metrics towards the targets. Land each step separately, with a before-and-after report.

1. **Rows follow the flow.** Replace shortest-path rows with the longest path over `forward` edges, within each column, after back edges are removed. A linear flow stays linear even when a shortcut points into it. Keep `visitOrder` as the tiebreak for scenario maps.
2. **Tree placement under a primary parent.** Pick each node's primary parent: the forward parent with the lowest row, then the lowest `visitOrder` or source order. Lay each column out as a tidy tree over primary-parent edges, using Reingold-Tilford-style subtree widths. The first child continues the spine straight down and other children branch to the right. Any other parents still get drawn edges.
3. **Long sibling lists wrap.** When a parent has more than N leaf children (for example, 6), stack them in a compact grid under the parent instead of one long row.
4. **Uniform cards.** Make card height fixed per map. Crop the screenshot in the card to the device viewport, showing the top of the page, and show the full-length image in the side panel. This removes the tall-row bands and most remaining overlap.
5. **Spacing.** Use the spacing from `layout-overlap-fixes.md` Layer 1: wider node and row gaps when screenshots are shown.
6. **Edge routing and visibility.**
   - Draw `forward` edges as elbow (orthogonal) lines in the gaps between cards.
   - Hide `back`, `global` and `cross-column` edges by default. Show them when a node is focused or hovered, and through the existing toggles.
7. **Web pages stop bringing in their link structure.** Always drop links inside page chrome when building edges, whether or not screenshots strip the chrome. Drop edges whose target isn't a node when writing `graph-data.json`.
8. **Unreachable screens go to a shelf.** Detect SwiftUI preview hosts and `#Preview` or `PreviewProvider` wrappers and leave them out. Put other unreachable nodes in a labelled "Not reachable from a start screen" area after the columns, instead of making them start columns. This replaces "iOS: orphaned nodes" in `future-ideas.md`.
9. **Static web columns.** When a web map has no start or tab structure, use the first URL path segment as the column, with the most-linked page of each section as its start. This replaces "Virtual subgraph-owner inference for web static maps".
10. **Determinism test.** Lay out each fixture twice, with its node and edge arrays shuffled, and assert identical positions.

**Done when:** all layout fixtures pass without `todo`, the local real maps meet the targets or have a written exception, and the maintainer agrees the maps look hand-drawn.

### Phase 3 progress

**3.1 Rows follow the flow (2026-12-03).** `assignSubgraphLayout` in `src/layout-ranks.js` still uses breadth-first search to decide which column owns each screen. A screen's row is now the longest path from its column's start over forward links inside that column, so a shortcut no longer pulls a deep step up. Global navigation links don't shape rows or columns.

The depth-first walk that decides which link in a cycle points back now matches `classifyEdges()` exactly: it starts from the start screens, visits children in id order, and ignores node and edge order. Before this, the builder and the metrics disagreed about many cycles.

Saved maps keep the rows they were built with until they're rebuilt, so `scripts/layout-report.js` has a new `--rerank` option. It re-runs the row and column assignment on native column maps (scripts/lib/rerank.js). The before figures below are also re-ranked, with the previous `layout-ranks.js`, so they show the effect of this step alone.

| Map (local, re-ranked) | Upward or flat links | Forward crossings | Mean parent offset | Spine | Area |
|---|---|---|---|---|---|
| iOS, 91 screens | 46 → 10 | 312 → 383 | 5.38 → 3.06 | 0.3 → 0.2 | 19.8M → 18.8M |
| iOS demo, 85 screens | 31 → 12 | 113 → 142 | 3.15 → 2.79 | 0.385 | 20.6M → 18.6M |
| Android, 73 screens | 51 → 6 | 161 → 360 | 3.41 → 2.85 | 0.5 | 11.8M → 19.4M |
| Android demo, 73 screens | 69 → 5 | 154 → 284 | 3.20 → 1.48 | 0.5 → 0.333 | 15.6M → 15.2M |

The upward and flat links that remain all run between columns. Crossings went up because columns are now deeper and each row is still centred, with no attempt to put children under their parents. Step 3.2 addresses that. On the Android demo, web footer pages (cookies, privacy, terms) now form a long chain at the bottom of a column, because each links to the next. Step 3.7 removes those links.

Layout tests: three known gaps cleared (tab-app, hub-shortcut and web-chrome "forward links point down"), as well as the "rows follow the flow" rank test. 26 known gaps remain.

**3.2 Tree placement under a primary parent (2026-12-03).** The column branch of `layoutCore` in `src/layout/index.js` no longer centres each row. Each column is a tidy tree. A screen's primary parent is an in-column parent on the row directly above it; with longest-path rows there is always one. Ties go to the lowest `visitOrder`, then source order. The plan said "the forward parent with the lowest row". I took the parent directly above instead, so a step sits under the step before it rather than under a shortcut from higher up.

The first child continues straight down, and later children branch to the right. Subtrees are packed by their outlines row by row (Reingold–Tilford style). Virtual branch owners inferred for hub-shaped graphs (`src/infer-subgraph-owners.js`) now start one row below the hub instead of level with it.

| Map (local, re-ranked) | Forward crossings | Spine | Mean parent offset | Area |
|---|---|---|---|---|
| iOS, 91 screens | 383 → 156 | 0.2 → 1 | 3.06 → 3.87 | 18.8M → 25.0M |
| iOS demo, 85 screens | 142 → 138 | 0.385 → 1 | 2.79 → 3.49 | 18.6M → 20.2M |
| Android, 73 screens | 360 → 157 | 0.5 → 1 | 2.85 → 3.41 | 19.4M → 20.6M |
| Android demo, 73 screens | 284 → 151 | 0.333 → 1 | 1.48 → 1.22 | 15.2M → 17.1M |

Against the figures before Phase 3, crossings are halved on the iOS map, about the same on both Android maps, and 22% higher on the iOS demo (113 → 138). Every single-child chain is now straight. Maps are 6–33% bigger, because a parent sits over its first child instead of over the middle of its row.

Mean parent offset rose on three maps. It measures distance from the parent chosen by `classifyEdges()`, which is the first parent the depth-first walk finds, not the layout's primary parent. Those differ when a screen has several parents.

The biggest remaining width is screens with a dozen or more direct children, which make one long row. Step 3.3 wraps them. Web and scenario maps are unchanged.

Layout tests: three more known gaps cleared (hub-shortcut "straight line", and hub-branches "forward links point down" and "branches sit below the hub"). Two new tab-app checks pin the tree shape. 23 known gaps remain.

**3.3 Long sibling lists wrap (2026-12-03).** When a screen has more than 6 leaf children (children with none of their own), they wrap into a grid under it. The grid is at least 3 columns wide, about √n in general, and is filled row by row in sibling order. Its first cell sits directly under the parent, and children with flows of their own branch to the right of it. The grid takes the rows below the parent, so the layout marks those cards `wrapped`. `computeLayoutMetrics` leaves them out of the "builder rows are kept" check, so that check still catches rows being overridden by accident. A new `long-list` fixture covers this.

| Map (local, re-ranked) | Forward crossings | Mean parent offset | Area |
|---|---|---|---|
| Android, 73 screens | 157 → 140 | 3.41 → 2.22 | 20.6M → 17.5M |
| iOS demo, 85 screens | 138 → 145 | 3.49 → 3.00 | 20.2M → 18.6M |

The other maps have no screen with more than 6 leaf children, so they're unchanged. That includes the 91-screen iOS map, which has the widest rows: its width comes from many parents each with a few children, not from long lists. Lower thresholds didn't pay off. At "more than 3", its area fell only from 25.0M to 22.9M, and crossings rose by 37. Upward links on the Android map went from 6 to 9: these are links from a wrapped card on a lower grid row to a screen on a row it now sits below.

**3.4 Uniform cards (2026-12-03).** Every card in a map is now the same size. `getNodeDims` in `src/layout/index.js` gives every screenshot card an image area with the viewport's shape and ignores `screenshotAspectRatio`. The viewer crops each screenshot to its top-left corner (`xMinYMin slice`), which is what the device shows before scrolling. The side panel already showed the whole page. The "Show full pages" toggle is now "Show screens". Thumbnail mode is unchanged.

The crop starts from the left, not the middle, because some web pages overflow sideways and their screenshots are wider than the viewport. Web screenshots are never shorter than the viewport. The stored `screenshotAspectRatio` doesn't always match the image file, so the viewer doesn't rely on it.

| Map (local) | Forward crossings | Area |
|---|---|---|
| Web, 64 screens | 34 → 21 | 18.1M → 13.1M |
| Web, 326 pages | 1946 → 2151 | 370.8M → 158.1M |
| Web, 246 pages | 977 → 926 | 97.7M → 80.0M |
| Web scenario, 16 pages | 8 → 2 | 2.5M → 1.2M |

Native maps are unchanged: their screenshots are all the size of the device screen already. Overlaps didn't change on any map. The largest web map is less than half its old size. Its crossings rose by 11%, because more pages now sit side by side on each row.

"Upward or flat" links rose by 2–6 on the web scenario maps. This is a measurement effect, not a layout change: some consecutive scenario steps are drawn side by side on one row. Before, their cards had different heights, so their centres differed by a few pixels and the check counted those links as pointing down. The same maps without screenshots show the same flat links. Steps on one row are a scenario-layout issue for a later step.

Layout tests: the tall-screenshot known gap ("one long page doesn't stretch its row") is cleared. 23 known gaps remain across the test suites.

**3.5 Spacing (2026-12-03).** `getSpacing` in `src/layout/index.js` sets the gaps between cards. Full screenshot cards get 32px between cards, 70px between rows and 80px between columns. Label-only cards and thumbnails keep 15, 50 and 60px. The gaps apply to the column tree, the leaf grid and both dagre passes. The between-card and between-row gaps are Layer 1 of `layout-overlap-fixes.md`. The column gap isn't from that doc: I raised it so columns stay further apart than siblings.

Wider gaps alone didn't change overlaps. Four web maps still had 1–7 overlapping cards, all on maps with rows but no columns. That branch keeps dagre's X, but dagre worked X out for its own rows, so two cards it put on different rows could land on the same row of ours at the same X. This is cause 2 in `layout-overlap-fixes.md`. Earlier I assumed Phase 2 had removed it, but it only applied to maps with columns. Each row in that branch is now pushed apart, in dagre's left-to-right order, until its cards are a gap apart. A new `revisited-row` fixture reproduces it: it overlaps on the 3.4 layout and doesn't now.

| Map (local) | Overlaps | Spine | Area |
|---|---|---|---|
| Android, 23 screens (no columns) | 7 → 0 | 1 → 0.6 | 2.6M → 2.9M |
| Web scenario, 15 pages | 1 → 0 | 0.714 → 0.571 | 3.4M → 3.9M |
| Web scenario, 7 pages | 1 → 0 | 0.5 | 0.8M → 1.2M |
| Web scenario, 4 pages | 1 → 0 | 1 | 0.2M |
| iOS, 91 screens | 0 | 1 | 25.0M → 29.0M |
| Android, 73 screens | 0 | 1 | 17.5M → 20.2M |

No local map has overlapping cards now. Most maps are 12–17% bigger from the gaps, which is the trade the plan expected. Small maps whose rows were pushed apart grew more: the 7-page scenario by half. Mean parent offset rises by about the same share, because it's measured in card widths including gaps. Crossings are unchanged, apart from +1 on the largest web map. On the two maps where the spine dropped, a card that was pushed right no longer sits straight under its parent. Maps without columns still have no tree placement. Step 3.9 gives static web maps columns, and scenario maps need the same.

Layout tests: the new fixture adds a "cards that share a row are a gap apart" check and two known gaps: "forward links point down" (its recorded rows put a step beside the step before it, as on the real scenario maps) and the shuffled-order check that step 3.10 fixes. 25 known gaps remain across the test suites.

**3.6 Edge routing and visibility (2026-12-03).** `routeEdge` in `src/layout/index.js` draws each forward link as an elbow line through the gaps between cards. It goes down from the parent, across in the gap between the rows, and down into the top of the child, so a parent's children hang off one shared line.
- A link that skips rows drops into the gap below its source, runs down the gap beside its target, and crosses in the gap above it.
- A link between two cards on the same row (a hub to the other tabs) goes over the top.
- Other forward links (the few that point up) and all other classes stay straight.

The viewer draws the corners rounded, puts each elbow label above the card it points to (`labelPoint`), and re-routes a node's links when it's dragged.

Back, cross-column and global links are hidden by default. Hovering or focusing a page shows the hidden links that touch it. A new **Show all links** toolbar toggle shows them all and is remembered per map. Global navigation links also show while the existing **Global nav** toggle is on. Card positions don't change.

A new metric, `edgesThroughCards`, counts forward links whose drawn line runs through a card other than its own two ends. It routes edges the same way the viewer does, so `computeLayoutMetrics` now takes the layout's card options as a third argument. The report shows it as "thru". Figures are with straight lines (3.5) → elbow lines (3.6):

| Map (local) | Forward links through other cards |
|---|---|
| iOS, 91 screens | 57 → 0 |
| iOS demo, 85 screens | 48 → 0 |
| Android, 73 screens | 58 → 2 |
| Android demo, 73 screens | 67 → 0 |
| Web, 64 screens | 25 → 2 |
| Web, 326 pages (no rows) | 261 → 30 |
| Web, 246 pages (no rows) | 171 → 12 |
| Web scenario, 16 pages | 11 → 0 |

What's left is links that point up, which stay straight, and maps without builder rows, where dagre doesn't put cards on a grid, so the gaps aren't clear lanes. Steps 3.7 to 3.9 give those maps structure.

Layout tests: a new universal check, "forward links don't run through other cards", passes on every fixture. Before this step it failed on five of them. 25 known gaps remain across the test suites.

**3.7 Web pages stop bringing in their link structure (2026-12-04).** The web jump-off crawler now always drops links inside page chrome, whether or not the screenshots hide it. `extractRuntimeLinks` in `src/crawler.js` takes a new `skipChrome` option, which drops:
- links inside `header`, `footer` or `nav` (and their ARIA roles) outside the main content;
- links inside the prototype-kit and nhs.uk containers in `CHROME_SELECTORS` (`src/web-jumpoff-crawler.js`). The chrome-stripping CSS is now built from the same list.

A `<header>` inside an article and in-page tabs in a `<nav>` inside the main content are kept. Before this, chrome links were only dropped when `hideNativeChrome` hid them. The crawl prints how many chrome links it skipped. The page cache key gains a `linkRules` version, so cached child lists from the old rules aren't reused: the first crawl after this change misses the cache.

`buildViewer` now drops edges whose source or target isn't a node before writing `graph-data.json` (`src/drop-dangling-edges.js`). `quiver upgrade` goes through `buildViewer`, so it cleans existing maps too.

On saved maps (not re-crawled):

| Map (local) | Stored edges | graph-data.json |
|---|---|---|
| iOS, 91 screens | 1045 → 160 | 203KB → 65KB |
| Android demo, 73 screens | 407 → 178 | 110KB → 71KB |
| Android, 73 screens | 212 → 151 | 73KB → 62KB |
| iOS demo, 85 screens | 243 → 131 | 80KB → 60KB |

All the dropped edges were web links to pages the crawl never reached. The layout already ignored them, so no drawn link changes. The chrome-link change only shows on a fresh crawl, which hasn't been run. It should remove the footer-page chain on the Android demo (cookies, privacy, terms), because those pages are only reached through footer links.

Tests: a new `test/web-links.test.js` checks the chrome rules in a real page (header, footer, nav, a class-marked bottom bar, and content headers and tabs that must be kept), the edge pruning, and that `buildViewer` writes no dangling edges. The `web-chrome` fixture now models what the pipeline writes: no chrome links, one footer-type page reached from the content, and 30 links to pages that weren't crawled, passed through `dropDanglingEdges`. Its two known gaps ("forward links don't cross" and the shuffled-order check) are cleared. 23 known gaps remain across the test suites.

**3.8 Unreachable screens go to a shelf (2026-12-09).**

*Preview hosts.* The Swift parser (`src/swift-parser.js`) now strips `#Preview { … }` blocks (named or not) and `PreviewProvider` types before reading a file, so links inside previews aren't navigation. It also leaves out preview hosts: View structs with "Preview" in their name that the app never uses outside preview code. Both conditions matter. A dead screen that's still previewed in its own file is also used only in previews, but it's a real screen, so it stays and goes on the shelf. Each file's screen is now the first View struct that isn't a preview host.

On the local iOS prototype's current source, the parser drops one link, `DismissableBanner → EmptyView`, which came from a preview's sheet, and the two non-screens it brought in. No real screen is lost.

*The shelf.* `assignSubgraphLayout` no longer makes unreachable screens start nodes. A screen no primary start reaches still roots its own column. It's marked `isOrphanRoot` and keeps a `startOrder` after the real starts, and every node in its column is marked `unreachable`. The column layout puts those columns after the others, a wider gap away. `layout()` returns a `regions` entry around them, and the viewer draws it as a dashed box labelled "Not reachable from a start screen (N)". Unreachable screens also say so in the details panel and their screen-reader label. Links from the shelf into the map are cross-column, so they're hidden by default.

The metrics no longer count links out of the shelf as forward links, because no journey passes through them and the viewer hides them. That changes the crossing figures, so they're shown both ways:

| Map (local, re-ranked) | Start columns | Shelf screens | Crossings, counting shelf links | Crossings |
|---|---|---|---|---|
| iOS, 91 screens | 10 → 3 | 9 | 156 → 154 | 33 |
| iOS demo, 85 screens | 10 → 6 | 12 | 145 → 144 | 46 |
| Android, 73 screens | 7 → 3 | 10 | 140 → 140 | 67 |
| Android demo, 73 screens | 5 → 1 | 22 | 151 → 151 | 60 |

The layout itself barely changes crossings. Most of the crossings measured before this step were links from unreachable screens into the map, which the viewer now hides. On the Android demo the 22 shelf screens are mostly web footer pages, which a fresh crawl with 3.7 shouldn't bring in at all. The 91-screen iOS map still shows its old preview host on the shelf until it's re-parsed. Areas rose by 0.1–0.2M because of the shelf gap.

Tests: three Swift parser tests (preview code and hosts left out, a used View struct with "Preview" in its name kept, and preview-block stripping), all failing on the old parser. The Swift fixture gains a preview host with a link, a named `#Preview` and a `PreviewProvider`. A new sheet-flow check places the unreachable step on a labelled shelf after the columns. The builder test for orphans now expects unreachable, not start. Three known gaps are cleared: sheet-flow's "unreachable first step is not a start column" and "forward links don't cross", and preview-host's "a preview host is not a start column". 20 known gaps remain across the test suites. The "iOS: orphaned nodes" entry in `future-ideas.md` is marked done.

**3.9 Static web columns (2026-12-09).** A new module, `src/web-sections.js`, gives web maps with no start pages, tabs, rows or visit order a column per URL section. `buildViewer` runs it, so it applies to static maps built without `--from` and to any saved map when its viewer is rebuilt. `scripts/lib/rerank.js` runs it too, so the layout report can measure saved maps.

The plan's rule, the first path segment with the most-linked page as start, needed three changes once it met real maps:

- *Kit folders.* A section whose pages mostly sit in two or more subfolders is split by subfolder. Without this, a kit-style `/pages/` folder is one 194-page column. A section of one page joins its parent's column, and top-level pages with nothing below them share the root column.
- *Entry page, not most-linked.* In a linear flow every page has one incoming link, so "most-linked" picked a page halfway down the flow. The start is now the page other sections link to most, then the one that reaches most of its section, then the most-linked overall.
- *Unlinked pages hang under the start.* Static analysis finds few links inside a section: 9 in a 47-page section on the 326-page map. Pages the entry page doesn't reach used to sit beside it as extra roots, which made every column one very wide row. They're now one row down, and the layout hangs them under the start, after the pages it links to, so many of them wrap into the leaf grid (3.3). This rule is generic: a parentless card one row below its column's start hangs under the start. No native map has such cards, so native layouts don't change.

Section starts are start nodes, so their badge shows the section path instead of START, and the details panel names the section. Links between sections are cross-column links, which the viewer hides by default.

| Map (local, re-ranked) | Columns | Area | Canvas | Crossings (all links) | Crossings inside sections | Upward (inside sections) | Through cards |
|---|---|---|---|---|---|---|---|
| Web, 326 pages | 0 → 27 | 183.9M → 66.3M | 33678×5460 → 24608×2695 | 2152 → 4139 | 140 | 4 → 112 (21) | 30 → 13 |
| Web, 246 pages | 0 → 18 | 92.9M → 49.9M | 17008×5460 → 18500×2695 | 926 → 915 | 244 | 13 → 48 (36) | 12 → 14 |

Maps are half as tall and a third to two thirds the area. The crossing and upward counts include links between sections (211 and 51 of them), which now run between columns and are hidden by default. Before this step every link was drawn. Counting only links inside sections, which are the ones shown by default, crossings are 140 and 244. Native maps are unchanged.

What's not better: both maps are now one long band of columns, wider relative to their height (aspect ratio 6.2 → 9.1 and 3.1 → 6.9). Wrapping columns into several bands would fix that and is a separate change. Some section pages link up to a page on a higher row, because the unlinked pages that hang under the start can link to each other in any direction.

Tests: a new `test/web-sections.test.js` (9 tests) covers the root column, splitting by subfolder (and not when few pages sit in subfolders), folding one-page sections, the entry-page choice, unlinked pages staying in the column a row down and wrapping into a grid, maps with structure left alone, and the input graph left unchanged. The static-sections fixture now goes through `assignSectionColumns` as the viewer build does, which clears its "each URL section is its own column" known gap. 19 known gaps remain. The "Virtual subgraph-owner inference for web static maps" entry in `future-ideas.md` is marked replaced.

**3.10 Determinism test (2026-12-09).** The determinism check now shuffles each fixture twice, with fixed seeds, and asserts identical positions. Before, it only reversed the arrays.

It shuffles nodes freely, but keeps each page's own links in their original order. That order is real information: sibling order follows it, so a page's first link continues the line down. A shuffle that reorders one page's links is a different map, and gives a different layout on purpose. Links from different pages can be in any order.

Two things were order-dependent:

- The positions object's key order followed the node array. `deepEqual` doesn't compare key order, so this didn't matter, but an early probe that compared JSON strings flagged every fixture.
- Dagre. It was given nodes and edges in array order, and its result depends on that order. It now gets nodes by visit order, then id, and edges grouped by source in that node order, each source keeping its own link order. Edge ids and the returned arrays are unchanged. This affects maps laid out by dagre: scenario maps, and the per-start passes for web maps with several `--from` pages.

The row and column assignment (`assignSubgraphLayout`, re-run through `rerank` on shuffled fixtures, and `assignSectionColumns`) was already order-independent. A new test in `test/web-sections.test.js` covers the section columns.

Tests: the determinism check passes on all 12 fixtures, which clears 9 known gaps. On the old layout code it fails on revisited-row. With these seeds scenario-visits happened to pass, although 13 of 20 random node shuffles changed it. 10 known gaps remain in the suite. One of them is a layout fixture gap, "revisited-row / forward links point down": scenario rows can put a step beside the step before it.

Real maps: native and section-column maps are unchanged. Six dagre-laid scenario and web maps move slightly, because dagre now sees a different order. For example, nhsapp-nav: crossings 21 → 24, area 15.1M → 13.2M. breast-screening: crossings 2 → 0. Two small recordings grow by 0.2–0.3M.

*Where Phase 3 stands.* All layout fixtures pass except the revisited-row gap above (fixed below). The two static web maps' section columns now wrap into bands (see the follow-up to 3.9). The "maps look hand-drawn" check is the maintainer's.

**Follow-up to 3.9: section columns wrap into bands (2026-12-09).** Step 3.9 left both static web maps as one long band of columns. When every column of a map is a URL section column, the layout now wraps the placed columns into bands stacked top to bottom (`wrapColumnsIntoBands` in `src/layout/index.js`). Columns keep their order and fill each band left to right. It tries each number of bands and keeps the one whose whole map is closest to 16:10. Only x and y change: rows, trees and grids inside a column are as before. Bands are two row gaps apart. Native maps, maps with a shelf and maps with `--from` start pages stay on one band.

| Map (local, re-ranked) | Bands | Canvas | Aspect | Area | Crossings (all links) | Upward (all links) |
|---|---|---|---|---|---|---|
| Web, 326 pages | 1 → 3 | 24608×2695 → 12260×5995 | 9.1 → 2.0 | 66.3M → 73.5M | 4139 → 3518 | 112 → 84 |
| Web, 246 pages | 1 → 3 | 18500×2695 → 9172×6390 | 6.9 → 1.4 | 49.9M → 58.6M | 915 → 753 | 48 → 47 |

Crossings and upward links fall because links between sections are shorter. The crossings shown by default, inside sections, are unchanged (140 and 244). Area rises by 7–9M because a short column next to a tall one leaves space below it. The 326-page map comes out at 2.0 rather than 1.6, because three bands are the closest whole number. Its third band holds three small columns at the bottom left, under the legend at fit-to-screen. No other map changes.

Tests: a new test in `test/web-sections.test.js` lays out 16 sections. It checks that they wrap into more than one band, that columns fill bands in order, that no cards overlap, and that the map is less than 3 times as wide as it is tall. It fails on the code before this change.

**Fix for the revisited-row gap (2026-12-09).** Scenario and recorded maps take their rows from visit order. A page visited before a page that links on to it could sit above it or beside it, so the journey link ran flat or pointed up. Phase 3.1's "rows follow the flow" only covered column maps.

A new builder step, `rowsFollowForwardLinks` in `src/layout-ranks.js`, moves the target of each forward link (as `classifyEdges` decides) down to at least one row below its source. Rows only move down. Two pages that link to each other and share a row are tab siblings, and they keep their row. If another link moves one of them down, the link between them is treated like any other forward link on the next pass, and the passes repeat until nothing moves. Without that, a sibling could be left above its partner.

The step runs where scenario rows are made: in the scenario runner, after its visit-order and BFS rows; in the recorder; and in the multi-scenario merge, where a shared page keeps its first scenario's row. The viewer doesn't change rows, so the universal "builder rows are kept" check still holds. `scripts/lib/rerank.js` applies the step to saved scenario maps, so the report shows its effect.

| Map (local, re-ranked) | Upward or flat | Crossings | Through cards | Area |
|---|---|---|---|---|
| Web recording, 17 pages | 8 → 2 | 1 → 0 | 2 → 0 | 2.2M → 1.3M |
| Web scenario, 17 pages | 15 → 5 | 11 → 8 | 6 → 2 | 7.1M → 5.6M |

No other saved map has a forward link pointing up or running flat except tab siblings, which are on one row deliberately. The "upward" figures on the other scenario maps (3 to 22) are all sibling pairs.

Tests: the revisited-row fixture now runs `rowsFollowForwardLinks` as its builder step. Its "forward links point down" known gap is cleared. Its row check now covers every row instead of the old three-card row, and a new check puts each step below the step that links to it. Four new tests in `test/layout-ranks.test.js` cover moving pages down, siblings keeping their row, back links and rows only moving down, and a split sibling pair. No layout fixture has a known gap now. 9 known gaps remain in the suite, all in parser, flow and normaliser tests.

**Upward links inside columns (2026-12-09).** The local real maps had forward links drawn flat or pointing up inside a column for three reasons. Each now has a fix:

- *Section maps: rows and link direction disagreed.* Each section was ranked on its own, with the builder's own idea of which links are back links, and unlinked pages were ranked apart from the start's pages. `assignSectionColumns` now finishes with `rowsFollowForwardLinks`, the step scenario maps use.
- *The leaf grid.* A child counted as a leaf when nothing hung under it in the tree, even if it linked down to another card in its column. Wrapped further down, that link pointed up. A child with a link down in its column is no longer a leaf, so it stays out of the grid.
- *Web maps with several `--from` pages and no builder rows.* Dagre laid out each start's pages separately, side by side, so a link into a page placed in another start's area ran flat without counting as a link between columns. These maps now get builder columns (`assignStartColumns`): one per start, assigned as on native maps.

| Map (local, re-ranked) | Upward or flat | Through cards | Crossings | Area |
|---|---|---|---|---|
| Web, 326 pages | 84 → 57 | 14 → 1 | 3518 → 3842 | 73.5M → 101.4M |
| Web, 246 pages | 47 → 18 | 14 → 0 | 753 → 610 | 58.6M → 75.4M |
| Android, 73 screens | 4 → 1 | 2 → 0 | 67 → 62 | 20.4M → 24.1M |
| Web, 64 pages, 3 `--from` starts | 2 → 2 | 2 → 0 | 24 → 21 | 13.2M → 14.1M |

On the two static web maps, the links shown by default (inside sections) now point up 5 and 0 times, down from 21 and 36, and run through a card 2 and 0 times, down from 13 and 14. Both maps come out close to 16:10. The cost is area, and more visible crossings (140 → 220 and 244 → 291), because rows now follow the links, which makes columns deeper, and pages with a link down no longer wrap into grids. On the 326-page map the row change accounts for most of the area. On the 246-page map it's the leaf rule. Without the leaf rule, 17 links there still point up. The Android map's area rises because one hub's children no longer wrap.

*Exceptions to "no upward links".* After these fixes, every forward link on the local maps that's drawn flat or pointing up is one of these:

- *Tab siblings on scenario and recorded maps.* Pages that link to each other and share a row are side by side on purpose: 2 to 18 per map. These are the whole "upward" count on every breast-screening map.
- *Links between columns.* A link into another column's page can't always point down. The column's rows are measured from its own start, so the other column's page may sit higher. These links are hidden until a page they touch is pointed at: 2 to 55 per map, the most on the 326-page web map, which has 27 columns. On the iOS demo, 6 more are links from a hub down to a later start, which sits on the top row like every start.
- *android-test*, an old map built before maps recorded start screens. It has rows but no start or columns, and 3 of its links point up inside them. Rebuilding it would give it builder rows.

The layout report still counts the first two, so its "upward" column isn't 0 on those maps. The target for links inside a column, which are the ones drawn by default, is met on every map except android-test.

Tests: two new layout fixtures run every universal check. grid-link is a hub with eight children, one of which links down to a page another child leads to. two-starts is a web map with two `--from` pages and a page both reach. The grid-link checks fail without the leaf rule. There are two new section tests: rows follow links from unlinked pages, and `assignStartColumns` makes a column per start and leaves other maps alone.

## Phase 4: find and explain missing screens

1. **A capture status on every node, on every platform.** `captureStatus` is one of `captured`, `failed` or `unreachable`. Add a `captureReason` such as `http-404`, `redirect`, `timeout`, `post-only`, `needs-session-data`, `launch-failed` or `no-route`. Web static and scenario modes set these from what the crawler saw.
2. **Coverage summary.** At the end of a run, print found, captured and not-captured counts grouped by reason. Write them to `meta.json`, and show them in the viewer header with a link to a list of uncaptured screens.
3. **Investigate the web gap.** Use the summary on the large static web prototype to group its uncaptured pages by reason, then fix the biggest group. Likely causes are pages that need form state or seed data, and POST-only routes.
4. **iOS deep-flow capture.** Implement [`deep-flow-capture.md`](deep-flow-capture.md) to capture `NavigationLink` chains inside sheets and covers.
5. **Android.** Report parameterised routes whose seed ID couldn't be resolved, using the same `captureReason`.

**Done when:** every map reports coverage, no screen is missing without a reason, and the iOS sheet flows are captured.

### Phase 4 progress

**4.1 A capture status on every node (2026-12-09).** A new module, `src/capture-status.js`, defines the statuses (`captured`, `failed`, `unreachable`) and the reasons, each with a short label and an explanation. Each pipeline now records what it knows:

- *Web static and runtime crawl* (`src/crawler.js`): redirects (with the target), HTTP errors (`http-<status>`; the page is still screenshotted), timeouts and load errors, and paths with no usable URL. The rebuild after a runtime crawl keeps them.
- *Web scenarios* (`src/scenario-runner.js`): visits that time out, fail or redirect. They're marked on the page's node if it's on the map, and listed in `crawlStats.failedVisits` either way. Before this, a failed visit left no trace.
- *Android* (`src/kotlin-crawler.js`): screens the test generator skipped carry its reason (`no-route` for no NavHost entry). The generator's decisions are now `planAndroidTests` in `src/android-test-generator.js`. Screens with a test but no screenshot are `not-captured-on-device`.
- *iOS* (`src/swift-spike-runner.js`): launch failures and screenshot failures, as well as the existing failed and unreachable split, now with reasons.

`buildViewer` finishes the job with `finishCaptureStatus`, so every node on a map with screenshots has a status and a reason. A screenshot means `captured`, and a jump-off page that answered with an HTTP error is `failed` with `http-<status>`. External screens are `external`. On scenario and recording maps, pages that were visited but have no screenshot are `screenshot-failed`, and pages linked but never visited are `not-visited`. Anything else is `unknown`. This covers the native recorders without changing them, and old maps when they're rebuilt with `quiver upgrade`. The viewer shows the reason's short label on cards without a screenshot, and the explanation and detail in the panel.

One finding for step 5: the Android generator never leaves a route parameter unresolved. A parameter with no default or sample value gets "1", so the `unresolved-params` reason can't happen today. The real gap is screens captured with a guessed ID, which step 5 should flag.

Previewed on the saved maps without rewriting them, most are fully captured. The 91-screen iOS map has 16 `no-route` screens. The rest of the misses are `unknown`, because those maps were made before capture statuses: 54 on the 246-page web map (29 of them form pages, which step 3 should look at), 13 on the iOS demo (prescription-order steps), 11 on android-test, and 2 on the 326-page web map.

Tests: `test/capture-status.test.js` (6 tests) covers the finishing pass for web, scenario, external, older iOS and jump-off error nodes, keeping a pipeline's reason, maps without screenshots, the reason vocabulary, and the Android test plan's skip reasons. Pipeline code that drives a browser or device isn't covered by unit tests. It was checked by loading the modules, and by the viewer and smoke tests.

**4.2 Coverage summary (2026-12-09).** `summarizeCoverage` in `src/capture-status.js` counts the screens found, captured and not captured (failed and unreachable), and groups the misses by reason, most first. `buildViewer` works it out after the capture statuses are finished, prints it at the end of every run, and returns it. Every pipeline that writes `meta.json` (static web, native, scenario, combined scenarios, the three recorders and `quiver upgrade`) saves it as `coverage`. The collection index shows "N of M captured" on each card. The viewer header shows the same count, with a link to a list of uncaptured screens grouped by reason. Choosing one goes to it and opens its panel. The list reuses the hidden-pages popover, so it has the same focus trap, Escape and click-outside behaviour.

A page captured with a problem (an HTTP error page) counts as not captured, under its reason.

Fixed on the way: scenario runs wrote `graph-data.json` again after building the viewer, with the graph as the runner made it. That undid what the build adds, including the capture statuses from 4.1 and the section and start columns from Phase 3, because the viewer reads `graph-data.json` before its inline copy. Both writes (per scenario and combined) are gone. `buildViewer` already writes the file.

Tests: two more in `test/capture-status.test.js`, for the counts and order of reasons, and for `buildViewer` returning coverage and keeping the statuses in `graph-data.json`. The header, list and panel were checked in a browser on the 91-screen iOS map: "75 of 91 captured, 16 not", one NO ROUTE group of 16, no page errors.

**4.3 The web gap (2026-12-09).** On the 246-page static web map, 54 pages have no screenshot. Grouped by section from the saved map: 22 under one regional section, 15 under an admin support section, 10 under a vaccines section, 4 in an application flow, 2 in recording and 1 in setup. The prototype's routes explain the biggest group. It gates the regional section behind a user with regions and the support section behind an admin user, and sends anyone else to its sign-in page. The default session is an organisation user, so the crawl was redirected on all 37 of those pages. Before 4.1 that showed only as a console warning.

The fix is general:

- *A reason for it.* A redirect that lands on a sign-in path (`auth`, `sign-in`, `login` as a path segment) is now `needs-sign-in`, in both the static crawl and scenarios, with an explanation that points at the config option. Other prototypes with the same problem will see it in the coverage summary.
- *A way past it.* The config option `sessionData` maps path prefixes to session values. Before capturing a page, the crawler sends the values for the longest matching prefix as a query string in the same browser context, so the page loads with that session. NHS and GOV.UK prototype kits save query values into the session before the prototype's own routes run, so no change to the prototype is needed. The values are whatever its sign-in check reads, for example the current user's id. It's documented in `docs/cli-reference.md`.

Tests: `test/session-data.test.js` (4 tests) covers prefix matching, sign-in paths, reading the config, and a real crawl of a tiny fake prototype that gates one section. That section comes out `needs-sign-in` without `sessionData` and captured with it.

*The fresh crawl.* The prototype has changed since the saved map, so the before and after are two crawls of it as it is now. Both crawls use `sessionData` for the regional section. The admin support section has since been removed from the prototype. The first crawl had 327 pages: 231 captured, 96 not (42 `http-404`, 37 `redirect`, 12 `http-500`, 3 `needs-sign-in`, 2 `timeout`). The regional section was fully reachable, with 18 pages captured, up from 0.

*The biggest group was 404s, and almost all of them were form handlers.* Of the 42, 30 were `router.post` handlers such as `answer-*`, `save-*` and `confirmed`, which the map showed as pages. A GET there answers 404. This was the known gap "POST-only route handlers become page nodes". It was much bigger on this prototype because of four problems in `src/route-parser.js`:

- It read only `app/routes.js` and `app.js`. This prototype, like many, keeps its handlers in `app/routes/*.js`, so none were seen. It now reads every `.js` file under `app/routes/`.
- It ended a handler at the first line that was just `})`, which cut bodies short at nested callbacks such as `.find(function () { … })`. It now matches braces, skipping strings and comments.
- It missed the common `redirectPath = "/next"` … `res.redirect(redirectPath)` style. It now follows a redirect through a variable assigned in the handler.
- It dropped GET handlers that had no literal redirect or render, so pages served only by a route looked like they didn't exist. All handlers are now kept. Redirect targets lose their query string (`?showErrors=yes` is the same page), and a render of `x/index` is the address `/x`.

With the handlers visible, `buildGraph` skips POST-only handlers: a POST handler with no template and no GET route at its path. Links into one (form submits) go straight on to where the handler redirects or renders, recording the handler in `via`, and the handler's own path is no longer a node. Handlers that lead only to other handlers are followed through.

*After.* 305 pages: 232 captured, 73 not (37 `redirect`, 14 `http-404`, 14 `http-500`, 6 `needs-sign-in`, 2 `timeout`). The 34 pages removed were all POST handlers (30 that answered 404 and 4 that redirected). No captured page was lost. The 12 pages added are real routes, mostly actions such as sign-out and the setup presets that redirect, plus two old route files whose templates are gone and answer 500. There are now 537 links, up from 430, because forms link to their real destinations.

*What's left.* The biggest group is now 37 `redirect`, which are pages that need something chosen earlier. These include user-management pages that need a selected user (14), vaccine and batch pages that need a selected vaccine (11), and application pages that need earlier answers (4). `sessionData` can set these per prefix, but they're specific to each prototype. A general fix would need scenario-style setup per page, so it isn't part of this step. The 14 404s are links to pages that don't exist in the prototype, and routes that need an id. The 500s are pages that error without seed data, and two stale route files.

Tests: the known-gap test for POST-only handlers is now a real test, and the web fixture's golden file changes as expected (the form links straight to its two destinations). `test/route-parser.test.js` (4 tests) covers route files in subfolders, nested callbacks, redirects through a variable, query strings, index renders, and keeping GET handlers.

**4.4 iOS deep-flow capture (2026-12-09).** Implemented as described in [`deep-flow-capture.md`](deep-flow-capture.md), under "What was built". Two things turned up on the way:

- *The chain had no edges.* The iOS prototype now writes its steps as `NavigationLink("Continue") { NextStep(...) }`, and some steps push with `.navigationDestination(isPresented:)`. The parser read neither, so today's parse had no links out of any step. That made it the known gap "standard NavigationLink forms are detected", which is now fixed, and its test passes. Flag-driven pushes are read too. On the prototype this adds 4 more push routes on the main stack as well as the deep-flow steps: 28 routes, up from 20.
- *No new state in the parent.* The design doc's sketch added `@State var quiverPath` to the parent. That can change a view's memberwise initialiser and break callers in other files. Instead, only the `NavigationStack {` token is replaced, with a generated view that owns the path.

The plan on the prototype gives the prescription flow's Steps 3–6 their own routes. Each step reuses the cover's own `flowData:` and `isPresented:` arguments. Step 1 stays unreached, which is correct.

*On the simulator*, the prototype built with the injected code and all 28 routes captured. Steps 2–6 came out as five different, correct screens, which meets the design doc's acceptance criterion. The source was restored afterwards. Two older bugs surfaced and were fixed on the way: the project finder picked an empty `.xcodeproj` folder, and the value synthesizer treated a struct that starts with a nested type as having no properties.

*Found, not fixed here.* The prototype has been reworked since the saved 91-screen map. Today's parse finds 109 screens, but only 28 routes, so 25 are captured and 72 have no route. 18 of those were captured in the old map, and 23 have no incoming link at all. This is a parser coverage gap, separate from deep flows. It was taken up in 4.6.

Tests: `test/swift-deep-flow.test.js` (6 tests). 249 tests: 242 pass, 7 known gaps, 0 fail.

**4.5 Android guessed route IDs (2026-12-09).** As found in 4.1, the Android generator never leaves a parameter unresolved. When a route's `{placeholder}` has no override, no declared default and no sample in the ViewModel, it falls back to a value by type (`"1"`, `"0"`, `"false"`). The screen opens, but probably not on a real record. `substitutePlaceholders` now returns those parameters as `guessed`, and `planAndroidTests` carries them on each test. After capture, `src/kotlin-crawler.js` marks a screen captured with a guess as `captured` with reason `guessed-params`, and the detail lists the values and the route used.

A screenshot taken with a guessed ID is still a capture, so `captured` can now carry a reason. `summarizeCoverage` counts these in `capturedWithProblems` and lists their reason in `byReason` with status `captured`. The run's summary says "N of M screens captured (K with a problem)". The viewer panel shows "Captured with a problem" for any captured screen with a reason.

On the Android prototype (parsed only, no build or device run), 12 of 38 screens have parameterised routes. Eight resolve properly: one from a declared default, seven from ViewModel samples. Four would be guesses: a message, a medicine and two prescription pages. One of the four, the message, happens to match a real record. The capture code that marks screens runs only after an on-device run, so it was checked by loading the module and by unit tests on the plan, not on a device.

Tests: two more in `test/capture-status.test.js`, for which parameters count as guessed (not overrides or ViewModel samples), and for coverage counting a guessed capture. 251 tests: 244 pass, 7 known gaps, 0 fail.

**Phase 4 status.** Steps 1–5 are done. Of the "done when" criteria: every map reports coverage, and every screen without a screenshot has a reason. On the iOS demo the prescription sheet flow is captured, Steps 2–6. Left open: the web prototype's remaining redirects, which need per-page setup, and the iOS prototype's story journeys (see 4.6).

**4.6 iOS route coverage (2026-12-09).** The gap found in 4.4 had six causes, all in the iOS fast path. None needed a new mechanism:

- *A comment between a case and its view.* In the host's `switch`, `case .profile:` is followed by a comment line before `ProfileView()`. `collectCaseViews` now allows comment lines, so Profile and the sheets and pushes behind it have routes again.
- *`.navigationDestination(item: $x) { x in … }` wasn't read.* `extractPushLinks` now treats every view built in that closure as a push, which covers an `if`/`else` on the item. Appointments opens GP appointments this way.
- *A feature folder called `Tests/` was skipped.* The source lookups ignored `**/*Tests*/**`, meant for test targets, so the prototype's test-results views couldn't be found. They now ignore `**/?*Tests/**` (`SWIFT_SOURCE_IGNORE`), which still skips `AppTests/` and `AppUITests/`.
- *Pushes to views that can't be built.* A push whose view needs arguments Quiver can't make was still routed. It landed on `EmptyView` and could be saved as that screen. The main push branch now skips these, as the sub-host branch already did. `hasRequiredInitParams` now uses `viewRequiredParams`, which finds a view in another view's file. Without that, `AppointmentCategoryView(category:)` would have been called with no arguments. `viewRequiredParams` now treats an optional `var` as defaulting to nil, and joins an attribute on its own line (`@Query(...)`) to the property below it.
- *A deep-flow step taking a binding.* A step's argument is reused from the root's call by name only if it's the same kind. `ChangePharmacyView(flowData:)` takes `@Binding`, so it gets `.constant(PrescriptionFlowData())`, not the root's plain value.
- *Sheets with `onDismiss:`.* For `.sheet(isPresented: $x, onDismiss: { … }) { Content() }`, the trigger code read the `onDismiss` closure as the content, so no trigger was injected. The route then saved the parent screen under the sheet's name. It now reads the whole call. A sheet route that still gets no trigger is dropped with the routes under it (`dropUnopenedSheetRoutes`), and the screen is reported as having no route rather than a wrong screenshot. The one left is `BeforeYouContinueView`, whose trigger needs a `TestType` value Quiver can't make.

*On the simulator,* the iOS prototype went from 28 routes and 25 screenshots to 52 routes and 40 screenshots, all different and checked by eye. Two of the previous 25 were wrong copies of their parent (`BeforeYouContinueView` and `GetHelpFlowView`). It took three builds: the first failed on the binding step above, and the second exposed the `onDismiss` sheets. The prototype's source was restored after each run.

*Still not covered: story journeys,* about 37 screens. The prototype opens them through its own registry, as `.storyJourneyCover($journeyID)` with a `JourneyID`, inside a story coordinator from the environment. That's a pattern specific to one prototype, not a SwiftUI one, so covering it needs a design decision, not a parser fix. The coverage summary lists them as having no route.

Tests: `test/swift-route-coverage.test.js` (7 tests). 258 tests: 251 pass, 7 known gaps, 0 fail.

## Phase 5: faster native capture

Measure first. `src/phase-timer.js` already times each phase. Write those timings into `meta.json` and record a baseline for the local iOS and Android prototypes, from both cold and warm starts.

1. **Readiness signal instead of fixed waits.**
   - iOS: the injected route dispatcher logs `QUIVER_READY|<route>` from the destination's `onAppear`. The host waits for it, using the log stream that `src/ios-recorder.js` already uses, with a timeout fallback.
   - Android: replace `Thread.sleep(500)` with `waitForIdle()` and the Compose `mainClock`.
2. **iOS: one launch for all routes.** Pass the whole route list at launch. The injected code works through it: reset the navigation path, push the route, wait for appearance, signal ready, and the host takes the screenshot. This removes a cold launch per route, and is expected to be the biggest iOS win.
3. **Build from a separate copy of the project.** Copy the prototype into `.cache/quiver/build/<project-hash>/`, excluding build output, and inject the hooks there. Keep that copy between runs.
   - Builds stay incremental, and the user's working tree is never touched, so there's no restore step to fail.
   - Watch for relative Swift package paths, `local.properties`, and signing settings.
   - Applies to both platforms and to both recorders.
4. **Screenshot cache.** Key on: hash of the screen's source files, injected-harness version, device model, OS version and route. On a hit, reuse the stored screenshot. Base it on `src/web-jumpoff-cache.js`.
5. ~~**Gradle flags.**~~ Dropped 2026-12-10: after 5.3 a warm Android build takes 0.6 seconds, so there's nothing left to save. Pass `--build-cache` and, where the project allows it, `--configuration-cache`. Skip `assemble` when the build copy's inputs haven't changed.
6. ~~**(Optional) parallel iOS simulators.**~~ Not done, 2026-12-10; see "Phase 5 result" below. Shard routes across cloned simulators (`simctl clone`). Only do this if step 2 leaves iOS meaningfully slower than Android.

**5.0 Timings in meta.json (2026-12-09).** Every run now adds its timings to the `meta.json` files it writes: `timings.totalMs`, and `timings.phases`, a list of `{ name, ms }`. meta.json is written before the run ends, so `addTimingsToMeta` in `src/phase-timer.js` adds them once the timer stops. The iOS fast path and the Android runner take the timer and split "Screenshots" into `Screenshots: inject` (iOS only), `build`, `install`, `capture` and `finish`, so the baseline shows where native time goes. Tests: `test/phase-timer.test.js` (2 tests). 260 tests: 253 pass, 7 known gaps, 0 fail. Checked on the repo's web, Android and iOS fixtures without screenshots.

**Baseline (2026-12-09).** On the iOS prototype, using the fast path, 52 routes, with coverage of 40 of 119 in both runs:

| Phase | Cold | Warm |
|---|---|---|
| Inject | 1.3s | 1.0s |
| Build | 27.8s | 8.2s |
| Install | 0.3s | 0.3s |
| Capture | 125.7s | 126.1s |
| Total | 155.4s | 135.9s |

"Cold" means Quiver's DerivedData folder was deleted first. Xcode's shared module cache was left alone, so a first-ever build will be slower. Capture is over 90% of a warm run, at about 2.4 seconds a route: a cold app launch plus the fixed 1.5-second settle. That supports steps 1 and 2: a readiness signal instead of the settle, and one launch for all routes. Build-copy and caching (steps 3–5) can only save the 8 seconds of a warm build.

On the Android prototype, on an Android 16 emulator, 38 screens, with coverage of 38 of 49 in both runs (4 with a guessed ID):

| Phase | Cold | Warm |
|---|---|---|
| Build | 3.8s | 0.6s |
| Install | 0.4s | 0.5s |
| Capture | 45.9s | 44.3s |
| Total | 50.7s | 46.2s |

"Cold" means the Gradle daemon was stopped first. The build output in the prototype was kept, so Gradle had little to do. Capture is again over 90%, at about 1.2 seconds a screen, inside one instrumented-test run. iOS is about twice as slow a screen, because each route is a fresh app launch.

*Getting the Android baseline needed two fixes.* Neither had shown up before, because the Android capture path hadn't been run on this prototype since it changed:

- *No instrumented-test dependencies.* The prototype's app module has no `androidTestImplementation` lines, so the generated `QuiverCapture.kt` didn't compile ("Unresolved reference 'Test'"). `addTestDependencies` in `src/kotlin-crawler.js` now adds the missing ones for the run, inside the module's `dependencies { }` block, marked `[quiver-injected]`, and the build file is restored with the other injected files. These are Compose `ui-test-junit4` with the module's Compose BOM, `androidx.test.ext:junit`, `androidx.test:runner`, Espresso 3.7 and `junit`.
- *Android 16.* Every test failed with `NoSuchMethodException: InputManager.getInstance`. Compose's test library pulls in an older Espresso that calls a method Android 16 removed. Espresso 3.7 fixes it, so it's part of the added block.

The runner now saves the full test output as `android-instrumentation.log` in the map's folder, and prints the first test error. Before, it printed only "Error in testX", which hid both problems. Tests: `test/android-test-deps.test.js` (4 tests).

*Found, not fixed.* Two groups of Android screenshots are identical. `familyCarer/trusted/remove`, `/reason` and `/confirm` all show the trusted-person list, and `familyCarer/trusted/success` shows Home. These routes probably go back straight away when opened on their own with sample data. That's a capture-correctness issue, like the iOS sheet copies fixed in 4.6. Quiver could detect a screenshot identical to another route's and flag it.

The emulator also hung once on its saved Quick Boot snapshot (adb offline, idle CPU). A cold boot (`-no-snapshot-load`) fixed it. That's worth a line in the Android docs if it happens again.

**5.1 Readiness instead of fixed waits (2026-12-09).**

*Android.* The generated test no longer sleeps 500ms per screen. After `waitForIdle()`, which covers Compose animations, `captureWhenStill()` captures frames until two in a row match (`Bitmap.sameAs`), up to 1.5 seconds. That covers work outside Compose, such as images loading. Warm capture went from 44.3s to 31.2s (a 30% saving), and the whole run from 46.2s to 36.6s. All 38 screens were captured, 37 identical to the baseline and 1 with a tiny difference.

*iOS.* The injected code now prints `QUIVER_READY` after the route's last navigation step. That step can be in the host's push, a sheet trigger whose sheet is the last segment, a sub-host's push, or a deep flow's push. Before printing, it waits until no layer in the app's windows has a one-off animation running, checked every 50ms for up to 1.5 seconds. Repeating or long animations, such as spinners, are ignored. The host launches with `simctl launch --console-pty`, which streams the app's stdout, waits for that line, then takes one screenshot. With no line after 6 seconds (7.5 for deep-flow steps), it falls back to the old 1.5-second wait plus a still-screen check, and lists those routes.

The iOS speed is unchanged: 126.4s of capture against 126.1s. The fixed 1.5 seconds was mostly covering the app's launch, not the animation. The runner now reports where the time goes. In order:

1. A still-screen check on the host (screenshots until two match) was *slower*, at 155.5s. Each `simctl io screenshot` takes about 0.5 seconds whatever the format, and the first one usually landed mid-animation, so a route took three.
2. A check inside the app for any layer animation hit its time limit on most screens (262s), because something in the app's windows is always animating.
3. Ignoring repeating and long animations gave 1.9 seconds to ready (launch, navigation and animation) plus 0.4 seconds for one screenshot: 126.4s. A few screens, such as GP appointments and Activity, still hit the limit, which is why it's now 1.5 seconds, not 3. That last change wasn't rerun.

The screenshots match the baseline's apart from content that changes by itself: the real clock time the app shows ("Updated today at 8:47pm") and the translucent back buttons.

The iOS readiness signal is still what step 2 needs. With one launch for all routes, the host must know when each route is ready, and launching is most of the 1.9 seconds, so that's where the iOS saving is.

Tests: `test/readiness.test.js` (7 tests). It runs the host code against a fake `xcrun` on PATH, and checks the generated Swift and Kotlin. 271 tests: 264 pass, 7 known gaps, 0 fail.

**5.2 iOS: one launch for all routes (2026-12-09).** The injected code now reads the route from a shared `QuiverRoute` type, added once to the host view's file, instead of each task parsing the launch arguments. With `-quiverRoute <route>` it works as before. With `-quiverBatch`, the host writes the routes to `quiver-routes.txt` in the app's `tmp` folder (found with `simctl get_app_container`) and launches once. For each route the app prints `QUIVER_START|<i>`, replaces the navigation path with the route's in one go, and prints `QUIVER_READY|<i>` once the screen is still. The host takes the screenshot and creates `quiver-ack-<i>` in the same folder, and the app moves on. If the app crashes or stalls on a route, that route is marked failed and the app is relaunched from the next one, up to 5 times. If batch mode never starts, for example with code injected by an older Quiver, every route goes through one launch each. `batch: false` turns it off.

Not every route is batched. The first two simulator runs showed why:

- *Sheets and covers.* Resetting the navigation path doesn't close a sheet, and dismissing it from UIKit (`dismiss(animated:)`) left SwiftUI's state out of step, so later screens came out wrong. Routes that open a sheet or cover, or carry on inside one (14 on this prototype), get a launch of their own.
- *The home route and going back to it.* Popping to the root between routes looked like the user returning home. The prototype reacts to that, by moving its story on and resetting the path, and most later screenshots showed Home. Now the app goes straight from one route's path to the next without passing through the root, and the home route gets a launch of its own.
- Turning animations off (`UIView.setAnimationsEnabled(false)`) was tried and dropped. It made no difference to speed once the two problems above were fixed.

Warm run on the iOS prototype, 52 routes: 37 in one launch and 15 with a launch each. Capture went from 126.4s to 81.3s (a 36% saving), and the whole run from about 136s to 91.4s. Coverage is unchanged at 40 of 119 with no failures. Every route signalled ready. Against the 5.1 screenshots, 14 differ by more than a small area, all from content that changes by itself: the clock time the app shows, the story state on Home (whether the video invite has arrived yet), and message times.

The batched routes take about 1.2 seconds each, against 2.3 for a launch each, so the separate launches are now nearly half the capture time. Closing sheets properly from the injected code (resetting the sheet's own state, which the sheet trigger already sets) would let those 14 routes join the batch too. That's left as a follow-up.

Tests: 4 more in `test/readiness.test.js`. Three run the batch against the fake `xcrun`, which now acts like the app: a full run, a crash mid-run with the relaunch, and batch mode never starting. One checks the generated Swift. 275 tests: 268 pass, 7 known gaps, 0 fail.

**5.3 Build from a separate copy (2026-12-10).** The native capture paths (the iOS fast path, the XCUITest path and Android) and both recorders now inject into a kept copy of the prototype and build from that. `src/build-copy.js` syncs the prototype into `~/.cache/quiver/build/<folder name>-<hash of its path>/` (under `$XDG_CACHE_HOME` when set, like Quiver's other caches, rather than `.cache/quiver/build/` in the working folder). The sync is `rsync -a --delete`:

- Modification times are kept, so Xcode and Gradle only rebuild what changed.
- Files deleted from the prototype go from the copy too.
- Build output, `.git`, `.gradle`, DerivedData, `xcuserdata` and similar folders aren't copied, and the copy's own versions are kept between runs, so builds stay incremental.

The iOS injector gets the parsed views with their paths pointed into the copy. The Android runners find the app module in the prototype, then use the same one in the copy. Build errors are shown with the prototype's paths. Recorded `.flow` files still go into the prototype's `scenarios/` folder. Injected files are still restored afterwards, in the copy, and the next sync resets them anyway.

Quiver builds in the prototype's own folder, as before, and says why, when:

- the project refers to files outside its folder: a relative Swift package, a `../` file reference in the Xcode project, a workspace reference outside it, or a Gradle `includeBuild` or `projectDir` outside it;
- the Gradle root (where `gradlew` is) is above the prototype folder;
- the sync fails;
- `QUIVER_BUILD_IN_PLACE=1` is set.

`local.properties` is copied as it is: its SDK path is absolute, so it still works. Simulator builds aren't signed, so signing settings didn't matter here.

Runs on both prototypes, first a new copy and then the same copy again:

| | iOS, new copy | iOS, again | Android, new copy | Android, again |
|---|---|---|---|---|
| Sync | 0.2s | 0.1s | 0.2s | 0.0s |
| Build | 19.8s | 8.6s | 30.6s | 0.6s |
| Capture | 81.5s | 78.9s | 30.6s | 29.4s |
| Total | 105.4s | 89.2s | 62.9s | 31.4s |

The second runs match the in-place warm builds (8.2–8.7s on iOS, 0.6s on Android), so the copy costs nothing once it exists. The first run in a new copy is a cold build. The copies take 16 MB (iOS) and 263 MB (Android, mostly Gradle output). Coverage is unchanged: iOS 40 of 119 and Android 38 of 49. On Android, 37 of 38 screenshots are identical to 5.1's, and 1 differs by a few pixels. On iOS the differences are the dates the prototype works out from today's date. `git status` in both prototypes showed nothing from Quiver.

Tests: `test/build-copy.test.js` (5 tests). 280 tests: 273 pass, 7 known gaps, 0 fail.

**5.4 Screenshot cache (2026-12-10).** `src/screen-cache.js` caches each captured native screenshot, and the iOS fast path and Android capture reuse it when nothing that could change the screen has changed. Keying on the screen's own file alone wasn't safe, because screens are built from shared code. The key covers:

- the screen's source file;
- the files of the screens it uses (its file mentions a type or function another screen's file declares, followed by `(` or `{`), followed transitively, and on iOS those of the screens above it on its route;
- one hash of every other project file. Editing a model, sample data, a shared component, an asset or a build file recaptures every screen. Markdown, `scenarios/`, tests and Quiver's own output are left out;
- the device: model and OS version, plus appearance and text size on iOS, and screen size, density, font scale and dark mode on Android;
- the route, including overrides;
- a hash of Quiver's own capture code for that platform, instead of a version number to remember to bump.

Entries last 24 hours, like the web jump-off cache, because prototypes often show dates worked out from today. Only captured screens are stored. Android's guessed-ID warnings are worked out from the route plan each run, so they stay on the map. Lookups happen before the build: if every screen hits, Quiver skips build, install and capture. Otherwise iOS captures only the missed routes, and Android generates tests only for the missed screens. `--no-screen-cache` and `--clear-screen-cache` turn it off for a run and delete it. Hashing takes 0.1–0.2 seconds per run on the two prototypes.

Runs on both prototypes: a run that fills the cache, a run with everything cached, then a run after deleting 5 entries from the cache (rather than editing the prototype):

| | iOS | Android |
|---|---|---|
| Fill the cache | 93.6s | 32.7s |
| All cached | 1.5s | 0.5s |
| 5 entries deleted | 22.2s (5 routes captured) | 9.0s (5 tests) |

Coverage was the same in every run: iOS 40 of 119, Android 38 of 49 with 4 guessed IDs. All cached screenshots were byte-identical to the first run's. On Android the 5 recaptured screens were identical too. On iOS 3 of the 5 were, and 2 differed only in the shading of the home indicator. On iOS the 1.5 seconds with everything cached is mostly the build-copy sync and injection, which run before the lookup because the route plan comes from the injector.

Tests: `test/screen-cache.test.js` (7 tests). 287 tests: 280 pass, 7 known gaps, 0 fail.

**5.4a Sheet routes in the single iOS launch (2026-12-10).** The follow-up from 5.2. Routes that open a sheet or cover, or go on inside one, now run in the one launch with the rest. Only the home route keeps a launch of its own, because the prototype reacts to arriving back on Home. For each route, `QuiverRoute.runBatch`:

1. posts `QuiverRouteWillChange`. Every injected sheet trigger closes the sheets it controls by setting its state back (`false`, or `nil` for an item). Closing them through SwiftUI's own state keeps it in step, where 5.2's UIKit dismiss didn't;
2. sets the route and navigates;
3. waits until nothing is presented, up to 2 seconds, because a sheet can't open while the last one is still closing;
4. posts `QuiverRouteDidChange`. Sheet triggers on screen open the new route's sheets. A trigger that appears during step 3 waits for it to finish (`untilSettled`).

The first simulator run showed a second problem. A sheet can stay on screen from one route to the next, so the pushes inside it (sub-NavigationStacks and deep-flow stacks), which only ran when their view appeared, didn't run again. Two routes showed the screen before theirs. Those pushes now also run on `QuiverRouteDidChange`, once per route (`QuiverRoute.claim`). Each first clears its own stack and waits for the pop to finish animating (`untilStill`). Without that wait, one screen came out blank, because the pop and the next push overlapped.

Warm run on the iOS prototype, cache off: 51 of 52 routes in one launch, every route signalled ready, and capture went from 81.5s to 63.2s (22% faster). The whole run went from about 91s to 74.8s, against 135.9s at the baseline. Coverage is unchanged at 40 of 119. Every screenshot shows the right screen. The differences from 5.4's run are the times the app shows, translucent backgrounds, and the Dynamic Island showing in two screenshots.

Tests: 2 more in `test/readiness.test.js` check the generated Swift: sheets close and reopen in the right order, and pushes inside sheets run again once per route. 289 tests: 282 pass, 7 known gaps, 0 fail.

**Done when:** warm iOS and Android runs are clearly faster than the recorded baseline, with no change in coverage (Phase 4 summary) or layout (Phase 1 report).

**Phase 5 result (2026-12-10).** Done. Warm runs on the two local prototypes, with the screenshot cache off:

| | Baseline | After Phase 5 | Everything cached |
|---|---|---|---|
| iOS, 52 routes | 135.9s (capture 126.1s) | 74.8s (capture 63.2s) | 1.5s |
| Android, 38 screens | 46.2s (capture 44.3s) | 31.4s (capture 29.4s) | 0.5s |

- *Coverage* is unchanged: iOS 40 of 119, Android 38 of 49 with 4 guessed IDs.
- *Layout* is unchanged. `scripts/layout-report.js` gives identical figures for the baseline maps and the new ones on both prototypes: iOS 119 nodes, 3 start columns, 0 overlaps, 2 upward links, 108 crossings; Android 49 nodes, 1 start column, 0 overlaps, 21 crossings.
- The prototypes are no longer touched: every run injects into and builds from a kept copy (5.3).

*Step 5.6, parallel iOS simulators, is not done.* iOS capture is still about twice Android's, which the step named as the condition. It isn't worth it now:

- Each route in the single launch takes about 1.2 seconds, and half of that is the screenshot itself (`simctl io screenshot` takes about 0.5 seconds). Two simulators would save at most about 30 seconds of a 75-second run.
- Each clone has to boot and have the app installed first, which would eat much of that saving on a cold run, and each simulator adds to the machine's memory use. (Not measured.)
- With the screenshot cache, a repeat run captures only the screens that changed, so the full capture time matters much less.

Revisit it if a prototype with several hundred routes is too slow even with the cache.


## Phase 6: clean-up from the code review

These were found in the 2026-12-02 review. Do them when they're nearby, or at the end.

- ~~**Move the viewer's CSS and JS out of template strings.**~~ Done 2026-12-10, see 6.1 below.
- ~~**Merge the duplicated helpers.**~~ Done 2026-12-10, see 6.2 below.
- ~~**Decide the future of the XCUITest path.**~~ Done 2026-12-10: removed, see 6.3 below.
- ~~**Verify the iOS recorder on the Simulator.**~~ Done 2026-12-10, see 6.4 below.
- ~~**Replace fixed waits in the web scenario runner.**~~ Done 2026-12-10, see 6.5 below.
- ~~**Android multi-device handling.**~~ Done 2026-12-10, see 6.6 below.
- ~~**Windows browser opening.**~~ Done 2026-12-10, see 6.7 below.
- ~~**Server writes.**~~ Done 2026-12-10, see 6.8 below.
- **Housekeeping:** partly done 2026-12-10, see 6.9 below. Left for the maintainer:
  - delete the old `flow-map-output/` folder in the checkout (189 MB, last written May 2026), then drop it from `.gitignore`. Keep it in `src/screen-cache.js`'s exclusions, which skip old output folders inside prototypes;
  - update stale paths in `.claude/settings.local.json` (personal and untracked);
  - prune merged branches (13 are merged into `main`);
  - major dependency upgrades: commander 12 → 15, glob 11 → 15, minimatch 10 → 11, ora 5 → 10. The `glob` and `minimatch` ones also clear moderate `npm audit` warnings.

**6.1 Viewer CSS and JS in their own files (2026-12-10).** The viewer's stylesheet, script and theme bootstrap are now plain files: `src/viewer/viewer.css` (1,243 lines), `src/viewer/viewer.js` (2,249 lines) and `src/viewer/theme-bootstrap.js`. `build-viewer.js` reads them and writes them into each output folder as before (`styles.css`, `viewer.js`, `theme-bootstrap.js`), so nothing changes for users or for `build-index.js`, which also writes the bootstrap. `build-viewer.js` went from 3,876 lines to 383.

Each file was written from the old function's own output, so escapes in the template strings come out exactly as they did. Checked by building the Swift and Kotlin fixture maps before and after: `styles.css`, `viewer.js`, `theme-bootstrap.js`, `layout.js` and the vendor files are byte-identical, and the HTML and JSON differ only in timestamps and generation IDs. 289 tests: 282 pass, 7 known gaps, 0 fail. Both smoke scripts pass. `scripts/smoke-test-phase4-runtime.js` fails with or without this change, because it opens a fixed local map (`quiver-output/maps/<name>`) that no longer exists.

**6.2 Shared helpers (2026-12-10).** Two new modules hold code that was copied between files:

- `src/recorder-common.js`, for both native recorders: `writeFlowFile`, `pngDimensions`, `awaitFinish` and `sleep`, which were identical in both, and `parseMarkerLine`. The two `parseNavLine` functions weren't the same: iOS returns `{ name }` and Android `{ route, args }`. Each recorder keeps its own `parseNavLine`, now a three-line wrapper around `parseMarkerLine`. Android's `parseWebLine` splits its line differently and stays as it is.
- `src/ios-host.js`, for building and running on the Simulator: `findDeveloperDir` and `findXcodeProject` (the copies differed only in comments and error wording; the clearer messages from `swift-crawler.js` were kept), plus `getScheme`, `findOrBootSimulator`, `findBuiltApp`, `extractBundleId`, `formatBuildError` and `run`. The iOS recorder used to import those from `swift-spike-runner.js`, so it now depends on `ios-host.js` instead of on the capture runner.

Unused imports left behind were removed. One more test in `test/recorders.test.js` covers the shared parser, both recorders' `parseNavLine` and `formatBuildError`. 290 tests: 283 pass, 7 known gaps, 0 fail. Both smoke scripts pass. The recorders weren't run on a device: they only moved code.

**6.3 XCUITest path removed (2026-12-10).** `src/swift-crawler.js` and `src/xctest-generator.js` (about 960 lines) are gone. They ran only for prototypes with no `NavigationStack(path:)`. They needed a UI test target, launched the app fresh for every screen and tapped through by matching labels. None of Phase 4 or 5 had reached them: no capture status or reasons, no readiness signal, no cache, no timings. They had no tests and hadn't run in this workstream, because the local iOS prototype uses `NavigationStack(path:)`.

A prototype without `NavigationStack(path:)` now gets its map without screenshots. Quiver says why when it skips the step and points to `--record`, and every screen is marked unreachable with a new reason, `needs-navigation-path` ("NOT CAPTURED"), which explains the same on the map. Rendering each screen directly, whatever the navigation style, is in `future-ideas.md`.

`swift-spike-runner.js` is renamed `src/ios-capture.js`, since it's now the only iOS capture path. The screenshot cache's harness hash covers `swift-injector.js` and `ios-capture.js`. The README, `docs/ios-support.md` and `docs/how-it-works.md` no longer describe XCUITest, and the iOS requirements no longer ask for a UI test target.

**6.4 iOS recorder verified on the Simulator (2026-12-10).** Title-first screen naming works: a 7-screen recording on the local iOS prototype named every screen correctly, and the map branches instead of drawing one vertical line. Three bugs found and fixed in `src/ios-recorder.js` and `src/recorder-common.js`: web pages captured before they loaded (now retaken once the page settles), returns from a sheet not recorded (the hook now reports the visible screen when a sheet is dismissed), and the recorder not exiting when its input is piped (stdin is released when recording finishes). A second, shorter recording confirmed all three. A `WKWebView` placed directly in a SwiftUI view still needs SPACE. Details are in `native-recorder.md`.

**6.5 Web scenario waits (2026-12-10).** The scenario runner had nine waits of "network idle or 3 seconds, whichever first" (not ten plain sleeps; the explicit `Wait` step stays). The real problem was after clicks and submits, which use `noWaitAfter`: the old page was usually already network-idle, so the wait could end before the click's navigation reached the server. A test with a form whose server takes 1.5 s showed the old wait reading the form page instead of the page it led to.

New `src/page-settle.js`:
- `watchNavigation(page)` is started before a click, link, button or submit. It notices whether the action started a main-frame navigation (within 0.5 s), waits up to 15 s for it to arrive, then settles the new page. If nothing navigated, it only waits for the DOM to stop changing.
- `settlePage(page)`, used after `goto` and before snapshots: the load event (up to 10 s), network idle (still capped at 3 s, for pages that poll), then no DOM changes for 300 ms and web fonts loaded (up to 3 s). It never throws, and it waits again if a script navigation replaces the document mid-wait.

Cost: a click that doesn't navigate now waits about 0.8 s instead of 0.5 s; a page that never goes network-idle still costs about 3 s. Tests: `test/page-settle.test.js`, against a local server with a slow submit, a page that draws itself late, a page that polls and a click that stays put; the old wait fails the first. Checked on a real web prototype the same day with a temporary scenario (deleted afterwards): sign in through a form that submits and redirects, then `Snapshot`. The old waits captured the sign-in form instead of the page it led to; the new ones captured the right page. The settle calls added about 2 s in all. Most of the run's time goes on redirect probing (`page.goto` for every unresolved link on the captured pages), which is unchanged.

Two things this showed:
- ~~**A screenshot that fails aborts the whole run.**~~ Fixed 2026-12-10. Another submit led to a page the prototype's server never finishes sending (`readyState` stays "loading"), and Playwright's screenshot timed out after 30 s waiting for fonts. The old waits never reached that page, so they didn't hit it. `visitPage` now catches the failure: the page stays on the map with no screenshot, marked failed with reason `screenshot-failed` and Playwright's message as the detail, and the run carries on. Test: `test/page-settle.test.js` serves a page that never finishes.

  Re-running the scenario on the real prototype confirmed it: `/appointments` is on the map as failed with the timeout message, and the run went on to the next page. But the run then never exited, which turned up three bugs in `startServer` and `stopServer` (`src/crawler.js`), all fixed:
  - **Servers that ignore SIGTERM were never force-killed.** `stopServer` only sent SIGKILL `if (!child.killed)`, but Node sets `killed` once a signal is sent, not once the process exits. It now checks `exitCode` and `signalCode`.
  - **Processes the server started were left running.** The prototype's server, still busy with the stuck request, ignored SIGTERM. Once it was killed, the `esbuild` service it started was orphaned, still holding the server's stderr pipe, which kept Quiver running for good. `stopServer` now lists the server's descendants (`pgrep -P`, recursively; where there's no `pgrep` this is skipped) before stopping it, kills any still running afterwards, and closes the server's pipes. The server isn't started in its own process group, so Ctrl-C still stops it along with Quiver.
  - **Every web run lasted at least 15 s from server start.** The "give up waiting for the server" timer was never cleared once the server was up. It now is.

  Test: `test/stop-server.test.js` starts `test/fixtures/stubborn-server`, a server that ignores SIGTERM and starts a helper sharing its output, then checks that `stopServer` stops both and that the process exits. A final re-run on the real prototype exited as soon as the map was built, leaving nothing running.
- ~~**Redirect probing is slow:**~~ Done 2026-12-10, see 6.10 below.

**6.6 Android with several devices (2026-12-10).** Choosing a device already honoured `ANDROID_SERIAL`; the gaps were in booting an emulator when none was ready, in `src/kotlin-crawler.js`:
- `adb wait-for-device` and `adb shell getprop sys.boot_completed` ran without `-s`. Any other device attached, or plugged in during the boot, made them wait on the wrong device or fail with "more than one device", and Quiver then used whichever device was listed first. The emulator now starts on a free console port (`-port`, from 5554, skipping ports attached emulators use, even offline ones), so its serial `emulator-<port>` is known up front. Every wait targets it with `-s`, and it's the device Quiver uses.
- The blocking `execSync("sleep 2")`, which doesn't exist on Windows, is now an in-process wait (`Atomics.wait`). The emulator binary is looked for as `emulator.exe` on Windows.
- Device choice is a pure function, `chooseDevice`. It now reports an `ANDROID_SERIAL` device that's attached but unauthorised (with a pointer to the USB debugging prompt) or offline, lists states when the serial isn't found, and with several ready devices and no `ANDROID_SERIAL` says which one it picked.

Tests: `test/android-devices.test.js` (3 tests) covers reading `adb devices` output, device choice and port choice. Checked the same day on the Android Emulator: with one emulator already running as `emulator-5554`, `bootEmulator` (exported, with `listAllDevices`, for this kind of check) booted a second AVD as `emulator-5556` in 6 s and returned that serial; `adb -s emulator-5556` confirmed the AVD and `sys.boot_completed=1`. With both attached, the old command `adb shell getprop sys.boot_completed` fails with "more than one device/emulator". `chooseDevice` picked `emulator-5554` with the note naming both, and `ANDROID_SERIAL=emulator-5556` picked the new one. The second emulator was shut down afterwards.

**6.7 Opening the viewer in a browser (2026-12-10).** `openInBrowser` in `bin/cli.js` ran `start "<path>"` on Windows, where `start` takes a quoted first argument as the window title, so it opened an empty console instead of the viewer. It also built a shell string on every platform, so a path containing `"`, `$` or backticks broke or was expanded. It's now `src/open-in-browser.js`:
- macOS runs `open <target>` and Linux `xdg-open <target>`, as a single argument with no shell.
- Windows runs `cmd.exe /d /c start "" "<target>"`: an empty title first, the target in quotes (a literal `"` encoded as `%22`), and passed verbatim so Node doesn't add its own quoting.
- It doesn't wait for the browser, and ignores failures, as before (the path is printed anyway).

Tests: `test/open-in-browser.test.js` (2 tests) checks the command for each platform, including spaces, quotes, `$` and a URL with `&`. On macOS, a page in a folder whose name has spaces, quotes and `$` opened from the real function. Not run on Windows.

**6.8 Who can save to the map server (2026-12-10).** `src/server.js` listened on every network interface and accepted any `PUT`, so anyone who could reach it, on the same network or on a deployment, could overwrite layouts and hidden pages. Now:
- `serve` listens on `127.0.0.1` by default. `--host` (or `QUIVER_HOST`; not `HOST`, which zsh sets to the machine name) changes it. The `Procfile` passes `--host 0.0.0.0`.
- Every non-GET API request goes through `checkWrite`. With `QUIVER_TOKEN` set, it needs `Authorization: Bearer <token>` (compared in constant time). With no token, saving is allowed only on a localhost server and only when the `Host` header is a localhost name, which stops DNS rebinding. A server reachable from other machines with no token is read-only. The start-up message says which of the three applies.
- `/api/health` reports `writes: local | token | off`. The viewer shows Save layout and auto-saves hidden pages only when it can save. It takes `?token=` from the URL once, keeps it in `localStorage`, removes it from the address bar, and sends it with saves. A refused save shows "Not allowed to save".
- `--serve` on the generate command goes through the same default (localhost, no token), so nothing changes for local use.

Tests: `test/server-writes.test.js` (4 tests): the decision function, plus a real server for the default, a token, and `0.0.0.0` with no token. Checked in a browser against a server with a token: without `?token=` there was no Save button; with it, the token was stored and removed from the URL, the save wrote `positions.json`, and a wrong token gave "Not allowed to save".

**6.9 Housekeeping (2026-12-10).**
- Deleted `tmp-check.js`, a one-off script that read a file in `/tmp`.
- `docs/plans/layout-subgraph-ownership.md` wasn't a duplicate. It was the original planning doc, and the archived file is a short summary of what shipped that links to it. It's now `archive/layout-subgraph-ownership-planning.md`, marked delivered. Links from the summary and from `layout-overlap-fixes.md` are fixed, and local prototype paths in it are replaced with generic descriptions.
- Added `.github/workflows/test.yml`: on every push and pull request, Node 22 and 24 on Ubuntu run `npm ci`, install Chromium (two test files drive it), then `npm test` and both smoke scripts. Not yet run on GitHub, so tests that assume macOS may show up there.
- `engines.node` is now `>=22`. `npm test` passes a glob pattern to `node --test`, which needs Node 21 or later, and Node 20 went out of support in April 2026.
- Updated the packages whose ranges already allowed it: Playwright 1.58.2 → 1.65.2 (with its Chromium), Express 5.2.1 → 5.3.0, minimatch 10.2.4 → 10.2.6, yaml 2.8.2 → 2.9.1. `npm audit fix` (without `--force`) updated cross-spawn, path-to-regexp and undici, which cleared a critical warning. The remaining moderate warnings need major upgrades (glob, minimatch), or for `css-what`, an old cheerio that `--force` would install, so they're left.
- Playwright 1.65 takes a screenshot of a page whose server never finishes sending it, where 1.58 timed out (6.5's stuck page). So the screenshot-failure test now forces the failure itself. Not re-run against a real prototype on 1.65.

308 tests: 301 pass, 7 known gaps, 0 fail. Both smoke scripts pass.

**6.10 Faster redirect probing (2026-12-10).** After a scenario's visits, links that don't match a visited page are probed to see whether they redirect to one. That was one full page load per link (`page.goto`, up to 8 s each), one after another. Now `probeRedirects` in `src/scenario-runner.js`:
- sends plain GET requests through the browser context's request API (`page.context().request`), so they carry the session cookie as before, follow HTTP redirects (up to 10), and render nothing;
- runs 6 at a time;
- records where each 2xx answer landed. Failures and timeouts (still 8 s) are skipped, as before.

What counts as a redirect is unchanged: the old probe read the URL at `domcontentloaded`, so it already only caught HTTP redirects, not script or meta-refresh ones. The page is no longer left on the last probed URL; nothing used it afterwards. `normalizePath` moved from inside `visitDrivenMap` to module level so the new function can use it.

Tests: `test/redirect-probe.test.js` runs against a real server: a redirect that depends on the session cookie, a chain of two, a 404, a query string, and six pages that each take 0.4 s, probed in well under the 2.4 s one at a time would take. 309 tests: 302 pass, 7 known gaps, 0 fail. Both smoke scripts pass. Checked the same day on a web test prototype (two sign-in scenarios, 16 unmatched links): probing took 0.6 s, against 1.1 s for the previous commit, and the maps were the same (2 pages, 3 links, same capture statuses). That prototype answers quickly; the gain is larger for slow pages or many links, since each old probe also waited for the page to render.

**6.11 The known gaps (2026-12-10).** The seven `todo` tests from Phase 1 are fixed, so the suite has none left:
- **Scenario files:** `flow-serializer.js` now writes `Wait`, `WaitForUrl`, `WaitForSelector`, `Submit` and `Use` steps, which it used to write as `# Unknown step type`. A recording with any of them now loads back as it was saved.
- **Several SwiftUI views in one file:** `parseSwiftFile` only read the first `struct X: View` and gave it the whole file's links. Now `parseSwiftViews` reads every top-level view struct, each from its own body. A helper view drawn by another view in the same file (`DetailContent()` inside `DetailView`) folds into it, links included, unless something navigates to the helper. Otherwise a screen whose links live in a helper would lose them and the helper would show up as a stray start screen. The first view still gets the code outside every view struct. A file with one view parses exactly as before.
- **Kotlin `composable("route")`:** a route given as the first positional argument is now read, like `route = …`. Both places that read composable arguments share `composableRouteArg`.
- **Kotlin parameterised routes:** canonicalising drops parameter segments, so `messages/{messageId}` became `messages`, collided with the real Messages screen and disappeared, and `navigate("messages/$id")` became a link from Messages to itself. Now a parameterised route keeps its parameter (`messages/{messageId}`) only when dropping it would collide with another registered route. Navigate calls with a parameter (`"messages/$id"`, `"messages/42"`) link to it when the segments match. Routes that don't collide keep the same ids as before, so saved positions stay put.
- **The two URL normalisers agree** (`canonicalizePath` in the crawler, `normalizeUrlPath` in the graph builder), through rules shared in `src/url-segments.js`:
  - Generated ids (6–12 letters and digits, both present) collapse to `:id` in both. That's stricter than the crawler's old rule: a word followed by a number (`question1`, `step12`) or a number followed by a word (`10mg`) is a page name and stays.
  - Query values are kept (`?page=1` and `?page=2` are different pages). Only template expressions in static templates collapse.
  - A leading `//` is a path, not a host.

Effect on the local test prototypes, parsed statically before and after (nothing built or run): the Android prototype gains 2 screens from an experimental component's own `NavHost`, which uses positional routes. The iOS prototype gains 1 view, a second view with its own link at the end of a file; no views or links are lost. One web prototype loses 2 nodes, seed-data pages (`/clinics/<id>`, `/participants/<id>`) that now merge with their `:id` pages. The other two web prototypes are unchanged. Crawled web maps can gain pages whose names end in a number, which the crawler used to merge into one `:id` page; not checked on a real crawl.

317 tests: 317 pass, 0 todo, 0 fail. Both smoke scripts pass. The Kotlin fixture's golden file gains the `messages/{messageId}` node and its link.

**6.12 CI's first runs (2026-12-10).** Two failures, neither from macOS assumptions:
- **A real race in `launchWithConsole`** (`src/ios-capture.js`), seen on Node 24. It treated a launch as over when the process exited, but "exit" can come before the last output is read, so a failed launch's error message ("no such app") could be lost. It now waits for "close", which comes after the last output, or half a second after exit if something the launch started keeps the output open. Didn't reproduce on a Mac, even under load. Two new tests in `test/readiness.test.js` model it with a fake launch: an error printed after the process exits (fails on the old code, passes on the new), and output held open by a leftover process (still "exited", in 0.6 s).
- **Playwright's browser dependencies failed to install** on the newer `ubuntu-26.04` runner image (2026-12-07; font packages not found), seen on Node 22. The job on the older image passed. The workflow now runs on `ubuntu-24.04`.

319 tests: 319 pass, 0 fail. Both smoke scripts pass.

## Decisions to confirm with the maintainer

1. ~~**Stable layout** (Phase 2).~~ Decided: keep the layout fixed, with an optional Close gaps button. Built.
2. ~~**Hide secondary edges by default** (Phase 3.6).~~ Built: back, global and cross-column edges show on hover, focus or the Show all links toggle.
3. ~~**Cropped card screenshots** (Phase 3.4).~~ Built: cards show the top of the page, and the side panel shows the whole page.
4. ~~**Shelve unreachable screens** (Phase 3.8), and drop preview hosts from the map entirely.~~ Confirmed 2026-12-10, as built.
