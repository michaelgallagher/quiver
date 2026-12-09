/**
 * Section columns for web maps with no start or tab structure (plan Phase 3.9).
 *
 * A static web map has no start pages (unless --from is given), no tabs and
 * no visit order, so before this it was laid out by dagre as one wide blob.
 * Prototype URLs are usually grouped by journey or area (/apply/…, /account/…),
 * so the first URL path segment makes a good column:
 *
 *   - A page joins the section of its first path segment when other pages sit
 *     under that segment too. Top-level pages with nothing beneath them
 *     (/start, /clear-data) share one root column, together with "/".
 *   - A section whose pages mostly sit in two or more subfolders (a kit-style
 *     /pages/… folder) is split by subfolder: /pages/messages/… and
 *     /pages/profile/… become two columns, and pages directly in /pages/
 *     keep a /pages column. A section of one page joins its parent column.
 *   - Each section's start is its entry page: the page other sections link
 *     to most, then the one that reaches most of its section by links inside
 *     it, then the most-linked page overall (then fewer path segments, then
 *     id). In a linear flow every page has one incoming link, so counting
 *     links alone would pick a page halfway down. The start is marked
 *     isStartNode, and the column's rows are
 *     the longest path from it over links inside the section. Pages in the
 *     section that its start doesn't reach still sit in the column, one row
 *     lower: they start on the row under the start, and the layout hangs
 *     them under it (wrapping into a grid when there are many), after the
 *     pages it links to.
 *   - Columns go left to right: the root column first, then larger sections
 *     first, then by name.
 *
 * Every node gets `section` ("/apply", or "/" for the root column) and the
 * usual builder fields: subgraphOwner, layoutRank, and isStartNode/startOrder
 * on each section's start. Links between sections are drawn as cross-column
 * links, so the viewer hides them until a page is pointed at.
 */
const { assignSubgraphLayout, rowsFollowForwardLinks } = require("./layout-ranks");

function pathSegments(node) {
  const p = String(node.urlPath || node.id || "").split(/[?#]/)[0];
  if (!p.startsWith("/")) return null;
  return p.split("/").filter(Boolean);
}

// True when a graph has no start, tab, row or visit structure of its own and
// its pages have URL paths.
function needsSectionColumns(graph) {
  const nodes = graph.nodes || [];
  if (nodes.length === 0) return false;
  const has = (k) => nodes.some((n) => n[k] !== undefined && n[k] !== null && n[k] !== false);
  if (has("isStartNode") || has("subgraphOwner") || has("layoutRank") || has("visitOrder")) return false;
  if ((graph.edges || []).some((e) => e.type === "tab")) return false;
  return nodes.some((n) => pathSegments(n) !== null);
}

const startsWith = (segs, prefix) => prefix.every((s, i) => segs[i] === s);

function sectionKeys(nodes) {
  const paths = new Map(nodes.map((n) => [n.id, pathSegments(n) || []]));
  const all = [...paths.values()];
  // A prefix is a folder when some page sits below it.
  const hasDeeper = (prefix) => all.some((s) => s.length > prefix.length && startsWith(s, prefix));

  // First pass: the first segment, when it's a folder.
  const keyOf = new Map();
  for (const [id, s] of paths) keyOf.set(id, s.length > 0 && hasDeeper([s[0]]) ? s[0] : "");

  // A section whose pages mostly sit in two or more subfolders is split by
  // subfolder (a kit-style /pages/… folder, or a large area with journeys
  // below it). Pages directly in it stay in it.
  const members = (key) => [...keyOf].filter(([, k]) => k === key).map(([id]) => id);
  for (const key of new Set(keyOf.values())) {
    if (key === "") continue;
    const ids = members(key);
    const subOf = new Map();
    for (const id of ids) {
      const s = paths.get(id);
      if (s.length >= 2 && hasDeeper([s[0], s[1]])) subOf.set(id, s[0] + "/" + s[1]);
    }
    if (new Set(subOf.values()).size > 1 && subOf.size * 2 > ids.length) {
      for (const [id, sub] of subOf) keyOf.set(id, sub);
    }
  }

  // A section of one page joins its parent: /a/b → /a → the root column.
  // Subfolders first, then count again, so a page folded into /a keeps /a.
  for (const level of [2, 1]) {
    const size = new Map();
    for (const k of keyOf.values()) size.set(k, (size.get(k) || 0) + 1);
    for (const [id, k] of keyOf) {
      if (k === "" || k.split("/").length !== level || size.get(k) > 1) continue;
      keyOf.set(id, level === 2 ? k.slice(0, k.lastIndexOf("/")) : "");
    }
  }
  return keyOf;
}

/**
 * Returns { graph, applied, sections }: a copy of the graph with section
 * columns assigned, or the graph unchanged when it already has structure.
 * sections is [{ key, start, size }] in column order.
 */
function assignSectionColumns(graph) {
  if (!needsSectionColumns(graph)) return { graph, applied: false, sections: [] };
  const nodes = graph.nodes.map((n) => ({ ...n }));
  const edges = graph.edges;
  const ids = new Set(nodes.map((n) => n.id));
  const keyOf = sectionKeys(nodes);

  // Distinct links, leaving out global navigation.
  const inDegree = new Map(nodes.map((n) => [n.id, 0]));
  const fromOutside = new Map(nodes.map((n) => [n.id, 0]));
  const insideAdj = new Map(nodes.map((n) => [n.id, []]));
  const counted = new Set();
  for (const e of edges) {
    if (!ids.has(e.source) || !ids.has(e.target) || e.source === e.target) continue;
    if (e.type === "nav" || e.isGlobalNav) continue;
    const k = e.source + "\u0000" + e.target;
    if (counted.has(k)) continue;
    counted.add(k);
    inDegree.set(e.target, inDegree.get(e.target) + 1);
    if (keyOf.get(e.source) !== keyOf.get(e.target)) fromOutside.set(e.target, fromOutside.get(e.target) + 1);
    else insideAdj.get(e.source).push(e.target);
  }
  const reach = (id) => {
    const seen = new Set([id]);
    const queue = [id];
    while (queue.length) for (const t of insideAdj.get(queue.shift())) if (!seen.has(t)) { seen.add(t); queue.push(t); }
    return seen.size;
  };

  const members = new Map();
  for (const n of nodes) {
    const key = keyOf.get(n.id);
    if (!members.has(key)) members.set(key, []);
    members.get(key).push(n);
  }
  const depth = (n) => (pathSegments(n) || []).length;
  const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const sections = [...members.entries()].map(([key, list]) => {
    const reachOf = new Map(list.map((n) => [n.id, reach(n.id)]));
    const start = [...list].sort((a, b) =>
      fromOutside.get(b.id) - fromOutside.get(a.id)
      || reachOf.get(b.id) - reachOf.get(a.id)
      || inDegree.get(b.id) - inDegree.get(a.id)
      || depth(a) - depth(b)
      || byId(a, b))[0];
    return { key, start: start.id, size: list.length, list };
  });
  sections.sort((a, b) =>
    (a.key === "" ? -1 : b.key === "" ? 1 : 0) || b.size - a.size || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  sections.forEach((sec, order) => {
    const memberIds = new Set(sec.list.map((n) => n.id));
    const inside = edges.filter((e) => memberIds.has(e.source) && memberIds.has(e.target));
    assignSubgraphLayout({
      nodes: sec.list,
      edges: inside,
      primaryStarts: [{ id: sec.start, order: 0 }],
      lateralEdgePairs: new Set(),
    });
    for (const n of sec.list) {
      // Pages the start doesn't reach stay in this column, a row lower.
      if (n.subgraphOwner !== sec.start) n.layoutRank += 1;
      delete n.isOrphanRoot;
      delete n.unreachable;
      delete n.startOrder;
      delete n.isStartNode;
      n.subgraphOwner = sec.start;
      n.section = "/" + sec.key;
    }
    const start = sec.list.find((n) => n.id === sec.start);
    start.isStartNode = true;
    start.startOrder = order;
  });

  // Each section was ranked on its own, with its own idea of which links are
  // back links, and unlinked pages were ranked apart from the start's. Move
  // pages down so every link the layout draws as a journey link points down.
  rowsFollowForwardLinks(nodes, edges);

  return {
    graph: { ...graph, nodes },
    applied: true,
    sections: sections.map(({ key, start, size }) => ({ key: "/" + key, start, size })),
  };
}

/**
 * Start columns for web maps built from --from start pages, with no rows,
 * columns, visit order or tabs: one column per start page, in startOrder,
 * assigned the way native maps are (assignSubgraphLayout: each page goes to
 * the nearest start, rows are the longest path from it). Links between the
 * starts' columns are then cross-column links, hidden by default, instead of
 * links that run flat between separately laid-out areas.
 *
 * Returns { graph, applied }, a copy of the graph when applied.
 */
function assignStartColumns(graph) {
  const nodes = graph.nodes || [];
  const has = (k) => nodes.some((n) => n[k] !== undefined && n[k] !== null);
  if (!nodes.some((n) => n.isStartNode)) return { graph, applied: false };
  if (has("subgraphOwner") || has("layoutRank") || has("visitOrder")) return { graph, applied: false };
  if ((graph.edges || []).some((e) => e.type === "tab")) return { graph, applied: false };
  if (!nodes.every((n) => pathSegments(n) !== null)) return { graph, applied: false };
  const copy = nodes.map((n) => ({ ...n }));
  const primaryStarts = copy
    .filter((n) => n.isStartNode)
    .sort((a, b) => (a.startOrder ?? Infinity) - (b.startOrder ?? Infinity) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((n, i) => ({ id: n.id, order: i }));
  for (const n of copy) {
    delete n.isStartNode;
    delete n.startOrder;
  }
  assignSubgraphLayout({ nodes: copy, edges: graph.edges, primaryStarts, lateralEdgePairs: new Set() });
  rowsFollowForwardLinks(copy, graph.edges);
  return { graph: { ...graph, nodes: copy }, applied: true };
}

module.exports = { assignSectionColumns, assignStartColumns, needsSectionColumns, sectionKeys };
