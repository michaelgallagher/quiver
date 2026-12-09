#!/usr/bin/env node
/**
 * Layout report: measure how close each map's automatic layout is to a
 * hand-drawn map. See docs/plans/reliability-and-layout.md (Phase 1.3).
 *
 * Usage:
 *   node scripts/layout-report.js <output-dir> [--only <name>]
 *                                 [--json <file>] [--compare <file>] [--viewer]
 *                                 [--rerank]
 *
 *   <output-dir>      a Quiver output dir (contains maps/<name>/graph-data.json),
 *                     or a single map dir
 *   --only <name>     only this map
 *   --json <file>     also write the results as JSON (use as a later baseline)
 *   --compare <file>  show the change against a previous --json result
 *   --viewer          measure the real viewer in headless Chromium instead of
 *                     calling src/layout directly (slower; same numbers unless
 *                     the viewer and the module have drifted apart)
 *   --rerank          re-run the builders' row and column assignment
 *                     (src/layout-ranks.js) on native column maps first, to
 *                     preview a ranking change without rebuilding the maps
 *                     (see scripts/lib/rerank.js). Re-ranked maps are marked *.
 *
 * Each map is laid out with the CURRENT layout code, so the numbers reflect
 * this checkout, not the code the map was originally built with. Rows and
 * columns come from graph-data.json, as the builders wrote them, unless
 * --rerank is given. Saved positions are ignored.
 */
const fs = require("fs");
const path = require("path");
const { measureLayout, closeBrowser } = require("./lib/viewer-positions");
const { computeLayoutMetrics } = require("../src/layout/metrics");
const { layoutPositions } = require("../src/layout/positions");
const { rerankGraph } = require("./lib/rerank");

// Metrics shown in the table, and which direction is better.
const COLUMNS = [
  ["renderedNodes", "nodes", null],
  ["startColumns", "starts", null],
  ["overlaps", "overlap", "lower"],
  ["upwardForwardEdges", "upward", "lower"],
  ["splitRankGroups", "split", "lower"],
  ["forwardCrossings", "cross", "lower"],
  ["edgesThroughCards", "thru", "lower"],
  ["parentOffset", "offset", "lower"],
  ["spineStraightness", "spine", "higher"],
  ["canvasArea", "area", "lower"],
];

function parseArgs(argv) {
  const args = { dir: null, only: null, json: null, compare: null, viewer: false, rerank: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--only") args.only = argv[++i];
    else if (a === "--json") args.json = argv[++i];
    else if (a === "--compare") args.compare = argv[++i];
    else if (a === "--viewer") args.viewer = true;
    else if (a === "--rerank") args.rerank = true;
    else if (a === "-h" || a === "--help") args.help = true;
    else if (!args.dir) args.dir = a;
  }
  return args;
}

function findMaps(dir) {
  if (fs.existsSync(path.join(dir, "graph-data.json"))) {
    return [{ name: path.basename(dir), dir }];
  }
  const mapsDir = path.join(dir, "maps");
  if (!fs.existsSync(mapsDir)) return [];
  return fs
    .readdirSync(mapsDir)
    .filter((n) => fs.existsSync(path.join(mapsDir, n, "graph-data.json")))
    .sort()
    .map((name) => ({ name, dir: path.join(mapsDir, name) }));
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    return fallback;
  }
}

function formatValue(key, v) {
  if (v === undefined || v === null) return "–";
  if (key === "canvasArea") return `${(v / 1e6).toFixed(1)}M`;
  return String(v);
}

function formatDelta(key, now, before, better) {
  if (before === undefined || before === null || now === before) return "";
  const diff = now - before;
  const improved = better === "lower" ? diff < 0 : better === "higher" ? diff > 0 : null;
  const sign = diff > 0 ? "+" : "";
  const shown = key === "canvasArea" ? `${sign}${(diff / 1e6).toFixed(1)}M` : `${sign}${Math.round(diff * 1000) / 1000}`;
  const mark = improved === null ? "" : improved ? " ✓" : " ✗";
  return ` (${shown}${mark})`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.dir) {
    console.log("Usage: node scripts/layout-report.js <output-dir> [--only <name>] [--json <file>] [--compare <file>] [--viewer] [--rerank]");
    process.exit(args.help ? 0 : 1);
  }

  let maps = findMaps(path.resolve(args.dir));
  if (args.only) maps = maps.filter((m) => m.name === args.only);
  if (maps.length === 0) {
    console.error(`No maps found under ${args.dir}`);
    process.exit(1);
  }

  const previous = args.compare ? readJson(args.compare, {}).maps || {} : {};
  const results = {};
  try {
    for (const map of maps) {
      let graph = readJson(path.join(map.dir, "graph-data.json"), null);
      if (!graph) continue;
      let reranked = false;
      if (args.rerank) ({ graph, reranked } = rerankGraph(graph));
      const runtime = readJson(path.join(map.dir, "runtime.json"), {});
      const opts = {
        hasScreenshots: Boolean(runtime.hasScreenshots),
        viewport: runtime.viewport || undefined,
      };
      const positions = args.viewer ? await measureLayout(graph, opts) : layoutPositions(graph, opts);
      results[map.name] = computeLayoutMetrics(graph, positions, opts);
      if (reranked) results[map.name].reranked = true;
    }
  } finally {
    await closeBrowser();
  }

  // Table.
  const header = ["map", ...COLUMNS.map(([, label]) => label)];
  const rows = Object.entries(results).map(([name, m]) => [
    m.reranked ? `${name} *` : name,
    ...COLUMNS.map(([key, , better]) => formatValue(key, m[key]) + formatDelta(key, m[key], previous[name] && previous[name][key], better)),
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (cells) => cells.map((c, i) => (i === 0 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join("  ");
  console.log(line(header));
  console.log(widths.map((w) => "-".repeat(w)).join("  "));
  rows.forEach((r) => console.log(line(r)));
  console.log(
    "\nupward = forward links drawn upward or flat; split = builder rows drawn on different rows;" +
      "\ncross = crossings between forward links; thru = forward links drawn through another card;" +
      "\noffset = mean distance from primary parent (card widths);" +
      "\nspine = share of single-child chains drawn straight down. ✓ better / ✗ worse than --compare.",
  );
  if (args.rerank) console.log("* rows and columns re-assigned with the current src/layout-ranks.js (--rerank).");

  if (args.json) {
    fs.writeFileSync(args.json, JSON.stringify({ generatedAt: new Date().toISOString(), maps: results }, null, 2) + "\n");
    console.log(`\nWrote ${args.json}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
