/**
 * Re-run the builders' row and column assignment on a saved native map.
 *
 * A map's rows (layoutRank) and columns (subgraphOwner) are written into
 * graph-data.json when the map is built, so changes to src/layout-ranks.js
 * don't show in the layout report until the map is rebuilt. This rebuilds
 * them from what the saved graph still knows:
 *
 *   - primary starts: the start nodes that aren't orphans, in startOrder
 *   - lateral pairs: tab edges, plus every pair of primary starts (the
 *     builders treat tab siblings as lateral)
 *
 * It's an approximation of a full rebuild, good enough to preview a ranking
 * change. Native column maps are re-ranked, and web maps with no structure
 * get section columns (src/web-sections.js). Scenario maps (visitOrder) keep
 * their rows, moved down where a forward link points up or runs flat
 * (rowsFollowForwardLinks); they're marked re-ranked only when a row moved.
 */
const { assignSubgraphLayout, rowsFollowForwardLinks } = require("../../src/layout-ranks");
const { assignSectionColumns, assignStartColumns } = require("../../src/web-sections");

function canRerank(graph) {
  return (
    graph.nodes.some((n) => n.subgraphOwner) &&
    graph.nodes.some((n) => n.isStartNode) &&
    !graph.nodes.some((n) => n.visitOrder !== undefined && n.visitOrder !== null)
  );
}

const BUILDER_FIELDS = ["layoutRank", "subgraphOwner", "isStartNode", "startOrder", "isOrphanRoot", "unreachable", "section"];

function rerankGraph(graph) {
  if (graph.nodes.some((n) => n.section !== undefined)) {
    // Already in section columns: assign them again from scratch.
    const nodes = graph.nodes.map((n) => {
      const c = { ...n };
      for (const k of BUILDER_FIELDS) delete c[k];
      return c;
    });
    const sectioned = assignSectionColumns({ ...graph, nodes });
    return { graph: sectioned.graph, reranked: sectioned.applied };
  }
  if (graph.nodes.some((n) => n.visitOrder !== undefined && n.visitOrder !== null)) {
    // Scenario and recorded maps keep their visit-order rows, moved down
    // where a forward link would otherwise point up or run flat.
    const nodes = graph.nodes.map((n) => ({ ...n }));
    const moved = rowsFollowForwardLinks(nodes, graph.edges);
    return { graph: { ...graph, nodes }, reranked: moved > 0 };
  }
  if (!canRerank(graph)) {
    // Static web maps saved before section columns (plan Phase 3.9) get them
    // here, the same way the viewer build adds them.
    const sectioned = assignSectionColumns(graph);
    if (sectioned.applied) return { graph: sectioned.graph, reranked: true };
    const started = assignStartColumns(graph);
    return { graph: started.graph, reranked: started.applied };
  }
  const nodes = graph.nodes.map((n) => ({ ...n }));
  const edges = graph.edges.map((e) => ({ ...e }));

  const primaryStarts = nodes
    .filter((n) => n.isStartNode && !n.isOrphanRoot && !n.unreachable)
    .sort((a, b) => (a.startOrder ?? 0) - (b.startOrder ?? 0))
    .map((n, i) => ({ id: n.id, order: i }));

  const lateralEdgePairs = new Set();
  for (const e of edges) {
    if (e.type === "tab") lateralEdgePairs.add(`${e.source}|${e.target}`);
  }
  for (const a of primaryStarts) {
    for (const b of primaryStarts) {
      if (a.id !== b.id) lateralEdgePairs.add(`${a.id}|${b.id}`);
    }
  }

  for (const n of nodes) for (const k of BUILDER_FIELDS) delete n[k];
  assignSubgraphLayout({ nodes, edges, primaryStarts, lateralEdgePairs });
  return { graph: { ...graph, nodes, edges }, reranked: true };
}

module.exports = { rerankGraph, canRerank };
