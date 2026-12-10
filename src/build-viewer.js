const fs = require("fs");
const path = require("path");
const { dropDanglingEdges } = require("./drop-dangling-edges");
const { assignSectionColumns, assignStartColumns } = require("./web-sections");
const {
  finishCaptureStatus,
  summarizeCoverage,
  formatCoverage,
  REASONS: CAPTURE_REASONS,
} = require("./capture-status");

// Stamped onto meta.json so the upgrade command can decide whether a map
// needs migration or just a straight rebake. Bump on breaking shape changes
// to graph-data.json or runtime.json — not on UI changes.
const VIEWER_SCHEMA_VERSION = 1;

/**
 * Build a self-contained HTML viewer for the flow map.
 * Outputs a single index.html with embedded JS that renders
 * an interactive, zoomable, pannable flow diagram.
 */
async function buildViewer(
  graph,
  outputDir,
  hasScreenshots,
  viewport,
  options = {},
) {
  // quiet: don't print the coverage summary (tests and measuring).
  const { name, title, rootOutputDir, quiet = false } = options;
  fs.mkdirSync(outputDir, { recursive: true });

  // Links to pages that aren't on the map (beyond the crawl's reach) are
  // never drawn, so don't store them.
  ({ graph } = dropDanglingEdges(graph));

  // Web maps with no start or tab structure get a column per URL section
  // (plan Phase 3.9). Maps that already have structure are left alone.
  ({ graph } = assignSectionColumns(graph));
  // Web maps built from several --from start pages get a column per start.
  ({ graph } = assignStartColumns(graph));

  // Every node on a map with screenshots gets a capture status and a reason
  // (plan Phase 4.1). Pipelines set what they know; this fills in the rest.
  ({ graph } = finishCaptureStatus(graph, hasScreenshots));
  const coverage = summarizeCoverage(graph, hasScreenshots);
  if (coverage && !quiet) {
    for (const line of formatCoverage(coverage)) console.log(`   ${line}`);
  }

  // Read saved positions and hidden nodes if they exist (regeneration merge).
  // Both are persisted to disk by the server (PUT /api/maps/:name/{positions,hidden}).
  // We only carry forward entries for nodes that still exist in the graph —
  // stale entries are silently dropped so the carry-forward never misplaces
  // positions or accidentally hides newly-added nodes that share an old ID.
  const currentNodeIds = new Set(graph.nodes.map((n) => n.id));

  let savedPositions = {};
  const savedPosPath = path.join(outputDir, "positions.json");
  if (fs.existsSync(savedPosPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(savedPosPath, "utf-8"));
      for (const [nodeId, pos] of Object.entries(raw)) {
        if (currentNodeIds.has(nodeId)) {
          savedPositions[nodeId] = pos;
        }
      }
    } catch {
      // Ignore malformed positions file
    }
  }

  let savedHidden = {};
  const savedHiddenPath = path.join(outputDir, "hidden.json");
  if (fs.existsSync(savedHiddenPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(savedHiddenPath, "utf-8"));
      for (const [nodeId, val] of Object.entries(raw)) {
        if (val === true && currentNodeIds.has(nodeId)) {
          savedHidden[nodeId] = true;
        }
      }
    } catch {
      // Ignore malformed hidden file
    }
  }

  // CSS and JS live in the root output dir (shared across all maps).
  // When running in named-map mode the map's index.html is two levels deep
  // (maps/<name>/index.html), so we need to adjust the relative paths.
  const sharedAssetsDir = rootOutputDir || outputDir;
  const assetPrefix = rootOutputDir ? "../../" : "";

  // Write graph data as JSON. The viewer prefers this sidecar over the
  // inline copy in index.html — that way an upgrade can ship new viewer.js
  // logic against existing graph data without touching every map's HTML.
  const dataPath = path.join(outputDir, "graph-data.json");
  fs.writeFileSync(dataPath, JSON.stringify(graph, null, 2));

  // Runtime knobs that aren't part of the graph itself (viewport, saved
  // positions/hidden, map name, generation id). Same fetch-first /
  // inline-fallback pattern as graph-data.json. The generation id changes
  // every build so stale localStorage positions get invalidated cleanly.
  const generationId = Date.now().toString(36);
  const vpWidth = (viewport && viewport.width) || 375;
  const vpHeight = (viewport && viewport.height) || 812;
  const runtime = {
    hasScreenshots: Boolean(hasScreenshots),
    viewport: { width: vpWidth, height: vpHeight },
    generationId,
    mapName: name || "",
    savedPositions,
    savedHidden,
  };
  fs.writeFileSync(
    path.join(outputDir, "runtime.json"),
    JSON.stringify(runtime, null, 2),
  );

  // Write the HTML viewer
  const htmlPath = path.join(outputDir, "index.html");
  fs.writeFileSync(
    htmlPath,
    renderMapShell({
      graph,
      hasScreenshots,
      viewport,
      name,
      title,
      assetPrefix,
      savedPositions,
      savedHidden,
      generationId,
    }),
  );

  // Write the CSS and JS only to the shared root directory
  fs.mkdirSync(sharedAssetsDir, { recursive: true });
  const cssPath = path.join(sharedAssetsDir, "styles.css");
  fs.writeFileSync(cssPath, generateViewerCss());

  const jsPath = path.join(sharedAssetsDir, "viewer.js");
  fs.writeFileSync(jsPath, generateViewerJs());

  // The layout module is a real source file (not a template string) so it
  // can be tested in Node; ship it as-is next to viewer.js.
  fs.copyFileSync(
    path.join(__dirname, "layout", "index.js"),
    path.join(sharedAssetsDir, "layout.js"),
  );

  const bootstrapPath = path.join(sharedAssetsDir, "theme-bootstrap.js");
  fs.writeFileSync(bootstrapPath, generateThemeBootstrapJs());

  // Copy dagre.min.js into vendor/ alongside the shared assets so the viewer
  // doesn't need a network round-trip to a CDN. We resolve from this module's
  // node_modules so it works whether quiver is installed globally
  // or run from a checkout.
  const vendorDir = path.join(sharedAssetsDir, "vendor");
  fs.mkdirSync(vendorDir, { recursive: true });
  const dagreSrc = require.resolve("dagre/dist/dagre.min.js");
  fs.copyFileSync(dagreSrc, path.join(vendorDir, "dagre.min.js"));

  // Remove any stale per-map copies left over from older builds
  if (rootOutputDir) {
    for (const stale of ["viewer.js", "styles.css"]) {
      const stalePath = path.join(outputDir, stale);
      if (fs.existsSync(stalePath)) fs.unlinkSync(stalePath);
    }
  }

  // Callers add this to meta.json (null on maps without screenshots).
  return { coverage };
}

/**
 * Render the per-map shell HTML — toolbar, legend, dialogs, and the inline
 * data island used as a fallback on file://. Both the generate codepath
 * (src/index.js → buildViewer) and the upgrade codepath (src/upgrade.js →
 * buildViewer) flow through here, so any UI change picked up by upgrade
 * will look identical to a fresh generate.
 */
function renderMapShell({
  graph,
  hasScreenshots,
  viewport,
  name,
  title,
  assetPrefix = "",
  savedPositions = {},
  savedHidden = {},
  generationId = Date.now().toString(36),
}) {
  const vpWidth = (viewport && viewport.width) || 375;
  const vpHeight = (viewport && viewport.height) || 812;
  const backLink = name
    ? '<a href="../../index.html" class="back-to-index">&larr; All maps</a>'
    : "";

  // Title resolution: caller-supplied title wins, falling back to the
  // folder slug. The browser tab and the visible H1 share this single
  // value so they stay in sync.
  const displayTitle = title || name || "";

  // The shell HTML is now feature-stable: every gate-able element is always
  // emitted (with display:none where applicable), and viewer.js shows them
  // at runtime based on what's in the graph. That way upgrading viewer.js
  // doesn't need to rewrite the shell of every map for these features.

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="color-scheme" content="dark light">
  <title>${escapeHtmlForAttr(displayTitle || "Quiver")}</title>
  <script src="${assetPrefix}theme-bootstrap.js"></script>
  <link rel="stylesheet" href="${assetPrefix}styles.css">
</head>
<body>
  <a class="skip-link" href="#canvas-container">Skip to flow map</a>
  <div id="toolbar" role="toolbar" aria-label="Flow map controls">
    <div class="toolbar-row">
      <div class="toolbar-row__left">
        ${backLink}
        <h1>${displayTitle ? `<span class="scenario-name">${escapeHtmlForAttr(displayTitle)}</span>` : "Quiver"}</h1>
        <span id="node-count" aria-live="polite" aria-atomic="true"></span>
        <span id="coverage-summary" hidden></span>
        <button id="coverage-btn" type="button" onclick="showCoverageListPopover()" aria-haspopup="dialog" aria-expanded="false" hidden></button>
      </div>
    </div>
    <div class="toolbar-row">
      <div class="toolbar-row__left toolbar-controls">
        <label class="visually-hidden" for="search">Search pages</label>
        <input type="text" id="search" placeholder="Search pages..." />
        <label class="visually-hidden" id="hub-filter-label" for="hub-filter">Filter by hub</label>
        <select id="hub-filter" style="display:none">
          <option value="">All hubs</option>
        </select>
        <button id="toggle-thumbnail" type="button" onclick="toggleThumbnail()" aria-pressed="false" style="display:none">Show thumbnails</button>
        <button id="toggle-screenshots" type="button" onclick="toggleScreenshots()" aria-pressed="false" style="display:none">Hide screenshots</button>
        <button id="toggle-labels" type="button" aria-pressed="true">Hide labels</button>
        <button id="toggle-all-links" type="button" aria-pressed="false" title="Back links, links between columns and global navigation are hidden until you point at or focus a page. Show them all.">Show all links</button>
        <label id="toggle-global-nav-label" style="display:none"><input type="checkbox" id="toggle-global-nav"> Global nav</label>
        <label class="visually-hidden" for="provenance-filter" id="provenance-filter-label">Filter by provenance</label>
        <select id="provenance-filter" style="display:none">
          <option value="">All edges</option>
          <option value="runtime">Runtime only</option>
          <option value="static">Static only</option>
          <option value="both">Both sources</option>
        </select>
        <button id="outline-toggle" type="button" onclick="toggleOutlineView()" aria-pressed="false">View as outline</button>
        <button type="button" onclick="fitToScreen()">Fit to screen</button>
        <button id="show-all-btn" type="button" onclick="showHiddenListPopover()" aria-haspopup="dialog" aria-expanded="false" style="display:none">Show hidden (0)</button>
        <button id="close-gaps-btn" type="button" aria-pressed="false" style="display:none" title="Lay out only the pages shown, closing the gaps left by search, filters and hidden pages">Close gaps</button>
        <button id="node-actions-btn" type="button" onclick="openFocusedNodeMenu()" aria-haspopup="menu" aria-expanded="false" disabled title="Open actions for the focused node (Shift+F10)">Node actions</button>
        <button id="reset-positions-btn" type="button" onclick="resetPositions()">Reset positions</button>
        <button id="save-layout-btn" type="button" onclick="saveLayout()" style="display:none">Save layout</button>
      </div>
      <div class="toolbar-row__right toolbar-controls">
        <button id="theme-toggle" type="button" aria-pressed="false">Light mode</button>
        <button id="keyboard-help-btn" type="button" onclick="openKeyboardHelp()" aria-haspopup="dialog" aria-expanded="false" title="Keyboard shortcuts (press ?)">Keyboard shortcuts</button>
      </div>
    </div>
  </div>
  <div id="a11y-status" class="visually-hidden" role="status" aria-live="polite" aria-atomic="true"></div>
  <div id="canvas-container" tabindex="-1">
    <svg id="flow-svg"></svg>
  </div>
  <nav id="flow-outline" aria-labelledby="outline-heading"></nav>
  <div id="keyboard-help-overlay" class="kb-help-overlay" hidden></div>
  <div id="keyboard-help-dialog" class="kb-help-dialog" role="dialog" aria-modal="true" aria-labelledby="kb-help-title" hidden tabindex="-1">
    <div class="kb-help-header">
      <h2 id="kb-help-title">Keyboard shortcuts</h2>
      <button id="kb-help-close" type="button" aria-label="Close keyboard shortcuts">✕</button>
    </div>
    <div class="kb-help-body">
      <h3>Navigation</h3>
      <dl class="kb-help-list">
        <dt><kbd>Tab</kbd></dt><dd>Move between toolbar, graph, and panels</dd>
        <dt><kbd>Arrow</kbd> keys</dt><dd>On a node: move to spatial neighbour; otherwise: pan the canvas</dd>
        <dt><kbd>]</kbd> / <kbd>[</kbd></dt><dd>Follow outgoing / incoming connection</dd>
        <dt><kbd>Home</kbd> / <kbd>End</kbd></dt><dd>First / last node by visit order</dd>
        <dt><kbd>Enter</kbd> or <kbd>Space</kbd></dt><dd>Open the focused node's details</dd>
      </dl>
      <h3>Zoom &amp; view</h3>
      <dl class="kb-help-list">
        <dt><kbd>+</kbd> or <kbd>=</kbd></dt><dd>Zoom in</dd>
        <dt><kbd>−</kbd> or <kbd>_</kbd></dt><dd>Zoom out</dd>
        <dt><kbd>0</kbd></dt><dd>Fit to screen</dd>
      </dl>
      <h3>Editing</h3>
      <dl class="kb-help-list">
        <dt><kbd>M</kbd></dt><dd>Enter move mode for the focused node (arrows nudge, <kbd>Shift</kbd>+arrows step further, <kbd>Enter</kbd> commits, <kbd>Esc</kbd> cancels)</dd>
        <dt><kbd>Shift</kbd>+<kbd>F10</kbd> or <kbd>ContextMenu</kbd></dt><dd>Open node actions menu (also: Node actions toolbar button)</dd>
      </dl>
      <h3>Dialogs &amp; menus</h3>
      <dl class="kb-help-list">
        <dt><kbd>Esc</kbd></dt><dd>Close the open menu, popover, or panel; cancel move mode</dd>
        <dt><kbd>?</kbd></dt><dd>Open this help dialog</dd>
      </dl>
    </div>
  </div>
  <aside id="legend" aria-labelledby="legend-title">
    <h3 id="legend-title">Edge types</h3>
    <ul class="legend-list" role="list">
      <li class="legend-item"><span class="legend-swatch legend-swatch--form" aria-hidden="true"></span> Form submission</li>
      <li class="legend-item"><span class="legend-swatch legend-swatch--link" aria-hidden="true"></span> Link / push nav</li>
      <li class="legend-item"><span class="legend-swatch legend-swatch--conditional" aria-hidden="true"></span> Conditional</li>
      <li class="legend-item"><span class="legend-swatch legend-swatch--nav" aria-hidden="true"></span> Tab / global nav</li>
      <li class="legend-item"><span class="legend-swatch legend-swatch--sheet" aria-hidden="true"></span> Sheet (modal)</li>
      <li class="legend-item"><span class="legend-swatch legend-swatch--full-screen" aria-hidden="true"></span> Full-screen cover</li>
      <li class="legend-item"><span class="legend-swatch legend-swatch--web-view" aria-hidden="true"></span> Web view</li>
      <li class="legend-item"><span class="legend-swatch legend-swatch--safari" aria-hidden="true"></span> Safari / external</li>
    </ul>
    <div id="legend-provenance" style="display:none">
      <h3 class="legend-subhead">Provenance</h3>
      <ul class="legend-list" role="list">
        <li class="legend-item"><span class="legend-swatch legend-swatch--solid" aria-hidden="true"></span> Runtime</li>
        <li class="legend-item"><span class="legend-swatch legend-swatch--dashed" aria-hidden="true"></span> Static only</li>
        <li class="legend-item"><span class="legend-swatch legend-swatch--both" aria-hidden="true"></span> Both sources</li>
      </ul>
    </div>
  </aside>
  <aside id="detail-panel" class="hidden" role="complementary" aria-labelledby="panel-title" aria-hidden="true" inert tabindex="-1">
    <button id="close-panel" type="button" onclick="closePanel()" aria-label="Close details">✕</button>
    <div id="panel-content"></div>
  </aside>
  <script>
    // Inline data island. The viewer prefers fetched sidecars
    // (graph-data.json, runtime.json) when those load successfully, and
    // falls back to these globals on file:// (where fetch is CORS-blocked).
    window.__GRAPH_DATA__ = ${JSON.stringify(graph)};
    window.__HAS_SCREENSHOTS__ = ${hasScreenshots ? "true" : "false"};
    window.__VIEWPORT_WIDTH__ = ${vpWidth};
    window.__VIEWPORT_HEIGHT__ = ${vpHeight};
    window.__GENERATION_ID__ = ${JSON.stringify(generationId)};
    window.__SAVED_POSITIONS__ = ${JSON.stringify(savedPositions)};
    window.__SAVED_HIDDEN__ = ${JSON.stringify(savedHidden)};
    window.__MAP_NAME__ = ${JSON.stringify(name || "")};
    window.__CAPTURE_REASONS__ = ${JSON.stringify(CAPTURE_REASONS)};
  </script>
  <script src="${assetPrefix}vendor/dagre.min.js"></script>
  <script src="${assetPrefix}layout.js"></script>
  <script src="${assetPrefix}viewer.js"></script>
</body>
</html>`;
}

function escapeHtmlForAttr(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// No-flash theme bootstrap. Loaded synchronously from <head> so data-theme
// is set before stylesheets paint. Shared between the per-map viewer and the
// gallery index page (build-index.js). If the user has a saved preference
// it wins; otherwise we honour the OS-level prefers-color-scheme.
// The viewer's own CSS and JS live in src/viewer/ as plain files, copied into
// each output folder (Phase 6). They used to be template strings here.
const VIEWER_SRC = path.join(__dirname, "viewer");
const readViewerFile = (name) => fs.readFileSync(path.join(VIEWER_SRC, name), "utf-8");

function generateThemeBootstrapJs() {
  return readViewerFile("theme-bootstrap.js");
}

function generateViewerCss() {
  return readViewerFile("viewer.css");
}

function generateViewerJs() {
  return readViewerFile("viewer.js");
}

module.exports = {
  buildViewer,
  VIEWER_SCHEMA_VERSION,
  generateThemeBootstrapJs,
};
