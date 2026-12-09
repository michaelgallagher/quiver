/**
 * Drop edges whose source or target isn't a node in the graph.
 *
 * Web jump-off pages link to many pages the crawler never visited (its depth
 * and page budgets stop it), and those links used to be written to
 * graph-data.json anyway: one iOS map stored 1,045 edges for 91 nodes, 885 of
 * them pointing nowhere. Nothing draws them, but they bloat the file and
 * every consumer has to filter them. buildViewer() calls this before writing.
 *
 * Returns { graph, dropped }. The graph is a shallow copy with a new edges
 * array; nodes are shared. When nothing is dropped the input is returned.
 */
function dropDanglingEdges(graph) {
  const ids = new Set(graph.nodes.map((n) => n.id));
  const edges = graph.edges.filter((e) => ids.has(e.source) && ids.has(e.target));
  const dropped = graph.edges.length - edges.length;
  return { graph: dropped ? { ...graph, edges } : graph, dropped };
}

module.exports = { dropDanglingEdges };
