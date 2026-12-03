/**
 * Node boxes from the layout module, in the shape src/layout/metrics.js
 * expects: { [id]: { x, y, w, h } } with x/y as the TOP-LEFT corner.
 */
const { layout } = require("./index");

function layoutPositions(graph, options = {}) {
  const { nodes } = layout(graph, options);
  const out = {};
  for (const [id, n] of Object.entries(nodes)) {
    out[id] = { x: n.x - n.width / 2, y: n.y - n.height / 2, w: n.width, h: n.height };
  }
  return out;
}

module.exports = { layoutPositions };
